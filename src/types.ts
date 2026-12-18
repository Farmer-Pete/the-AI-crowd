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

// One thing on your to-do list, kept by a manager session. text is the action, "Verb: object". agentId
// links it to a session, which makes it that session's flag; null means no session can take it, such as a
// Jira field. kind: ask (a manager's ask), dialog (a session asked you something, see dialogtodos.ts), or
// external (you wait on someone, named in waitingOn). detail is markdown with more about it. The list's
// order is the array's order, with waits on others (external) after your own. createdAt, updatedAt, doneAt,
// and waitingOn.since are epoch ms.
export type TodoKind = "ask" | "dialog" | "external";
export type WaitingOn = { who: string; since: number };
// activeAt: when you last clicked it, or the next-todo key picked it, while it was open. One todo at most has it.
export type Todo = {
  id: string; text: string; agentId: string | null; kind: TodoKind; detail: string | null; waitingOn: WaitingOn | null;
  done: boolean; createdAt: number; updatedAt: number; doneAt: number | null; activeAt: number | null;
};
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

// What the page reads and changes: the toggles in its settings panel.
export type PageSettings = {
  urgentSound: boolean;
  tabCount: boolean;
  reviewSound: boolean;
  sound: "office" | "beep"; // office: a different sound per state; beep: one beep for all
  muted: boolean;
  popBubbles: boolean;
  hooksDismissed: boolean;
};

// Everything in config.json: the page's toggles, and the rest, edited by hand (see config.ts).
export type Settings = PageSettings & {
  // pushTo: the session the server tells about new dialog todos and your turns in watched sessions, by
  // name or id. Empty: tell no one.
  pushTo: string;
  // How long a session asks before its ask becomes a todo. Asks you answer in time never reach the list.
  dialogGraceS: number;
  // GET /api/feed folds your prompts in one session into one item while each comes within this many
  // minutes of the one before.
  feedCollapseMin: number;
  // How long a todo click or a manager's wait on a session keeps it watched: your first prompt there in
  // that time is pushed to pushTo.
  triggerHorizonH: number;
  // Folders that hold team repos. A session in a folder below one is team work (see scope.ts).
  teamDirs: string[];
};

// The user's cmux keys for the right sidebar, shown in the Dock hint. null when unbound.
export type Shortcuts = { toggle: string | null; focus: string | null };

// Everything the page's script gets in the _state signal.
export type PageState = { now: number; agents: ViewAgent[]; todos: ListedTodo[]; settings: Settings; hooks: boolean; shortcuts: Shortcuts };
