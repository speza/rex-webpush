import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const REPO_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function makeTempDir(prefix = "rex-webpush-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeKeys() {
  const ecdh = crypto.createECDH("prime256v1");
  ecdh.generateKeys();
  return {
    p256dh: ecdh.getPublicKey().toString("base64url"),
    auth: crypto.randomBytes(16).toString("base64url"),
  };
}

function modeOctal(filePath) {
  return (fs.statSync(filePath).mode & 0o777).toString(8);
}

function httpReq({ port, method = "GET", reqPath = "/", headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, method, path: reqPath, agent: false, headers },
      (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        });
      });
    });
    req.on("error", reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

test("lib: validation, permissions, config.env precedence, and corrupt file preservation", async () => {
  const stateDir = makeTempDir();
  fs.chmodSync(stateDir, 0o755);

  const runLib = (code, extraEnv = {}) =>
    execFileSync(process.execPath, ["--input-type=module", "-e", code], {
      cwd: REPO_DIR,
      env: {
        ...process.env,
        REX_WEBPUSH_STATE_DIR: stateDir,
        REX_WEBPUSH_SUBJECT: "",
        ...extraEnv,
      },
      encoding: "utf8",
    });

  // sendPush with 0 subscriptions returns early without creating vapid.json
  const early = JSON.parse(
    runLib(`
      import { sendPush, VAPID_PATH } from "./src/lib.mjs";
      import fs from "node:fs";
      const res = await sendPush({ title: "t", body: "b" });
      console.log(JSON.stringify({ res, vapidExists: fs.existsSync(VAPID_PATH) }));
    `)
  );
  assert.equal(early.res.sent, 0);
  assert.equal(early.vapidExists, false);

  // Rejects SSRF hosts, non-https, and missing keys; accepts valid Apple endpoint and tightens modes
  const keys = makeFakeKeys();
  const validation = JSON.parse(
    runLib(`
      import { addSubscription, loadOrCreateVapid, resolveVapidSubject, MAX_SUBSCRIPTIONS } from "./src/lib.mjs";
      const errs = [];
      for (const bad of [
        { endpoint: "http://web.push.apple.com/x", keys: ${JSON.stringify(keys)} },
        { endpoint: "https://127.0.0.1:9999/ssrf", keys: ${JSON.stringify(keys)} },
        { endpoint: "https://attacker.example/hook", keys: ${JSON.stringify(keys)} },
        { endpoint: "https://web.push.apple.com/no-keys" },
      ]) {
        try { addSubscription(bad); errs.push("UNEXPECTED_OK"); }
        catch (e) { errs.push(e.message); }
      }
      const vapid = loadOrCreateVapid();
      const count = addSubscription({ endpoint: "https://web.push.apple.com/dev1", keys: ${JSON.stringify(keys)} });
      const countDup = addSubscription({ endpoint: "https://web.push.apple.com/dev1", keys: ${JSON.stringify(keys)} });
      let capErr = "";
      for (let i = 2; i <= MAX_SUBSCRIPTIONS + 1; i++) {
        try {
          addSubscription({ endpoint: "https://web.push.apple.com/dev" + i, keys: ${JSON.stringify(keys)} });
        } catch (e) {
          capErr = e.message;
        }
      }
      console.log(JSON.stringify({ errs, count, countDup, capErr, hasPub: Boolean(vapid.publicKey) }));
    `)
  );
  assert.match(validation.errs[0], /must use https/i);
  assert.match(validation.errs[1], /host is not allowed/i);
  assert.match(validation.errs[2], /host is not allowed/i);
  assert.match(validation.errs[3], /keys\.p256dh and keys\.auth/i);
  assert.equal(validation.count, 1);
  assert.equal(validation.countDup, 1);
  assert.match(validation.capErr, /Maximum of 10 paired devices/i);
  assert.equal(modeOctal(stateDir), "700");
  assert.equal(modeOctal(path.join(stateDir, "vapid.json")), "600");
  assert.equal(modeOctal(path.join(stateDir, "subscriptions.json")), "600");

  // config.env REX_WEBPUSH_SUBJECT overrides vapid.subject
  fs.writeFileSync(path.join(stateDir, "config.env"), "REX_WEBPUSH_SUBJECT=mailto:override@example.com\n");
  const resolved = runLib(`
    import { loadOrCreateVapid, resolveVapidSubject } from "./src/lib.mjs";
    console.log(resolveVapidSubject(loadOrCreateVapid()));
  `).trim();
  assert.equal(resolved, "mailto:override@example.com");

  // Missing subject in legacy vapid.json does not cache the fallback .invalid subject
  fs.unlinkSync(path.join(stateDir, "config.env"));
  const legacyVapid = JSON.parse(fs.readFileSync(path.join(stateDir, "vapid.json"), "utf8"));
  delete legacyVapid.subject;
  fs.writeFileSync(path.join(stateDir, "vapid.json"), JSON.stringify(legacyVapid), { mode: 0o600 });
  runLib(
    `
      import { loadOrCreateVapid, resolveVapidSubject } from "./src/lib.mjs";
      resolveVapidSubject(loadOrCreateVapid());
    `,
    { PATH: "/nonexistent" }
  );
  const afterFallback = JSON.parse(fs.readFileSync(path.join(stateDir, "vapid.json"), "utf8"));
  assert.notEqual(afterFallback.subject, "mailto:rex-webpush@localhost.invalid");
  if (afterFallback.subject !== undefined) {
    assert.match(afterFallback.subject, /^https:\/\//);
  }

  // Corrupt subscriptions.json throws instead of silently wiping paired devices
  fs.writeFileSync(path.join(stateDir, "subscriptions.json"), "{broken json");
  const corruptOut = runLib(`
    import { addSubscription } from "./src/lib.mjs";
    try {
      addSubscription({ endpoint: "https://web.push.apple.com/dev2", keys: ${JSON.stringify(keys)} });
      console.log("OVERWROTE");
    } catch (e) {
      console.log("THREW");
    }
  `).trim();
  assert.equal(corruptOut, "THREW");
  assert.equal(fs.readFileSync(path.join(stateDir, "subscriptions.json"), "utf8"), "{broken json");

  fs.rmSync(stateDir, { recursive: true, force: true });
});

test("lib + send.mjs: real RFC 8291 push continues past 503 and prunes 410", async () => {
  const stateDir = makeTempDir();
  const certDir = makeTempDir();

  // Generate ephemeral self-signed TLS cert for local HTTPS Web Push test server
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes",
    "-keyout", path.join(certDir, "key.pem"),
    "-out", path.join(certDir, "cert.pem"),
    "-days", "1", "-subj", "/CN=127.0.0.1",
  ], { stdio: "ignore" });

  const hits = [];
  const pushServer = https.createServer(
    {
      key: fs.readFileSync(path.join(certDir, "key.pem")),
      cert: fs.readFileSync(path.join(certDir, "cert.pem")),
    },
    (req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        hits.push({
          url: req.url,
          urgency: req.headers.urgency,
          hasAuth: Boolean(req.headers.authorization),
          bodyBytes: Buffer.concat(chunks).length,
        });
        if (req.url === "/dead-410") {
          res.writeHead(410);
          res.end("Gone");
        } else if (req.url === "/fail-503") {
          res.writeHead(503);
          res.end("Unavailable");
        } else {
          res.writeHead(201);
          res.end();
        }
      });
    }
  );

  await new Promise((resolve) => pushServer.listen(0, "127.0.0.1", resolve));
  const { port } = pushServer.address();

  try {
    const subs = [
      { endpoint: `https://127.0.0.1:${port}/dead-410`, keys: makeFakeKeys() },
      { endpoint: `https://127.0.0.1:${port}/fail-503`, keys: makeFakeKeys() },
      { endpoint: `https://127.0.0.1:${port}/healthy`, keys: makeFakeKeys() },
    ];
    fs.writeFileSync(path.join(stateDir, "subscriptions.json"), JSON.stringify(subs), { mode: 0o600 });

    await execFileAsync(
      process.execPath,
      [path.join(REPO_DIR, "src/send.mjs"), "Rex: test", "Waiting for input", "high", "blk1"],
      {
        cwd: REPO_DIR,
        env: {
          ...process.env,
          REX_WEBPUSH_STATE_DIR: stateDir,
          REX_WEBPUSH_SUBJECT: "mailto:test@example.com",
          REX_WEBPUSH_ALLOWED_HOSTS: "127.0.0.1",
          NODE_TLS_REJECT_UNAUTHORIZED: "0",
        },
      }
    );

    // All three endpoints were attempted, encrypted body was sent, and only dead-410 was pruned
    assert.deepEqual(hits.map((h) => h.url), ["/dead-410", "/fail-503", "/healthy"]);
    assert.equal(hits[2].urgency, "high");
    assert.equal(hits[2].hasAuth, true);
    assert.ok(hits[2].bodyBytes > 0);

    const remaining = JSON.parse(fs.readFileSync(path.join(stateDir, "subscriptions.json"), "utf8"));
    assert.deepEqual(remaining.map((s) => new URL(s.endpoint).pathname), ["/fail-503", "/healthy"]);
  } finally {
    pushServer.close();
    pushServer.closeAllConnections();
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(certDir, { recursive: true, force: true });
  }
});

