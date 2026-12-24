import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import webpush from "web-push";

export const CODE_DIR = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
export const STATE_DIR =
  process.env.REX_WEBPUSH_STATE_DIR || path.join(os.homedir(), ".config", "rex", "webpush");
export const VAPID_PATH = path.join(STATE_DIR, "vapid.json");
export const SUBS_PATH = path.join(STATE_DIR, "subscriptions.json");

function ensureStateDir() {
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
}

function detectVapidSubject() {
  if (process.env.REX_WEBPUSH_SUBJECT) {
    return process.env.REX_WEBPUSH_SUBJECT.trim();
  }
  try {
    const out = execFileSync("tailscale", ["status", "--json"], {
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
    // Fall back when Tailscale CLI is unavailable
  }
  return "mailto:rex-webpush@localhost.invalid";
}

export function loadOrCreateVapid() {
  ensureStateDir();
  if (fs.existsSync(VAPID_PATH)) {
    return JSON.parse(fs.readFileSync(VAPID_PATH, "utf8"));
  }
  const keys = {
    ...webpush.generateVAPIDKeys(),
    subject: detectVapidSubject(),
  };
  fs.writeFileSync(VAPID_PATH, JSON.stringify(keys, null, 2) + "\n", { mode: 0o600 });
  return keys;
}

export function loadSubscriptions() {
  if (!fs.existsSync(SUBS_PATH)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(SUBS_PATH, "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveSubscriptions(subs) {
  ensureStateDir();
  fs.writeFileSync(SUBS_PATH, JSON.stringify(subs, null, 2) + "\n", { mode: 0o600 });
}

export function addSubscription(sub) {
  if (!sub || typeof sub.endpoint !== "string" || !sub.endpoint.startsWith("https://")) {
    throw new Error("Invalid push subscription");
  }
  const subs = loadSubscriptions().filter((s) => s.endpoint !== sub.endpoint);
  subs.push(sub);
  saveSubscriptions(subs);
  return subs.length;
}

export async function sendPush({ title, body, urgency = "normal", tag }) {
  const vapid = loadOrCreateVapid();
  const subject = vapid.subject || detectVapidSubject();
  webpush.setVapidDetails(subject, vapid.publicKey, vapid.privateKey);

  const subs = loadSubscriptions();
  if (subs.length === 0) {
    return { sent: 0, remaining: 0 };
  }

  const payload = JSON.stringify({ title, body, tag });
  const options = { TTL: 300, urgency };

  let sent = 0;
  const kept = [];
  for (const sub of subs) {
    try {
      await webpush.sendNotification(sub, payload, options);
      sent += 1;
      kept.push(sub);
    } catch (err) {
      if (err && (err.statusCode === 404 || err.statusCode === 410)) {
        continue;
      }
      kept.push(sub);
      throw err;
    }
  }

  if (kept.length !== subs.length) {
    saveSubscriptions(kept);
  }
  return { sent, remaining: kept.length };
}
