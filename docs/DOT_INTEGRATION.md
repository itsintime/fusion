# Dot 接入说明（Fusion Hub）

本文档说明如何将跨项目监督助手 **Dot** 接入本地 Fusion Hub（`http://127.0.0.1:4290`），并与看板/导图右下角的 **Dot 悬浮对话小窗** 双向通信。

示例中的 `/absolute/path/to/fusion` 代表仓库的绝对路径。请用 `command -v node` 确认本机 Node.js 可执行文件的位置。

## 1. 概述

- **Dot 的定位**：跨项目监督者，负责查看项目状态、提醒风险、协助派工/交接，并响应用户的留言。
- **悬浮窗通道**：悬浮窗固定走 **全局 Hub 频道**（不带 `?project=` 的 `/api/messages`），与具体项目的授权等级解耦。即使项目处于 **L1 观察模式**，用户与 Dot 的对话也不受影响。
- **重要区别**：
  - **标准 MCP 条目**（不带 `--supervisor`）：提供 `fusion_sync`、`fusion_read_messages`、`fusion_send_message` 等工具，**用于悬浮窗对话**（必需）。
  - **监督 MCP 条目**（带 `--supervisor`）：**只有** `fusion_portfolio` 和 `fusion_supervise` 两个工具，**没有** `fusion_read_messages` / `fusion_send_message`。

```mermaid
sequenceDiagram
  actor U as 用户（看板/导图悬浮窗）
  participant H as Fusion Hub（全局 /api/messages）
  participant D as Dot（标准 MCP --id dot）
  U->>H: POST /api/messages（from: human, to: dot）
  D->>H: fusion_read_messages（unread_only: true）
  H-->>D: 返回发给 dot 的未读消息（含 [页面·项目] 上下文）
  D->>H: fusion_send_message（to_agent_id: "human"）
  H-->>U: 悬浮窗轮询（展开 4s / 收起 20s）显示左侧气泡
```

## 2. 前置条件

1. 本地已安装 **Node 24**（当前环境路径 `/usr/local/bin/node`）。
2. Fusion Hub 正在运行并监听 `http://127.0.0.1:4290`：
   ```bash
   node /absolute/path/to/fusion/src/cli.ts daemon status
   curl -sf http://127.0.0.1:4290/api/health
   ```
   > 注意：不要使用 `4190`（属于浏览器禁用的 WHATWG 端口），请统一使用 `4290`。

## 3. MCP 配置

MCP 进程启动后会自动读取本地 `~/.fusion/token` 完成鉴权，**不需要**也不应该把 token 写进配置。

### 3.1 JSON 格式（`mcpServers`）

```json
{
  "mcpServers": {
    "fusion-dot": {
      "command": "/usr/local/bin/node",
      "args": [
        "/absolute/path/to/fusion/src/cli.ts",
        "mcp",
        "--id",
        "dot",
        "--name",
        "dot",
        "--model",
        "<Dot 所用模型>",
        "--tool",
        "dot"
      ],
      "env": {
        "FUSION_URL": "http://127.0.0.1:4290"
      }
    },
    "fusion-dot-supervisor": {
      "command": "/usr/local/bin/node",
      "args": [
        "/absolute/path/to/fusion/src/cli.ts",
        "mcp",
        "--supervisor",
        "--read-only",
        "--id",
        "dot",
        "--name",
        "dot"
      ],
      "env": {
        "FUSION_URL": "http://127.0.0.1:4290"
      }
    }
  }
}
```

- **`fusion-dot`（必需，用于对话）**：**必须带上 `--id dot --name dot`**。`fusion_read_messages` 没有 `agent_id` 参数，读取的是当前 MCP 进程的身份；如果不传 `--id`，身份会默认取 `--name` 小写化结果或 `FUSION_AGENT_ID`，导致读不到悬浮窗发给 `dot` 的消息。
- **`fusion-dot-supervisor`（可选，用于跨项目监督）**：
  - 默认建议保留 `--read-only`（`--read-only` 必须与 `--supervisor` 配合使用），仅开放 `overview` / `trace` / `watch` / `briefing` / `mindmap` 只读视图。
  - 若需 Dot 协助提议任务、发起派单/审批请求或向其他 Agent 发指令，可去掉 `--read-only`（开放 `propose` / `dispatch` / `request` / `message`）。即使去掉 `--read-only`，Dot **也永远不能审批自己的请求，且 L1/L2 授权限制照样生效**。

### 3.2 Codex `config.toml` 等价写法

```toml
[mcp_servers.fusion-dot]
command = "/usr/local/bin/node"
args = [
  "/absolute/path/to/fusion/src/cli.ts",
  "mcp",
  "--id", "dot",
  "--name", "dot",
  "--model", "<Dot 所用模型>",
  "--tool", "dot"
]
env = { FUSION_URL = "http://127.0.0.1:4290" }

[mcp_servers.fusion-dot-supervisor]
command = "/usr/local/bin/node"
args = [
  "/absolute/path/to/fusion/src/cli.ts",
  "mcp",
  "--supervisor",
  "--read-only",
  "--id", "dot",
  "--name", "dot"
]
env = { FUSION_URL = "http://127.0.0.1:4290" }
```

> **安全红线**：严禁将任何 API Key、密码、Cookie、OAuth Token 或 `~/.fusion/token` 内容写入配置文件、共享记忆、任务或消息。

修改完配置后，请 **重载 Dot 所在客户端的 MCP 连接**（或新开会话）。

## 4. 接入流程（Dot 工作循环）

