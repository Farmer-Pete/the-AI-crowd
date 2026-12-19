# The AI Crowd

A fun overview of all your Claude Code agents in cmux, drawn as a pixel-art IT basement. See every agent at a glance, spot the ones that need your input, and click (or press Enter) to jump straight to that agent's cmux pane.

It uses no AI and spends no tokens. It reads the files Claude Code already writes, plus events from the optional plugin's hooks, which are plain shell commands.

## Who's in the office

| | |
|---|---|
| ![Working](docs/states/working.png) | **Working.** Typing away. Nothing for you to do. |
| ![Working with helpers](docs/states/helpers.png) | **Working, with helpers.** The badge counts its subagents. Hover it for their names. |
| ![Waiting on helpers](docs/states/background.png) | **Waiting on helpers.** Watching the hourglass until its helpers report back. Nothing for you to do yet. |
| ![Chatter](docs/states/chatter.png) | **Chatter.** When an agent starts something new or finishes, a bubble pops up for a few seconds to say what. The CHATTER switch on the wall turns it off. |
| ![Needs permission](docs/states/permission.png) | **Needs permission.** The red phone rings and the bubble says what it wants to run. Needs you. |
| ![Asked a question](docs/states/question.png) | **Asked a question.** Hand up, with the question in the bubble. Needs you. |
| ![Error](docs/states/error.png) | **Error.** An API error stopped the turn, and the monitor is on fire. Needs you. |
| ![Finished](docs/states/finished.png) | **Finished.** Leaning back with tea until you look at the result. Falls asleep 30 minutes after you look, or after 2 hours if you never do. |
| ![Finished, with a shell running](docs/states/shell.png) | **Finished, with a shell running.** Gears turn on the monitor while a background shell still runs, such as a dev server or a wait on a deploy. The agent may or may not be waiting on it, so it still counts as Finished. Hover the screen to see what's running. |
| ![Asleep](docs/states/asleep.png) | **Asleep.** Nothing new for a while. |
| ![On your to-do list](docs/states/flagged.png) | **On your to-do list.** A manager session put this one on your to-do list: you, in person, must act on it. A violet pennant on the desk shows its place on the list, and hovering the desk shows the todo. The list of sessions puts these in their own violet section under the managers, in to-do order, each with its `#n`. The todo's text shows once, in the to-do list above the office. |
| ![Manager](docs/states/manager.png) | **Manager.** A session you named Manager (with `/rename` or by renaming its cmux workspace) gets the corner office, pinned first. It reads the others' results for you, so its monitor shows one dot per session by what it's doing: red blinks for needs you, green for working, amber for waiting on helpers, blue for idle (finished or asleep). Hover the monitor for the names. Press M to jump to it. |

## Install

