import { createHmac, randomBytes } from "node:crypto"
import { lstatSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { request, ToolError } from "./request.mjs"

const TTL = 120_000
const home = () => join(homedir(), ".magpie-surething-approvals")

// The local user, plugins and terminal are trusted. On Windows use the
// private user profile's ACL; chmod is not a Windows access control.
function privatePath(path, directory) {
  const st = lstatSync(path)
  if (!(directory ? st.isDirectory() : st.isFile() && st.size === 0 && st.nlink === 1) ||
      (process.platform !== "win32" && (st.uid !== process.getuid() || st.mode & 0o077))) {
    throw new ToolError("授权目录或文件不安全，请检查本机用户权限。")
  }
  return st
}

// Even the filename carries neither the URL, nonce nor approved text.
// A different task or a rotated webhook cannot redeem the same grant.
function file(dir, nonce, { body, url }) {
  const id = createHmac("sha256", url.href).update(nonce).update(body).digest("hex")
  return join(dir, "grant-" + id)
}

export function prepare(text) {
  if (process.env.SURETHING_MODEL !== "manual" || typeof text !== "string" ||
      text !== text.trim() || /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/u.test(text)) {
    throw new ToolError("仅在手动模式下接受单行纯文本，不要带首尾空格或控制字符。")
  }
  return request({ text, confirm: true })
}

export function issue(prepared) {
  const dir = home()
  mkdirSync(dir, { mode: 0o700, recursive: true })
  privatePath(dir, true)
  for (const name of readdirSync(dir)) {
    if (!/^grant-[0-9a-f]{64}$/.test(name)) continue
    const path = join(dir, name)
    try {
      const age = Date.now() - privatePath(path, false).mtimeMs
      if (age >= TTL) unlinkSync(path)
    } catch { /* Another caller may have redeemed it. */ }
  }
  const nonce = randomBytes(16).toString("hex")
  writeFileSync(file(dir, nonce, prepared), "", { mode: 0o600, flag: "wx" })
  return nonce
}

export function consume(nonce, prepared) {
  try {
    const dir = home()
    privatePath(dir, true)
    const path = file(dir, nonce, prepared)
    const issued = Math.floor(privatePath(path, false).mtimeMs)
    // Exactly one contender, including across hosts or after a restart,
    // can unlink this unique file. Never recreate it on any later failure.
    unlinkSync(path)
    const age = Date.now() - issued
    return age >= 0 && age < TTL
  } catch {
    return false
  }
}
