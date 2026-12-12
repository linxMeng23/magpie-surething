import test from "node:test"
import assert from "node:assert/strict"

const host = "fixture.surething.io"
const url = "https://" + host + "/test-only/SYNTHETIC_NOT_A_WEBHOOK"
const text = "请只总结原文，不要发送邮件。"
const args = { text, confirm: true }

// A network call outside a stub is a test failure, never a live request.
delete process.env.SURETHING_MODEL
delete process.env.SURETHING_WEBHOOK_URL
delete process.env.SURETHING_WEBHOOK_HOST
globalThis.fetch = () => assert.fail("unstubbed request")
const plugin = await import("../index.mjs")
const json = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), { status, headers })

async function fixture(t, handler = () => json({ ok: true, event_id: "e", reply: "OK" })) {
  const calls = []
  t.mock.method(globalThis, "fetch", (endpoint, init) => {
    calls.push({ endpoint, init })
    return handler(init)
  })
  process.env.SURETHING_WEBHOOK_HOST = host
  process.env.SURETHING_WEBHOOK_URL = url
  const hooks = await plugin.default()
  assert.deepEqual(Object.keys(hooks), ["tool"])
  assert.deepEqual(Object.keys(hooks.tool), ["send"])
  const { execute, args: schema } = hooks.tool.send
  return { execute, schema, calls }
}

test("one Magpie tool, no discovery traffic, no credentials in the argument schema", async t => {
  assert.deepEqual(Object.keys(plugin), ["default"])
  const { schema, calls, execute } = await fixture(t)
  assert.equal(schema.type, "object")
  assert.deepEqual(schema.required, ["text", "confirm"])
  assert.equal(schema.properties.confirm.const, true)
  assert.equal(schema.additionalProperties, false)
  assert.ok(!JSON.stringify(schema).includes(url))
  delete process.env.SURETHING_WEBHOOK_URL
  await assert.rejects(execute(args), /未启用/)
  process.env.SURETHING_WEBHOOK_URL = url
  delete process.env.SURETHING_WEBHOOK_HOST
  await assert.rejects(execute(args), /未启用/)
  assert.equal(calls.length, 0)
})

test("reject unsafe or unpinned addresses without echoing the submitted URL", async t => {
  const { execute, calls } = await fixture(t)
  for (const [raw, pin = host] of [
    ["not a URL"], ["http://" + host + "/x"], ["https://localhost/x", "localhost"],
    ["https://127.0.0.1/x", "127.0.0.1"], ["https://other.surething.io/x"],
    ["https://notsurething.io/x", "notsurething.io"],
    ["https://surething.io.example.org/x", "surething.io.example.org"],
    ["https://user:password@" + host + "/x"], ["https://" + host + ":8443/x"],
    ["https://" + host], [url + "#fragment"], [url + "?stream=1"], [url + "\\bad"],
  ]) {
    process.env.SURETHING_WEBHOOK_URL = raw
    process.env.SURETHING_WEBHOOK_HOST = pin
    await assert.rejects(execute(args), e => e.message.includes("地址无效") && !e.message.includes(raw))
  }
  assert.equal(calls.length, 0)
})

test("the tool itself checks text, explicit consent, size, and unexpected properties", async t => {
  const { execute, calls } = await fixture(t)
  for (const bad of [
    null, {}, [], { text }, { text, confirm: false }, { text, confirm: "true" },
    { ...args, text: 1 }, { ...args, text: "   " }, { ...args, text: url },
    { ...args, url: "https://other.example" }, { ...args, key: "do-not-forward" },
    { ...args, text: "字".repeat(16_001) }, { ...args, text: "🚲".repeat(16_001) },
  ]) await assert.rejects(execute(bad))
  assert.equal(calls.length, 0)
  await execute({ ...args, text: "字".repeat(16_000) })
  assert.equal(calls.length, 1)
})

test("one POST containing only text; no redirect, cookies or caller credential", async t => {
  const { execute, calls } = await fixture(t)
  assert.deepEqual(await execute(args, { agent: "local", abort: new AbortController().signal }),
    { status: "completed", reply: "OK" })
  assert.equal(calls.length, 1)
  const [{ endpoint, init }] = calls
  assert.equal(endpoint, url)
  assert.equal(init.method, "POST")
  assert.deepEqual(init.headers, { "Content-Type": "application/json", Accept: "application/json" })
  assert.equal(init.credentials, "omit")
  assert.equal(init.redirect, "manual")
  assert.deepEqual(JSON.parse(init.body), { text })
  assert.ok(init.signal instanceof AbortSignal)
})

