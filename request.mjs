export class ToolError extends Error {}

function endpoint() {
  const raw = process.env.SURETHING_WEBHOOK_URL
  const host = process.env.SURETHING_WEBHOOK_HOST?.trim().toLowerCase()
  if (!raw || !host) {
    throw new ToolError("未启用：请在本机配置 SURETHING_WEBHOOK_URL 和 SURETHING_WEBHOOK_HOST，再重启 Magpie。不要在对话中发送凭据。")
  }
  // The public contract specifies no fixed deployment hostname or URL path.
  // Pin the exact origin from the user's generated URL; never accept it as a tool argument.
  let url
  try { url = new URL(raw) } catch { /* URL errors may include the credential. */ }
  if (!url || !/^https:\/\//i.test(raw) || /[\s\\#\x00-\x1f\x7f]/.test(raw) ||
      !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*surething\.io$/.test(host) ||
      url.hostname !== host || url.port || url.username || url.password ||
      (url.pathname === "/" && !url.search) || url.searchParams.has("stream")) {
    throw new ToolError("Webhook 地址无效或与指定主机不符。请在本机检查官方生成的 HTTPS 地址和主机名。")
  }
  return url
}

function requestBody(args) {
  // Magpie passes JSON Schema through to MCP clients. The tool checks it.
  if (!args || typeof args !== "object" || Array.isArray(args) ||
      Object.keys(args).some(key => key !== "text" && key !== "confirm") ||
      !Object.hasOwn(args, "text") || typeof args.text !== "string" || !args.text.trim()) {
    throw new ToolError("仅接受非空的 text 和明确的 confirm，不接受地址、密钥或其他参数。")
  }
  if (!Object.hasOwn(args, "confirm") || args.confirm !== true) {
    throw new ToolError("尚未发送。请先向用户确认本次任务原文、应用权限和积分消耗，再传入 confirm: true。")
  }
  if (args.text.length > 32_000 || [...args.text].length > 16_000) {
    throw new ToolError("消息超过 16,000 个字符，未发送。请先缩短消息。")
  }
  const body = JSON.stringify({ text: args.text })
  if (new TextEncoder().encode(body).length > 256 * 1024) {
    throw new ToolError("请求超过 256 KB，未发送。")
  }
  return body
}

// Never relay raw errors, server messages, response metadata, or a reflected URL.
export function containsCredential(text, url) {
  return text.includes(process.env.SURETHING_WEBHOOK_URL) ||
    text.includes(url.href) || text.includes(url.pathname + url.search)
}

export function request(args) {
  const body = requestBody(args)
  const url = endpoint()
  if (containsCredential(args.text, url)) throw new ToolError("任务包含 Webhook 凭据，未发送。")
  return { body, url }
}
