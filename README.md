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

**`GET /api/agents`** lists every session. Each entry has what the page shows (`state`, `tier`, `activity`, `label`, `detail`, `helpers`, `shells`, `since`) plus:

- How to reach it: `name` (the address `SendMessage` takes), `pid`, `tty`, `socket` (its message socket), `cwd` (absolute), `model`, `branch`, and `cmux` (window, workspace, and surface ids, with the `workspace:N` and `surface:N` refs). `cmux.surfaces` lists the other tabs in its workspace, with each browser tab's `url`.
- Whether it's on your to-do list: `flag`, with `todo` (the todo's id), `rank` (its place on the list), and `reason` (its text), or `null`. A session's flag is the first open todo linked to it.
- How much room it has: `contextTokens` (the prompt size of its latest reply), `contextWindow`, `contextPercent`, and `costTodayUsd`. The cost adds up today's replies, its subagents' included, at API list prices. It's an estimate of what the tokens are worth, not your bill, and it's `null` on a day a model ran that has no known price.

A field is `null` when unknown. A session that ended in the last 30 minutes stays at the end of the list with `state` `gone` and `endedAt`, as it last looked, so you can tell a closed session from one that never existed.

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

**`GET /api/wait`** holds the request until the session reaches a state, then answers with `reason` (`matched`, `timeout`, or `gone` when the session ended), its `state`, and the session's roster entry. Hook events answer it at once. Sessions without the plugin answer within the 2-second registry read. A wait on a session that ended lately answers `gone` at once.

| Parameter | Meaning |
|---|---|
| `agent` | The session id, `id` in the roster. Required. |
| `until` | States to wait for, comma-separated: `review` (finished a turn), `idle`, `permission`, `question`, `error`, `waiting`, `working`, `background`. `urgent` stands for every state that needs you. Leave it out to wait for the next change of state. |
| `after` | Epoch milliseconds, or `now`. Only a state entered later counts. Without it, a session already in a wanted state answers at once. |
| `timeout` | Seconds, default 600, at most 3600. |

To wait for a session you just gave work, take the time before you send the message, so a fast finish still counts:

```sh
t=$(($(date +%s) * 1000))   # then send the message
curl -s "localhost:4747/api/wait?agent=<id>&until=review,urgent&after=$t&timeout=1800" | jq '{reason, state, detail: .agent.detail}'
```

In Claude Code, run that curl as a background shell. It exits when the session finishes or needs you, and that wakes your session.

**`POST /api/spawn`** is the one endpoint that changes something: it opens a cmux workspace with the `name` you give, in `cwd`, and runs `claude --session-id <id> --name <name>` in its terminal. It picks the session id itself, so it waits for that session and no other, and answers `201` with the session's roster entry, socket included, once Claude Code registers it. A request that carries an `Origin` header, which every browser sends, gets `403`, so a web page can't open sessions. `timeout` (in the query or the body) is in seconds, default 60, at most 300. When Claude doesn't register in time, the answer is `504` with the workspace it left open. Look at that workspace for a prompt, such as whether to trust the folder.

```sh
curl -s -X POST localhost:4747/api/spawn -H 'content-type: application/json' \
  -d '{"name": "SEG-400", "cwd": "~/Code/network-config-analysis"}' | jq '{id: .agent.id, name: .agent.name, socket: .agent.socket}'
```

### The to-do list

A manager session keeps a to-do list for you: what you, in person, must do, in order. The page shows it above the office: open todos numbered in order, then any done in the last 5 minutes, ticked. After that a done todo leaves the page on its own, but its record stays: `GET /api/todos` still lists it, and `"done": false` reopens it. Click its header to close it down to one line, which still shows how many are open. Your browser remembers that, and a new todo changes the count without opening the list. A todo can link to a session, which puts that session on your to-do list (its `flag`, above), and a click on the todo jumps to it. Each ask is one todo, so the page shows its text once. The list is saved to `~/.config/the-ai-crowd/todos.json` after every change, so it survives a restart. A request that carries an `Origin` header gets `403`, so a web page can't change it.

A todo has `id`, `text` (one line, at most 160 characters), `agentId` (a session id, or `null`), `done`, `order` (its place among the open todos, 1 first, or `null` once done), and `createdAt`, `updatedAt`, and `doneAt` in epoch milliseconds.

| Call | What it does |
|---|---|
| `GET /api/todos` | Lists the todos: open ones in order, then done ones, the latest first. |
| `POST /api/todos` | Adds one from `text`, with `agentId` and `order` if you like. It goes last without an `order`. Answers `201`. |
| `POST /api/todos/<id>` | Changes any of `text`, `agentId` (`null` unlinks), `order`, and `done`. `done: false` reopens one about where it was. A done todo takes no `order`. |
| `DELETE /api/todos/<id>` | Removes one. |

Each change answers with the `todo` once it's saved. An unknown field, such as `rank`, is a `400`, and so is an `agentId` that `GET /api/agents` doesn't list.

```sh
curl -s -X POST localhost:4747/api/todos -H 'content-type: application/json' \
  -d '{"text": "Approve the prod deploy in the AWS console", "agentId": "<session id>", "order": 1}' | jq .todo
curl -s -X POST localhost:4747/api/todos/<todo id> -H 'content-type: application/json' -d '{"order": 2}'
curl -s -X POST localhost:4747/api/todos/<todo id> -H 'content-type: application/json' -d '{"done": true}'
curl -s -X DELETE localhost:4747/api/todos/<todo id>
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
