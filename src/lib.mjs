import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import webpush from "web-push";

export const CODE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const STATE_DIR =
  process.env.REX_WEBPUSH_STATE_DIR || path.join(os.homedir(), ".config", "rex", "webpush");
export const VAPID_PATH = path.join(STATE_DIR, "vapid.json");
export const SUBS_PATH = path.join(STATE_DIR, "subscriptions.json");
export const CONFIG_ENV_PATH = path.join(STATE_DIR, "config.env");
export const MAX_SUBSCRIPTIONS = 10;

const PUSH_TTL_SECONDS = 300;
const PUSH_TIMEOUT_MS = 5000;
const FALLBACK_SUBJECT = "mailto:rex-webpush@localhost.invalid";

const ALLOWED_PUSH_HOST_SUFFIXES = [
  ".push.apple.com",
  ".notify.windows.com",
];
const ALLOWED_PUSH_HOSTS = new Set([
  "web.push.apple.com",
  "fcm.googleapis.com",
  "updates.push.services.mozilla.com",
]);

export function loadConfigEnv() {
  if (!fs.existsSync(CONFIG_ENV_PATH)) return {};
  const result = {};
  const raw = fs.readFileSync(CONFIG_ENV_PATH, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      value.length >= 2 &&
      ((value.startsWith("\"") && value.endsWith("\"")) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

function getConfigValue(key) {
  const fromEnv = (process.env[key] || "").trim();
  if (fromEnv) return fromEnv;
  const fromFile = (loadConfigEnv()[key] || "").trim();
  return fromFile || "";
}

function ensureStateDir() {
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  fs.chmodSync(STATE_DIR, 0o700);
}

function writeJsonAtomic(filePath, data) {
  ensureStateDir();
  const tmpPath = path.join(
    STATE_DIR,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`
  );
  const content = JSON.stringify(data, null, 2) + "\n";
  try {
    fs.writeFileSync(tmpPath, content, { mode: 0o600 });
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, filePath);
    fs.chmodSync(filePath, 0o600);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup errors
    }
    throw err;
  }
}

export function detectVapidSubject() {
  const configured = getConfigValue("REX_WEBPUSH_SUBJECT");
  if (configured) {
    return configured;
  }
  const tailscaleBins = [
    "tailscale",
    "/usr/local/bin/tailscale",
    "/opt/homebrew/bin/tailscale",
    "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
  ];
  for (const bin of tailscaleBins) {
    try {
      const out = execFileSync(bin, ["status", "--json"], {
        encoding: "utf8",
        timeout: 2000,
        stdio: ["ignore", "pipe", "ignore"],
      });
      const parsed = JSON.parse(out);
      const dnsName = parsed?.Self?.DNSName?.replace(/\.$/, "");
      if (dnsName) {
        return `https://${dnsName}`;
      }
    } catch {
      // Try next candidate
    }
  }
  process.stderr.write(
    `rex-webpush: warning: could not detect Tailscale DNS name; using ${FALLBACK_SUBJECT}. Set REX_WEBPUSH_SUBJECT in ${CONFIG_ENV_PATH} if push fails.\n`
  );
  return FALLBACK_SUBJECT;
}

export function resolveVapidSubject(vapid) {
  const configured = getConfigValue("REX_WEBPUSH_SUBJECT");
  if (configured) {
    return configured;
  }
  if (vapid && typeof vapid.subject === "string" && vapid.subject.trim() !== "") {
    return vapid.subject.trim();
  }
  const detected = detectVapidSubject();
  if (vapid && detected !== FALLBACK_SUBJECT) {
    try {
      writeJsonAtomic(VAPID_PATH, { ...vapid, subject: detected });
    } catch {
      // Non-fatal; still use detected subject for this push
    }
  }
  return detected;
}

export function loadOrCreateVapid() {
  ensureStateDir();
  if (fs.existsSync(VAPID_PATH)) {
    fs.chmodSync(VAPID_PATH, 0o600);
    return JSON.parse(fs.readFileSync(VAPID_PATH, "utf8"));
  }
  const keys = {
    ...webpush.generateVAPIDKeys(),
    subject: detectVapidSubject(),
  };
  writeJsonAtomic(VAPID_PATH, keys);
  return keys;
}

export function loadSubscriptions() {
  let raw;
  try {
    raw = fs.readFileSync(SUBS_PATH, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return [];
    }
    throw err;
  }
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new Error(`Invalid subscriptions file at ${SUBS_PATH}: expected a JSON array`);
  }
  return parsed;
}

