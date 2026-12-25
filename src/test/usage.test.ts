import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { normalizeTokenUsage } from "../api-runner.ts";
import { FusionStore } from "../store.ts";
import { createHubServer } from "../server.ts";

test("normalizeTokenUsage splits OpenAI and DeepSeek payloads into non-overlapping dimensions", () => {
  const openai = normalizeTokenUsage({
    prompt_tokens: 1000,
    completion_tokens: 500,
    prompt_tokens_details: { cached_tokens: 600, cache_write_tokens: 100 },
    completion_tokens_details: { reasoning_tokens: 200 },
  });
  assert.deepEqual(openai, {
    input: 300,
    cache_write: 100,
    reasoning: 200,
    output: 300,
    cache_read: 600,
  });

  const deepseek = normalizeTokenUsage({
    prompt_tokens: 800,
    prompt_cache_hit_tokens: 500,
    prompt_cache_miss_tokens: 300,
    completion_tokens: 120,
    completion_tokens_details: { reasoning_tokens: 40 },
  });
  assert.deepEqual(deepseek, {
    input: 300,
    cache_write: 0,
    reasoning: 40,
    output: 80,
    cache_read: 500,
  });

  // Clamps overflowing detail counts safely without negative numbers
  const clamped = normalizeTokenUsage({
    prompt_tokens: 100,
    prompt_tokens_details: { cached_tokens: 150 },
    completion_tokens: 50,
    completion_tokens_details: { reasoning_tokens: 80 },
  });
  assert.deepEqual(clamped, {
    input: 0,
    cache_write: 0,
    reasoning: 50,
    output: 0,
    cache_read: 100,
  });

  assert.equal(normalizeTokenUsage(null), null);
  assert.equal(normalizeTokenUsage({}), null);
});

test("store computes net token total (excluding cache_read) and burn rates", () => {
  const store = new FusionStore(":memory:", { keychain: null });
  const now = Date.parse("2026-12-23T12:00:00.000Z");

  // Within last 1 hour
  store.recordTokenUsage({
    agent_id: "deepseek-v3",
    model: "deepseek-chat",
    input: 400,
    cache_write: 100,
    reasoning: 200,
    output: 300,
    cache_read: 2000,
    created_at: new Date(now - 15 * 60_000).toISOString(),
  });
  // 5 hours ago (inside 24h, outside 1h)
  store.recordTokenUsage({
    agent_id: "deepseek-v3",
    model: "deepseek-chat",
    input: 1000,
    output: 400,
    cache_read: 500,
    created_at: new Date(now - 5 * 3600_000).toISOString(),
  });
  store.recordTokenUsage({
    agent_id: "codex",
    model: "gpt-5",
    input: 300,
    output: 300,
    cache_read: 100,
    created_at: new Date(now - 10 * 60_000).toISOString(),
  });

  const summary = store.getTokenUsageSummary(now);
  assert.equal(summary.net_total, 3000);
  assert.equal(summary.gross_total, 5600);
  assert.equal(summary.burn_rate_1h, 1600);
  assert.equal(summary.burn_rate_24h, 125);
  assert.equal(summary.calls, 3);
  assert.equal(summary.by_agent["deepseek-v3"].net_total, 2400);
  assert.equal(summary.by_agent["deepseek-v3"].cache_read, 2500);
  assert.equal(summary.by_agent["codex"].net_total, 600);

  store.cleanup("all");
  assert.equal(store.getTokenUsageSummary(now).calls, 0);
  store.close();
});

