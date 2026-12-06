const assert = require("node:assert/strict");
const { once } = require("node:events");
const { createHmac } = require("node:crypto");
const { test } = require("node:test");
const axios = require("axios");
const express = require("express");
const { installLineWebhook } = require("../common/line-webhook");

const secret = "test-channel-secret";
const userId = `U${"a".repeat(32)}`;
const message = { type: "message", replyToken: "mock-reply-token", source: { type: "user", userId }, message: { type: "text", text: "ID確認" } };
const sign = body => createHmac("sha256", secret).update(body).digest("base64");

async function fixture(t, post) {
  t.mock.method(axios, "post", post);
  const previous = Object.fromEntries(["LINE_TOKEN", "LINE_CHANNEL_SECRET"].map(key => [key, process.env[key]]));
  process.env.LINE_TOKEN = "mock-token";
  process.env.LINE_CHANNEL_SECRET = secret;
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  const app = express();
  installLineWebhook(app);
  app.post("/other", express.json(), (req, res) => res.json(req.body));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  return (body, signature = sign(body), { type = "application/json", route = "/line/webhook" } = {}) => fetch(base + route, {
    method: "POST", body, headers: { "Content-Type": type, "x-line-signature": signature }
  });
}

test("valid raw signatures allow empty verification events and only exact private ID requests", async t => {
  const calls = [];
  const post = await fixture(t, async (...args) => { calls.push(args); return { status: 200 }; });
  assert.equal((await post('{ "events" : [] }\n')).status, 200);
  assert.equal((await post(JSON.stringify({ events: [
    { ...message, message: { ...message.message, text: "ID確認 " } },
    { ...message, message: { ...message.message, text: "こんにちは" } },
    { ...message, source: { ...message.source, type: "group" } },
    { ...message, source: { ...message.source, type: "room" } },
    { ...message, source: { type: "user" } },
    { ...message, mode: "standby" }
  ] }))).status, 200);
  assert.equal(calls.length, 0);
  assert.equal((await post(JSON.stringify({ events: [message] }, null, 2))).status, 200);
  assert.equal(calls.length, 1);
  const [url, payload, options] = calls[0];
  assert.equal(url, "https://api.line.me/v2/bot/message/reply");
  assert.equal(options.headers.Authorization, "Bearer mock-token");
  assert.deepEqual(payload, { replyToken: message.replyToken, messages: [{
    type: "text", text: `あなたのLINEユーザーIDです。\n\n${userId}\n\nBG通知の登録を希望する場合は、このIDを通知管理者へ個別に伝えてください。`
  }] });
  const other = await post('{"ok":true}', "", { route: "/other" });
  assert.deepEqual(await other.json(), { ok: true });
});

test("invalid signatures, changed bytes, invalid JSON and oversized bodies are rejected", async t => {
  const post = await fixture(t, async () => ({ status: 200 }));
  const body = JSON.stringify({ events: [message] });
  assert.equal((await post(body, "")).status, 401);
  assert.equal((await post(body, sign("wrong"))).status, 401);
  assert.equal((await post(body + "\n", sign(body))).status, 401);
  assert.equal((await post("{")).status, 400);
  assert.equal((await post('{"events":[null]}')).status, 400);
  assert.equal((await post(body, sign(body), { type: "text/plain" })).status, 415);
  assert.equal((await post(" ".repeat(65 * 1024))).status, 413);
  delete process.env.LINE_CHANNEL_SECRET;
  assert.equal((await post(body)).status, 503);
  assert.equal(axios.post.mock.callCount(), 0);
});

test("a failed reply does not expose the body, tokens or user ID", async t => {
  const bad = Error(userId);
  bad.response = { status: 400, data: message };
  const log = t.mock.method(console, "error", () => {});
  const post = await fixture(t, async () => { throw bad; });
  assert.equal((await post(JSON.stringify({ events: [message] }))).status, 200);
  assert.deepEqual(log.mock.calls.map(call => call.arguments), [["LINE ID reply failed (HTTP 400)"]]);
});