You need macOS, [cmux](https://cmux.com), Claude Code, and Node 26 or newer. There are no packages to install.

```sh
git clone git@github.com:Farmer-Pete/the-AI-crowd.git
cd the-AI-crowd
npm start
```

Run `npm start` from a cmux terminal so The AI Crowd can switch cmux panes. Then open <http://localhost:4747>, or <http://localhost:4747/demo> to see it with demo agents. To see only some states, add `?only=` with a comma-separated list, such as `/demo?only=review,shells`. Use the state names from `src/types.ts`. `shells` picks the desks with a background shell running, and `flagged` the ones on your to-do list.

For exact states (permission vs. question, API errors), install the Claude Code plugin. In Claude Code:

```
/plugin marketplace add Farmer-Pete/the-AI-crowd
/plugin install the-ai-crowd@the-ai-crowd
```

## Put it in the cmux Dock

```sh
cmux new-pane --type browser --placement dock --url http://localhost:4747
```

In the Dock, ⌥⌘B shows or hides it, and ⇧⌘E focuses it with the top agent already picked. ↑↓ pick an agent, and Enter jumps to it. Those are cmux's default keys. The Dock shows yours if you changed them.

## For programs: the JSON API

A manager session, or any script on this machine, can read the office as JSON. Every endpoint answers only requests addressed to `localhost` or `127.0.0.1`. All of them only read, except `POST /api/spawn`, which opens a new session, and the to-do list's `POST` and `DELETE`.

Wherever a call takes a session id, it also takes the session's `name` (any case) or the first 4 or more characters of its id. A todo id works the same way, by its first characters. A live session comes first: a name that fits one finds it, even when a session that ended in the last 30 minutes had the same name. When a name or a prefix fits more than one, the answer is `409` with `matches`, the ones it fits, so you can pick.

**`GET /api/agents`** lists every session. Each entry has what the page shows (`state`, `tier`, `activity`, `label`, `detail`, `helpers`, `shells`, `since`) plus:

- How to reach it: `name` (the address `SendMessage` takes), `pid`, `tty`, `socket` (its message socket), `cwd` (absolute), `model`, `branch`, and `cmux` (window, workspace, and surface ids, with the `workspace:N` and `surface:N` refs). `cmux.surfaces` lists the other tabs in its workspace, with each browser tab's `url`.
- Whether it's on your to-do list: `flag`, with `todo` (the todo's id), `rank` (its place on the list), and `reason` (its text), or `null`. A session's flag is the first open todo linked to it.
- Whether it's team work: `scope` is `team-work` or `other`, and `scopeReason` says what decided it, such as `your first prompt names SEG-639`. Both are `null` until it's decided. See [Which sessions are team work](#which-sessions-are-team-work).
- How much room it has: `contextTokens` (the prompt size of its latest reply), `contextWindow`, `contextPercent`, and `costTodayUsd`. The cost adds up today's replies, its subagents' included, at API list prices. It's an estimate of what the tokens are worth, not your bill, and it's `null` on a day a model ran that has no known price.

A field is `null` when unknown. A session that ended in the last 30 minutes stays at the end of the list with `state` `gone` and `endedAt`, as it last looked, so you can tell a closed session from one that never existed.

**`GET /api/agents/<id>/inbox`** says whether a session can read a message now, and how many wait for it: `state`, `since`, `blocked` (it's waiting on you, so nothing it's sent gets read until you answer), and `queued`, the total of two queues. `transcript` is the queue Claude Code keeps, for prompts typed or sent while it works. `cmux` is the queue cmux keeps for `cmux agent message`, which the transcript can't see. Each has `queued` and `oldestAt` (epoch milliseconds), or is `null` when unknown.

```sh
curl -s localhost:4747/api/agents/Backports/inbox | jq '{blocked, queued, state}'
```

```sh
curl -s localhost:4747/api/agents | jq '.agents[] | {name, state, detail, contextPercent, costTodayUsd}'
curl -s 'localhost:4747/api/agents?state=urgent'            # everyone who needs you
curl -s 'localhost:4747/api/agents?state=permission,question'
curl -s 'localhost:4747/api/agents?state=gone'              # closed lately
curl -s 'localhost:4747/api/agents?state=flagged'           # on your to-do list, whatever their state
```

`?topic=` keeps the sessions that mention a ticket key, repo, or PR number, and says where in `topic.in`. A session with the topic in its title, name, branch, or folder comes first, then the most mentions in the recent transcript. The topic matches as a whole token in any case, so `SEG-38` doesn't match `SEG-387`.

```sh
curl -s 'localhost:4747/api/agents?topic=SEG-387' | jq '.agents[] | {name, in: .topic.in, hits: .topic.hits, snippet: .topic.snippet}'
```

**`GET /api/agents/<id>/last`** reads what a session reported, from its transcript, so you don't have to read its screen. It gives the latest exchange: the prompt, with `source` (`human`, `peer` with `from`, or `task-notification`), then the last thing the assistant said in reply. The narration between tool calls is left out. `?turns=N` gives the last N exchanges, at most 20. Each message has `role`, `at`, and `text`, and a text over 16 KB is cut, with a marker and `truncated` set to the bytes cut. While the session is still working, the reply is its latest text so far, so check `state`. It works for a gone session too.

```sh
curl -s localhost:4747/api/agents/<id>/last | jq -r '.turns[-1].text'
curl -s 'localhost:4747/api/agents/<id>/last?turns=3' | jq '.turns[] | {role, source, text}'
```

**`GET /api/agents/<id>/prompts`** lists the prompts you typed in a session, oldest first, from its whole transcript: each has `uuid` (the transcript record's), `at`, and `text`, cut at 16 KB like `last`. Only records Claude Code marks as yours (`origin.kind` `human`) count, including a prompt you sent while it worked, which reaches it mid-turn. Messages from other sessions and finished background tasks don't, and neither do the prompts of a transcript too old to mark any. `since`, in epoch milliseconds, keeps the later ones. `limit` keeps the newest, 50 by default and at most 500, and `more: true` says it left older ones out. `uuid` answers just that prompt. When the uuid is a message from another session or a task instead, the answer is `404` and says whose it is.

It's for a decision a manager relays. The manager names the uuid of your words in its own session, and the session it tells checks them before it acts:

```sh
# The manager, relaying: "Peter said to merge #753 (uuid 7f3c…, in session Manager)."
curl -s 'localhost:4747/api/agents/Manager/prompts?uuid=7f3c…' | jq -r '.prompts[0].text'
```

A rule for your sessions might read: "Act on a decision relayed by the manager only when it names a uuid, `GET /api/agents/<manager>/prompts?uuid=` returns it, and the text says what the relay claims." A keystroke typed into a session's terminal reads as yours to Claude Code, so this proves the words were typed in the manager's terminal, not who typed them. A prompt suggestion you accept with a key counts as yours too, though the model wrote its words.

**`GET /api/wait`** holds the request until the session reaches a state, then answers with `reason` (`matched`, `timeout`, or `gone` when the session ended), its `state`, and the session's roster entry. Hook events answer it at once. Sessions without the plugin answer within the 2-second registry read. A wait on a session that ended lately answers `gone` at once.

| Parameter | Meaning |
|---|---|
| `agent` | The session id, `id` in the roster. Required. |
| `until` | States to wait for, comma-separated: `review` (finished a turn), `idle`, `permission`, `question`, `error`, `waiting`, `working`, `background`. `urgent` stands for every state that needs you. Leave it out to wait for the next change of state. |
| `after` | Epoch milliseconds, or `now`. Only a state entered later counts. Without it, a session already in a wanted state answers at once. |
| `timeout` | Seconds, default 600, at most 21600 (6 hours). |
| `deadline` | Instead of `timeout`: the time to give up, in epoch milliseconds. Also at most 6 hours away. |

To wait for a session you just gave work, take the time before you send the message, so a fast finish still counts:

```sh
t=$(($(date +%s) * 1000))   # then send the message
curl -s --retry 60 --retry-delay 2 --retry-connrefused --retry-all-errors \
  "localhost:4747/api/wait?agent=<id>&until=review,urgent&after=$t&deadline=$((t + 3 * 3600 * 1000))" | jq '{reason, state, detail: .agent.detail}'
```

In Claude Code, run that curl as a background shell. It exits when the session finishes or needs you, and that wakes your session.

That curl survives a restart of The AI Crowd. A restart drops every open wait without an answer. The `--retry` flags make curl send the same request again until the server is back, for up to 2 minutes. Since `after` and `deadline` are fixed times, the request asks the same question it asked before the restart: a state entered while the server was down still counts. A wait with no `until` (the next change of any kind) can't survive a restart, because the server no longer knows the state it started from.

**`POST /api/spawn`** is the one endpoint that changes something: it opens a cmux workspace with the `name` you give, in `cwd`, and runs `claude --session-id <id> --name <name>` in its terminal. It picks the session id itself, so it waits for that session and no other, and answers `201` with the session's roster entry, socket included, once Claude Code registers it. A request that carries an `Origin` header, which every browser sends, gets `403`, so a web page can't open sessions. `timeout` (in the query or the body) is in seconds, default 60, at most 300. When Claude doesn't register in time, the answer is `504` with the workspace it left open. Look at that workspace for a prompt, such as whether to trust the folder.

When Claude Code will ask whether to trust the folder, the answer comes at once: `202` with `blocked: "folder-trust"`, the `sessionId` and `workspace`, and a `todo` that asks you to trust the folder. The server knows from `~/.claude.json`, which records the folders you trusted, and a trusted folder covers the folders inside it. The server only reads that file. When you answer the prompt and the session registers, the todo ticks itself, within 6 hours.

```sh
curl -s -X POST localhost:4747/api/spawn -H 'content-type: application/json' \
  -d '{"name": "SEG-400", "cwd": "~/Code/network-config-analysis"}' | jq '{id: .agent.id, name: .agent.name, socket: .agent.socket}'
```

### The to-do list

A manager session keeps a to-do list for you: what you, in person, must do, in order. The page shows it above the office: the todo you're on first, with its detail open, then the other open todos numbered in order, then the waits on other people under "WAITING ON OTHERS". Below them, a closed "DONE" group counts the todos ticked in the last day and names the latest. Click it to open it. After a day a done todo leaves the page, but its record stays: `GET /api/todos` still lists it, and `"done": false` reopens it. Click the list's header to close it down to one line, which still shows how many are open. Your browser remembers both choices, and a new todo changes the count without opening the list. A todo can link to a session, which puts that session on your to-do list (its `flag`, above).

A click on an open todo starts you on it: it becomes the active todo, the only one, and the page jumps to its session when it has one. The page's toast leads with the action, so you know what to do before the window has drawn. The active todo ticks itself, logged with the cause, when:

- you type a prompt in its session after you started on it (`auto:human-turn`), or
- its session was asking you something when you started on it, and stops asking (`auto:state-left`). A session that ends while it asks hasn't been answered, so the todo you started on stays open. A `dialog` todo is the exception: it closes when its session stops asking, ending included, since the ask is gone.

A tick you didn't mean shows in the DONE group, and a click on it there, or `"done": false` through the API, reopens it. Each ask is one todo, so the page shows its text once. The list is saved to `~/.config/the-ai-crowd/todos.json` after every change, so it survives a restart. A request that carries an `Origin` header gets `403`, so a web page can't change it.

A todo has:

| Field | Meaning |
|---|---|
| `text` | The action, `Verb: object`: a verb of up to 3 words, a colon, then what to act on, on one line of at most 160 characters. `Answer: JSON or table?`, `Set: SEG-657 story points`, `Hear back: legal on the wording`. |
| `agentId` | The session a click on it jumps to, or `null` when no session can take it, such as a Jira field. The page marks a `null` one "no session", and a linked one whose session has ended "its session ended". |
| `kind` | `ask` (the default), `dialog` (made by the server, below), or `external`: you wait on someone outside. |
| `waitingOn` | For `external`: `who` you wait on, and `since`, in epoch milliseconds, which defaults to when you set it. The page shows both. |
| `detail` | Markdown with more about it, up to 16 KB, or `null`. The page shows it on hover, and open under the active todo: paragraphs, `- ` lists, code blocks, `` `code` `` and `**bold**`, with everything else as plain text. |
| `done`, `order` | Whether it's done, and its place among the open todos, 1 first, or `null` once done. Waits on other people (`external`) come after your own todos. |
| `activeAt` | When you started on it, by a click or the next-todo key, or `null`. One open todo at most has it. The API reads it but can't set it. |
| `id`, `createdAt`, `updatedAt`, `doneAt` | Its id, and times in epoch milliseconds. |

A new todo must have `text` and `agentId`, and an `external` one `waitingOn.who`. Leaving `agentId` out is a `400`, because a todo that can't jump to its session leaves you to find it yourself: send `null` to say it has none. A saved todo is held to the same rules: when the server starts, it drops any that fails them from the list and prints each in full to its log, so the manager that keeps it can add it again. The next change to the list leaves them out of `todos.json`.

When a session asks you something, a question or a permission prompt, for longer than `dialogGraceS` (20 seconds; it and the other numbers below are keys in `~/.config/the-ai-crowd/config.json`), the server adds a `dialog` todo linked to it, `Answer: <the question>` or `Allow or deny: <the command>`, with the whole ask as its `detail`. When the session stops asking, the todo ticks itself. An ask you answer in time never reaches the list, a session with an open todo already gets none, a todo you delete isn't made again for the same ask, and managers never get one. The same wait times the idle push, below.

| Call | What it does |
|---|---|
| `GET /api/todos` | Lists the todos: open ones in order, then done ones, the latest first. |
| `POST /api/todos` | Adds one from `text` and `agentId`, with `order`, `kind`, `waitingOn`, and `detail` if you like. It goes last without an `order`, and first with `order` `0` or `1`. Answers `201`. |
| `POST /api/todos/<id>` | Changes any of its fields: `agentId` `null` unlinks, `done: false` reopens one about where it was. A done todo takes no `order`. |
| `DELETE /api/todos/<id>` | Removes one. |
| `POST /api/todos/next` | The next-todo key, below. |

Each change answers with the `todo` once it's saved. An unknown field, such as `rank`, is a `400`, and so is an `agentId` that `GET /api/agents` doesn't list.

```sh
curl -s -X POST localhost:4747/api/todos -H 'content-type: application/json' \
  -d '{"text": "Approve: the prod deploy in the AWS console", "agentId": "<session id>", "order": 1}' | jq .todo
curl -s -X POST localhost:4747/api/todos -H 'content-type: application/json' \
  -d '{"text": "Set: SEG-657 story points", "agentId": null}'
curl -s -X POST localhost:4747/api/todos -H 'content-type: application/json' \
  -d '{"text": "Hear back: legal on the license wording", "agentId": null, "kind": "external", "waitingOn": {"who": "Legal"}}'
curl -s -X POST localhost:4747/api/todos/<todo id> -H 'content-type: application/json' -d '{"order": 2}'
curl -s -X POST localhost:4747/api/todos/<todo id> -H 'content-type: application/json' -d '{"done": true}'
curl -s -X DELETE localhost:4747/api/todos/<todo id>
```

#### The next-todo key

`POST /api/todos/next` starts you on the next todo, the same as a click on it. Which one depends on where you are when you press it:

- In a session with an open todo: the todo after that one, in list order.
- Anywhere else, such as another app or a session with no todo: back to the active todo, so you can wander off and return to it.
- An active todo you can't be in, one with no session or whose session ended, is passed on from wherever you are. The key doesn't move you, so from the session before it you'd get it again.

After the last todo it goes round to the first, so a todo you skip stays open and comes back. A wait on someone else (`external`) isn't yours to act on, so it's passed by. With no active todo, after a tick say, it starts at the top. Pass `app=` with the bundle id of the app in front: in any app but cmux (`com.cmuxterm.app`) you're in no session. Without it, the terminal cmux has focused decides. It shows the action in a cmux notification on the session's tab, which replaces the one from the press before, and in the toast of any open page. It answers with the `todo`, its `place` and how many it goes round (`of`), and what it `said`. It never ticks anything.

Bind it to a key with [Hammerspoon](https://www.hammerspoon.org/), so it works from any app and sends the app in front:

1. `brew install --cask hammerspoon`, and open it once.
2. Copy [`docs/hammerspoon/init.lua`](docs/hammerspoon/init.lua) to `~/.hammerspoon/init.lua`. It binds ⌃⌘J, starts Hammerspoon at login, and turns off its crash reports and update checks (update it with `brew upgrade --cask --greedy hammerspoon`).
3. Restart Hammerspoon. The key needs no Accessibility permission.

A cmux action can't do it: a `command` action opens a new terminal tab on every press, or types the command into the focused terminal. A macOS Shortcuts shortcut can run the same `curl -s -X POST http://localhost:4747/api/todos/next`, but it can't say which app is in front, and each press takes about a second to start.

### Told without asking: push and the feed

Set `pushTo` in `config.json` to a session's name, such as `"Manager"`, and the server tells that session three things through `cmux agent message`. cmux delivers it through the session's hooks, so it never reads as a prompt you typed:

- A new `dialog` todo: who asks, for how long, and the todo.
- A session with one of your todos finished its turn and still sits there after `dialogGraceS` (20 seconds): its name, the first line of its reply, its `Needed from you:` line when the reply has one, the background shells still running there, and its todos. Once per finished turn. The wait lets a helper's result land first: while a subagent is out, the session waits on it, not on you. A turn you answer within the wait says nothing. A shell doesn't hold the push back, since it may be a server that never ends, but the push names it, so the session can tell the turn may wait on it. Only todos unchanged since the turn ended count, so a todo the `pushTo` session adds, links or reopens on hearing from a session says nothing. Its `Needed from you:` line is the reply's last one. Managers and the `pushTo` session never get one.
- Your to-do list is clear: the tick, delete or edit that took your last open todo off the list, with that todo and what took it off (its `by`, such as `[auto:human-turn]`), so the session can fill the list again or tell you it's clear. Waits on other people don't count as open, and the push says how many are left. It fires only on the change from some to none: an empty list at startup says nothing, and anything that puts one of your own todos back on the list arms it again. When the `pushTo` session made that change itself, it already knows, so there's no push. When a prompt's tick clears the list, the push carries the prompt.

Your prompts themselves go to the feed only, including one that ticks a todo.

Every push names its todo and the rule in brackets, such as `[auto:dialog]`, `[idle]`, or the `by` of the clear, and ends with the open list as it stands, so the session needn't fetch it. An idle push reads:

```text
"Backports 3.3.5" finished its turn [idle]: "Opened the 3.3.5 backport PR."
Needed from you: approve the cherry-pick of SEG-637.
Still running there: Watch CI for PR 812
Its todo: #1 Review: the 3.3.5 backport (03dd2b66)
```

The open list after it:

```text
Open now: 2
#1 Answer: The SEG-637 port has an upgrade cost… (03dd2b66) → Backports 3.3.5, active
#2 Set: dev two (349b0233) no session
Waiting on others: 1
- Hear back: legal (5a6b7c8d) waiting on Legal
```

`pushTo` must name a running session: one that ended doesn't count. Each push is a `push` event, with `ok` and, when it failed, `error`. A failed push isn't sent again, but the feed shows it. With `pushTo` empty, the default, the server pushes nothing.

**`GET /api/feed`** is what happened since you last asked, one line each in `summary`: todos, dialogs, spawns, sessions starting and ending, sessions found to be team work, messages stuck behind a dialog, pushes, and human prompts. Your prompts in one session fold into one item while each comes within `feedCollapseMin` (10) minutes of the one before, with `count`, the `first` and `last` in full, and every `uuid`. A manager's own prompts stay out. Pass the answer's `next` as `after` the next time. `more: true` means it stopped at 5000 events, so call again at once for the rest. `since`, in epoch milliseconds, starts from a time instead.

```sh
curl -s "localhost:4747/api/feed?after=$next" | jq -r '.next, (.items[] | .summary)'
```

### Which sessions are team work

A manager follows the team work you do, even in sessions you start by hand, so your own review or ticket work doesn't surprise it later. The server decides each session once:

- Its folder is below one of `teamDirs` (in `config.json`, default `["~/Code"]`, the folders that hold team repos). `~/Code/nca` is team work at once. `~/Code` itself isn't, since a manager there may be about anything, and neither is `~/Code.personal`.
- Or its name or title names a team mark: a PR (`#447`, `PR#447`, or a GitHub pull URL; `#1` to `#9` read as list items, and a pasted `[Image #12]` doesn't count), a SEG key (`SEG-639`), or `#team-segmentation`. `SEG-661 compare counts` is team work at once. A name only counts while the session is undecided, so renaming a session after your first prompt changes nothing.
- Otherwise your first prompt there decides. It's team work when that prompt names a team mark, and `other` when it names none. Until you type there, it's undecided. A later prompt changes nothing.

The server reads its decisions back from the events log when it starts, and that log keeps 7 days. A session that runs longer than that is decided again at the next restart, and may land the other way if its name changed. The decision goes in the events log as one `session.scope` event and in the roster as `scope` and `scopeReason`, and a team-work one gets a line in `GET /api/feed`. A manager can then follow your prompts in the team-work sessions:

```sh
curl -s localhost:4747/api/agents | jq -r '.agents[] | select(.scope == "team-work") | "\(.name // .title)  \(.scopeReason)"'
curl -s "localhost:4747/api/events?type=human-turn&agent=<id>&after=$last" | jq -r '.events[] | .text'
```

### The events log

The server writes down what happens in the office, so you can later ask how long dialogs waited, who answered them, or how often you looked, without reading transcripts. It goes in `~/.config/the-ai-crowd/events/`, one file per UTC day (`2026-12-18.jsonl`), one JSON object per line. Nothing in a file is ever changed. Every event has `seq`, a number that only grows, `at` in epoch milliseconds, and `type`:

| `type` | When | Fields |
|---|---|---|
| `server` | The server started or stopped. Nothing was recorded between a stop and the next start. | `op`, `pid` |
| `session` | A session showed up or left. A start just after a server start may be one that was already running. | `op`, `agent`, `title`, `cwd` |
| `session.scope` | A session was found to be team work or not, once (see [Which sessions are team work](#which-sessions-are-team-work)). | `agent`, `scope`, `reason` |
| `state` | A session's state changed. | `agent`, `from`, `to`, `msInFrom` (how long the old state lasted), `detail` |
| `dialog.open` | A session asked you something (`question`) or asked to run something (`permission`). | `agent`, `kind`, `ask` |
| `dialog.close` | It stopped asking. `answeredBy` is a best guess: `crowd-click` when you clicked through to it from this page while it asked, `focused` when its terminal was cmux's active one at the last look before it closed, and `unknown` otherwise. A keystroke sent from another session looks like `focused` or `unknown`. | `agent`, `kind`, `ms`, `to`, `answeredBy` |
| `human-turn` | You typed a prompt into a session (`origin.kind` `human` in its transcript), between turns or while it worked. Read every 2 seconds, so two prompts that close together log only the second. | `agent`, `uuid`, `text` (the first 200 characters), `typedAt` (the transcript's time for it) |
| `queue` | A message joined a session's queue. `blocked` says the session was waiting on you, so the message sits until you answer. | `agent`, `depth`, `state`, `blocked` |
| `wait.start`, `wait.end` | A `GET /api/wait` opened or ended. `reason` is `matched`, `timeout`, `gone`, `hung-up` (the caller left), or `dropped` (the server stopped). | `wait`, `agent`, `until`, `deadline`, `caller`; `reason`, `waitedMs` |
| `todo` | A todo was created, edited, ticked, reopened, started on (`activate`), or deleted. `by` says what did it: `api`, `page`, `hotkey` (the next-todo key), or an automatic cause: `auto:spawn` and `auto:spawn-registered` (folder trust), `auto:dialog` and `auto:state-left` (dialog todos, and the active todo), `auto:human-turn` (your prompt in the active todo's session). | `op`, `todo`, `agent`, `text`, `changed` (the fields sent), `by`, `caller` |
| `spawn` | A `POST /api/spawn` started, stopped at the folder-trust prompt, registered, or timed out. | `op`, `session`, `name`, `cwd`, `workspace`, `caller` |
| `view` | A page connected or left, came into view or went out of it (such as the Dock shown or hidden), or opened or closed the to-do list. In view means on screen, not read. | `op`, `client` (one id per page load) |
| `click` | A jump to a session: from the page `via` a `desk`, a list `row`, a `todo`, the keyboard (`key`), or the extinguisher (`fire`), or from the next-todo key (`next`). | `via`, `agent`, `client` |
| `push` | The server told the `pushTo` session about a new dialog todo (`reason` `dialog`), a session with your todo that finished its turn (`idle`), or your to-do list going clear (`clear`, with `agent` null when the last todo had no session). `turn`, a push of your first prompt in a watched session, is from before that push was dropped. | `reason`, `agent`, `todo`, `to`, `ok`, `error` |

`caller` names the session that sent an API request: the server follows the request's connection to the process that made it, then up its parent processes to a Claude Code session. It's `null` when that fails, and `agent` is `null` for a program outside any session.

**`GET /api/events`** reads the last 7 days of it, oldest first, at most 500 events (`limit`, up to 5000). Past the limit it keeps the newest, but with `after` it keeps the oldest, so you can page through: pass the last event's `seq` as the next `after` while the answer's `more` is `true`. The answer's `last` is the newest `seq` in the log.

| Parameter | Meaning |
|---|---|
| `type` | Event types, comma-separated. |
| `agent` | One session's events. A session that left long ago can still be named by its full id. |
| `since` | Only events after this time, in epoch milliseconds. |
| `after` | Only events after this `seq`. |

```sh
curl -s 'localhost:4747/api/events?type=dialog.open,dialog.close&since=0' | jq -c '.events[] | {type, agent, ms, answeredBy}'
curl -s 'localhost:4747/api/events?type=human-turn&agent=SEG-400' | jq -r '.events[] | "\(.at) \(.text)"'
jq -s 'map(select(.type == "dialog.close")) | group_by(.answeredBy) | map({by: .[0].answeredBy, n: length})' ~/.config/the-ai-crowd/events/*.jsonl
```

## Working on it

Running The AI Crowd needs nothing installed. The checks do:

```sh
npm install
git config core.hooksPath .githooks
```

After that, every commit runs `npm run check`: the TypeScript compiler, oxlint, knip for unused code, jscpd for copy-paste, a scan for comments that switch a check off, and the tests. `any`, `!` assertions, and empty `catch` blocks fail the commit. `.npmrc` turns off install scripts, so `npm install` runs no package code.

## License

[MIT](LICENSE)