test("server: PIN auth, CSRF, 400/413/405, symlink blocking, and PUBLIC_DIR precedence", async () => {
  const stateDir = makeTempDir();
  fs.mkdirSync(path.join(stateDir, "public"), { recursive: true });
  fs.writeFileSync(path.join(stateDir, "public/index.html"), "STALE_STATE_COPY");

  const port = 18798 + Math.floor(Math.random() * 1000);
  const srv = spawn(process.execPath, [path.join(REPO_DIR, "src/server.mjs")], {
    cwd: REPO_DIR,
    env: {
      ...process.env,
      PORT: String(port),
      REX_WEBPUSH_STATE_DIR: stateDir,
      REX_WEBPUSH_SUBJECT: "mailto:test@example.com",
      REX_PAIR_PIN: "ABC123",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  await new Promise((resolve, reject) => {
    let out = "";
    srv.stdout.on("data", (c) => {
      out += c.toString("utf8");
      if (out.includes("Pairing PIN: ABC123")) resolve();
    });
    srv.on("exit", (code) => reject(new Error(`server exited early with ${code}`)));
  });

  try {
    // Symlink inside STATE_PUBLIC_DIR pointing to vapid.json must return 404
    fs.symlinkSync(path.join(stateDir, "vapid.json"), path.join(stateDir, "public/leak.json"));
    const leakRes = await httpReq({ port, reqPath: "/leak.json" });
    assert.equal(leakRes.status, 404);

    // PUBLIC_DIR takes precedence over STATE_PUBLIC_DIR
    const idxRes = await httpReq({ port, reqPath: "/" });
    assert.equal(idxRes.status, 200);
    assert.equal(idxRes.body.includes("STALE_STATE_COPY"), false);

    // sw.js has Service-Worker-Allowed header
    const swRes = await httpReq({ port, reqPath: "/sw.js" });
    assert.equal(swRes.status, 200);
    assert.equal(swRes.headers["service-worker-allowed"], "/");

    // Non-GET/HEAD on static files returns 405
    const delRes = await httpReq({ port, method: "DELETE", reqPath: "/manifest.json" });
    assert.equal(delRes.status, 405);

    // Missing/wrong PIN -> 401
    const unauth = await httpReq({
      port,
      method: "POST",
      reqPath: "/api/subscribe",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(unauth.status, 401);

    // Cross-site request -> 403
    const csrf = await httpReq({
      port,
      method: "POST",
      reqPath: "/api/subscribe",
      headers: {
        "Content-Type": "application/json",
        "Sec-Fetch-Site": "cross-site",
        "X-Pair-Pin": "ABC123",
      },
      body: "{}",
    });
    assert.equal(csrf.status, 403);

    // Simple text/plain POST -> 415
    const wrongCt = await httpReq({
      port,
      method: "POST",
      reqPath: "/api/subscribe",
      headers: { "Content-Type": "text/plain", "X-Pair-Pin": "ABC123" },
      body: "{}",
    });
    assert.equal(wrongCt.status, 415);

    // Bad JSON -> 400 (not 500)
    const badJson = await httpReq({
      port,
      method: "POST",
      reqPath: "/api/subscribe",
      headers: { "Content-Type": "application/json", "X-Pair-Pin": "ABC123" },
      body: "{bad",
    });
    assert.equal(badJson.status, 400);

    // Oversized body -> 413 cleanly
    const tooBig = await httpReq({
      port,
      method: "POST",
      reqPath: "/api/subscribe",
      headers: { "Content-Type": "application/json", "X-Pair-Pin": "ABC123" },
      body: "x".repeat(70000),
    });
    assert.equal(tooBig.status, 413);

    // /api/test with 0 paired devices -> 400
    const emptyTest = await httpReq({
      port,
      method: "POST",
      reqPath: "/api/test",
      headers: { "Content-Type": "application/json", "X-Pair-Pin": "ABC123" },
      body: "{}",
    });
    assert.equal(emptyTest.status, 400);

    // Valid subscription with PIN -> 200
    const goodSub = await httpReq({
      port,
      method: "POST",
      reqPath: "/api/subscribe",
      headers: { "Content-Type": "application/json", "X-Pair-Pin": "ABC123" },
      body: JSON.stringify({
        endpoint: "https://web.push.apple.com/paired-device",
        keys: makeFakeKeys(),
      }),
    });
    assert.equal(goodSub.status, 200);
    assert.deepEqual(JSON.parse(goodSub.body), { ok: true, count: 1 });

    // PIN lockout after 10 invalid attempts -> 429
    for (let i = 0; i < 10; i++) {
      const r = await httpReq({
        port,
        method: "POST",
        reqPath: "/api/subscribe",
        headers: { "Content-Type": "application/json", "X-Pair-Pin": "WRONG1" },
        body: "{}",
      });
      assert.equal(r.status, 401);
    }
    const locked = await httpReq({
      port,
      method: "POST",
      reqPath: "/api/subscribe",
      headers: { "Content-Type": "application/json", "X-Pair-Pin": "ABC123" },
      body: "{}",
    });
    assert.equal(locked.status, 429);
  } finally {
    srv.kill("SIGKILL");
    await new Promise((r) => srv.once("exit", r));
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("install.sh: XML escaping, 0700/0600 permissions, and preserves existing keys on re-run", () => {
  const fakeHome = makeTempDir("rex-home-&-test-");
  const stubBin = path.join(fakeHome, "bin");
  fs.mkdirSync(stubBin, { recursive: true });

  // Stub rex and launchctl so install.sh never touches the real system
  for (const name of ["rex", "launchctl"]) {
    const p = path.join(stubBin, name);
    fs.writeFileSync(p, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  }

  // Pre-seed existing vapid.json, subscriptions.json, config.env with loose modes
  const webpushDir = path.join(fakeHome, ".config/rex/webpush");
  fs.mkdirSync(webpushDir, { recursive: true, mode: 0o755 });
  fs.writeFileSync(path.join(webpushDir, "vapid.json"), '{"keep":"vapid"}\n', { mode: 0o644 });
  fs.writeFileSync(path.join(webpushDir, "subscriptions.json"), '[{"keep":"sub"}]\n', { mode: 0o644 });
  fs.writeFileSync(path.join(webpushDir, "config.env"), "REX_IDLE_SECONDS=120\n", { mode: 0o644 });

  // Stub npm so the test stays completely offline
  const npmStub = path.join(stubBin, "npm");
  fs.writeFileSync(npmStub, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

  try {
    execFileSync("bash", [path.join(REPO_DIR, "scripts/install.sh")], {
      env: {
        HOME: fakeHome,
        PATH: `${stubBin}:${path.dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`,
      },
      stdio: "pipe",
    });

    // Preserved user state and tightened permissions
    assert.equal(fs.readFileSync(path.join(webpushDir, "vapid.json"), "utf8"), '{"keep":"vapid"}\n');
    assert.equal(fs.readFileSync(path.join(webpushDir, "subscriptions.json"), "utf8"), '[{"keep":"sub"}]\n');
    assert.equal(fs.readFileSync(path.join(webpushDir, "config.env"), "utf8"), "REX_IDLE_SECONDS=120\n");
    assert.equal(modeOctal(webpushDir), "700");
    assert.equal(modeOctal(path.join(webpushDir, "vapid.json")), "600");
    assert.equal(modeOctal(path.join(webpushDir, "subscriptions.json")), "600");

    // Generated plist is valid XML even with `&` in HOME
    const plistPath = path.join(fakeHome, "Library/LaunchAgents/com.local.rex-mobile-notify.plist");
    execFileSync("plutil", ["-lint", plistPath], { stdio: "pipe" });

    // Real npm ci --dry-run succeeds inside INSTALL_DIR with the copied package.json and package-lock.json
    execFileSync("npm", ["ci", "--omit=dev", "--no-audit", "--no-fund", "--dry-run"], {
      cwd: webpushDir,
      stdio: "pipe",
    });
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});
