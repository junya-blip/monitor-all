const { createHmac, timingSafeEqual } = require("node:crypto");
const express = require("express");
const axios = require("axios");
const { LINE_USER_ID_FORMAT } = require("./notifier");

const SIGNATURE_FORMAT = /^[A-Za-z0-9+/]{43}=$/;
const rawJson = express.raw({ type: "application/json", inflate: false, limit: "64kb" });

function installLineWebhook(app) {
  app.post("/line/webhook", (req, res, next) => {
    const secret = process.env.LINE_CHANNEL_SECRET;
    if (!secret) return res.sendStatus(503);
    const signature = req.get("x-line-signature") ?? "";
    if (!SIGNATURE_FORMAT.test(signature)) return res.sendStatus(401);
    if (!req.is("application/json")) return res.sendStatus(415);

    rawJson(req, res, error => {
      if (res.destroyed) return;
      if (error) return res.sendStatus([413, 415].includes(error.status) ? error.status : 400);
      if (!Buffer.isBuffer(req.body)) return res.sendStatus(400);

      const expected = createHmac("sha256", secret).update(req.body).digest("base64");
      if (!timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return res.sendStatus(401);
      next();
    });
  }, async (req, res) => {
    let payload;
    try {
      payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(req.body));
    } catch {
      return res.sendStatus(400);
    }
    if (!Array.isArray(payload?.events) || payload.events.some(event => !event || typeof event !== "object" || Array.isArray(event))) {
      return res.sendStatus(400);
    }

    const requests = payload.events.filter(event =>
      event.type === "message" && event.mode !== "standby" &&
      event.source?.type === "user" && !event.source.groupId && !event.source.roomId &&
      typeof event.source.userId === "string" && LINE_USER_ID_FORMAT.test(event.source.userId) &&
      event.message?.type === "text" && event.message.text === "ID確認" &&
      typeof event.replyToken === "string" && event.replyToken.length > 0
    );
    const token = process.env.LINE_TOKEN;
    if (requests.length && !token) return res.sendStatus(503);

    await Promise.all(requests.map(async event => {
      const text = `あなたのLINEユーザーIDです。\n\n${event.source.userId}\n\nBG通知の登録を希望する場合は、このIDを通知管理者へ個別に伝えてください。`;
      try {
        await axios.post("https://api.line.me/v2/bot/message/reply", {
          replyToken: event.replyToken,
          messages: [{ type: "text", text }]
        }, {
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          timeout: 5000,
          maxRedirects: 0
        });
      } catch (error) {
        const status = error.response?.status;
        console.error(`LINE ID reply failed (${Number.isInteger(status) ? `HTTP ${status}` : "request error"})`);
      }
    }));
    return res.status(200).end();
  });
}

module.exports = { installLineWebhook };
