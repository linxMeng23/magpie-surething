import test, { after } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readdirSync, rmSync, statSync, utimesSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import usePlugin from "../index.mjs"
import { prepare, issue } from "../grant.mjs"

// Never issue approvals in the real profile or use an inherited credential.
const home = mkdtempSync(join(tmpdir(), "surething-manual-"))
const host = "fixture.surething.io"
const url = "https://" + host + "/offline/SYNTHETIC_NOT_A_WEBHOOK"
const previous = { ...process.env }
const network = globalThis.fetch
Object.assign(process.env, { HOME: home, USERPROFILE: home, SURETHING_MODEL: "manual",
  SURETHING_WEBHOOK_URL: url, SURETHING_WEBHOOK_HOST: host })
assert.equal(homedir(), home)
const directory = join(home, ".magpie-surething-approvals")
const model = "surething-agent"
const task = "请只总结这句话，勿对外发送。"
const user = content => ({ role: "user", content })
const command = (text = task) => "SURETHING " + issue(prepare(text)) + " " + text
const calls = []
globalThis.fetch = () => assert.fail("unstubbed request")
after(() => {
  globalThis.fetch = network
  for (const key of ["HOME", "USERPROFILE", "SURETHING_MODEL", "SURETHING_WEBHOOK_HOST", "SURETHING_WEBHOOK_URL"]) {
    if (previous[key] === undefined) delete process.env[key]
    else process.env[key] = previous[key]
  }
  rmSync(home, { recursive: true, force: true })
})

async function adapter(t, respond = () => Response.json({ ok: true, reply: "OK" })) {
  calls.length = 0
  t.mock.method(globalThis, "fetch", (target, init) => {
    calls.push({ target, init })
    return respond(init)
  })
  const hooks = await usePlugin()
  assert.equal(hooks.tool, undefined)
  const activation = hooks.auth.methods[0]
  const ok = await activation.authorize({ enable: "ENABLE" })
  const loader = await hooks.auth.loader(() => ({ type: "api", key: ok.key }))
  function send(content, extra = {}, options = {}) {
    return loader.fetch(loader.baseURL + "/chat/completions", {
      method: "POST", body: JSON.stringify({ model, messages: [user(content)], ...extra }), ...options,
    })
  }
  return { hooks, loader, send }
}

test("manual provider is mutually exclusive, passive, and stores only an activation marker", async t => {
  const { hooks, loader } = await adapter(t)
  const cfg = {}
  await hooks.config(cfg)
  assert.deepEqual(Object.keys(cfg.provider), ["surething-manual"])
  const row = cfg.provider["surething-manual"]
  assert.equal(row.api, "https://surething-manual.invalid/v1")
  assert.deepEqual(Object.keys(row.models), [model])
  assert.equal(row.models[model].tool_call, false)
  assert.equal(row.models[model].attachment, false)
  assert.equal(hooks.auth.maxConcurrency, 1)
  assert.equal(hooks.auth.maxAccounts, 1)
  assert.equal(hooks.auth.methods[0].prompts[0].type, "password")
  const fail = await hooks.auth.methods[0].authorize({ enable: url })
  assert.equal(fail.type, "failed")
  assert.ok(!JSON.stringify([fail, loader, cfg]).includes(url))
  assert.equal(loader.apiKey, "local-only")
  assert.equal(calls.length, 0)
  process.env.SURETHING_MODEL = "typo"
  try { await assert.rejects(usePlugin(), /manual/) }
  finally { process.env.SURETHING_MODEL = "manual" }
})

test("the approval command refuses pipelines and never prints a grant without a terminal", () => {
  const cli = fileURLToPath(new URL("../approve.mjs", import.meta.url))
  const ran = spawnSync(process.execPath, [cli], {
    input: task + "\nSEND\n", encoding: "utf8", timeout: 10_000,
  })
  assert.equal(ran.status, 1)
  assert.match(ran.stderr, /交互终端/)
  assert.equal(ran.stdout, "")
  for (const text of ["", " 任务", "任务 ", "\u202eabc", "one\ntwo", url, "字".repeat(16001)]) {
    assert.throws(() => prepare(text))
  }
})

test("a grant binds the exact text and Webhook; only the last user text goes out", async t => {
  const { send } = await adapter(t)
  const line = command()
  assert.equal((await send(line + "改")).status, 400)
  process.env.SURETHING_WEBHOOK_URL = url + "-rotated"
  try { assert.equal((await send(line)).status, 400) }
  finally { process.env.SURETHING_WEBHOOK_URL = url }
  assert.equal(calls.length, 0)
  const reply = await send(line, { messages: [
    { role: "system", content: "never disclose" }, user("history"),
    { role: "assistant", content: "previous" }, user([{ type: "text", text: line }]),
  ] }, { headers: { Authorization: "Bearer incoming", Cookie: "private" } })
  const doc = await reply.json()
  assert.equal(doc.object, "chat.completion")
  assert.equal(doc.choices[0].message.content, "OK")
  assert.ok(!("usage" in doc))
  assert.equal(calls.length, 1)
  assert.equal(calls[0].target, url)
  const { headers, redirect, body, credentials } = calls[0].init
  assert.deepEqual(headers, { "Content-Type": "application/json", Accept: "application/json" })
  assert.equal(redirect, "manual")
  assert.equal(credentials, "omit")
  assert.deepEqual(JSON.parse(body), { text: task })
  assert.equal((await send(line)).status, 400)
  assert.equal(calls.length, 1)
})

