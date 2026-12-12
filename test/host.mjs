// Optional offline contract test: load this folder through the unmodified
// Magpie host. Replace fetch before it or the plugin can import anything.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { issue, prepare } from "../grant.mjs"

if (!process.argv[2]) throw new Error("Usage: node test/host.mjs /path/to/magpie/internal/plugin/host.js")
const host = resolve(process.argv[2])
const target = fileURLToPath(new URL("../", import.meta.url))
const home = mkdtempSync(join(os.tmpdir(), "magpie-surething-"))
const spec = "magpie-surething-agent-tool"
const authPath = join(home, "plugin-auth.json")
const preload = join(home, "offline.mjs")
const log = join(home, "requests.txt")
const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, SYSTEMROOT: process.env.SYSTEMROOT,
  SURETHING_WEBHOOK_HOST: "fixture.surething.io",
  SURETHING_WEBHOOK_URL: "https://fixture.surething.io/SYNTHETIC_NOT_A_WEBHOOK" }

function rpc(mode, ...lines) {
  writeFileSync(log, "")
  const result = spawnSync(process.env.MAGPIE_BUN || "bun", ["--preload", preload, host], {
    cwd: home, encoding: "utf8", timeout: 20_000,
    input: [{ id: 1, method: "init", params: { plugins: [{ spec, target }], directory: home, authPath } },
      ...lines].map(line => JSON.stringify(line)).join("\n") + "\n",
    env: { ...env, SURETHING_MODEL: mode },
  })
  if (result.error) throw result.error
  assert.equal(result.status, 0, result.stderr)
  assert.doesNotMatch(result.stdout + result.stderr, /SYNTHETIC_NOT_A_WEBHOOK/)
  const replies = result.stdout.trim().split("\n").map(line => JSON.parse(line))
  const msg = id => replies.find(row => row.id === id && !row.event)
  const status = id => replies.find(row => row.id === id && row.event === "head")?.status
  const data = id => Buffer.concat(replies.filter(row => row.id === id && row.event === "chunk")
    .map(row => Buffer.from(row.data, "base64"))).toString("utf8")
  return { msg, status, data, log: readFileSync(log, "utf8") }
}

try {
  writeFileSync(preload, [
    'import {appendFileSync} from "node:fs"',
    'globalThis.fetch = async (endpoint, init) => {',
    '  appendFileSync("requests.txt", "POST")',
    '  if (endpoint !== process.env.SURETHING_WEBHOOK_URL || init.method !== "POST" ||',
    '      init.redirect !== "manual" || init.body !== JSON.stringify({text:"offline"})) throw Error("unexpected request")',
    '  return Response.json({ok:true, event_id:"mock", reply:"offline reply"})',
    '}',
  ].join("\n"))
  const run = (id, confirm) => ({ id, method: "tool", params: {
    spec, name: "send", args: { text: "offline", confirm }, agent: "fixture", ms: 600_000,
  } })
  const tools = rpc("", run(2, false), run(3, true))
  const loaded = tools.msg(1).result.plugins[0]
  assert.equal(loaded.tools.length, 1)
  assert.equal(loaded.tools[0].name, "send")
  assert.deepEqual(loaded.tools[0].schema.required, ["text", "confirm"])
  assert.match(tools.msg(2).error.message, /尚未发送/)
  assert.deepEqual(JSON.parse(tools.msg(3).result.text), { status: "completed", reply: "offline reply" })
  assert.equal(tools.log, "POST")

  const provider = "surething-manual"
  const model = "surething-agent"
  const login = { provider, method: 0 }
  const probe = rpc("manual",
    { id: 2, method: "providers" },
    { id: 3, method: "prompt", params: login },
    { id: 4, method: "apiKey", params: { ...login, inputs: { enable: "wrong" } } })
  assert.equal(probe.msg(1).result.plugins[0].tools?.length ?? 0, 0)
  assert.equal(probe.msg(2).result[0].methods[0].keyAsked, true)
  assert.equal(probe.msg(3).result.prompt.key, "enable")
  assert.equal(probe.msg(4).result.ok, false)
  assert.equal(probe.log, "")
  const activate = rpc("manual", { id: 2, method: "apiKey", params: { ...login, inputs: { enable: "ENABLE" } } })
  assert.equal(activate.msg(2).result.ok, true)
  assert.equal(activate.log, "")
  assert.deepEqual(JSON.parse(readFileSync(authPath, "utf8"))[provider], { type: "api", key: "local-only" })

  const listing = rpc("manual", { id: 2, method: "providers" },
    { id: 3, method: "load", params: { provider } }, { id: 4, method: "check", params: { provider } })
  const row = listing.msg(2).result[0]
  assert.equal(row.id, provider)
  assert.equal(row.signedIn, true)
  assert.deepEqual(row.models.map(m => m.id), [model])
  assert.equal(row.maxAccounts, 1)
  assert.equal(row.maxConcurrency, 1)
  assert.equal(row.models[0].image, false)
  assert.equal(listing.msg(3).result.fetch, true)
  assert.deepEqual(listing.msg(4).result.models, [model])
  assert.equal(listing.log, "")
  const chat = content => ({ id: 2, method: "fetch", params: {
    provider, model, npm: row.npm, url: row.api + "/chat/completions", method: "POST",
    body: Buffer.from(JSON.stringify({ model, stream: true, messages: [{ role: "user", content }] })).toString("base64"),
  } })
  const denied = rpc("manual", chat("probe"))
  assert.equal(denied.status(2), 400)
  assert.equal(denied.log, "")
  Object.assign(process.env, env, { SURETHING_MODEL: "manual" })
  assert.equal(os.homedir(), home)
  const command = "SURETHING " + issue(prepare("offline")) + " offline"
  const done = rpc("manual", chat(command))
  assert.equal(done.status(2), 200)
  assert.match(done.data(2), /offline reply/)
  assert.match(done.data(2), /data: \[DONE\]/)
  assert.equal(done.log, "POST")
  const replay = rpc("manual", chat(command))
  assert.equal(replay.status(2), 400)
  assert.equal(replay.log, "")
  console.log("Magpie host: MCP, manual login, listing, blocked probe, mocked Chat SSE and replay checks passed")
} finally {
  rmSync(home, { recursive: true, force: true })
}