test("open-workspace rejects unauthenticated, non-owner, and non-allowlisted paths", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "fusion-open-ws-"));
  const allowedDir = join(root, "allowed-proj");
  const evilDir = join(root, "outside-dir");
  mkdirSync(allowedDir, { recursive: true });
  mkdirSync(evilDir, { recursive: true });

  const token = "open-ws-test-token-123";
  const store = new FusionStore(join(root, "hub.db"), { keychain: null });
  const hub = createHubServer({ store, discoveryRoot: root, authToken: token });
  t.after(async () => {
    hub.closeAllConnections();
    await new Promise<void>((resolve) => hub.close(() => resolve()));
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  hub.listen(0, "127.0.0.1");
  await once(hub, "listening");
  const addr = hub.address();
  assert(addr && typeof addr === "object");
  const base = "http://127.0.0.1:" + addr.port;
  const html = await (await fetch(base + "/")).text();
  const owner = html.match(/<meta name="fusion-owner" content="([^"]+)"/)![1];

  // Unauthenticated -> 401
  const r401 = await fetch(base + "/api/open-workspace", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ workspace: allowedDir }),
  });
  assert.equal(r401.status, 401);

  // Authenticated without owner -> 403
  const rNoOwner = await fetch(base + "/api/open-workspace", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Fusion-Token": token },
    body: JSON.stringify({ workspace: allowedDir }),
  });
  assert.equal(rNoOwner.status, 403);

  // Owner with non-allowlisted directory -> 403
  const rEvil = await fetch(base + "/api/open-workspace", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Fusion-Token": token,
      "X-Fusion-Owner": owner,
    },
    body: JSON.stringify({ workspace: evilDir }),
  });
  assert.equal(rEvil.status, 403);

  // Usage API works cleanly
  const rPost = await fetch(base + "/api/usage", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Fusion-Token": token },
    body: JSON.stringify({ agent_id: "codex", input: 120, output: 80, cache_read: 500 }),
  });
  assert.equal(rPost.status, 201);
  const usageJson = (await rPost.json()) as { net_total: number; dimensions: { cache_read: number } };
  assert.equal(usageJson.net_total, 200);
  assert.equal(usageJson.dimensions.cache_read, 500);

  // Register L1 project + L2 project: verify L1 stays uninitialized on /api/portfolio,
  // L1 subdirectory passes open-workspace allowlist (reaches 404 for missing subdir without invoking Finder),
  // and L2 project permits POST /api/usage?project=<id> + exposes pendingApprovals & usage in /api/portfolio
  const l1Proj = (await (
    await fetch(base + "/api/projects", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Fusion-Token": token, "X-Fusion-Owner": owner },
      body: JSON.stringify({ path: allowedDir, confirm: true }),
    })
  ).json()) as { id: string; path: string };

  const missingSubdir = join(allowedDir, "not-created-yet");
  const rSubdir = await fetch(`${base}/api/open-workspace?project=${l1Proj.id}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Fusion-Token": token, "X-Fusion-Owner": owner },
    body: JSON.stringify({ workspace: missingSubdir }),
  });
  assert.equal(rSubdir.status, 404); // Passed L1 + allowlist check, hit missing directory 404

  const l2Dir = join(root, "l2-proj");
  mkdirSync(l2Dir, { recursive: true });
  const l2Proj = (await (
    await fetch(base + "/api/projects", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Fusion-Token": token, "X-Fusion-Owner": owner },
      body: JSON.stringify({ path: l2Dir, confirm: true }),
    })
  ).json()) as { id: string };
  await fetch(`${base}/api/projects/${l2Proj.id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", "X-Fusion-Token": token, "X-Fusion-Owner": owner },
    body: JSON.stringify({ level: 2 }),
  });

  const l2UsageRes = await fetch(`${base}/api/usage?project=${l2Proj.id}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Fusion-Token": token },
    body: JSON.stringify({ agent_id: "codex", input: 500, output: 250, cache_read: 900 }),
  });
  assert.equal(l2UsageRes.status, 201);

  const l2Task = (await (
    await fetch(`${base}/api/tasks?project=${l2Proj.id}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Fusion-Token": token },
      body: JSON.stringify({ title: "Need L2 approval" }),
    })
  ).json()) as { task: { id: string } };
  await fetch(`${base}/api/management/request?project=${l2Proj.id}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Fusion-Token": token },
    body: JSON.stringify({ task_id: l2Task.task.id, note: "Ready for HUD approval" }),
  });

  const portData = (await (await fetch(base + "/api/portfolio")).json()) as {
    projects: Array<{
      id: string;
      initialized: boolean;
      pendingApprovals: Array<{ task_id: string; scope: string }>;
      usage: { net_total: number; burn_rate_1h: number; cache_read: number };
    }>;
  };
  const p1Summary = portData.projects.find((p) => p.id === l1Proj.id)!;
  const p2Summary = portData.projects.find((p) => p.id === l2Proj.id)!;
  assert.equal(p1Summary.initialized, false);
  assert.equal(p2Summary.pendingApprovals.length, 1);
  assert.equal(p2Summary.pendingApprovals[0].task_id, l2Task.task.id);
  assert.equal(p2Summary.usage.net_total, 750);
  assert.equal(p2Summary.usage.cache_read, 900);
});
