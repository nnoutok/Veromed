import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, mkdir, copyFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const root = fileURLToPath(new URL(".", import.meta.url));
const fixture = await mkdtemp(path.join(tmpdir(), "veromed-render-test-"));
await mkdir(path.join(fixture, "lib"));
await mkdir(path.join(fixture, "public"));
await copyFile(path.join(root, "server.mjs"), path.join(fixture, "server.mjs"));
try { await copyFile(path.join(root, "lib/booking.mjs"), path.join(fixture, "lib/booking.mjs")); }
catch (error) {
  if (error.code !== "ENOENT") throw error;
  await copyFile(path.resolve(root, "../lib/booking.mjs"), path.join(fixture, "lib/booking.mjs"));
}
await writeFile(path.join(fixture, "public/index.html"), "<!doctype html><html lang=uk><title>VeroMed</title><p>Ужгород — 750 грн</p></html>");
await writeFile(path.join(fixture, ".env"), "TELEGRAM_BOT_TOKEN=secret-never-served");
const { createAppServer } = await import(pathToFileURL(path.join(fixture, "server.mjs")).href);
const origin = "https://veromed.example";
const configured = { NODE_ENV: "production", PUBLIC_BASE_URL: origin, TELEGRAM_BOT_TOKEN: "test-token", TELEGRAM_CHAT_ID: "-100000000" };
const lead = { name: "Тестовий запис", phone: "+380671234567", website: "" };

async function running(t, options = {}) {
  const server = createAppServer(options);
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (body = lead, headers = {}) => fetch(base + "/api/booking", { method: "POST", headers: { origin, "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { base, post, server };
}

test.after(async () => { await rm(fixture, { recursive: true, force: true }); });

test("health, standalone page, HEAD, and private files", async t => {
  const { base } = await running(t, { env: configured });
  assert.equal(await (await fetch(base + "/healthz")).text(), "ok\n");
  const page = await fetch(base + "/");
  assert.equal(page.status, 200); assert.match(await page.text(), /VeroMed/);
  const head = await fetch(base + "/index.html", { method: "HEAD" });
  assert.equal(head.status, 200); assert.ok(Number(head.headers.get("content-length")) > 0); assert.equal(await head.text(), "");
  for (const target of ["/.env", "/server.mjs", "/lib/booking.mjs", "/public/index.html", "/%2e%2e/.env", "/%2e%2e%2f.env", "/assets/secret"]) {
    const response = await fetch(base + target);
    assert.equal(response.status, 404, target); assert.doesNotMatch(await response.text(), /secret-never-served/);
  }
});

test("status and successful booking use configured destination", async t => {
  let calls = 0;
  const { base, post } = await running(t, { env: configured, send: async (url, options) => {
    calls++; assert.equal(url, "https://api.telegram.org/bottest-token/sendMessage");
    const data = JSON.parse(options.body);
    assert.equal(data.chat_id, "-100000000"); assert.match(data.text, /750 грн/);
    assert.ok(data.text.includes(lead.name)); assert.ok(data.text.includes(lead.phone));
    return Response.json({ ok: true });
  } });
  assert.deepEqual(await (await fetch(base + "/api/booking/status")).json(), { ready: true });
  assert.deepEqual(await (await post()).json(), { ok: true }); assert.equal(calls, 1);
});

test("bad origin, untrusted Host, bad payload, and wrong method never send", async t => {
  let calls = 0;
  const { base, post } = await running(t, { env: configured, send: async () => { calls++; return Response.json({ ok: true }); } });
  assert.equal((await post(lead, { origin: "https://other.example", host: "other.example" })).status, 403);
  assert.equal((await post({ ...lead, phone: "123" })).status, 400);
  assert.equal((await post(null)).status, 400);
  assert.equal((await fetch(base + "/api/booking", { method: "GET" })).status, 405);
  assert.equal(calls, 0);
});

test("missing credentials and missing production origin fail closed", async t => {
  const first = await running(t, { env: { NODE_ENV: "production", RENDER_EXTERNAL_URL: origin } });
  assert.deepEqual(await (await fetch(first.base + "/api/booking/status")).json(), { ready: false });
  assert.equal((await first.post()).status, 503);
  const second = await running(t, { env: { NODE_ENV: "production", TELEGRAM_BOT_TOKEN: "test", TELEGRAM_CHAT_ID: "123" } });
  assert.equal((await second.post()).status, 503);
});

test("Telegram errors never pretend the lead was accepted", async t => {
  for (const send of [async () => Response.json({ ok: false }, { status: 400 }), async () => { throw new Error("secret-provider-url"); }]) {
    const { post } = await running(t, { env: configured, send });
    const response = await post(); assert.equal(response.status, 502);
    const text = await response.text(); assert.doesNotMatch(text, /test-token|secret-provider-url/); assert.equal(JSON.parse(text).ok, false);
  }
});

test("oversized content-length and chunked bodies are rejected before Telegram", async t => {
  let calls = 0;
  const { base, post } = await running(t, { env: configured, send: async () => { calls++; return Response.json({ ok: true }); } });
  assert.equal((await post({ ...lead, name: "x".repeat(5000) })).status, 413);
  const status = await new Promise((resolve, reject) => {
    const req = http.request(base + "/api/booking", { method: "POST", headers: { origin, "Content-Type": "application/json", "Transfer-Encoding": "chunked" } }, res => { res.resume(); res.once("end", () => resolve(res.statusCode)); });
    req.once("error", reject); req.write("x".repeat(3000)); req.end("x".repeat(3000));
  });
  assert.equal(status, 413); assert.equal(calls, 0);
});

test("spoofed proxy headers cannot bypass the process submission ceiling", async t => {
  let calls = 0;
  const { post } = await running(t, { env: configured, send: async () => { calls++; return Response.json({ ok: true }); } });
  for (let index = 0; index < 120; index++) {
    const response = await post(lead, { "cf-connecting-ip": `192.0.2.${index}`, "x-forwarded-for": `198.51.100.${index}` });
    assert.equal(response.status, 200);
  }
  const limited = await post(lead, { "cf-connecting-ip": "203.0.113.99" });
  assert.equal(limited.status, 429); assert.equal(limited.headers.get("retry-after"), "60"); assert.equal(calls, 120);
});

test("development origin allows loopback only", async t => {
  const { base, post } = await running(t, { env: { TELEGRAM_BOT_TOKEN: "test", TELEGRAM_CHAT_ID: "123" }, send: async () => Response.json({ ok: true }) });
  assert.equal((await post(lead, { origin: base })).status, 200);
  assert.equal((await post(lead, { origin: "https://attacker.example", host: "attacker.example" })).status, 403);
});
