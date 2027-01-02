# ![OMP Swarm — One conversation. A team of coding agents.](https://raw.githubusercontent.com/ardatarhan/omp-swarm/main/docs/media/banner.png)

<p align="center">
  <a href="https://ardatarhan.github.io/omp-swarm/">Website</a> ·
  <a href="https://github.com/ardatarhan/omp-swarm/releases/latest">Latest release</a> ·
  <a href="https://github.com/ardatarhan/omp-swarm/actions/workflows/test.yml">Tests</a> ·
  <a href="https://github.com/ardatarhan/omp-swarm/blob/main/LICENSE">MIT</a>
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#terminal-board">Terminal board</a> ·
  <a href="#web-dashboard">Web dashboard</a> ·
  <a href="#commands">Commands</a> ·
  <a href="#configuration">Configuration</a>
</p>

Give **Oh My Pi** a goal. Your conversation becomes the coordinator, and agents work in parallel on separate parts of the project. See who owns each task, spot blockers, and follow up with one agent without leaving the terminal.

![Swarm assigns checkout work to frontend, backend, QA, and review agents. The board updates as they post results and a blocker.](https://raw.githubusercontent.com/ardatarhan/omp-swarm/main/docs/media/dispatch.gif)

*Demo: prevent duplicate payments at checkout. These captures use the real extension with scripted local model responses.*

## Quick start

Swarm uses your OMP models, credentials, sessions, and Agent Hub. No extra API key or hosted service is required.

With [Oh My Pi](https://omp.sh/) **19.8.14+** (`19.x`, tested on **19.9.1**) and [Bun](https://bun.sh/) **1.5** installed, run this once in your shell:

```sh
omp plugin install "github:ardatarhan/omp-swarm#v0.2.0"
```

Start `omp` in your project or run `/reload-plugins` in an existing session. Try `/swarm config` first — it does not call a model. Then choose a model with `/model` and give your team a goal:

```text
/swarm Prevent duplicate payments at checkout. Split the UI, API, tests and review.
/swarm board
```

The package name is **`@ardatarhan/omp-swarm`**. The unscoped npm package `omp-swarm` belongs to a different project. To remove this plugin, run `omp plugin uninstall @ardatarhan/omp-swarm`.

**Upgrading a v0.1.0 source link?** You can keep using your checkout without reinstalling. To switch, first verify that `~/.omp/plugins/node_modules/omp-swarm` is a symlink to **your checkout** (adjust for a custom profile). If it is, run `omp plugin uninstall omp-swarm` before installing the scoped package. Even after `git pull`, the link may still use the old name while OMP displays the new one. Leave unrelated packages alone.

## Full installation

Choose this **instead of** the standard install for approved extension and MCP tools, ordered summaries, large checkpoints, Codemode with protected values, and native mouse-wheel input. You'll need OMP 19.9.1, Bun 1.5, `patch` and `npx` on macOS or Linux. If you installed the standard plugin first, run `omp plugin uninstall @ardatarhan/omp-swarm` before switching.

```sh
npx --yes --package=https://github.com/ardatarhan/omp-swarm/releases/download/v0.2.0/ardatarhan-omp-swarm-0.2.0.tgz omp-swarm-setup
```

Add `~/.local/bin` to your `PATH` if needed, then run `omp-swarm` in your project. The installer links the plugin and stages a private runtime under `~/.local/share/omp-swarm/`. It does not patch your original `omp` executable, copy credentials, or change your keymap. Both commands use the same OMP profile. To go back, use `omp` and remove the managed `~/.local/bin/omp-swarm` symlink. Uninstall the plugin separately if you no longer want Swarm.

<details>
<summary>Develop from source</summary>

```sh
git clone https://github.com/ardatarhan/omp-swarm.git
cd omp-swarm
bun install --frozen-lockfile
omp plugin link .
bun run host:install
```

To try the standard extension without linking it, skip the last two commands and run this from your project:

```sh
omp --no-extensions -e /absolute/path/to/omp-swarm
```

Leave out `--no-tools`: it also disables extensions.

</details>

## Terminal board

A reviewer is blocked. Select their post and press `o` to inspect the assignment, allowed tools, and local history. Press `Esc` to return, then `p` to filter the feed by author.

![Inspect the reviewer, move to the frontend post, expand its tool history, and filter the board by author.](https://raw.githubusercontent.com/ardatarhan/omp-swarm/main/docs/media/inspect.gif)

| Navigate | Inspect | Follow |
| --- | --- | --- |
| `↑` `↓` or `j` `k` to select | `Enter` for details | `f` to follow new posts |
| `Tab` to switch panels | `o` to open the agent | `p` to filter by author |
| `Esc` to go back | `z` to zoom | `d` to review the diff (or selected copy) |

With a team active, `Alt+S` opens the board and `Alt+X` hides an idle tray until the next public post. Other shortcut assignments take precedence. Outside Swarm, `Alt+S` keeps OMP's usual behavior. On terminals that send wheel events, each notch moves one item in the focused pane.

Terminals without graphics support use a text view. For a private follow-up, check the agent's exact name on the board first:

```text
@frontend Check that the Pay button stays disabled until the request finishes.
```

**Unknown names go to ordinary OMP chat, not a private agent.**

While a team is active, typing `@` at the start of the input line suggests the current agents (observers excluded) next to the host's own completions — only when the caret sits in a first-line `@token`, so model (`^`), secret (`#`) and mid-text mentions behave as before. A retired name or a clear typo of one agent's name is stopped before sending: the draft is put back into the editor and a warning proposes the live agent; when two names are equally close, neither is picked and both are listed. Note the host itself trims surrounding whitespace from submitted text, so trailing spaces are not restored, and an already-submitted attachment cannot be re-attached to the kept draft. A name that matches an existing file or folder, `@` inside the text, and e-mail addresses still behave as before.

<details>
<summary>Full-size screenshots · Board and agent history</summary>

### Team overview

![Terminal board with three workstreams, six team members, and the selected frontend update.](https://raw.githubusercontent.com/ardatarhan/omp-swarm/main/docs/media/board.png)

### Inside an agent

![Frontend assignment, file ownership, allowed tools, and the expanded board post in local history.](https://raw.githubusercontent.com/ardatarhan/omp-swarm/main/docs/media/agent.png)

</details>

## Web dashboard

Run `/swarm web` to open a read-only view on your machine. Jump from a blocker to its message, search the feed, or select an agent in the communication graph to see their posts.

![Local dashboard showing checkout tasks, a blocked review, the activity feed, and links between agents.](https://raw.githubusercontent.com/ardatarhan/omp-swarm/main/docs/media/dashboard.webp)

**Pause** freezes your view, not the workers. `/swarm web stop` closes the dashboard without stopping the team.

## Commands

| Command | What it does |
| --- | --- |
| `/swarm` | Prepare the input line without starting workers. |
| `/swarm <goal>` | Start a team or give the current team another task. |
| `/swarm --preset <name> <goal>` | Start a task with a configured team preset (roster constraints, narrowed caps, and mandatory Swarm-verified checks). |
| `/swarm board` | Open the current or last stopped team's board. |
| `/swarm agents` | Inspect agents without changing OMP's built-in `/agents`. |
| `@name <message>` | Send a private follow-up to an existing agent. |
| `/swarm diff [name]` | Review the current Git working tree, even without a team, or pass a worker name to inspect an isolated working copy with a read-only `git merge-tree` conflict preview. |
| `/swarm export [md\|json]` | Export a sanitized PR-ready Markdown or JSON report for the current or last saved team (saved privately alongside the overview; no model requests). |
| `/swarm resume [name]` | List interrupted or budget-paused workers (or confirm a named one) and start one confirmed follow-up turn (granting extra budget for budget-paused workers). Nothing starts without confirmation in the UI. |
| `/swarm doctor` | Run read-only diagnostics for OMP version, host capabilities, `swarm.json`, check binaries, Git, and models (works even on a broken config; no model requests). |
| `/swarm web` | Open the local dashboard. |
| `/swarm web stop` | Close the dashboard only. |
| `/swarm stop` | Stop the team and dashboard. Keep history and file changes. |

Each explicit goal, including a follow-up, locks the coordinator's workspace tools until it assigns work to a real worker. A plan, a failed assignment or a standby observer does not unlock them. Ordinary chats are unaffected.

## Configuration

Swarm creates `~/.omp/agent/swarm.json` on first use in a main session. Custom profiles use their own agent directory. Existing settings are preserved, including a previous `swarm-language` preference unless the JSON file already sets `language`.

| Command | What it does |
| --- | --- |
| `/swarm config` | Show profile and project paths, effective roles, and limits. Close with `Esc` or `q`. |
| `/swarm config edit` | Edit the profile in OMP. Invalid edits are not saved. |
| `/swarm config reset` | Restore the default profile after confirmation. Project files stay untouched. |
| `/swarm lang` | Show the current interface language. |
| `/swarm lang en` | Switch to English. Use `tr` for Turkish or `auto` to follow the goal. |

These commands make no model requests. A malformed file blocks new goals. You can repair a broken profile with `/swarm config edit`. If the file changed on disk while you were editing, reopen it before saving.

<details>
<summary>Default profile · Six workers, English interface, read-only reviewer</summary>

```json
{
  "language": "en",
  "maxWorkers": 6,
  "models": {
    "default": { "thinking": "medium" },
    "frontend": { "thinking": "high" },
    "backend": { "thinking": "high" },
    "reviewer": { "tools": ["read", "grep"] }
  }
}
```

`language` belongs to the profile. Changes apply immediately to the terminal and open dashboard, not to existing messages or files. In `auto` mode, the interface starts in Turkish, then uses Turkish for detected Turkish goals and English otherwise.

</details>

<details>
<summary>Project overrides · Narrow permissions and worker limits</summary>

A trusted project's `.omp/swarm.json` can narrow the profile's limits and permissions. Swarm ignores this file in untrusted projects. This example allows three workers and limits the reviewer role to one agent with the `read` tool:

```json
{
  "maxWorkers": 3,
  "models": {
    "reviewer": { "max": 1, "tools": ["read"] }
  }
}
```

</details>

<details>
<summary>Role inheritance, model selection, and fallback behavior</summary>

- **Roles:** `frontend-mobile-2` inherits from `default`, `frontend`, and `frontend-mobile`. More specific settings take precedence. New assignments reread both files without restarting running workers.
- **Models:** Set `model` to an available `provider/id` or an ordered list of fallbacks. Without a selection, workers use the coordinator's model. `spread: true` distributes work across available providers and models in that list. A replacement list needs its own `spread` setting.
- **Limits:** `maxWorkers` and each role's `max` accept integers from 1 to 12. Waiting and paused workers count. Retired workers and observers do not. Omitting `maxWorkers` from a custom profile leaves the hard ceiling of 12. Optional `maxTokens` (`1000`–`100_000_000`) and `maxTurns` (`1`–`1000`) can be set at the root (team-wide) and per role; trusted projects can tighten or add caps but never loosen a profile cap, observers are exempt, and private turns are excluded.
- **Verified checks:** Define up to 16 named argv presets under `checks` in the profile, or add new names in trusted `.omp/swarm.json` (e.g. `"checks": { "unit": ["bun", "test"] }`). Profile check names and commands are authoritative: a project cannot override an existing profile check, and untrusted projects cannot define `checks`. Workers can execute configured presets directly via `run_check` (`shell: false`) to record Swarm-verified evidence.
- **Team presets:** Define up to 16 named templates under `presets` in the profile. A trusted `.omp/swarm.json` can narrow an existing profile preset (never add a new preset or widen it): caps take the minimum, required checks are intersected, members intersect by name with read-only, paths and workspace restrictions preserved. Presets support `members` (`name`, optional `count`, `readOnly`, `paths`, `workspace`, `maxTokens`, `maxTurns`, `brief`), optional `maxWorkers`/`maxTokens`/`maxTurns`, and required `checks`. Start with `/swarm --preset <name> <goal>`: Swarm resolves the preset fail-closed before dispatch, narrows `maxWorkers` and role/team budget caps, enforces the roster and per-member count, applies `workspace` and `brief` on matching workers (including hyphen-prefix variants), and blocks `finish` until every required check has a current, passing **Swarm-verified** `run_check` record.
- **Capabilities:** A role can set `thinking`, `tools`, `skills`, and `codemode`. Projects cannot widen profile allowlists: a project cannot grant `tools`, `skills`, or `codemode` that the profile role does not explicitly allow. Observers do not receive worker tools.
- **Compaction:** With `omp-swarm`, set `compaction.model` to a `provider/id` or ordered array of available IDs. Summaries try distinct eligible models in order, then the current worker, without switching its chat model. `[]` means worker only. Omit the field for OMP defaults. A successful checkpoint with more than **200,000 retained tokens** after pruning requests compaction after the tool batch. A parked worker stays parked. Raw local history is preserved.

</details>

<details>
<summary>Worker tools and JavaScript · Optional profile settings</summary>

This example grants a read-only extension named `catalog_price` to a worker with a restricted tool list. Replace the example name with an enabled tool's exact OMP name. To restrict the grant to just this role, also give other roles explicit `tools` lists without that name.

```json
{
  "extraTools": ["catalog_price"],
  "models": {
    "buyer": { "tools": ["read", "catalog_price"], "codemode": true }
  }
}
```

`extraTools` is empty by default. A project can narrow the profile list but cannot grant new tools. A role's `tools` list is another ceiling. Swarm never starts a new MCP server for a worker. It checks the original tool and current permissions on each call. Observers get none. Read-only workers need tools marked read-safe by OMP; an MCP read-only hint alone is not enough.

**External calls run in the parent's directory**, even for a worker in a copy. Grant only trusted tools. A copy does not isolate their effects.

A worker with `codemode: true` can call `codemode` with a JavaScript function body in `code`:

```js
const price = await tool('catalog_price', { item: 'apple' });
store.lastPrice = Number(price);
return { dozen: store.lastPrice * 12 };
```

The QuickJS sandbox has no host imports, filesystem, network or process APIs. `tool` returns text and throws on failure. It only exposes the worker's permitted workspace and external tools, not board controls. Each script gets fresh globals. The JSON `store` survives successful scripts in the same live worker, separately for public and private turns.

Limits: 16 sequential calls, 250 ms of JavaScript, 30 seconds total, 16 MiB heap, 65,536 UTF-16 units each for code, request, store and output, and 262,144 per child result.

</details>

## Workspaces and costs

Workers share the project directory by default. Writers with disjoint paths can run together. Overlapping or unspecified write scopes queue; a queued worker's activity note names the first worker blocking it and the conflicting repo-relative path, distinguishing "writing now" from "waiting ahead in queue", and unspecified scopes show as covering the whole repo. **This is scheduling, not a sandbox.** Shell access is a separate permission. Read-only roles can inspect the project and approved skill files. If a required OMP permission decision cannot be delegated, the tool does not run.

Each active model consumes quota. The first worker brings in a standby monitor that checks for stalls after roughly three minutes without progress. Ask for `@narrator` explicitly for shared progress summaries. Both observers use model requests when they wake. A finished team stays available for follow-ups. Reopening a saved session does not replay unfinished tool calls; workers whose last state was interrupted are marked as such on the board, in agent detail, the overview and the dashboard. They never start on their own; `/swarm resume` confirms and starts one follow-up turn, and an ordinary `@name <message>` also starts a new turn and clears the mark, as always.

Private turns are excluded from these figures, from the shared board and from the web dashboard; they stay in the local session history. The board card shows only a worker's reported-token total (and nothing when nothing was reported); the per-model breakdown and the `unknown` marker appear in the list view, agent detail and the dashboard. This figure is not a bill or a cost total. A model that hit its quota shows quota exhausted; a short provider wait shows temporary wait with the remaining time, and the note clears itself when the wait ends. When configured `maxTokens` or `maxTurns` caps are reached (per role or team-wide), Swarm pauses the worker before or mid-turn, surfaces the budget brake in the board, overview, agent detail and web dashboard, and waits for `/swarm resume [name]` to confirm extra budget before continuing.

Workers can run configured `checks` presets through `run_check`: Swarm executes the argv directly (`shell: false`) in the worker's directory and records the actual exit code as **Swarm-verified** evidence bound to the workspace fingerprint. A verifying worker can also report a test command and its exit code with `record_test_evidence`, which Swarm records as a **worker-reported** declaration without running it (and rejects `check:` names reserved for `run_check`). Commands containing absolute paths (`/…` including a bare `/`, `//server/share`, `--opt=/…`, `--root=/`, quoted, `(cd /…`, `file://`, `~/…`) are rejected — this is a heuristic audit, not a sandbox — and `https://…` URLs and relative paths such as `./src/a.ts` and `../src/a.ts` are accepted as given; the command text is stored as typed (leading/trailing whitespace trimmed). `finish` compares the last record per command against a content-based fingerprint of the main working tree (staged, unstaged and untracked files; staging or committing alone does not stale the evidence). Commands with a non-zero exit code or changed tree content reject `finish` with the command name, source label and reason; rerun the command on the current tree and record it again. With no evidence, finishing behaves as before.

<details>
<summary>Isolate a worker in a separate copy</summary>

Name the worker that needs a copy and the worker responsible for integration. Swarm uses a Git worktree when possible and a file copy otherwise. It does not automatically merge, commit, or push. Run `/swarm diff <worker>` — or press `d` on the board with that worker selected, following the hint in agent detail — to inspect both committed and uncommitted copy changes alongside a read-only `git merge-tree` conflict preview against the main tree. You can also inspect retained copies at the reported path with `git status` and `git diff`, or compare files directly outside Git.

</details>

## Privacy

- **Local history:** Private messages can remain in agent history. They are not encrypted separately and may be included if you explicitly copy an agent's history.
- **Shared feed:** The dashboard excludes private messages, raw errors, and tool transcripts. Keep credentials out of public posts. The server listens on `127.0.0.1` on a random port. Local applications with the private URL can read it.
- **Exports:** Each saved team has separate `plan.json` and `view.json` files, plus `report.md` / `report.json` (`0o600`) when exported via `/swarm export [md|json]`. Reports follow the same sanitization boundary as the dashboard and exclude private turns, raw errors, tool transcripts, and absolute paths. Only validated PNG, JPEG, or WebP images inside that team's output directory can be shared, up to 8 MiB each and the 24 most recent distinct images.

## License

[MIT](https://github.com/ardatarhan/omp-swarm/blob/main/LICENSE)
