import { randomUUID } from "node:crypto"
import { consume, prepare } from "./grant.mjs"
import { ToolError } from "./request.mjs"

const PROVIDER = "surething-manual"
const MODEL = "surething-agent"
const NAME = "SureThing Agent · 付费手动 Webhook"
const BASE = "https://surething-manual.invalid/v1"
const MARKER = "local-only"
const BLOCKED = "未发送。请仅在本机手动聊天中使用本次授权的单行纯文本，勿使用路由组、工具或附件。"
const UNKNOWN = "未确认完成，任务可能仍在运行。请先查看 SureThing 项目对话，不要重发。"

function refused(message = BLOCKED) {
  return Response.json({ error: { type: "invalid_request_error", code: "manual_only", message } }, { status: 400 })
}

function lastCommand(body) {
  if (body?.model !== MODEL || !Array.isArray(body.messages) ||
      (body.n !== undefined && body.n !== 1) ||
      (body.stream !== undefined && typeof body.stream !== "boolean") ||
      (body.tools !== undefined && !(Array.isArray(body.tools) && !body.tools.length)) ||
      body.functions || body.function_call || (body.tool_choice && body.tool_choice !== "none") ||
      body.audio || body.attachments || body.files ||
      (body.modalities !== undefined && (!Array.isArray(body.modalities) ||
        body.modalities.length !== 1 || body.modalities[0] !== "text")) ||
      (body.response_format && body.response_format.type !== "text")) return
  const last = body.messages.at(-1)
  if (last?.role !== "user" || Object.keys(last).some(key => !["role", "content"].includes(key))) return
  let text = last.content
  if (Array.isArray(text) && text.length === 1 && text[0]?.type === "text" &&
      Object.keys(text[0]).every(key => ["type", "text"].includes(key))) text = text[0].text
  if (typeof text !== "string" || text.length > 32_043) return
  return /^SURETHING ([0-9a-f]{32}) (.+)$/u.exec(text)
}

// This is a gateway envelope, not a claim that the remote task succeeded.
// Always close a dispatched attempt with nonempty text and stop, never
// a retryable HTTP error, an empty chunk or an invented token count.
function completion(content, stream) {
  const base = { id: "chatcmpl-" + randomUUID(), model: MODEL, created: Math.floor(Date.now() / 1000) }
  const message = { role: "assistant", content }
  if (!stream) return Response.json({ ...base, object: "chat.completion",
    choices: [{ index: 0, message, finish_reason: "stop" }] })
  const frame = (delta, finish_reason) => "data: " + JSON.stringify({
    ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }],
  }) + "\n\n"
  return new Response(frame(message, null) + frame({}, "stop") + "data: [DONE]\n\n", {
    headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store" },
  })
}

async function dispatch(input, init, getAuth, submit) {
  let prepared, stream
  try {
    if (input !== BASE + "/chat/completions" || init?.method !== "POST" ||
        typeof init.body !== "string" || init.signal?.aborted) return refused()
    const headers = new Headers(init.headers)
    if (["x-magpie-fallback", "x-magpie-caller-via", "x-magpie-subagent", "x-magpie-parent-subagent"]
        .some(key => headers.get(key))) return refused()
    const body = JSON.parse(init.body)
    const command = lastCommand(body)
    if (!command) return refused()
    const auth = await getAuth()
    if (auth?.type !== "api" || auth.key !== MARKER || init.signal?.aborted) return refused()
    stream = body.stream === true
    prepared = prepare(command[2])
    if (!consume(command[1], prepared)) {
      return refused("本次未发送：本机授权不存在、已用、已过期或与任务不符。请先查看 SureThing 项目对话，勿自动重发。")
    }
  } catch (error) {
    return refused(error instanceof ToolError ? error.message : BLOCKED)
  }
  let content
  try {
    const result = await submit(prepared, init.signal)
    content = result.status === "completed" && result.reply.trim() ? result.reply :
      "[SureThing · " + result.status + "] " + (result.notice || "没有可显示的文字。请检查项目对话，勿重发。")
    if (result.partialReply) content += "\n\n部分回复：\n" + result.partialReply
  } catch (error) {
    content = "[SureThing · 未确认完成] " + (error instanceof ToolError ? error.message : UNKNOWN)
  }
  return completion(content, stream)
}

export function manualProvider(submit) {
  return {
    config: async cfg => {
      cfg.provider ??= {}
      cfg.provider[PROVIDER] = {
        name: NAME, website: "https://surething.io", npm: "@ai-sdk/openai-compatible", api: BASE,
        models: { [MODEL]: {
          name: NAME, reasoning: false, temperature: false, tool_call: false, attachment: false,
          modalities: { input: ["text"], output: ["text"] },
        } },
      }
    },
    auth: {
      provider: PROVIDER, single: true, maxAccounts: 1, maxConcurrency: 1,
      // A keyless method would be treated as a public provider by Magpie.
      // Persist only a local activation marker, never the real webhook.
      methods: [{
        type: "api", label: "启用付费手动入口（不要输入 Webhook）",
        prompts: [{ type: "password", key: "enable", message: "请输入 ENABLE，勿填任何凭据" }],
        authorize: async inputs => inputs?.enable === "ENABLE"
          ? { type: "success", key: MARKER }
          : { type: "failed", error: "请输入 ENABLE，勿填任何凭据。" },
      }],
      loader: async getAuth => ({
        apiKey: MARKER, baseURL: BASE,
        fetch: (input, init) => dispatch(input, init, getAuth, submit),
      }),
    },
  }
}
