import type { FusionStore } from "./store.ts";
import type { MindMapNode } from "./types.ts";
import {
  isKeychainRef,
  macOsKeychain,
  parseKeychainAccount,
  type KeychainAdapter,
} from "./keychain.ts";

export interface NormalizedTokenUsage {
  input: number;
  cache_write: number;
  reasoning: number;
  output: number;
  cache_read: number;
}

/**
 * Splits OpenAI / DeepSeek compatible usage payloads into strictly non-overlapping
 * additive token dimensions: input, cache_write, reasoning, output, cache_read.
 */
export function normalizeTokenUsage(raw: unknown): NormalizedTokenUsage | null {
  if (!raw || typeof raw !== "object") return null;
  const u = raw as Record<string, unknown>;
  const num = (v: unknown) =>
    typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : 0;

  const promptDetails =
    u.prompt_tokens_details && typeof u.prompt_tokens_details === "object"
      ? (u.prompt_tokens_details as Record<string, unknown>)
      : {};
  const completionDetails =
    u.completion_tokens_details && typeof u.completion_tokens_details === "object"
      ? (u.completion_tokens_details as Record<string, unknown>)
      : {};

  const promptTokens = num(u.prompt_tokens ?? u.input_tokens);
  const completionTokens = num(u.completion_tokens ?? u.output_tokens);

  const rawCacheRead = num(
    u.prompt_cache_hit_tokens ?? promptDetails.cached_tokens ?? u.cache_read_input_tokens
  );
  const rawCacheWrite = num(
    u.cache_creation_input_tokens ?? promptDetails.cache_write_tokens
  );

  const cache_read = promptTokens > 0 ? Math.min(rawCacheRead, promptTokens) : rawCacheRead;
  const cache_write =
    promptTokens > 0 ? Math.min(rawCacheWrite, Math.max(0, promptTokens - cache_read)) : rawCacheWrite;

  const hasExplicitMiss = typeof u.prompt_cache_miss_tokens === "number";
  const input = hasExplicitMiss
    ? num(u.prompt_cache_miss_tokens)
    : Math.max(0, promptTokens - cache_read - cache_write);

  const rawReasoning = num(completionDetails.reasoning_tokens ?? u.reasoning_tokens);
  const reasoning = completionTokens > 0 ? Math.min(rawReasoning, completionTokens) : rawReasoning;
  const output = Math.max(0, completionTokens - reasoning);

  if (input + cache_write + reasoning + output + cache_read === 0) return null;
  return { input, cache_write, reasoning, output, cache_read };
}

export function resolveApiKey(
  rawKey: string,
  provider: string,
  keychain?: KeychainAdapter | null
): string {
  const trimmed = (rawKey || "").trim();
  if (trimmed.startsWith("env:")) {
    const varName = trimmed.slice(4).trim();
    return varName ? process.env[varName] || "" : "";
  }
  if (isKeychainRef(trimmed)) {
    const account = parseKeychainAccount(trimmed);
    const adapter = keychain ?? (macOsKeychain.isAvailable() ? macOsKeychain : null);
    return account && adapter?.isAvailable() ? adapter.get(account) : "";
  }
  if (trimmed) return trimmed;
  if (provider === "deepseek") return process.env.DEEPSEEK_API_KEY || "";
  return process.env.OPENAI_API_KEY || "";
}

export function buildChatCompletionsUrl(baseUrl: string): string {
  const clean = baseUrl.trim().replace(/\/+$/, "");
  if (clean.endsWith("/chat/completions")) return clean;
  if (clean.endsWith("/v1")) return `${clean}/chat/completions`;
  return `${clean}/v1/chat/completions`;
}

function summarizeMindMap(node: MindMapNode, depth = 0): string[] {
  const indent = "  ".repeat(depth);
  const tag = node.assignee ? ` [@${node.assignee}]` : "";
  const lines = [`${indent}- ${node.label}${tag}`];
  for (const child of node.children || []) {
    if (lines.length >= 40) break;
    lines.push(...summarizeMindMap(child, depth + 1));
  }
  return lines;
}