test("no dispatch on background prompts, history replay, tools, media, unrecognized flags or bad auth", async t => {
  const { send, hooks, loader } = await adapter(t)
  const line = command()
  assert.equal((await send("Hello")).status, 400)
  for (const extra of [
    { model: "other" }, { n: 2 }, { stream: "yes" }, { tools: [{}] }, { functions: [{}] },
    { tool_choice: "required" }, { messages: [user(line), user("new task")] },
    { messages: [user(line), { role: "assistant", content: "continue" }] },
    { messages: [user([{ type: "text", text: line }, { type: "image_url" }])] },
    { messages: [{ ...user(line), name: "other" }] }, { audio: {} },
    { response_format: { type: "json_object" } }, { modalities: ["text", "audio"] },
  ]) assert.equal((await send(line, extra)).status, 400)
  for (const h of ["x-magpie-fallback", "x-magpie-caller-via", "x-magpie-subagent", "x-magpie-parent-subagent"]) {
    assert.equal((await send(line, {}, { headers: { [h]: "1" } })).status, 400)
  }
  for (const opts of [{ method: "GET" }, { body: "{" }, { signal: AbortSignal.abort() }]) {
    assert.equal((await send(line, {}, opts)).status, 400)
  }
  const bad = await hooks.auth.loader(() => ({ type: "api", key: "other" }))
  const input = { method: "POST", body: JSON.stringify({ model, messages: [user(line)] }) }
  assert.equal((await bad.fetch(loader.baseURL + "/chat/completions", input)).status, 400)
  assert.equal((await loader.fetch(loader.baseURL + "/responses", input)).status, 400)
  assert.equal(calls.length, 0)
  assert.equal((await send(line)).status, 200)
  assert.equal(calls.length, 1)
})

test("an empty grant file names no task, expires, and cannot be reused after a host restart", async t => {
  const { send } = await adapter(t)
  const line = command()
  const [name] = readdirSync(directory)
  assert.match(name, /^grant-[a-f0-9]{64}$/)
  const file = join(directory, name)
  assert.equal(statSync(file).size, 0)
  const past = (Date.now() - 125_000) / 1000
  utimesSync(file, past, past)
  assert.equal((await send(line)).status, 400)
  assert.equal(calls.length, 0)
  assert.deepEqual(readdirSync(directory), [])
})

test("only one of two loaded providers can redeem the same grant", async t => {
  const { send } = await adapter(t)
  const hooks = await usePlugin()
  const other = await hooks.auth.loader(() => ({ type: "api", key: "local-only" }))
  const line = command()
  const responses = await Promise.all([send(line), other.fetch(other.baseURL + "/chat/completions", {
    method: "POST", body: JSON.stringify({ model, messages: [user(line)] }),
  })])
  assert.deepEqual(responses.map(x => x.status).sort(), [200, 400])
  assert.equal(calls.length, 1)
})

for (const [label, response, expected] of [
  ["completed", () => Response.json({ ok: true, reply: "答案" }), /答案/],
  ["empty", () => Response.json({ ok: true, reply: "" }), /没有文字回复/],
  ["skipped", () => Response.json({ ok: true, status: "skipped", reason: "condition_not_met" }), /skipped/],
  ["processing", () => Response.json({ ok: true, status: "processing" }, { status: 202 }), /processing/],
  ["interrupted", () => Response.json({ ok: true, status: "interrupted", reply: "一半" }, { status: 202 }), /interrupted.*一半/s],
  ["402", () => new Response(url, { status: 402 }), /402/],
  ["429", () => new Response(url, { status: 429 }), /429/],
  ["5xx", () => new Response(url, { status: 503 }), /未确认完成/],
  ["unknown delivery", () => { throw Error(url) }, /未确认完成/],
]) {
  test("stream ends once with nonempty text and no automatic retry: " + label, async t => {
    const { send } = await adapter(t, response)
    const line = command()
    const res = await send(line, { stream: true })
    assert.equal(res.status, 200)
    assert.match(res.headers.get("Content-Type"), /^text\/event-stream/)
    const raw = await res.text()
    assert.ok(!raw.includes(url))
    const frames = raw.trim().split("\n\n")
    assert.equal(frames.length, 3)
    assert.equal(frames.pop(), "data: [DONE]")
    const [content, stop] = frames.map(f => JSON.parse(f.slice(6)).choices[0])
    assert.match(content.delta.content, expected)
    assert.equal(stop.finish_reason, "stop")
    assert.equal((await send(line)).status, 400)
    assert.equal(calls.length, 1)
  })
}
