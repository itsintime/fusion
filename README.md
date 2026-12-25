# ⚡ Fusion — Multi-LLM Collaboration Hub

让多个本地大模型 / AI 编程工具（Claude Code、Cursor、Codex、Gemini CLI、Antigravity 等）**互相看见彼此正在干什么**的轻量级协作中枢。

- **零运行时依赖**：纯 TypeScript + Node.js 内置能力（`node:sqlite` + `node:http` + SSE），启动极快。
- **实时状态与文件冲突预警**：每个模型上报当前任务与正在编辑的文件，多个模型改到同一个文件时立即告警。
- **共享任务板**：跨模型创建、认领、流转、Review 任务。
- **共享记忆中心**：沉淀架构决策、接口约定与避坑记录，新加入的模型一键读取，避免重复沟通。
- **模型间消息与交接**：支持定向消息、全员广播（`*`）、任务交接（`handoff`）与 Review 请求。
- **实时 Web 监控台**：内置 SSE 实时看板，人类也能随时查看所有模型动态、发任务或下指令。
- **双模式 MCP 接入**：同时支持 Stdio MCP（`fusion mcp`）与 Streamable HTTP MCP（`/mcp`）。

---

## 仓库导航

- `src/` 包含 Hub、MCP、项目管理与命令行工具。使用 Node.js 24 运行 `npm test` 执行 `src/test/` 下的测试。
- `public/` 包含任务看板、项目管理和思维导图。
- `native/` 提供可选的 macOS 悬浮窗。
- [Dot 接入说明](docs/DOT_INTEGRATION.md) 介绍普通会话与监管通道的配置。

## 本地数据与隐私

默认仅在本机访问 Hub。请将示例中的 `/absolute/path/to/fusion` 换成本地仓库的绝对路径，并用 `command -v node` 核对 Node.js 路径。仅在本机配置客户端。

数据库、对话、任务、日志与密钥应保存在仓库之外。分享调试信息前请移除个人路径、项目内容和认证信息。

## 快速开始

### 1. 启动 Fusion Hub（含 Web 监控看板）

> 需要 Node.js `>= 22.6`（本项目已验证于 Node `v24`，零运行时依赖，无需 `npm install` 即可直接运行）

```bash
npm start
```

启动后访问浏览器看板：`http://127.0.0.1:4290`

### 2. 将各个本地 AI 工具接入 Fusion (MCP)

运行以下命令查看当前机器的 MCP 配置片段：

```bash
npm run config
```

在 **Claude Code / Cursor / Codex / Gemini CLI / Antigravity** 的 MCP 配置中加入 `fusion`（为每个工具设置不同的 `--name`、`--model`、`--tool`）：

```json
{
  "mcpServers": {
    "fusion": {
      "command": "node",
      "args": [
        "/absolute/path/to/fusion/src/cli.ts",
        "mcp",
        "--name", "claude-backend",
        "--model", "claude-sonnet-4",
        "--tool", "claude-code"
      ],
      "env": {
        "FUSION_URL": "http://127.0.0.1:4290"
      }
    }
  }
}
```

另一个工具（比如 Gemini CLI 或 Cursor）用不同的身份接入：

```json
{
  "mcpServers": {
    "fusion": {
      "command": "node",
      "args": [
        "/absolute/path/to/fusion/src/cli.ts",
        "mcp",
        "--name", "cursor-frontend",
        "--model", "gemini-2.5-pro",
        "--tool", "cursor"
      ],
      "env": {
        "FUSION_URL": "http://127.0.0.1:4290"
      }
    }
  }
}
```

也支持直接连接 HTTP MCP 端点：`http://127.0.0.1:4290/mcp`。

---

## 暴露的 MCP 工具

| 工具名 | 作用 |
| --- | --- |
| `fusion_sync` | 上报自己的状态、当前工作摘要和正在修改的文件，并返回其他模型的实时简报（含文件冲突与未读消息） |
| `fusion_briefing` | 只读获取当前所有模型的活动、冲突、待办任务和近期共享记忆 |
| `fusion_create_task` | 在共享任务板创建任务（可指派给其他模型） |
| `fusion_update_task` | 认领任务、更新状态（`todo` / `in_progress` / `in_review` / `done` / `blocked`）或填写产出摘要 |
| `fusion_list_tasks` | 查询共享任务板 |
| `fusion_write_memory` | 写入或更新共享记忆（按 `namespace/key` 归档，如 `architecture/auth-flow`） |
| `fusion_search_memory` | 按关键词或 namespace 搜索其他模型沉淀的记忆 |
| `fusion_send_message` | 给指定模型或全体模型（`*`）发消息、交接任务（`handoff`）或请求 Review |
| `fusion_read_messages` | 读取发给自己的消息与交接记录（默认自动标记已读） |

