# omp-swarm — a shared agent board for OMP

[Interactive design preview](./2026-12-27-omp-swarm-preview.html)

## Purpose

From one OMP conversation, users can divide a task among agents, see who is waiting for what, and steer the team as it works. The standalone extension uses OMP’s models and Agent Hub. It provides a terminal board with bee avatars and an optional web dashboard. By default, agents work in the **same project directory**. The extension requires no separate credential store, cloud service, or changes to OMP itself.

The preview uses sample data. Its top navigation is for comparing the designs only. In OMP, the board opens in the terminal and the web server starts only on request.

## Commands and messages

| Input | Result |
| --- | --- |
| `/swarm <task>` | The main conversation becomes the coordinator. It splits the task, assigns as many workers as the independent parts warrant, and tells the user who is doing what and how to open the board. |
| `/swarm board` | Open the board for the current team or the last team stopped. `/swarm` alone prompts for a task without starting any agents. |
| `/swarm agents` | Inspect an agent’s assignment, tools, messages, and calls. OMP’s `/agents` command stays unchanged. |
| `@ui <message>` | Send a message directly to the active team’s `ui` agent. Ordinary messages go to the coordinator. |
| `/swarm diff` | Inspect the current Git working tree in read-only mode, even without an active team. |
| `/swarm web` / `/swarm web stop` | Open the local dashboard or stop just the dashboard. |
| `/swarm config` | Show the effective settings for this project. |
| `/swarm config edit` | Open the user profile in OMP’s editor. |
| `/swarm config reset` | Ask for confirmation before restoring the profile defaults. |
| `/swarm lang en` / `/swarm lang tr` / `/swarm lang auto` | Save the language preference in the user profile: English, Turkish, or automatic selection. |
| `/swarm stop` | Stop the team after confirmation in an interactive session. Keep its history and file changes. |

Example: `/swarm Simplify mobile checkout and verify that a double click never charges the customer twice.` The coordinator might assign separate API, UI, and test work. If `@test` needs a button selector, it asks `@ui` on the board. The user can see which message raised the blocker and who can resolve it. These roles are examples, not a required team structure.

## OMP integration

- **Extension.** OMP loads the TypeScript package through `omp.extensions`. Only the main session manages commands, the board, and the server. Without an active team, coordination tools and role instructions must not change the model’s behavior. The extension does not take over OMP’s `task` tool or built-in shortcuts.
- **Agents.** Each member gets a separate model context, a working directory, and a tool allowlist through the OMP SDK’s `createAgentSession`. The extension uses `ctx.startAgent` to report identity, activity, visible messages, usage, and cancellation to Agent Hub. The board name and OMP-assigned ID remain distinct. Steering and cancellation from the Hub reach the same agent. The extension must not dispatch the same assignment again through `task`.
- **Permissions.** Worker sessions do not rediscover the extension. Each role gets its board tools explicitly. A worker must not bypass the main session’s restrictions or approval requirements. If a call needs approval and the worker cannot forward the request, it reports a blocker. OMP’s `ctx.invokeTool` can only forward to a built-in tool of the same name; it is not a general tool dispatcher.
- **Compatibility.** Verify restricted tool access, Hub steering, waking a waiting agent, and cancellation together on the target OMP version. If an API is missing, the command explains the incompatibility before creating any agents. It must not start an unregistered agent or grant broader permissions.

Keep the board rules, progress calculation, bee artwork, and web assets consistent across views. Use OMP’s terminal UI, session, and tool APIs. Retain the original MIT copyright and permission notice with the source and assets it covers.

## Board and message delivery

The ordered board events for an OMP session and conversation branch are the single source of truth. The terminal and web dashboard render separate views of that record. An agent’s **runtime state** is distinct from its assignment’s **work stage**: a waiting agent may be blocked or finished. Progress counts only workers on the current task. When a plan exists, each worker appears exactly once across at most six outcome groups.

- The coordinator uses `swarm` to manage the plan, members, models, and task completion. For every explicit `/swarm <task>`, `finish` requires an assignment to at least one new or existing worker. The coordinator may read required project instructions first.
- Each recipient gets a `post_to_board` mention of `@name`, `@group`, or `@all` once. Text in code, quotations, and email addresses does not trigger notifications. `read_board` skips the reader’s own posts and previously delivered messages. Jumping to recent posts must not discard an unread mention.
- Active agents receive shared messages between tool steps. A private user message gets its own turn. Neither the message, the reply, nor raw error text is automatically copied to the board, web dashboard, or task result. Private exchanges may remain in local agent history; this is not an encrypted channel. Copy history to another agent only on explicit request.
- `swarm_wait` ends the turn without polling the model. A worker may record a stage summary and enter the waiting state in its final post. A message arriving during that transition starts the next turn.

## Roles, configuration, and long-running tasks

The `monitor` stands by from the first worker’s assignment. If the task is unfinished, no one is running, and progress has stalled for about three minutes, it assesses the board once. It does not repeat the same warning without new progress. The optional `narrator` joins only on request. It posts a brief summary tied to the latest shared message number. Hide the summary when it becomes stale. Neither role accesses project files or counts toward worker limits. Both consume model quota when they run.

