import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULTS } from "./config.ts";
import { esc, md, renderChips, renderList, renderTodos } from "./render.ts";
import type { ListedTodo, ViewAgent } from "./types.ts";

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

const flag = (rank: number) => ({ todo: `t${rank}`, rank, reason: "Shown in the to-do list only" });
const todo = (over: Partial<ListedTodo> = {}): ListedTodo =>
  ({ id: "t1", text: "Approve: the prod deploy", agentId: null, kind: "ask", detail: null, waitingOn: null, done: false, createdAt: 0, updatedAt: 0, doneAt: null, activeAt: null, order: 1, ...over });

test("sessions on the to-do list get a violet section and their #n, but not the todo's text again", () => {
  const html = renderList([agent({ id: "boss", manager: true }), agent({ id: "f1", flag: flag(1) }), agent({ id: "f2", tier: "urgent", flag: flag(2) }), agent({ id: "w", tier: "urgent" })], 0);
  const at = (s: string) => html.indexOf(s);
  assert.ok(at(">MANAGER<") < at(">ON YOUR TO-DO LIST<") && at(">ON YOUR TO-DO LIST<") < at(">NEEDS YOU<"), "between the managers and the urgent desks");
  assert.equal(html.split("ON YOUR TO-DO LIST").length, 2, "one heading for all flagged rows, whatever their tier");
  assert.ok(html.includes(`<tr class="row flagged" data-id="f1">`));
  assert.ok(html.includes(`<b><span class="rank">#1</span>Retry backoff</b>`));
  assert.ok(!html.includes("Shown in the to-do list only"));
});

test("the to-do list shows open todos in order, a click starts you on one, and the ones done today fold into a Done group", () => {
  const view = [agent({ id: "s1", title: "Docs <rewrite>" })];
  const now = 48 * 3600_000;
  const done = (text: string, doneAt: number | null) => todo({ id: text.replaceAll(" ", "-"), text, done: true, order: null, doneAt });
  const html = renderTodos([
    todo({ text: "Approve <b>prod</b>", agentId: "s1" }), todo({ id: "t2", order: 2, agentId: "left-long-ago" }), todo({ id: "t3", order: 3 }),
    done("Just now", now), done("Four minutes ago", now - 4 * 60_000), done("A day ago", now - 24 * 3600_000), done("No time", null),
  ], view, now);
  assert.ok(html.includes(`<li class="todo linked" data-todo="t1"><span class="rank">#1</span><span class="text">Approve &lt;b&gt;prod&lt;/b&gt;</span><span class="for">→ Docs &lt;rewrite&gt;</span></li>`));
  assert.ok(html.includes(`<span class="for gone">its session ended</span>`), "no jump to a session that's gone");
  assert.ok(html.includes(`<li class="todo" data-todo="t3"><span class="rank">#3</span><span class="text">Approve: the prod deploy</span><span class="for none">no session</span></li>`),
    "a todo made with no session says so, unlike one whose session ended");
  assert.ok(html.includes(`<button type="button" class="done-toggle" data-act="toggle-done"><span class="chev">▾</span>DONE <span class="n">2</span><small>last: Just now · 0s ago</small></button>`),
    "the Done group's header counts them and names the latest");
  assert.ok(html.includes(`<ol class="done-list"><li class="todo done" data-reopen="Just-now"><span class="rank">✓</span><span class="text">Just now</span></li>`), "a click on a done todo reopens it");
  assert.ok(!html.includes("A day ago") && !html.includes("No time"), "a done todo leaves the page a day after its tick");
  assert.ok(html.includes(`<button type="button" class="todos-toggle" data-act="toggle-todos"><span class="chev">▾</span>YOUR TO-DO LIST<span class="open-count">3 open</span></button>`),
    "the header opens and closes the list, and shows the open count even when it's closed");
  assert.ok(!html.includes("\n"));
  assert.equal(renderTodos([done("Long ago", 0)], view, now), `<section id="todos" class="todos" hidden></section>`, "nothing open or done today: no list");
  assert.ok(renderChips([agent()], [todo(), todo({ done: true, order: null })], DEFAULTS).includes(`<span class="chip todo"><b>1</b> to do</span>`));
  assert.ok(!renderChips([agent()], [], DEFAULTS).includes("to do"), "no chip with nothing to do");
});

test("the active todo comes first with its detail open, and waits on other people get their own group", () => {
  const html = renderTodos([
    todo({ text: "Answer: first" }),
    todo({ id: "t2", order: 2, text: "Decide: second", detail: "Why:\n\n- **one** `a<b>`\n- two", activeAt: 5 }),
    todo({ id: "t3", order: 3, kind: "external", text: "Hear back: legal", waitingOn: { who: "Legal", since: 0 } }),
  ], [], 60_000);
  const at = ["Decide: second", "Answer: first", "WAITING ON OTHERS", "Hear back: legal"].map((s) => html.indexOf(s));
  assert.ok(at.every((x, i) => x > (at[i - 1] ?? -1)), "active, then the rest in order, then the waits");
  assert.ok(html.includes(`<li class="todo active" data-todo="t2"><span class="rank">#2</span><span class="text">Decide: second</span><span class="for none">no session</span>` +
    `<div class="detail"><p>Why:</p><ul><li><b>one</b> <code>a&lt;b&gt;</code></li><li>two</li></ul></div></li>`), "its detail, rendered, in place of the hover");
  assert.ok(!html.includes("done-toggle"), "nothing done: no Done group");
});

test("a todo's detail renders a safe part of markdown, and escapes everything else", () => {
  assert.equal(md("<script>alert(1)</script>\n```\n<b>x</b>\n  y\n```\nafter"), "<p>&lt;script&gt;alert(1)&lt;/script&gt;</p><pre>&lt;b&gt;x&lt;/b&gt;\n  y</pre><p>after</p>");
  assert.equal(md(`a "q" **b** \`c\`\nd\n\ne`), "<p>a &quot;q&quot; <b>b</b> <code>c</code> d</p><p>e</p>");
});

test("a dialog todo is tagged, an external one names who you wait on and since when, and the detail shows on hover", () => {
  const html = renderTodos([
    todo({ kind: "dialog", text: "Answer: JSON or table?", detail: "Docs asks:\n\n<JSON> or table?" }),
    todo({ id: "t2", order: 2, kind: "external", text: "Hear back: legal", waitingOn: { who: "Legal <team>", since: 0 } }),
  ], [], 3 * 3600_000 + 5 * 60_000);
  assert.ok(html.includes(`<span class="text" title="Docs asks:  &lt;JSON&gt; or table?">Answer: JSON or table?</span><span class="kind dialog">asks</span>`));
  assert.ok(html.includes(`<span class="kind external">waiting on Legal &lt;team&gt; · 3h 5m</span>`));
});

test("ended agents leave the list but helpers show under their parent", () => {
  const html = renderList([agent({ id: "gone", state: "ended" }), agent({ helpers: [{ id: "h", label: "Explore" }] })], 0);
  assert.ok(!html.includes("/api/jump/gone"));
  assert.ok(html.includes("↳ helper: Explore"));
});
