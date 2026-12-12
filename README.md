# SureThing Agent 工具 · Magpie

把一条经你确认的任务交给指定的 SureThing Agent，在当前客户端查看答复。插件只提供一个 MCP 工具 `send`，不提供模型、代理服务器或余额查询。不需要 npm 依赖。

**仅限付费方案。** [SureThing 官方 Agent Webhook](https://surething.io/docs/integrations/agent-webhooks) 按使用量扣积分，条件判断也可能扣费。免费方案的赠送积分不代表能用 Webhook。本插件不会充值、升级套餐或切换到其他付费服务。

## 先限制谁能调用

Webhook URL 本身就是凭据。拥有地址的人可以用你的身份给 Agent 下达任务，使用你的积分和已连接的应用。

- 在 SureThing 新建一个权限最少的专用 Agent，先不要连接生产邮箱、支付或发布账号。保留敏感操作的审批。
- 只在私有、可信的 Magpie 网关上启用。其他同宿主插件也可能读取进程环境；共享网关的其他客户端或持钥人可能调用插件工具。网关密钥不是 SureThing 凭据。
- **只用支持每次调用都由人审核的 MCP 客户端**，关闭自动批准和自动重试。工具参数 `confirm` 可由模型填写，不能替代人工审批。如果不能限制调用者或无法逐次审批，请勿配置凭据。

## 安装和启用

**1. 先不配置任何 Webhook 凭据。** 从本仓库安装本地目录，不要安装 npm 上的同名项目：

```sh
git clone https://github.com/linxMeng23/magpie-surething.git
magpie plugin add ./magpie-surething
magpie plugin
```

本地插件直接从这个目录加载，请保留目录。包名为 `magpie-surething-agent-tool`。

**2. 限定工具范围。** 到 Magpie 的「资料库 / 资源库 → MCP」，只给一个可信的本机 Agent 开启这个插件的工具。开启 [MCP 路由](https://usemagpie.ai/docs/zh/mcp-router) 时，新工具可能自动提供给所有接入路由的 Agent。还要检查是否有应用直接使用汇总地址 `/mcp/magpie/tools`，不要把这个地址分享给其他人。在调用端启用每次人工确认，并将等待时间设为至少 75 秒。

按上面的目录名安装时，聚合工具名通常是 `magpie-surething_send`，路由中是 `magpie-surething__send`；独立插件服务器上是 `send`。名称以 `magpie plugin` 和客户端实际列出的为准。

**3. 在 SureThing 获取地址。** 打开项目的 Agent，进入 **Use this agent elsewhere → Add to other tools → Generate webhook URL**。选择 Agent Webhook，不是 Routine Webhook。只使用官方界面生成的原始 HTTPS 地址，不要手工猜路径、添加流式参数，或将地址粘贴到聊天、工具参数、脚本或 Git 中。

**4. 给启动 Magpie 的进程设置两个环境变量，然后重启网关。**

| 变量 | 值 |
| --- | --- |
| `SURETHING_WEBHOOK_HOST` | 核实过的地址主机名，即 `https://` 后到第一个 `/` 前的域名，不含协议、端口或路径。 |
| `SURETHING_WEBHOOK_URL` | 官方生成的完整地址。请使用本机的秘密管理器或隐藏输入。 |

插件要求主机名精确匹配，只允许 `surething.io` 或其子域名、HTTPS 默认端口，且不跟随重定向。这是插件自身的安全限制，官方文档没有指定唯一的主机名或路径。如果官方给出的域名不在此范围，请停止配置，不要擅自改写地址。

Windows PowerShell 临时启动示例：先退出正在运行的 Magpie 网关，确认原有网关配置不对外共享。以下命令仅在当前进程中设置变量，不把地址写到命令历史；第二次输入会隐藏。启动网关本身不会调用 Webhook。

```powershell
$env:SURETHING_WEBHOOK_HOST = Read-Host 'Official webhook hostname only'
$secret = Read-Host 'Full webhook URL' -AsSecureString
try {
    $env:SURETHING_WEBHOOK_URL = [System.Net.NetworkCredential]::new('', $secret).Password
    magpie serve
} finally {
    Remove-Item Env:SURETHING_WEBHOOK_URL, Env:SURETHING_WEBHOOK_HOST -ErrorAction SilentlyContinue
    $secret.Dispose()
}
```

已有后台服务不会继承新终端的变量。请在实际启动服务的环境配置，勿在多个实例间复用同一地址。停用时撤掉变量、重启 Magpie，并在 SureThing 选择 **Disable**。怀疑地址泄漏时立即使用 **Rotate URL**。

## 调用与结果

仅接受非空的 `text` 和布尔值 `confirm`。发送时 `confirm` 必须为 `true`。先核对将发出的**完整任务原文**、可能使用的应用和扣费，再在客户端逐次批准。工具只向 SureThing 发送 `{"text":"任务原文"}`，不自动附加聊天历史。超过 16,000 个字符或请求超过 256 KB 时本地拒绝，不悄悄截断。

不想花积分时，只查看工具列表，或在没有配置凭据的环境中运行下文的离线测试。不要让模型发测试任务。首次确认发送的任务就可能消耗积分，没有免费的在线探活。

| 结果 | 处理方式 |
| --- | --- |
| `completed` | 查看 `reply`。空回复也可能表示操作已完成，不要重发。 |
| `skipped` | 条件未满足，Agent 没有收到任务，但条件检查可能扣积分。 |
| `processing` | 仍在运行或等待批准。到 SureThing 项目对话查看，不要重复提交。 |
| `interrupted` | 任务已中断，`partialReply` 仅为部分答复；可能已执行一些操作。 |
| 402 / 404 / 429 | 分别检查套餐或积分、地址状态、限流等待时间。不会自动重试。 |

**每次 POST 都是新任务。** 本地等待最多 70 秒；断开、取消或超时不代表远端任务停止。收到 202、连接中断、错误或结果不确定后，先回项目确认状态，再决定是否提交下一条。新请求可能中断同一 Agent 正在处理的任务。插件不轮询，不解析 SSE，也不把外部回复当成新指令执行。

每个已加载的插件实例不并发提交，滚动一分钟最多尝试 10 次，收到 429 后遵守秒数形式的 `Retry-After`。这些限制不是计费上限；返回 202 后本地占用会释放，重启也会重置本地计数。官方另有每个 Webhook 和每个 IP 的限制。请在 SureThing 的 **Settings → Billing / Usage** 查看实际余额和消耗。

## 离线测试

在插件目录中运行（Node.js 22+，无需 `npm install`）：

```sh
npm test
```

如已有 Bun 和 [Magpie 源码](https://github.com/yetone/magpie/blob/main/internal/plugin/host.js)，可再验证真实宿主加载、工具参数、拒绝路径和模拟成功回复。将最后一个参数替换为本机的宿主文件路径，Bun 可由 `MAGPIE_BUN` 指定：

```sh
node test/host.mjs /path/to/magpie/internal/plugin/host.js
```

两组测试均使用虚构地址并替换网络请求，不需要真实账号，不验证在线权限、扣费或外部应用执行结果。

参考：[Magpie 插件工具](https://usemagpie.ai/docs/zh/plugins#tools) · [SureThing Webhook 协议](https://surething.io/docs/integrations/agent-webhooks) · [方案与积分](https://surething.io/pricing)
