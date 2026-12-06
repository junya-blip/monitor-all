const { createHash, randomUUID } = require("node:crypto");
const { LINE_USER_ID_FORMAT, notificationMode, sendLine } = require("./notifier");

const RETRY_WINDOW_MS = 23 * 60 * 60 * 1000;
const SEND_CONCURRENCY = 4;
const HASH_FORMAT = /^[0-9a-f]{64}$/;
const UUID_FORMAT = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function digest(value) {
  return createHash("sha256").update(value).digest("hex");
}

function getBgLineRecipients() {
  if (notificationMode() !== "line") return null;
  const primary = process.env.LINE_USER_ID;
  const extras = (process.env.BG_EXTRA_LINE_USER_IDS || "").split(",").map(id => id.trim()).filter(Boolean);
  if (!primary) return null; // Preserve the existing missing-primary behavior in notify().
  if (extras.some(id => !LINE_USER_ID_FORMAT.test(id))) {
    console.error("BG追加LINE宛先に無効な形式が含まれています。無効な宛先は除外します");
  }
  return [...new Set([primary, ...extras.filter(id => LINE_USER_ID_FORMAT.test(id))])];
}

function validDeliveries(value) {
  return value && typeof value === "object" && !Array.isArray(value) &&
    Object.entries(value).every(([hit, batch]) => HASH_FORMAT.test(hit) &&
      batch && Number.isSafeInteger(batch.createdAt) && batch.createdAt > 0 &&
      batch.recipients && typeof batch.recipients === "object" && !Array.isArray(batch.recipients) &&
      Object.entries(batch.recipients).every(([recipient, entry]) => HASH_FORMAT.test(recipient) &&
        entry && UUID_FORMAT.test(entry.retryKey) && ["pending", "accepted", "failed"].includes(entry.status)));
}

async function sendBgLine(message, recipients, batch, checkpoint, signal) {
  const pending = [];
  let changed = false;
  const expired = Date.now() - batch.createdAt >= RETRY_WINDOW_MS;
  const entries = recipients.map(recipient => {
    const key = digest(recipient);
    if (!batch.recipients[key]) {
      batch.recipients[key] = { retryKey: randomUUID(), status: "pending" };
      changed = true;
    }
    const entry = batch.recipients[key];
    if (entry.status === "pending") {
      if (expired) {
        entry.status = "failed";
        changed = true;
      } else {
        pending.push({ recipient, entry });
      }
    }
    return entry;
  });

  if (changed) await checkpoint(); // Persist retry keys before any request using them.
  for (let offset = 0; offset < pending.length; offset += SEND_CONCURRENCY) {
    signal.throwIfAborted();
    await Promise.all(pending.slice(offset, offset + SEND_CONCURRENCY).map(async ({ recipient, entry }) => {
      try {
        await sendLine(message, { signal, recipient, retryKey: entry.retryKey });
        entry.status = "accepted";
      } catch (error) {
        if (error.retryable === false) entry.status = "failed";
      }
    }));
    await checkpoint();
  }

  const accepted = entries.filter(entry => entry.status === "accepted").length;
  const failed = entries.filter(entry => entry.status === "failed").length;
  const remaining = entries.length - accepted - failed;
  if (failed || remaining) console.error(`BG LINE送信結果: 受理=${accepted} 再送待ち=${remaining} 終了失敗=${failed}`);
  if (remaining) return { pending: true };
  return { accepted: accepted > 0 };
}

module.exports = { digest, getBgLineRecipients, sendBgLine, validDeliveries };