function buildFusionContext(store: FusionStore, selfId: string): string {
  const briefing = store.getBriefing(selfId);
  const lines: string[] = [
    "=== Fusion 多模型实时协作上下文 ===",
    `其他模型 (${briefing.other_agents.length}):`,
  ];
  for (const a of briefing.other_agents.slice(0, 8)) {
    lines.push(
      `- ${a.name} (${a.model}, status=${a.status}${a.role ? `, role=${a.role}` : ""}): ${a.current_summary || "空闲"}`
    );
  }
  if (briefing.active_tasks.length > 0) {
    lines.push("", "进行中/待办任务:");
    for (const t of briefing.active_tasks.slice(0, 10)) {
      lines.push(`- [${t.status}/${t.stage}] ${t.id}: ${t.title}${t.assignee ? ` (@${t.assignee})` : ""}`);
    }
  }
  if (briefing.recent_memories.length > 0) {
    lines.push("", "近期共享记忆:");
    for (const m of briefing.recent_memories.slice(0, 6)) {
      lines.push(`- [${m.namespace}/${m.key}] ${m.title}: ${m.content.slice(0, 180)}`);
    }
  }
  const mm = store.getMindMap();
  if (mm && (mm.children || []).length > 0) {
    lines.push("", "项目思维导图大纲:", ...summarizeMindMap(mm));
  }
  return lines.join("\n");
}

function sanitizeError(errText: string, apiKey: string): string {
  if (!apiKey) return errText;
  return errText.split(apiKey).join("[REDACTED]");
}

export async function testApiModel(
  store: FusionStore,
  modelId: string
): Promise<{ ok: boolean; latency_ms: number; reply?: string; error?: string }> {
  const cfg = store.getApiModelSecret(modelId);
  if (!cfg) {
    throw new Error(`API model '${modelId}' not found`);
  }
  const apiKey = resolveApiKey(cfg.api_key, cfg.provider, store.keychain);
  if (!apiKey) {
    return {
      ok: false,
      latency_ms: 0,
      error: "未配置 API Key（请填写 sk-... 或 env:DEEPSEEK_API_KEY 环境变量）",
    };
  }

  const start = Date.now();
  const url = buildChatCompletionsUrl(cfg.base_url);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: cfg.model,
        messages: [{ role: "user", content: "Reply with OK" }],
        max_tokens: 16,
        stream: false,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const latency_ms = Date.now() - start;
    const text = await res.text();
    if (!res.ok) {
      return {
        ok: false,
        latency_ms,
        error: sanitizeError(`HTTP ${res.status}: ${text.slice(0, 240)}`, apiKey),
      };
    }
    const data = JSON.parse(text) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const reply = data.choices?.[0]?.message?.content?.trim() || "OK";
    store.upsertAgent({
      id: cfg.id,
      name: cfg.name,
      model: cfg.model,
      tool: `${cfg.provider}-api`,
      role: cfg.role,
      status: "idle",
      current_summary: `连通测试通过 (${latency_ms}ms)`,
    });
    return { ok: true, latency_ms, reply };
  } catch (err) {
    return {
      ok: false,
      latency_ms: Date.now() - start,
      error: sanitizeError(err instanceof Error ? err.message : String(err), apiKey),
    };
  }
}

