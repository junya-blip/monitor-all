const axios = require("axios");

const LINE_API_URL =
  "https://api.line.me/v2/bot/message/push";

const REQUEST_TIMEOUT = 20000;
const LINE_USER_ID_FORMAT = /^U[0-9a-f]{32}$/;

/* ===============================
   Discord通知
=============================== */
async function sendDiscord(message, { signal } = {}) {
  const webhookUrl =
    process.env.DISCORD_WEBHOOK_URL;

  if (!webhookUrl) {
    throw new Error(
      "環境変数 DISCORD_WEBHOOK_URL が設定されていません"
    );
  }

  if (!message || !String(message).trim()) {
    throw new Error(
      "Discord通知メッセージが空です"
    );
  }

  try {
    await axios.post(
      webhookUrl,
      {
        content: String(message)
      },
      {
        timeout: REQUEST_TIMEOUT,
        signal
      }
    );

    console.log("Discord通知成功");
  } catch (err) {
    console.error(
      "Discord通知エラー:",
      err.response?.status || "",
      err.response?.data ||
        err.message ||
        err
    );

    /*
     * 呼び出し側で保存処理を止められるように、
     * エラーを握りつぶさず再度投げる。
     */
    throw err;
  }
}

/* ===============================
   LINE通知
=============================== */
async function sendLine(message, { signal, recipient, retryKey } = {}) {
  const token = process.env.LINE_TOKEN;
  const userId = recipient ?? process.env.LINE_USER_ID;

  if (!token) {
    throw new Error(
      "環境変数 LINE_TOKEN が設定されていません"
    );
  }

  if (!userId) {
    throw new Error(
      "環境変数 LINE_USER_ID が設定されていません"
    );
  }

  if (!message || !String(message).trim()) {
    throw new Error(
      "LINE通知メッセージが空です"
    );
  }

  try {
    await axios.post(
      LINE_API_URL,
      {
        to: userId,
        messages: [
          {
            type: "text",
            text: String(message)
          }
        ]
      },
      {
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          ...(retryKey ? { "X-Line-Retry-Key": retryKey } : {})
        },
        timeout: REQUEST_TIMEOUT,
        signal
      }
    );

    console.log("LINE通知成功");
  } catch (err) {
    const status = err.response?.status;
    if (retryKey && status === 409 && err.response.headers?.["x-line-accepted-request-id"]) {
      console.log("LINE通知受理済み");
      return;
    }
    const error = new Error(`LINE通知エラー: ${Number.isInteger(status) ? `HTTP ${status}` : "通信失敗"}`);
    error.retryable = !Number.isInteger(status) || status === 429 || status >= 500;
    console.error(error.message);
    throw error;
  }
}

/* ===============================
   通知先を環境変数で切り替える
=============================== */
function notificationMode() {
  return String(
    process.env.NOTIFY_MODE || "line"
  )
    .toLowerCase()
    .trim();
}

async function notify(message, options) {
  const mode = notificationMode();
  if (mode === "line") {
    await sendLine(message, options);
    return;
  }

  if (mode === "discord") {
    await sendDiscord(message, options);
    return;
  }

  throw new Error(
    `NOTIFY_MODEの値が不正です: ${mode} ` +
    "（line または discord を指定してください）"
  );
}

module.exports = {
  LINE_USER_ID_FORMAT,
  notificationMode,
  sendLine,
  sendDiscord,
  notify
};
