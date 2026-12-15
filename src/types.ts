// background: the turn ended, but the session waits on its own helpers or a Monitor, not on you.
export type State = "working" | "background" | "permission" | "question" | "error" | "review" | "idle" | "waiting" | "ended";
export type Tier = "urgent" | "review" | "quiet";

type Helper = { id: string; label: string };

// Two levels of "what is it doing": `title` is what the whole session is about,
// `detail` is the one line for right now. Its meaning follows the state:
// the current action while working, the ask while urgent, the result after a turn.
export type Agent = {
  id: string;
  source: "demo" | "live";
  title: string;
  project: string;
  cwd: string;
  state: State;
  since: number;
  detail: string;
  helpers: Helper[];
  // Background shells still running. Shown, never counted as waiting: an `eph wait` and a dev server look the same.
  shells?: Helper[];
  // More about the session, shown on hover: the cmux workspace description, when there is one.
  about?: string;
  // A fixed desk position. Demo agents use it so the office looks the same every time.
  seat?: number;
  // When you last interacted with it: sent it a prompt or jumped to it. The Dock sorts by this.
  touchedAt?: number;
  // A session that watches the others for you, named "Manager" by you (see store.ts). Pinned to the top.
  manager?: boolean;
  // You, in person, must act on this session: an open todo is linked to it (see src/todos.ts).
  flag?: Flag;
};

// A session's flag is the first open todo linked to it. todo is that todo's id, rank its place in
// the list (1 first), and reason its text.
export type Flag = { todo: string; rank: number; reason: string };

// One thing on your to-do list, kept by a manager session. agentId links it to a session, which makes it
// that session's flag. The list's order is the array's order. createdAt, updatedAt, and doneAt are epoch ms.
export type Todo = { id: string; text: string; agentId: string | null; done: boolean; createdAt: number; updatedAt: number; doneAt: number | null };
// A todo as the API and the page get it: order is its place among the open todos, 1 first, and null once done.
export type ListedTodo = Todo & { order: number | null };

// What a session is up to, as a manager sees it. A manager reads the results, so Finished and Asleep
// are both idle: free for new work. needs-you is the urgent tier; helpers is the background state.
export type Activity = "needs-you" | "working" | "helpers" | "idle";

// How the rest of the office is doing, by activity. Managers get it; it leaves out managers and desks that left.
export type Team = Record<Activity, number>;

// What the page gets: the agent plus what the server worked out about attention.
// label names the state ("Needs permission"); detailLabel tags the detail line ("Asks").
export type ViewAgent = Agent & { tier: Tier; activity: Activity; label: string; detailLabel: string; team?: Team };

export type Settings = {
  urgentSound: boolean;
  tabCount: boolean;
  reviewSound: boolean;
  sound: "office" | "beep"; // office: a different sound per state; beep: one beep for all
  muted: boolean;
  popBubbles: boolean;
  hooksDismissed: boolean;
};

// The user's cmux keys for the right sidebar, shown in the Dock hint. null when unbound.
export type Shortcuts = { toggle: string | null; focus: string | null };

// Everything the page's script gets in the _state signal.
export type PageState = { now: number; agents: ViewAgent[]; todos: ListedTodo[]; settings: Settings; hooks: boolean; shortcuts: Shortcuts };
