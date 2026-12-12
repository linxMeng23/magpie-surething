// Optional offline contract test: load this folder through an unmodified
// Magpie plugin host, replacing fetch before the host or plugin imports.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

if (!process.argv[2]) throw new Error("Usage: node test/host.mjs /path/to/magpie/internal/plugin/host.js")
const host = resolve(process.argv[2])
const target = fileURLToPath(new URL("../", import.meta.url))
const home = mkdtempSync(join(os.tmpdir(), "magpie-surething-"))
try {
  const preload = join(home, "offline.mjs")
  writeFileSync(preload, [
    'let calls = 0',
    'globalThis.fetch = async (endpoint, init) => {',
    '  if (++calls !== 1 || endpoint !== process.env.SURETHING_WEBHOOK_URL ||',
    '      init.method !== "POST" || init.redirect !== "manual" || init.body !== JSON.stringify({text:"offline"})) throw Error("unexpected request")',
    '  return Response.json({ok:true, event_id:"mock", reply:"offline reply"})',
    '}',
    'process.env.SURETHING_WEBHOOK_HOST = "fixture.surething.io"',
    'process.env.SURETHING_WEBHOOK_URL = "https://fixture.surething.io/SYNTHETIC_NOT_A_WEBHOOK"',
  ].join("\n"))
  const spec = "magpie-surething-agent-tool"
  const run = (id, confirm) => ({ id, method: "tool", params: {
    spec, name: "send", args: { text: "offline", confirm }, agent: "fixture", ms: 600_000,
  } })
  const lines = [
    { id: 1, method: "init", params: {
      plugins: [{ spec, target }], directory: home, authPath: join(home, "plugin-auth.json"),
    } },
    run(2, false), run(3, true),
  ]
  const result = spawnSync(process.env.MAGPIE_BUN || "bun", ["--preload", preload, host], {
    cwd: home, encoding: "utf8", timeout: 20_000,
    input: lines.map(line => JSON.stringify(line)).join("\n") + "\n",
    env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, SYSTEMROOT: process.env.SYSTEMROOT },
  })
  if (result.error) throw result.error
  assert.equal(result.status, 0, result.stderr)
  assert.doesNotMatch(result.stdout + result.stderr, /SYNTHETIC_NOT_A_WEBHOOK/)
  const replies = result.stdout.trim().split("\n").map(line => JSON.parse(line))
  const message = id => replies.find(row => row.id === id && !row.event)
  const loaded = message(1).result.plugins[0]
  assert.equal(loaded.tools.length, 1)
  assert.equal(loaded.tools[0].name, "send")
  assert.deepEqual(loaded.tools[0].schema.required, ["text", "confirm"])
  assert.match(message(2).error.message, /尚未发送/)
  assert.deepEqual(JSON.parse(message(3).result.text), { status: "completed", reply: "offline reply" })
  console.log("Magpie host: init, tool schema, refusal and mocked POST passed")
} finally {
  rmSync(home, { recursive: true, force: true })
}
