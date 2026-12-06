const assert = require("node:assert/strict");
const { test } = require("node:test");
const axios = require("axios");
const { GetObjectCommand, PutObjectCommand } = require("@aws-sdk/client-s3");
const { R2StateStore, setStateStoreForTests } = require("../common/state-store");
const { buildBgUrls } = require("../common/bg-source");
const { notify } = require("../common/notifier");
const bg = require("../bg-monitor");

const primary = `U${"a".repeat(32)}`;
const extra = `U${"b".repeat(32)}`;
const other = `U${"c".repeat(32)}`;
const stateKey = "state/bg-monitor.json";
const pages = content => buildBgUrls().map((url, index) => ({
  url, html: `<title>出勤情報</title><table><tr><td>${index === 0 ? content : ""}</td></tr></table>`
}));
const hit = '<h4>ゆうひ(23)</h4>急遽出勤';
const apiError = (status, headers = {}) => Object.assign(new Error("private response"), { response: { status, headers } });

function fixture(t, extras) {
  const values = { NOTIFY_MODE: "line", LINE_TOKEN: "mock", LINE_USER_ID: primary, BG_EXTRA_LINE_USER_IDS: extras };
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  t.after(() => {
    setStateStoreForTests();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  const objects = new Map();
  let failedCheckpoint = false;
  const client = { async send(command) {
    const { Key, Body } = command.input;
    if (command instanceof GetObjectCommand) {
      if (!objects.has(Key)) throw Object.assign(new Error("missing"), { name: "NoSuchKey" });
      return { Body: { transformToString: async () => objects.get(Key) } };
    }
    assert.ok(command instanceof PutObjectCommand);
    if (failedCheckpoint && Key === stateKey) throw Object.assign(new Error("denied"), { name: "AccessDenied" });
    objects.set(Key, String(Body));
    return {};
  } };
  const reboot = () => setStateStoreForTests(new R2StateStore({ client, bucket: "mock" }));
  reboot();
  return { objects, reboot, failCheckpoint: value => { failedCheckpoint = value; }, state: () => JSON.parse(objects.get(stateKey)) };
}

test("BG without extra recipients and the shared notifier retain the original recipient", async t => {
  fixture(t, undefined);
  const calls = [];
  t.mock.method(axios, "post", async (_url, body, options) => {
    calls.push([body.to, options.headers["X-Line-Retry-Key"]]);
    return { status: 200 };
  });
  await bg({ pages: pages("") });
  await bg({ pages: pages(hit) });
  process.env.BG_EXTRA_LINE_USER_IDS = extra;
  await notify("shared notifier used by Pickup, Heaven, Yuuri, BG2");
  assert.deepEqual(calls, [[primary, undefined], [primary, undefined]]);
});

test("BG deduplicates recipients and retries only the failed recipient after reloading R2", async t => {
  const store = fixture(t, ` ${primary} , ${extra}, ${extra} ,${other}`);
  const calls = [];
  let failExtra = true;
  t.mock.method(axios, "post", async (url, body, options) => {
    assert.equal(url, "https://api.line.me/v2/bot/message/push");
    const key = options.headers["X-Line-Retry-Key"];
    const batch = Object.values(store.state().lineDeliveries)[0];
    assert.ok(Object.values(batch.recipients).some(entry => entry.retryKey === key));
    calls.push({ recipient: body.to, key, text: body.messages[0].text });
    if (body.to === extra && failExtra) throw apiError(503);
    return { status: 200 };
  });
  await bg({ pages: pages("") });
  assert.equal(calls.length, 0);
  await assert.rejects(bg({ pages: pages(hit) }), /再送待ち/);
  assert.deepEqual(calls.map(call => call.recipient), [primary, extra, other]);
  assert.equal(new Set(calls.map(call => call.text)).size, 1);
  assert.equal(new Set(calls.map(call => call.key)).size, 3);
  assert.equal(store.state().notices.length, 0);
  assert.ok(![primary, extra, other].some(id => store.objects.get(stateKey).includes(id)));
  const markers = [...store.objects.keys()].filter(key => key.startsWith("meta/"));
  store.reboot();
  failExtra = false;
  await bg({ pages: pages(hit) });
  assert.deepEqual(calls[3], calls[1]);
  assert.equal(store.state().notices.length, 1);
  assert.equal(store.state().lineDeliveries, undefined);
  assert.deepEqual([...store.objects.keys()].filter(key => key.startsWith("meta/")), markers);
  await bg({ pages: pages(hit) });
  assert.equal(calls.length, 4);
});

test("BG reuses retry keys after an R2 checkpoint failure and does not repeat terminal failures", async t => {
  const store = fixture(t, `${extra},${other}`);
  const keys = new Map();
  let first = true;
  t.mock.method(axios, "post", async (_url, body, options) => {
    const key = options.headers["X-Line-Retry-Key"];
    if (first) {
      keys.set(body.to, key);
      store.failCheckpoint(true);
      return { status: 200 };
    }
    assert.equal(key, keys.get(body.to));
    if (body.to === extra) throw apiError(400);
    throw apiError(409, { "x-line-accepted-request-id": "mock" });
  });
  await bg({ pages: pages("") });
  await assert.rejects(bg({ pages: pages(hit) }), { code: "STATE_STORE_AUTH" });
  store.reboot();
  store.failCheckpoint(false);
  first = false;
  await bg({ pages: pages(hit) });
  assert.equal(store.state().notices.length, 1);
  assert.equal(store.state().lineDeliveries, undefined);
  await bg({ pages: pages(hit) });
  assert.equal(axios.post.mock.callCount(), 6);
});

test("a pending recipient does not prevent notifications for later BG hits", async t => {
  const store = fixture(t, extra);
  const second = "<h4>どれみ(24)</h4>出勤延長";
  const both = pages(`${hit}</td><td>${second}`);
  const calls = [];
  t.mock.method(axios, "post", async (_url, body) => {
    const name = body.messages[0].text.includes("どれみ") ? "どれみ" : "ゆうひ";
    calls.push([name, body.to]);
    if (name === "ゆうひ" && body.to === extra) throw apiError(503);
    return { status: 200 };
  });
  await bg({ pages: pages("") });
  await assert.rejects(bg({ pages: both }), /再送待ち/);
  assert.deepEqual(calls, [["ゆうひ", primary], ["ゆうひ", extra], ["どれみ", primary], ["どれみ", extra]]);
  assert.equal(store.state().hits.length, 1);
  assert.match(store.state().notices[0], /どれみ/);
  await assert.rejects(bg({ pages: both }), /再送待ち/);
  assert.deepEqual(calls.slice(4), [["ゆうひ", extra]]);
});
