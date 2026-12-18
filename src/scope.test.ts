import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createEvents } from "./events.ts";
import { createScopes, scopeOfCwd, scopeOfName, scopeOfPrompt } from "./scope.ts";

const CODE = join(homedir(), "Code");

test("a session in a folder below a team folder is team work; the team folder itself and its look-alikes aren't", () => {
  assert.deepEqual(scopeOfCwd(join(CODE, "sitestore", "src"), ["~/Code"]), { scope: "team-work", reason: "its folder ~/Code/sitestore/src is in ~/Code" });
  assert.equal(scopeOfCwd(CODE, ["~/Code"]), undefined, "a manager in ~/Code may be about anything");
  assert.equal(scopeOfCwd(`${CODE}.personal/the-AI-crowd`, ["~/Code"]), undefined);
  assert.equal(scopeOfCwd(join(CODE, "x"), []), undefined, "no team folders, no team repos");
  assert.ok(scopeOfCwd("/work/repos/api", ["/work/repos/"]), "a full path works, and a trailing slash too");
});

const reason = (text: string) => scopeOfPrompt(text).reason;

test("a name or title that names a PR, a SEG key, or the team channel makes it team work", () => {
  assert.deepEqual(scopeOfName(["SEG-661 compare counts", "SEG-661 compare counts"]), { scope: "team-work", reason: 'its name "SEG-661 compare counts" has SEG-661' });
  assert.equal(scopeOfName(["code-94", "SEG-592 and SEG-593"])?.reason, 'its name "SEG-592 and SEG-593" has SEG-592', "the title counts too");
  assert.equal(scopeOfName(["", "Review #447"])?.reason, 'its name "Review #447" has #447', "an empty name is skipped");
  for (const names of [["Backports 3.3.5"], ["code-c8", "Action items from Jeremy DMs"], ["Team SEG: the week of December 14"], ["Manager", "Manager"]]) {
    assert.equal(scopeOfName(names), undefined, names.join(" / "));
  }
});

test("a first prompt that names a PR, a SEG key, or the team channel makes it team work", () => {
  assert.equal(reason("Review https://github.com/dragos/nca/pull/753 for me"), "your first prompt names https://github.com/dragos/nca/pull/753");
  assert.equal(reason("pick up seg-639"), "your first prompt names seg-639");
  assert.equal(reason("Draft a post for #team-segmentation"), "your first prompt names #team-segmentation");
  assert.equal(reason("Look at #447 and PR#783"), "your first prompt names #447");
  assert.equal(scopeOfPrompt("PR#783, please").scope, "team-work");
  assert.equal(reason("[Image #12] what is this? Compare it with #3931"), "your first prompt names #3931");
  for (const text of ["Download this video", "Fix the &#39; in the title", "## 2 steps", "do #1 and #2", "[Image #10] what is this?", "Update my Obsidian daily note"]) {
    assert.deepEqual(scopeOfPrompt(text).scope, "other", text);
  }
});

test("each session is decided once: by its folder or name at once, or by your first prompt, read when it's first seen", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ai-crowd-scope-"));
  try {
    const events = await createEvents(dir);
    const reads: string[] = [];
    const firsts: Record<string, string> = { review: "Review #753", notes: "Tidy my notes" };
    const scopes = createScopes(events, () => ["~/Code"], async (id) => { reads.push(id); return firsts[id]; });
    const look = () => scopes.observe([
      { id: "repo", cwd: join(CODE, "nca"), names: ["nca"] },
      { id: "ticket", cwd: "/tmp/t", names: ["SEG-661 compare counts"] },
      { id: "review", cwd: "/tmp/r", names: ["r"], promptUuid: "u1" },
      { id: "notes", cwd: "/tmp/n", names: ["n"] },
      { id: "fresh", cwd: "/tmp/f", names: ["f"] },
    ]);
    await look();
    await look();
    assert.deepEqual([scopes.get("repo")?.scope, scopes.get("ticket")?.scope, scopes.get("review")?.scope, scopes.get("notes")?.scope, scopes.get("fresh")], ["team-work", "team-work", "team-work", "other", undefined]);
    assert.deepEqual(reads.toSorted(), ["fresh", "notes", "review"], "read once each, none by its folder or name, the latest prompt too far back for the look to see or not");
    const logged = events.query({ types: new Set(["session.scope"]), limit: 10 }).events.map((e) => e.type === "session.scope" && [e.agent, e.scope]);
    assert.deepEqual(logged, [["repo", "team-work"], ["ticket", "team-work"], ["review", "team-work"], ["notes", "other"]]);

    // A session whose transcript had no prompt yet is read again only after you type there again.
    await look();
    assert.equal(reads.filter((r) => r === "fresh").length, 1);
    const later = createScopes(events, () => [], async (id) => { reads.push(id); return undefined; });
    await later.observe([{ id: "fresh", cwd: "/tmp/f", names: ["f"], promptUuid: "u1" }]);
    await later.observe([{ id: "fresh", cwd: "/tmp/f", names: ["f"], promptUuid: "u1" }]);
    await later.observe([{ id: "fresh", cwd: "/tmp/f", names: ["f"], promptUuid: "u2" }]);
    assert.equal(reads.filter((r) => r === "fresh").length, 3);
    assert.equal(later.get("review")?.reason, "your first prompt names #753", "a restart reads the decisions back from the log");
    await events.written();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
