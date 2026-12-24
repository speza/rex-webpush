import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CODE_DIR, STATE_DIR, loadOrCreateVapid, addSubscription, sendPush } from "./lib.mjs";

const PORT = Number(process.env.PORT || 8798);
const PUBLIC_DIR = path.join(CODE_DIR, "public");
const STATE_PUBLIC_DIR = path.join(STATE_DIR, "public");
const MAX_BODY_BYTES = 65536;
const MAX_FAILED_PIN_ATTEMPTS = 10;
const PAIR_PIN = (process.env.REX_PAIR_PIN || crypto.randomBytes(3).toString("hex")).trim().toUpperCase();
const vapid = loadOrCreateVapid();
let failedPinAttempts = 0;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const done = (fn, val) => {
      if (settled) return;
      settled = true;
      fn(val);
    };
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        chunks.length = 0;
        req.pause();
        done(reject, new HttpError(413, "Payload too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => done(resolve, Buffer.concat(chunks).toString("utf8")));
    req.on("error", (err) => done(reject, err));
    req.on("close", () => done(reject, new HttpError(400, "Connection closed")));
  });
}

function timingSafeEqualStr(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function requireAuthAndSameOrigin(req) {
  const secFetchSite = req.headers["sec-fetch-site"];
  if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
    throw new HttpError(403, "Cross-site request blocked");
  }
  const contentType = String(req.headers["content-type"] || "").toLowerCase();
  if (!contentType.startsWith("application/json")) {
    throw new HttpError(415, "Content-Type must be application/json");
  }
  if (failedPinAttempts >= MAX_FAILED_PIN_ATTEMPTS) {
    throw new HttpError(429, "Too many invalid PIN attempts. Restart the pairing server.");
  }
  const pin = String(req.headers["x-pair-pin"] || "").trim().toUpperCase();
  if (!timingSafeEqualStr(pin, PAIR_PIN)) {
    failedPinAttempts += 1;
    throw new HttpError(401, "Invalid pairing PIN");
  }
  failedPinAttempts = 0;
}

function resolvePublicFile(safePath) {
  const bases = [PUBLIC_DIR, STATE_PUBLIC_DIR];
  for (const base of bases) {
    if (!fs.existsSync(base)) continue;
    const realBase = fs.realpathSync(base);
    const candidate = path.resolve(realBase, "." + safePath);
    if (!candidate.startsWith(realBase + path.sep)) continue;
    let lstat;
    try {
      lstat = fs.lstatSync(candidate);
    } catch {
      continue;
    }
    if (!lstat.isFile() || lstat.isSymbolicLink()) continue;
    const realCandidate = fs.realpathSync(candidate);
    if (!realCandidate.startsWith(realBase + path.sep)) continue;
    return realCandidate;
  }
  return null;
}

function sendJson(res, status, data, extraHeaders = {}) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(JSON.stringify(data));
}

function createPairingServer() {
  return http.createServer(async (req, res) => {
    try {
      let url;
      try {
        url = new URL(req.url || "/", "http://127.0.0.1");
      } catch {
        throw new HttpError(400, "Malformed request URL");
      }

      if (req.method === "GET" && url.pathname === "/api/vapid-public-key") {
        sendJson(res, 200, { publicKey: vapid.publicKey });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/subscribe") {
        requireAuthAndSameOrigin(req);
        const raw = await readBody(req);
        let sub;
        try {
          sub = JSON.parse(raw);
        } catch {
          throw new HttpError(400, "Invalid JSON body");
        }
        let count;
        try {
          count = addSubscription(sub);
        } catch (err) {
          throw new HttpError(400, err?.message || "Invalid subscription");
        }
        console.log(`Paired device (total subscriptions: ${count})`);
        sendJson(res, 200, { ok: true, count });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/test") {
        requireAuthAndSameOrigin(req);
        await readBody(req);
        const result = await sendPush({
          title: "Rex: test",
          body: "Direct Web Push is working.",
          urgency: "high",
        });
        if (result.sent === 0) {
          throw new HttpError(400, "No paired devices yet");
        }
        sendJson(res, 200, result);
        return;
      }

      if (req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405, { Allow: "GET, HEAD" });
        res.end("Method not allowed");
        return;
      }

      const reqPath = url.pathname === "/" ? "/index.html" : url.pathname;
      const safePath = path.posix.normalize(reqPath);
      const filePath = resolvePublicFile(safePath);
      if (!filePath) {
        res.writeHead(404);
        res.end("Not found");
        return;
      }

      const body = await fs.promises.readFile(filePath);
      const ext = path.extname(filePath);
      const contentType =
        safePath === "/manifest.json"
          ? "application/manifest+json; charset=utf-8"
          : MIME[ext] || "application/octet-stream";
      const headers = {
        "Content-Type": contentType,
        "Cache-Control": ext === ".png" || ext === ".svg" ? "public, max-age=86400" : "no-store",
      };
      if (safePath === "/sw.js") {
        headers["Service-Worker-Allowed"] = "/";
      }
      res.writeHead(200, headers);
      res.end(req.method === "HEAD" ? undefined : body);
    } catch (err) {
      if (err instanceof HttpError) {
        const extra = err.status === 413 ? { Connection: "close" } : {};
        sendJson(res, err.status, { error: err.message }, extra);
        return;
      }
      console.error("Pairing server error:", err?.body || err?.message || err);
      sendJson(res, 500, { error: "Internal server error" });
    }
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const server = createPairingServer();
  server.listen(PORT, "127.0.0.1", () => {
    console.log(`Rex Web Push pairing server listening on http://127.0.0.1:${PORT}`);
    console.log(`Pairing PIN: ${PAIR_PIN}`);
  });
}
