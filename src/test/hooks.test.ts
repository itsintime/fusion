import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import {
  getHooksStatus,
  handleHookEvent,
  HOOK_EVENTS,
  HOOK_MARKER,
  setClientHook,
  type HookOptions,
} from "../hooks.ts";
import { FusionStore } from "../store.ts";
import { createHubServer } from "../server.ts";

test("client hooks append safely without overwriting user hooks and remove cleanly", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "fusion-hooks-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const claudePath = join(dir, "claude-settings.json");
  const codexPath = join(dir, "codex-hooks.json");
  const opts: HookOptions = {
    paths: { claude: claudePath, codex: codexPath },
    nodePath: "/usr/local/bin/node",
    cliPath: "/absolute/path/to/fusion/src/cli.ts",
    hubUrl: "http://127.0.0.1:4290",
  };

  // Seed existing user config & hook on Claude
  writeFileSync(
    claudePath,
    JSON.stringify(
      {
        theme: "dark",
        hooks: {
          Stop: [{ hooks: [{ type: "command", command: "echo user-hook" }] }],
        },
      },
      null,
      2
    )
  );

  // Initially disabled for both
  const initial = getHooksStatus(opts);
  assert.equal(initial.clients.length, 2);
  assert.equal(initial.clients[0].enabled, false);
  assert.equal(initial.clients[1].enabled, false);

  // Enable Claude hook: preserves existing theme and user hook, never embeds secrets
  const enabled = setClientHook("claude", true, opts);
  assert.equal(enabled.enabled, true);
  assert.deepEqual(enabled.events, HOOK_EVENTS);
  const claudeJson = JSON.parse(readFileSync(claudePath, "utf8"));
  assert.equal(claudeJson.theme, "dark");
  assert.equal(claudeJson.hooks.Stop.length, 2);
  assert.equal(claudeJson.hooks.Stop[0].hooks[0].command, "echo user-hook");
  assert.match(claudeJson.hooks.Stop[1].hooks[0].command, new RegExp(HOOK_MARKER));
  assert.doesNotMatch(readFileSync(claudePath, "utf8"), /X-Fusion-Token|api_key/i);

  // Idempotent enable does not duplicate entries
  setClientHook("claude", true, opts);
  const claudeJsonAgain = JSON.parse(readFileSync(claudePath, "utf8"));
  assert.equal(claudeJsonAgain.hooks.Stop.length, 2);

  // Disable Claude hook: removes only Fusion entries, preserves user hook
  const disabled = setClientHook("claude", false, opts);
  assert.equal(disabled.enabled, false);
  const claudeAfterDisable = JSON.parse(readFileSync(claudePath, "utf8"));
  assert.equal(claudeAfterDisable.theme, "dark");
  assert.equal(claudeAfterDisable.hooks.Stop.length, 1);
  assert.equal(claudeAfterDisable.hooks.Stop[0].hooks[0].command, "echo user-hook");
  assert.equal(claudeAfterDisable.hooks.Notification, undefined);
  assert.equal(claudeAfterDisable.hooks.UserPromptSubmit, undefined);

  // Disabling a non-existent hook file must NOT create a stray empty file on disk
  const noopDisable = setClientHook("codex", false, opts);
  assert.equal(noopDisable.exists, false);
  assert.equal(existsSync(codexPath), false);

  // Malformed JSON is never silently overwritten
  writeFileSync(codexPath, "{invalid-json");
  assert.throws(() => setClientHook("codex", true, opts));
  assert.equal(readFileSync(codexPath, "utf8"), "{invalid-json");
  const st = getHooksStatus(opts).clients.find((c) => c.id === "codex");
  assert.ok(st?.error);
});

test("handleHookEvent updates agent status without overwriting custom display name", async (t) => {
  const store = new FusionStore(":memory:", { keychain: null });
  const hub = createHubServer({ store });
  t.after(async () => {
    hub.closeAllConnections();
    await new Promise<void>((resolve) => hub.close(() => resolve()));
    store.close();
  });
  hub.listen(0, "127.0.0.1");
  await once(hub, "listening");
  const addr = hub.address();
  assert(addr && typeof addr === "object");
  const base = `http://127.0.0.1:${addr.port}`;

  store.upsertAgent({
    id: "codex",
    name: "Codex Primary",
    model: "gpt-5",
    tool: "codex",
    workspace: "/repo/demo",
    status: "working",
  });

  await handleHookEvent(
    "codex",
    "Notification",
    JSON.stringify({ cwd: "/repo/demo", message: "Approve shell command?" }),
    base
  );
  const afterNotify = store.getAgent("codex");
  assert.equal(afterNotify?.name, "Codex Primary");
  assert.equal(afterNotify?.status, "blocked");
  assert.match(afterNotify?.current_summary || "", /Approve shell command/);

  await handleHookEvent("codex", "Stop", JSON.stringify({ cwd: "/repo/demo" }), base);
  const afterStop = store.getAgent("codex");
  assert.equal(afterStop?.name, "Codex Primary");
  assert.equal(afterStop?.status, "idle");
});