export function saveSubscriptions(subs) {
  writeJsonAtomic(SUBS_PATH, subs);
}

function isAllowedPushHost(hostname) {
  const host = hostname.toLowerCase();
  if (ALLOWED_PUSH_HOSTS.has(host)) {
    return true;
  }
  for (const suffix of ALLOWED_PUSH_HOST_SUFFIXES) {
    if (host.endsWith(suffix) && host.length > suffix.length) {
      return true;
    }
  }
  const extra = getConfigValue("REX_WEBPUSH_ALLOWED_HOSTS");
  if (extra) {
    for (const allowed of extra.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)) {
      if (host === allowed) return true;
    }
  }
  return false;
}

export function validateSubscription(sub) {
  if (!sub || typeof sub !== "object") {
    throw new Error("Invalid push subscription");
  }
  if (typeof sub.endpoint !== "string" || sub.endpoint.length > 2048) {
    throw new Error("Invalid push subscription endpoint");
  }
  let parsedUrl;
  try {
    parsedUrl = new URL(sub.endpoint);
  } catch {
    throw new Error("Invalid push subscription endpoint URL");
  }
  if (parsedUrl.protocol !== "https:") {
    throw new Error("Push subscription endpoint must use https");
  }
  if (!isAllowedPushHost(parsedUrl.hostname)) {
    throw new Error(`Push subscription host is not allowed: ${parsedUrl.hostname}`);
  }
  if (
    !sub.keys ||
    typeof sub.keys.p256dh !== "string" ||
    sub.keys.p256dh.trim() === "" ||
    typeof sub.keys.auth !== "string" ||
    sub.keys.auth.trim() === ""
  ) {
    throw new Error("Push subscription must include keys.p256dh and keys.auth");
  }
  return {
    endpoint: sub.endpoint,
    expirationTime: sub.expirationTime ?? null,
    keys: {
      p256dh: sub.keys.p256dh,
      auth: sub.keys.auth,
    },
  };
}

export function addSubscription(sub) {
  const clean = validateSubscription(sub);
  const subs = loadSubscriptions();
  const filtered = subs.filter((s) => s.endpoint !== clean.endpoint);
  if (filtered.length >= MAX_SUBSCRIPTIONS) {
    throw new Error(`Maximum of ${MAX_SUBSCRIPTIONS} paired devices reached`);
  }
  filtered.push(clean);
  saveSubscriptions(filtered);
  return filtered.length;
}

function pruneExpiredEndpoints(expiredEndpoints) {
  if (expiredEndpoints.size === 0) return null;
  const latest = loadSubscriptions();
  const kept = latest.filter((s) => !expiredEndpoints.has(s.endpoint));
  if (kept.length !== latest.length) {
    saveSubscriptions(kept);
  }
  return kept.length;
}

export async function sendPush({ title, body, urgency = "normal", tag }) {
  const subs = loadSubscriptions();
  if (subs.length === 0) {
    return { sent: 0, remaining: 0, errors: [] };
  }

  const vapid = loadOrCreateVapid();
  const subject = resolveVapidSubject(vapid);
  webpush.setVapidDetails(subject, vapid.publicKey, vapid.privateKey);

  const payload = JSON.stringify({ title, body, tag });
  const options = { TTL: PUSH_TTL_SECONDS, urgency, timeout: PUSH_TIMEOUT_MS };

  let sent = 0;
  const expired = new Set();
  const errors = [];

  for (const sub of subs) {
    try {
      await webpush.sendNotification(sub, payload, options);
      sent += 1;
    } catch (err) {
      if (err && (err.statusCode === 404 || err.statusCode === 410)) {
        expired.add(sub.endpoint);
        continue;
      }
      errors.push(err);
    }
  }

  const prunedRemaining = pruneExpiredEndpoints(expired);
  const remaining = prunedRemaining === null ? subs.length : prunedRemaining;

  if (sent === 0 && errors.length > 0) {
    throw errors[0];
  }
  for (const err of errors) {
    process.stderr.write(
      `rex-webpush: partial delivery error: ${err?.body || err?.message || String(err)}\n`
    );
  }

  return { sent, remaining, errors: errors.map((e) => e?.message || String(e)) };
}
