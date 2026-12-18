// Finds the cmux pane a Claude Code session runs in, reads its names, and focuses it.
// A hook can report the pane's surface id exactly. Without one, the session's PID
// leads to its terminal (TTY), and `cmux tree` lists the TTY of every terminal surface.

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const ID = /^[0-9A-Za-z-]{8,64}$/;

export type Target = { window: string; workspace: string; surface: string };

// Any tab in a workspace: a terminal, a browser (with its URL), or another kind cmux adds.
export type SurfaceInfo = { id: string; ref: string; type: string; title: string; url: string | null };

// A terminal surface in cmux, with the names cmux shows for it. The refs ("workspace:12") are the short
// handles cmux commands take as well as the ids. surfaces: every tab in its workspace, this one included.
// active: it's the surface cmux has focused, the one you'd type into.
export type PaneInfo = Target & {
  tty: string; workspaceTitle: string; description: string; surfaceTitle: string; workspaceRef: string; surfaceRef: string; surfaces: SurfaceInfo[];
  active: boolean;
};

type Surface = { id: string; ref?: string; type?: string; tty?: string | null; title?: string; url?: string | null };
type Workspace = { id: string; ref?: string; title?: string; description?: string | null; panes?: { surfaces?: Surface[] }[] };
type Tree = { windows?: { id: string; workspaces?: Workspace[] }[]; active?: { surface_id?: string } };

async function cmux(args: string[]) {
  return (await run("cmux", args, { timeout: 3000, env: { ...process.env, CMUX_QUIET: "1" } })).stdout;
}

// Every terminal surface in cmux. Empty when cmux isn't installed or reachable.
export async function readPanes(): Promise<PaneInfo[]> {
  let tree: Tree;
  try { tree = JSON.parse(await cmux(["--json", "tree", "--all", "--id-format", "both"])); } catch { return []; }
  const out: PaneInfo[] = [];
  for (const w of tree.windows ?? []) {
    for (const ws of w.workspaces ?? []) {
      const all = (ws.panes ?? []).flatMap((p) => p.surfaces ?? []);
      const surfaces = all.map((s): SurfaceInfo => ({ id: s.id, ref: s.ref ?? "", type: s.type ?? "", title: s.title ?? "", url: s.url ?? null }));
      for (const s of all) {
        if (!s.tty) continue;
        out.push({
          window: w.id, workspace: ws.id, surface: s.id, tty: s.tty,
          workspaceTitle: ws.title ?? "", description: ws.description ?? "", surfaceTitle: s.title ?? "",
          workspaceRef: ws.ref ?? "", surfaceRef: s.ref ?? "", surfaces, active: s.id === tree.active?.surface_id,
        });
      }
    }
  }
  return out;
}

// Opens a workspace in the background whose terminal runs `command` in `cwd`. Throws when cmux can't.
export async function createWorkspace(name: string, cwd: string, command: string): Promise<{ workspace: string; surface: string }> {
  const out = JSON.parse(await cmux(["--json", "workspace", "create", "--name", name, "--cwd", cwd, "--command", command, "--id-format", "both"]));
  if (typeof out.workspace_id !== "string" || typeof out.surface_id !== "string") throw new Error("cmux returned no workspace id");
  return { workspace: out.workspace_id, surface: out.surface_id };
}

// The TTY of each PID, from one `ps` call.
export async function ttysOf(pids: number[]): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  if (!pids.length) return out;
  try {
    const { stdout } = await run("ps", ["-o", "pid=,tty=", "-p", pids.join(",")], { timeout: 2000 });
    for (const line of stdout.trim().split("\n")) {
      const [pid, tty] = line.trim().split(/\s+/);
      if (pid && tty && tty !== "??") out.set(Number(pid), tty);
    }
  } catch { /* none alive */ }
  return out;
}

// The pane a session runs in: by the surface id a hook reported, else by the session's TTY.
export function matchPane(panes: PaneInfo[], tty?: string, surface?: string): PaneInfo | undefined {
  if (surface) return panes.find((p) => p.surface.toLowerCase() === surface.toLowerCase());
  return tty ? panes.find((p) => p.tty === tty) : undefined;
}

// A browser pane in the cmux Dock keeps keyboard focus through focus-panel. Hiding and re-showing
// the right sidebar hands focus back to the main area. Only when the Dock is what the sidebar shows.
export async function releaseDockFocus() {
  try {
    const mode = JSON.parse(await cmux(["right-sidebar", "mode"]));
    if (!mode.visible || mode.mode !== "dock") return;
    await cmux(["right-sidebar", "hide"]);
    await cmux(["right-sidebar", "show"]);
  } catch { /* cmux unreachable; the jump still runs */ }
}

// Sends text to the agent in a surface through its hooks (cmux agent message), never as keystrokes, so it
// never reads as something you typed. Resolves to null once cmux has it, or to what went wrong.
export async function agentMessage(surface: string, from: string, text: string): Promise<string | null> {
  if (!ID.test(surface)) return "unexpected cmux id";
  try {
    await cmux(["agent", "message", surface, "--from", from, "--", text]);
    return null;
  } catch (e) {
    const err = e as { stderr?: string; message?: string };
    return (err.stderr?.trim() || err.message || "cmux failed").slice(0, 300);
  }
}

// Posts a cmux notification, a banner plus an entry in cmux's list, on the given surface or else on the
// server's own, and dismisses the one it replaces, so the list holds one at a time. Its id, or null when
// cmux couldn't post it.
export async function notify(title: string, body: string, surface: string | null, replaces: string | null): Promise<string | null> {
  if (replaces && ID.test(replaces)) await cmux(["dismiss-notification", "--id", replaces]).catch(() => undefined);
  try {
    const on = surface && ID.test(surface) ? ["--surface", surface] : [];
    const out: unknown = JSON.parse(await cmux(["notify", "--title", title, "--body", body, ...on, "--json"]));
    const id = typeof out === "object" && out !== null ? (out as { id?: unknown }).id : undefined;
    return typeof id === "string" ? id : null;
  } catch {
    return null;
  }
}

// Messages cmux holds for the agent in a surface, not delivered yet: how many, and when the oldest was
// sent, in epoch ms. A session's transcript can't see these. null when cmux can't say.
export async function heldMessages(surface: string): Promise<{ queued: number; oldestAt: number | null } | null> {
  if (!ID.test(surface)) return null;
  try {
    const out = JSON.parse(await cmux(["agent", "inbox", "--surface", surface, "--state", "queued", "--json"]));
    const mine = (Array.isArray(out.messages) ? out.messages : []).filter((m: { recipient_surface_id?: string }) => m.recipient_surface_id?.toLowerCase() === surface.toLowerCase());
    const times = mine.map((m: { created_at?: number }) => (m.created_at ?? 0) * 1000).filter((t: number) => t > 0);
    return { queued: mine.length, oldestAt: times.length ? Math.min(...times) : null };
  } catch {
    return null;
  }
}

// Raises the window, shows the workspace, then focuses the session's tab.
export async function focus(t: Target) {
  if (![t.window, t.workspace, t.surface].every((id) => ID.test(id))) throw new Error("unexpected cmux id");
  await cmux(["focus-window", "--window", t.window]);
  await cmux(["select-workspace", "--workspace", t.workspace, "--window", t.window]);
  await cmux(["focus-panel", "--panel", t.surface, "--workspace", t.workspace]);
}
