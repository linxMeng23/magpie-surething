import { createInterface } from "node:readline/promises"
import { issue, prepare } from "./grant.mjs"
import { ToolError } from "./request.mjs"

async function approve() {
  if (!process.stdin.isTTY || !process.stdout.isTTY || process.argv.length !== 2) {
    throw new ToolError("请直接在本地交互终端运行 node approve.mjs，不接受参数、管道或重定向。")
  }
  const tty = createInterface({ input: process.stdin, output: process.stdout })
  try {
    const text = await tty.question("本次单行任务（不要输入凭据）：")
    const prepared = prepare(text)
    console.log("此任务可能扣费，并允许该 Agent 使用已连接应用：\n" + JSON.stringify(text))
    const answer = await tty.question("核对无误且确认后输入 SEND，其他输入取消：")
    if (answer !== "SEND") throw new ToolError("已取消，未授权。")
    const nonce = issue(prepared)
    console.log("尚未发送。120 秒内仅在本机 SureThing Agent 的聊天框中原样发送下一行一次：")
    console.log("SURETHING " + nonce + " " + text)
  } finally {
    tty.close()
  }
}

approve().catch(error => {
  console.error(error instanceof ToolError ? error.message : "本地授权失败，请检查用户目录和权限。")
  process.exitCode = 1
})
