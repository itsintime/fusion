import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  agentHue,
  computeDagLayers,
  esc,
  formatLockRemaining,
  initials,
  relTime,
  stamp,
} from "../../public/js/utils.js";

describe("Fusion Frontend Pure Utils", () => {
  it("escapes HTML special characters against XSS", () => {
    assert.equal(
      esc('<script>alert("x")</script> & \'ok\''),
      "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; 'ok'"
    );
  });

  it("formats relative times in Chinese units", () => {
    const now = Date.parse("2026-12-18T12:00:00Z");
    assert.equal(relTime("2026-12-18T11:59:58Z", now), "刚刚");
    assert.equal(relTime("2026-12-18T11:59:30Z", now), "30秒前");
    assert.equal(relTime("2026-12-18T11:45:00Z", now), "15分钟前");
    assert.equal(relTime("2026-12-18T09:00:00Z", now), "3小时前");
    assert.equal(relTime("2026-12-16T12:00:00Z", now), "2天前");
  });

  it("formats activity timestamps by today, yesterday, and older dates", () => {
    const ref = new Date(2026, 11, 18, 15, 0, 0);
    const today = new Date(2026, 11, 18, 9, 5, 7).toISOString();
    const yesterday = new Date(2026, 11, 17, 14, 22, 0).toISOString();
    const older = new Date(2026, 11, 5, 8, 9, 0).toISOString();

    assert.equal(stamp(today, ref), "09:05:07");
    assert.equal(stamp(yesterday, ref), "昨天 14:22");
    assert.equal(stamp(older, ref), "12-05 08:09");
  });

  it("computes initials and model family hues deterministically", () => {
    assert.equal(initials("Claude Backend"), "CB");
    assert.equal(initials("codex-tests"), "CT");
    assert.equal(agentHue({ model: "claude-sonnet-4", tool: "", name: "" }), 22);
    assert.equal(agentHue({ model: "deepseek-chat", tool: "", name: "" }), 235);
    assert.equal(agentHue({ model: "gpt-6.2-astra", tool: "codex", name: "" }), 158);
  });

  it("computes DAG layers and guards against dependency cycles", () => {
    const tasks = [
      { id: "t1", depends_on: [] },
      { id: "t2", depends_on: ["t1"] },
      { id: "t3", depends_on: ["t2"] },
      { id: "c1", depends_on: ["c2"] },
      { id: "c2", depends_on: ["c1"] },
    ];
    const layers = computeDagLayers(tasks);
    assert.equal(layers.length, 3);
    assert.ok(layers[0].some((t) => t.id === "t1"));
    assert.ok(layers[1].some((t) => t.id === "t2"));
    assert.ok(layers[2].some((t) => t.id === "t3"));
  });

  it("formats remaining file lock TTL cleanly", () => {
    const now = Date.parse("2026-12-18T12:00:00Z");
    assert.equal(formatLockRemaining("2026-12-18T12:14:10Z", now), "15m");
    assert.equal(formatLockRemaining("2026-12-18T11:59:00Z", now), "已过期");
  });
});
