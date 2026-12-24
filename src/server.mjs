import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { CODE_DIR, STATE_DIR, loadOrCreateVapid, addSubscription, sendPush } from "./lib.mjs";

const PORT = Number(process.env.PORT || 8798);
const PUBLIC_DIR = path.join(CODE_DIR, "public");
const STATE_PUBLIC_DIR = path.join(STATE_DIR, "public");
const vapid = loadOrCreateVapid();

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/manifest+json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 65536) {
        req.destroy();
        reject(new Error("Payload too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function resolvePublicFile(safePath) {
  const candidates = [
    path.join(STATE_PUBLIC_DIR, safePath),
    path.join(PUBLIC_DIR, safePath),
  ];
  for (const candidate of candidates) {
    const base = candidate.startsWith(STATE_PUBLIC_DIR) ? STATE_PUBLIC_DIR : PUBLIC_DIR;
    if (candidate.startsWith(base) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", "http://127.0.0.1");

    if (req.method === "GET" && url.pathname === "/api/vapid-public-key") {
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ publicKey: vapid.publicKey }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/subscribe") {
      const raw = await readBody(req);
      const sub = JSON.parse(raw);
      const count = addSubscription(sub);
      console.log(`Paired device (total subscriptions: ${count})`);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, count }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/test") {
      const result = await sendPush({
        title: "Rex: test",
        body: "Direct Web Push is working.",
        urgency: "high",
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(result));
      return;
    }

    const reqPath = url.pathname === "/" ? "/index.html" : url.pathname;
    const safePath = path.normalize(reqPath).replace(/^(\.\.[/\\])+/, "");
    const filePath = resolvePublicFile(safePath);
    if (!filePath) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }

    const ext = path.extname(filePath);
    const headers = {
      "Content-Type": MIME[ext] || "application/octet-stream",
      "Cache-Control": ext === ".png" || ext === ".svg" ? "public, max-age=86400" : "no-store",
    };
    if (safePath === "/sw.js") {
      headers["Service-Worker-Allowed"] = "/";
    }
    res.writeHead(200, headers);
    fs.createReadStream(filePath).pipe(res);
  } catch (err) {
    res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: err?.message || String(err) }));
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`Rex Web Push pairing server listening on http://127.0.0.1:${PORT}`);
});