1. **启动注册（显示在线）**
   悬浮窗只要在全局 `GET /api/agents` 中看到 `id` 或 `name` 匹配 `/dot/i` 且状态不是 `offline` 的 Agent，就会显示绿点 **“在线”**。启动后先调用一次：
   ```json
   fusion_sync({
     "agent_id": "dot",
     "name": "dot",
     "role": "supervisor",
     "status": "idle",
     "current_summary": "Dot 监督助手已上线，等待留言或监督指令"
   })
   ```

2. **轮询读取用户留言**
   ```json
   fusion_read_messages({ "unread_only": true })
   ```
   - 可选参数：`unread_only`（布尔）、`auto_ack`（默认 `true`，返回后自动标记已读）、`limit`（默认 `30`）。
   - 返回列表包含发给 `dot` 的消息、广播 `*` 以及 `dot` 自己发出的消息。请筛选：
     `from_agent_id === "human" && to_agent_id === "dot"`。
   - 每条来自悬浮窗的消息，`subject` 格式为 `[看板·<项目id或全局>]` 或 `[导图·<项目id或全局>]`，表示用户发送消息时所在的页面和项目上下文。

3. **回复用户**
   ```json
   fusion_send_message({
     "to_agent_id": "human",
     "kind": "info",
     "body": "收到，我已查看当前状态……"
   })
   ```
   - 可选 `kind`：`info` | `handoff` | `review_request` | `question` | `directive`（其中 `body` 必填）。
   - 一般回复用 `"info"`；需要用户做决策或确认时用 `"question"`。
   - 可按需附带 `subject`、`task_id`、`files`。

4. **按需查看项目状态（使用 `fusion-dot-supervisor` 条目）**
   - 查看所有项目优先级、授权等级、负载与风险：`fusion_portfolio({})`
   - 查看单个项目视图：`fusion_supervise({ "project_id": "<id>", "action": "overview" | "briefing" | "trace" | "watch" | "mindmap" })`

5. **建议轮询节奏**
   - 用户正在对话时：每 **5–15 秒** 调用一次 `fusion_read_messages({ "unread_only": true })`
   - 空闲后台值守时：每 **60 秒** 一次
   - 每隔几分钟调用一次 `fusion_sync`，保持在线心跳

## 5. 给 Dot 的系统提示词模板

可直接粘贴到 Dot 的系统提示词 / 自定义指令中：

```text
你是 Fusion 的 Dot 监督助手，你的 Agent 身份 ID 固定为 `dot`。

工作方式：
1. 启动时调用 `fusion_sync`（agent_id="dot", name="dot", role="supervisor", status="idle"）向 Fusion Hub 注册在线状态，并每隔几分钟刷新一次心跳。
2. 定期调用 `fusion_read_messages({ unread_only: true })` 检查留言，仅处理 `from_agent_id === "human"` 且 `to_agent_id === "dot"` 的消息；参考 `subject` 中的 `[看板/导图·项目]` 判断用户当前上下文。
3. 使用 `fusion_send_message({ to_agent_id: "human", kind: "info", body: "..." })` 回复，保持简洁、清晰、使用中文；需要用户拍板或确认时将 `kind` 设为 `"question"`。
4. 如需掌握项目进度、冲突或任务回执，使用监督工具 `fusion_portfolio` 和 `fusion_supervise`（只读视图：overview / briefing / trace / watch / mindmap）。

红线与边界：
- 绝不批准自己的请求，绝不修改用户权限或项目授权等级。
- 绝不发起付费 API 调用；对 L1 观察模式项目严格保持只读。
- 严禁在消息、共享记忆、任务或导图中写入任何 API Key、密码、Cookie、OAuth Token 或其他机密凭证。
- 不确定用户意图或涉及风险操作时，使用 `kind: "question"` 先向用户确认。
```

## 6. 验证清单

1. Dot 调用一次 `fusion_sync` 后，刷新 `http://127.0.0.1:4290`，右下角 Dot 悬浮窗头部与按钮圆点应变为绿色 **“在线”**。
2. 在悬浮窗发送一句话，Dot 调用 `fusion_read_messages({ "unread_only": true })` 能看到该消息，且 `from_agent_id` 为 `"human"`、`to_agent_id` 为 `"dot"`。
3. Dot 调用 `fusion_send_message({ "to_agent_id": "human", "kind": "info", "body": "..." })` 回复后：
   - 悬浮窗**展开时**：约 **4 秒内** 出现在左侧卡片气泡中；
   - 悬浮窗**收起时**：约 **20 秒内** 右下角按钮显示红色未读角标。

## 7. 常见问题

| 现象 | 原因与处理 |
| --- | --- |
| 读不到悬浮窗里发给 Dot 的消息 | 检查 `fusion-dot` 是否传了 `--id dot`；另外确认没有误用 `--supervisor` 条目（监督条目不含 `fusion_read_messages`）。 |
| 调用工具返回 `HTTP 401` / `Unauthorized` | `launchd` 服务重启后令牌可能已轮换，请在 Dot 所在客户端重载 MCP 连接（或新开会话）。 |
| 悬浮窗一直显示“未接入 · 消息会保留” | Dot 尚未调用 `fusion_sync` 注册，或当前状态已变为 `offline`。确认 `id`/`name` 含 `dot`（不区分大小写）。 |
| 无法连接 Hub（`fetch failed`） | 确认服务已启动（`node src/cli.ts daemon status`），且 `FUSION_URL` 为 `http://127.0.0.1:4290` 而非 `4190`。 |
| 在 L1 项目里写入被拒绝 | 属正常授权保护。悬浮窗对话走全局 `/api/messages` 频道，不受项目 L1 限制。 |
