import { sendPush } from "./lib.mjs";

const [, , title = "Rex", body = "Notification", urgency = "normal", tag = ""] = process.argv;

try {
  const result = await sendPush({
    title,
    body,
    urgency: urgency === "high" ? "high" : "normal",
    tag: tag || undefined,
  });
  if (result.sent === 0) {
    process.stderr.write("rex-webpush: no paired devices in subscriptions.json\n");
    process.exit(2);
  }
} catch (err) {
  process.stderr.write("rex-webpush: " + (err?.body || err?.message || String(err)) + "\n");
  process.exit(1);
}