export async function callApiModel(
  store: FusionStore,
  input: {
    modelId: string;
    prompt: string;
    caller?: string;
    task_id?: string;
    include_context?: boolean;
    update_task?: boolean;
  }
): Promise<{
  model_id: string;
  model: string;
  content: string;
  reasoning_content?: string;
  message_id: string;
  usage?: unknown;
}> {
  const cfg = store.getApiModelSecret(input.modelId);
  if (!cfg) {
    throw new Error(`API model '${input.modelId}' not found`);
  }
  const apiKey = resolveApiKey(cfg.api_key, cfg.provider, store.keychain);
  if (!apiKey) {
    throw new Error(
      `API Key missing for '${cfg.name}'. Configure it in Fusion UI or set env:${cfg.provider === "deepseek" ? "DEEPSEEK_API_KEY" : "OPENAI_API_KEY"}.`
    );
  }

  const prompt = input.prompt.trim();
  if (!prompt) {
    throw new Error("'prompt' is required");
  }

  store.upsertAgent({
    id: cfg.id,
    name: cfg.name,
    model: cfg.model,
    tool: `${cfg.provider}-api`,
    role: cfg.role,
    status: "working",
    current_summary: `正在处理：${prompt.slice(0, 60)}`,
  });

  if (input.task_id && input.update_task !== false) {
    store.updateTask(input.task_id, {
      status: "in_progress",
      actor: cfg.id,
    });
  }

  try {
    const sysParts: string[] = [];
    if (cfg.system_prompt) sysParts.push(cfg.system_prompt);
    if (input.include_context !== false) {
      sysParts.push(buildFusionContext(store, cfg.id));
    }

    let userContent = prompt;
    if (input.task_id) {
      const task = store.getTask(input.task_id);
      if (task) {
        userContent = `关联任务 [${task.id}] ${task.title}${task.description ? `\n任务说明: ${task.description}` : ""}\n\n指令:\n${prompt}`;
      }
    }

    const messages: Array<{ role: string; content: string }> = [];
    if (sysParts.length > 0) {
      messages.push({ role: "system", content: sysParts.join("\n\n") });
    }
    messages.push({ role: "user", content: userContent });

    const url = buildChatCompletionsUrl(cfg.base_url);
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: cfg.model,
        messages,
        stream: false,
      }),
      signal: AbortSignal.timeout(90_000),
    });

    const rawText = await res.text();
    if (!res.ok) {
      throw new Error(sanitizeError(`Upstream HTTP ${res.status}: ${rawText.slice(0, 300)}`, apiKey));
    }

    const parsed = JSON.parse(rawText) as {
      choices?: Array<{
        message?: { content?: string; reasoning_content?: string };
      }>;
      usage?: unknown;
    };
    const msg = parsed.choices?.[0]?.message;
    const content = (msg?.content || "").trim() || "(empty response)";
    const reasoning_content = msg?.reasoning_content?.trim() || undefined;
    const normalizedUsage = normalizeTokenUsage(parsed.usage);
    if (normalizedUsage) {
      store.recordTokenUsage({
        agent_id: cfg.id,
        model: cfg.model,
        ...normalizedUsage,
      });
    }

    const savedMsg = store.sendMessage({
      from_agent_id: cfg.id,
      to_agent_id: input.caller?.trim() || "human",
      kind: "info",
      subject: `API 回复 (${cfg.model})`,
      body: content,
      task_id: input.task_id || null,
    });

    if (input.task_id && input.update_task !== false) {
      store.updateTask(input.task_id, {
        status: "in_review",
        result_summary: content.slice(0, 500),
        actor: cfg.id,
      });
    }

    store.upsertAgent({
      id: cfg.id,
      name: cfg.name,
      model: cfg.model,
      tool: `${cfg.provider}-api`,
      role: cfg.role,
      status: "idle",
      current_summary: `已完成最近一次 API 调用 (${cfg.model})`,
    });

    return {
      model_id: cfg.id,
      model: cfg.model,
      content,
      reasoning_content,
      message_id: savedMsg.id,
      usage: parsed.usage,
    };
  } catch (err) {
    const cleanErr = sanitizeError(err instanceof Error ? err.message : String(err), apiKey);
    if (input.task_id && input.update_task !== false) {
      store.updateTask(input.task_id, {
        status: "blocked",
        result_summary: `API 执行失败：${cleanErr.slice(0, 300)}`,
        actor: cfg.id,
      });
    }
    store.upsertAgent({
      id: cfg.id,
      name: cfg.name,
      model: cfg.model,
      tool: `${cfg.provider}-api`,
      role: cfg.role,
      status: "blocked",
      current_summary: `API 调用失败: ${cleanErr.slice(0, 120)}`,
    });
    throw new Error(cleanErr);
  }
}