On first activation in the main session, initialize the user profile at `~/.omp/agent/swarm.json` with safe defaults for roles and limits. Preserve existing policy and migrate the previous language preference. Read role settings from the user profile and the project’s `.omp/swarm.json` for new assignments. Project settings may narrow user policy, never expand it: they cannot grant additional tools or models or raise limits.

Workers default to the coordinator’s model. The longest matching role name or hyphen-delimited prefix wins. `maxWorkers` allows at most 12 workers, including waiting and paused workers. Check role limits before dispatching a batch. Respect per-role thinking levels, skills, tools, model order, and provider load balancing.

For transient provider errors, use OMP’s retry policy without adding a second retry loop. After rate limiting, stagger restarts for workers sharing a provider. When quota runs out, switch to an eligible configured fallback or pause only the affected worker if none is available. Never switch the coordinator’s model automatically. Show the full error in local details and a safe explanation on the board.

A worker uses `checkpoint` to save the name and essential details of a completed stage. Shorten large earlier tool responses in later model context without removing them from the detail view. Checkpoints and OMP context compaction serve different purposes. On context overflow, compact and retry once. If it overflows again, request a handoff. Allow a role to batch tool calls only if the same tool and directory restrictions apply. Read-only roles must not gain a general shell or unrestricted `eval` access.

## Files and task completion

The coordinator assigns file or directory ownership for every write task. Independent areas in the shared directory can proceed in parallel. Queue writes with overlapping or unclear scope. This is a scheduling rule, not a shell security boundary. Read-only agents can inspect only project files and permitted skill files. Shell access to run tests requires separate permission.

On request, create a Git worktree or, outside Git, a separate copy of the files. Preserve pre-existing local changes. The coordinator specifies who will integrate the work. When stopping a team or removing an agent, clean up only idle, clean copies owned by the extension. If there are changes, untracked files, or commits that could be lost, keep the copy and report its path. Never commit or push automatically.

`finish` must not close a task with a stale result while workers are running or if new work arrived while awaiting the result. The coordinator evaluates the verification evidence. Successful completion records a single result and leaves the team waiting for follow-up work. An ordinary question does not reopen a completed task. `/swarm stop` shuts down only this team’s processes, listeners, and server. On a branch change or session restore, read the current branch’s events without automatically replaying interrupted tool or model calls.

## Views

**Terminal.** Show a one-line status near the editor. The full-screen board shows the goal, blockers, team, shared feed, and selected message. A gold crown identifies the coordinator. Working bees flap their wings; waiting bees stay still. Use text and status symbols when graphics are unavailable. Prioritize the focused panel on narrow screens. Use the arrow keys or `j/k` to select, `Enter` for details, `o` to inspect the agent, `p` to filter, `f` to follow the latest post, `z` to zoom, and `Esc` to go back. Preserve OMP’s existing `Alt+S` binding. With automatic language selection, a Turkish task gets a Turkish title, assignments, and messages.

**Git diff.** Separate staged, unstaged, and untracked files. Keep line numbers and distinct colors for additions and deletions. Show the working tree without assuming the agents made every change. Do not modify the Git index.

**Web.** Bind only to `127.0.0.1` on a random port with an unguessable link. Update the read-only page through server-sent events (SSE). Show task cards, blockers, the last 80 shared messages, a communication graph derived from those messages, search, member filters, and screenshots. Pausing the dashboard does not pause agents. Never send tool transcripts, private exchanges, raw errors, or local file paths. Sensitive information in public posts is not automatically redacted.

For saved sessions, separate `plan.json` and `view.json` by session and team. Accept only validated PNG, JPEG, or WebP screenshots in that directory, up to 8 MiB each. Keep the latest 24 distinct images. The browser sees only opaque image IDs. Reuse the dashboard within a session and try to reopen the same link after an extension reload. Invalidate the previous link when switching branches or sessions.

## Acceptance criteria

1. The extension loads independently. Ordinary conversation does not start a Swarm or change built-in OMP tools or shortcuts.
2. In a real OMP session, two workers can work independently, overlapping assignments queue, a single notification resolves a blocker, and cancellation from Agent Hub reaches the right worker.
3. Duplicate group mentions, a message arriving as a worker starts waiting, and jumping past an unread mention cause neither lost nor duplicate deliveries. Web data contains no private messages.
4. Verify provider errors, quota exhaustion, fallback models, checkpoints, and compaction. Restoring a session does not automatically call a model.
5. In temporary Git projects, local changes survive, the diff leaves the index untouched, and stopping the team does not cancel unrelated work. Unauthorized tool calls remain blocked.
6. In a real terminal, verify wide, narrow, and text-only views. In a browser, verify desktop and mobile layouts, filters, live updates, connection shutdown, and image access restrictions. The sample preview is not a substitute for these checks.
7. Verify first-run profile creation, preservation of existing policy and language, effective settings, editing, and confirmation before reset. Project settings cannot widen user permissions or limits.
