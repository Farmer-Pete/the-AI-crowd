import { test } from "node:test";
import assert from "node:assert/strict";
import { esc, renderList } from "./render.ts";
import type { ViewAgent } from "./types.ts";

const agent = (over: Partial<ViewAgent> = {}): ViewAgent => ({
  id: "s1", source: "live", title: "Retry backoff", project: "api", cwd: "~/api", state: "working",
  since: 0, detail: "Editing src/a.ts", helpers: [], tier: "quiet", activity: "working", label: "Working", detailLabel: "Now", ...over,
});

test("esc neutralises markup, quotes, and control characters", () => {
  assert.equal(esc(`<script>"x"</script>'`), "&lt;script&gt;&quot;x&quot;&lt;/script&gt;&#39;");
  assert.equal(esc("a\nb\u0000c"), "a b c");
});

test("transcript text can't inject markup or Datastar attributes", () => {
  const html = renderList([agent({ title: `<img src=x data-on:load="alert(1)">`, detail: `<script>alert(1)</script>` })], 0);
  assert.ok(!html.includes("<script>"));
  assert.ok(!html.includes(`data-on:load="alert`));
  assert.ok(html.includes("&lt;script&gt;"));
});

test("rows carry their id only when it is safe", () => {
  assert.ok(renderList([agent()], 0).includes(`data-id="s1"`));
  assert.ok(!renderList([agent({ id: "x');alert(1);('" })], 0).includes("data-id"));
  assert.ok(!renderList([agent()], 0).includes("data-on:"));
});

test("the list stays on one line per SSE data field", () => {
  assert.ok(!renderList([agent({ detail: "line one\nline two" })], 0).includes("\n"));
});

test("a manager gets its own section on top, a gold row, and its team line", () => {
  const boss = agent({ id: "boss", title: "Manager", manager: true, tier: "urgent", team: { "needs-you": 2, working: 3, helpers: 1, idle: 4 } });
  const html = renderList([boss, agent({ id: "w", tier: "urgent" })], 0);
  assert.ok(html.indexOf(">MANAGER<") < html.indexOf(">NEEDS YOU<"), "MANAGER heads the list, and the urgent desk below still gets its own heading");
  assert.ok(html.includes(`<tr class="row manager" data-id="boss">`));
  const words = html.match(/↳ team: (.*?)<\/td>/)?.[1]?.replace(/<[^>]+>/g, "");
  assert.equal(words, "2 need you · 3 working · 1 waiting on helpers · 4 idle", "by activity, not by review tier");
  assert.ok(html.includes(`<span class="act needs-you">2</span>`), "each count wears its monitor color");
  assert.ok(html.includes(`<span class="src">mgr</span>`));
});

test("ended agents leave the list but helpers show under their parent", () => {
  const html = renderList([agent({ id: "gone", state: "ended" }), agent({ helpers: [{ id: "h", label: "Explore" }] })], 0);
  assert.ok(!html.includes("/api/jump/gone"));
  assert.ok(html.includes("↳ helper: Explore"));
});