for (const [status, data, expected] of [
  [200, { reply: "" }, { status: "completed", reply: "" }],
  [200, { status: "skipped", reason: "condition_not_met" }, { status: "skipped" }],
  [202, { status: "processing" }, { status: "processing" }],
  [202, { status: "interrupted", reason: "superseded", reply: "一半" },
    { status: "interrupted", reason: "superseded", partialReply: "一半" }],
  [202, { status: "interrupted", reason: "stopped", reply: "" },
    { status: "interrupted", reason: "stopped", partialReply: "" }],
]) {
  test(status + " " + expected.status + " " + (expected.reason ?? "") + ": no polling or replay", async t => {
    const { execute, calls } = await fixture(t, () => json({ ok: true, event_id: "e", ...data }, status))
    const result = await execute(args)
    for (const [field, value] of Object.entries(expected)) assert.equal(result[field], value)
    assert.ok(result.notice)
    assert.equal(calls.length, 1)
  })
}

test("never reflect a credential from a completed or interrupted reply", async t => {
  const responses = [
    json({ ok: true, event_id: url, reply: "link: " + url }),
    json({ ok: true, status: "interrupted", reason: url, reply: new URL(url).pathname }, 202),
  ]
  const { execute } = await fixture(t, () => responses.shift())
  for (let i = 0; i < 2; i++) assert.doesNotMatch(JSON.stringify(await execute(args)), /SYNTHETIC/)
})

test("HTTP failures discard response bodies and never retry or follow a redirect", async t => {
  let code
  const { execute, calls } = await fixture(t, () =>
    json({ ok: false, error: { message: url + text } }, code, { Location: url }))
  for (code of [301, 307, 400, 402, 404, 405, 413, 500, 503]) {
    const before = calls.length
    await assert.rejects(execute(args), e =>
      e.message.includes(String(code)) && !e.message.includes(url) && !e.message.includes(text))
    assert.equal(calls.length, before + 1)
  }
})

test("429 applies Retry-After locally; no sleep, queue, or automatic retries", async t => {
  let now = 1_000
  t.mock.method(Date, "now", () => now)
  const { execute, calls } = await fixture(t, () => json({}, 429, { "Retry-After": "95" }))
  await assert.rejects(execute(args), /429.*95/)
  now += 94_999
  await assert.rejects(execute(args), /过于频繁/)
  assert.equal(calls.length, 1)
  now++
  await assert.rejects(execute(args), /429/)
  assert.equal(calls.length, 2)
})

test("at most ten attempts per rolling minute, even without a server rate limit", async t => {
  let now = 0
  t.mock.method(Date, "now", () => now)
  const { execute, calls } = await fixture(t)
  for (let i = 0; i < 10; i++) await execute(args)
  await assert.rejects(execute(args), /过于频繁/)
  assert.equal(calls.length, 10)
  now = 60_000
  await execute(args)
  assert.equal(calls.length, 11)
})

test("cancellation and overlapping calls do not trigger another POST", async t => {
  const { execute, calls } = await fixture(t, ({ signal }) => new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(new Error(url)), { once: true })
  }))
  const ctl = new AbortController()
  await assert.rejects(execute(args, { abort: AbortSignal.abort() }), /已取消/)
  assert.equal(calls.length, 0)
  const first = execute(args, { abort: ctl.signal })
  await assert.rejects(execute(args), /已有任务/)
  ctl.abort()
  await assert.rejects(first, e => /已取消.*不要自动重发/.test(e.message) && !e.message.includes(url))
  assert.equal(calls.length, 1)
})

test("a 70-second timeout ends the wait, not necessarily the SureThing task", async t => {
  const timer = new AbortController()
  t.mock.method(AbortSignal, "timeout", ms => {
    assert.equal(ms, 70_000)
    return timer.signal
  })
  const { execute, calls } = await fixture(t, ({ signal }) => new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(new Error(url)), { once: true })
  }))
  const pending = execute(args)
  timer.abort()
  await assert.rejects(pending, /超时.*可能仍在运行/)
  assert.equal(calls.length, 1)
})

test("transport failures, malformed and oversized results are sanitized and not replayed", async t => {
  const errors = [
    () => { throw new Error(url + text) },
    () => new Response(url + text),
    () => json({ ok: false, error: { message: url + text } }),
    () => json({ ok: true, status: "unknown", reply: url + text }, 202),
    () => json({ ok: true, reply: "x".repeat(1_048_576) }),
  ]
  const { execute, calls } = await fixture(t, () => errors.shift()())
  while (errors.length) {
    const before = calls.length
    await assert.rejects(execute(args), e =>
      !e.message.includes(url) && !e.message.includes(text) && /不要自动重发/.test(e.message))
    assert.equal(calls.length, before + 1)
  }
})