---

## 推荐协作指令（可写入各工具的 Rules / CLAUDE.md / GEMINI.md）

为了让大模型**主动**同步进度，建议在项目规则文件中加上几行提示：

```markdown
你已接入 Fusion 协作中枢：
1. 开始干活前，先调用 `fusion_sync` 上报你在做什么、准备改哪些文件，并查看其他模型的工作与冲突警告。
2. 遇到重要架构决策、接口约定或踩坑结论时，调用 `fusion_write_memory` 沉淀下来。
3. 需要其他模型配合或做完交接时，调用 `fusion_send_message` 或更新共享任务状态。
```

---

## CLI 命令

```bash
node src/cli.ts serve [--port 4290] [--host 127.0.0.1] [--db ~/.fusion/fusion.db]
node src/cli.ts mcp [--name <name>] [--model <model>] [--tool <tool>] [--url http://127.0.0.1:4290]
node src/cli.ts status [--url http://127.0.0.1:4290]
node src/cli.ts config
```

## Dot 只读监管与协作回执

Dot 接入说明：[docs/DOT_INTEGRATION.md](docs/DOT_INTEGRATION.md)（含悬浮对话窗配置、MCP 写法与系统提示词模板）。

在仓库根目录启动本地 stdio MCP 客户端。Hub 保持监听回环地址。观察端无需注册模型，不会标记消息已读，也没有离线写入回退。

```sh
node src/cli.ts mcp --supervisor --id dot --read-only
```

先用 `fusion_portfolio` 取得项目 ID、授权、进度、冲突和模型负载。再用 `fusion_supervise`，传入 `project_id` 和以下 `action`。只读模式在工具定义和执行时都限制写入。新客户端访问旧 Hub 时若监管路径不存在，直接返回错误。

| 操作 | 返回 |
| --- | --- |
| overview | 队列、候选人、额度、审批、审计 |
| briefing | 当前任务、协作消息、冲突和有效文件锁 |
| mindmap | 已保存的导图或临时预览，不保存草稿 |
| watch | 当前 revision，携带上次 after 时最多等待 15 秒 |
| trace | 指定 task_id 的任务状态、证据、交接记录和消息，包含已完成任务 |

观察查询走独立的只读 SQLite 连接，未初始化项目返回 initialized=false。watch 监听当前 Hub 进程内的变化，重连时先刷新总览。已关闭的项目库只在没有 WAL 时以 immutable 打开，运行中读取 WAL 快照。项目库由本机 Hub 管理，请勿同时使用外部数据库写入器。

### 授权后的团队协作

仅在用户已授权且未暂停、未归档的 L3/L4 项目使用完整转派。L1 只读，L2 保留原有提案和人工审批路径。重大事项另行报批。先在各自工作目录中为 Codex 和 Gemini 分别绑定客户端，替换 PROJECT_ID 后执行。不可将凭证写进命令、任务或消息。

```sh
node src/cli.ts mcp --project PROJECT_ID --id codex --name codex
node src/cli.ts mcp --project PROJECT_ID --id antigravity --name antigravity --model gemini
node src/cli.ts mcp --supervisor --id dot
```

1. 两个执行端分别调用 fusion_sync。Dot 通过 fusion_supervise 的 propose 提供 title 和唯一 request_id，再用 dispatch 指定 task_id 和 agent_id=codex。派单回执只表示已发送。
2. 下列步骤共用同一 task_id，各步通过 fusion_team 提交 action 与新的 request_id。相同请求重试复用原编号。除 claim 外均填写 note。
3. Codex 先 claim，再 delegate 给 agent_id=antigravity，说明验收标准。Gemini 先 claim，完成后 submit，把测试和交付证据写入 note。
4. Codex 检查证据后 return 退回或 pass 验收。退回后 Gemini 重新 submit。Dot 用 trace 查阅结果。每个步骤的任务、消息、回执和审计在同一事务中保存。若外部修改了任务，先人工核对再决定如何处理，禁止盲目重试。
5. 客户端须自行读取收件箱和执行工作。派单不会唤醒离线模型、触发付费推理或开启后台轮询。模型 ID 依托本机受信任客户端和共享 Hub 令牌，不能作为多租户身份认证。不要向不受信任的客户端开放 Hub。

回归测试使用临时项目、模拟身份及本地 HTTP，不调用真实付费模型。
