// A session that asks you something, a question or a permission prompt, for longer than the grace period
// (dialogGraceS in config.json) gets a todo on your list, kind dialog, linked to it. The server tells the
// pushTo session, and ticks the todo when the session stops asking. An ask you answer within the grace
// period never reaches the list. Managers are left out: you're looking at those already.

import type { Dialog } from "./observe.ts";
import { short } from "./transcript.ts";
import type { ListedTodo, ViewAgent } from "./types.ts";

// The todo for an ask: the action as its text, and the whole ask as its detail. The text is one line with
// no control characters, as the list's rules ask of every todo.
export function dialogTodo(a: Pick<ViewAgent, "id" | "title">, d: Dialog) {
  const ask = d.ask.replace(/[\s\u0000-\u001f\u007f]+/g, " ").trim() || "(it gave no text)";
  return {
    text: short(d.kind === "question" ? `Answer: ${ask}` : `Allow or deny: ${ask}`, 160),
    agentId: a.id,
    kind: "dialog" as const,
    detail: `${a.title} ${d.kind === "question" ? "asks" : "asks to run"}:\n\n${d.ask}`,
  };
}

// The asks due a todo now: open for the grace period, in a session that isn't a manager, that has no open
// todo linked to it, and that hasn't had a todo for this ask before (madeSince), so a todo you delete stays
// deleted.
export function dueDialogs(
  now: number, graceMs: number, dialogs: ReadonlyMap<string, Dialog>, view: ViewAgent[], todos: ListedTodo[],
  madeSince: (agent: string, at: number) => boolean,
): { agent: ViewAgent; dialog: Dialog }[] {
  return view.flatMap((agent) => {
    const dialog = dialogs.get(agent.id);
    if (!dialog || agent.manager || agent.state === "ended" || now - dialog.at < graceMs) return [];
    if (todos.some((t) => t.order !== null && t.agentId === agent.id) || madeSince(agent.id, dialog.at)) return [];
    return [{ agent, dialog }];
  });
}
