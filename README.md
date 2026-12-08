# DrBacklog.md

An [MCP](https://modelcontextprotocol.io) server that manages a software
development backlog stored entirely in a single flat Markdown file
(`backlog.md`). Optimized for token efficiency and clean human/AI collaboration.

## How it works

The backlog file has two zones:

- **The index (top)** — compact checkbox lists of task titles per status
  section, each linking to its detail block. This zone is _derived_: the
  server rebuilds it from the task details on every write, so it never drifts.
- **Task Details (bottom)** — the authoritative record of every task, with
  full descriptions and resolutions.

Tasks live in three sections, keyed by status: `TODO`, `DONE`, `CLOSED`.

Each task has a stable, id-based anchor (`<a id="task-101"></a>`), so editing a
title never breaks the index links.

### Example `backlog.md`

```markdown
# DrBacklog

## TODO

- [ ] [#101: Implement OAuth2 login](#task-101)

## DONE

- [x] [#102: Fix database migration timeout](#task-102)

## CLOSED

---

## Task Details

<a id="task-101"></a>

### #101: Implement OAuth2 login

- **Status:** TODO
- **Created:** 2026-07-16
- **Description:** Integrate Google and GitHub authentication.
```

Content the parser doesn't recognize (freeform notes, unknown fields) is
preserved verbatim on a round trip, so hand-edits survive.

### Epics (optional)

Tasks can optionally be grouped into epics. This is entirely opt-in: a
backlog with no epics renders exactly as above, with no extra section. An
epic is just a named grouping — it has no status of its own; whether its
tasks are done is tracked per-task, same as always.

Once a task is linked to an epic, its details block gains an `Epic` field and
an `## Epics` section appears at the end of the file:

```markdown
<a id="task-101"></a>

### #101: Implement OAuth2 login

- **Status:** TODO
- **Created:** 2026-07-16
- **Epic:** #5
- **Description:** Integrate Google and GitHub authentication.

## Epics

<a id="epic-5"></a>

### Epic #5: Auth overhaul

- **Description:** Replace the old session system.
```

The top index never shows epic membership (it stays exactly the compact
checkbox list it's always been) — that's only visible in a task's or epic's
own details. Manage epics with `add_epic`, `update_epic`, `remove_epic`, and
`set_task_epic` (link or, called with no `epicId`, unlink); read them back
with `get_epic`, `list_epics`, and `get_epic_tasks` (see [Tools](#tools)).

### Priorities (optional)

Tasks can carry a priority: `HIGH`, `MEDIUM`, or `LOW`. Like epics, this is
entirely opt-in — a task nobody has prioritized gets no `Priority` field and no
index marker, so a backlog that doesn't use priorities looks exactly as it
always did. Untriaged is a real, distinct state, not a synonym for `MEDIUM`:
it means nobody has decided yet.

A prioritized task shows a marker in the top index (`!!!` / `!!` / `!`) and a
field in its details:

```markdown
## TODO

- [ ] [#101: Implement OAuth2 login](#task-101) !!!
- [ ] [#103: Rename an internal helper](#task-103) !
- [ ] [#104: Nobody has triaged this one](#task-104)

---

## Task Details

<a id="task-101"></a>

### #101: Implement OAuth2 login

- **Status:** TODO
- **Priority:** HIGH
- **Created:** 2026-07-16
- **Description:** Integrate Google and GitHub authentication.
```

Set one with `set_task_priority` (call it with no `priority` to clear it back
to untriaged), or pass `priority` to `add_task`. `find_tasks` takes a
`priority` filter.

**Ordering is never automatic.** Writing a priority doesn't move a task, so
reprioritizing one item doesn't reshuffle the file and blow up the diff. Two
separate tools handle order, and the distinction matters:

- `list_tasks_by_priority` — a read-only **view**, HIGH first and untriaged
  last. Nothing is filtered out by default (untriaged tasks come along at the
  end), and `backlog.md` is not touched. This is the "what should I work on
  next" tool.
- `sort_backlog_by_priority` — actually **rewrites** `backlog.md` with its
  tasks reordered. It touches every task line, so it only runs when you ask
  for it explicitly.

A hand-written `* **Priority:** high` is read case-insensitively. A value
that isn't one of the three levels (`* **Priority:** whenever I get to it`)
is left alone as an unrecognized line and preserved verbatim, rather than
being coerced into a level you never chose.

### Migrating an old (pre-rename) `backlog.md`

Versions before 0.3.0 used a hospital-themed format (`🚨 CRITICAL (TODO)`,
`🩺 STABLE (DONE)`, `🗂️ ARCHIVED (CLOSED)`, `🔬 Patient Ledger`, and an
`Admitted` field). Every tool detects an old-format file and refuses to run,
returning a message asking the AI to confirm with you and retry the same call
with `migrate: true`. That migrates the file in place — renaming headings and
`Admitted` → `Created`, changing no task data — then runs the originally
requested action. No separate migration step or tool call is needed; just
approve it when asked.

The TUI handles the same case itself: open an old-format backlog and it shows
what migration will change and waits for `y` before touching the file (`esc`
or `q` quits and leaves it alone).

## Install

Requires Node.js ≥ 20. There are two ways to install; pick one, then see
[Configure in Claude Code](#configure-in-claude-code) below.

### Option A — from source

Best if you want to track `main` or hack on the server.

```bash
git clone https://github.com/dylanclaywell/drbacklog.md
cd drbacklog.md
npm install
npm run build
```

This compiles to `dist/`, with the server entrypoint at `dist/index.js`. Point
your MCP config at that absolute path (see the `node` example below).

### Option B — from a release tarball

Best for a plain install. Each [GitHub Release](https://github.com/dylanclaywell/drbacklog.md/releases)
attaches a prebuilt `drbacklog-<version>.tgz` — it already contains the compiled
`dist/`, so no build step is needed. Download it, then install globally:

```bash
npm i -g ./drbacklog-<version>.tgz
```

This puts a `drbacklog` command on your `PATH`; point your MCP config at that
command name (see the `drbacklog` example below).

### Updating

```bash
drbacklog update           # show what's new, ask, then install it
drbacklog update --check   # just report; exits 1 when an update is available
drbacklog update --yes     # install without asking
```

This checks the latest [GitHub Release](https://github.com/dylanclaywell/drbacklog.md/releases).
For a global install (Option B) it downloads the release tarball, verifies it
against the SHA-256 digest GitHub records for the asset, and runs
`npm install -g` on it. For a git checkout (Option A) it tells you to
`git pull && npm install && npm run build` instead of installing over it.
Restart Claude Code afterwards so the MCP server picks up the new version.

The TUI also checks, at most once a day (cached in `~/.drbacklog/`), and shows
a one-line notice in its status bar when a newer release exists. It never
installs anything itself. Set `DRBACKLOG_NO_UPDATE_CHECK=1` to turn the check
off; it's also skipped when `CI` is set.

## Configure in Claude Code

Add the server to your MCP config (e.g. a project-scoped `.mcp.json`).

**Option A (from source)** — run the built entrypoint with `node`:

```json
{
  "mcpServers": {
    "drbacklog": {
      "command": "node",
      "args": ["/absolute/path/to/drbacklog.md/dist/index.js"]
    }
  }
}
```

**Option B (global install)** — reference the `drbacklog` command directly:

```json
{
  "mcpServers": {
    "drbacklog": {
      "command": "drbacklog"
    }
  }
}
```

> **Windows note:** if the bare `drbacklog` command fails to launch, the global
> npm shim may not be on the resolved `PATH`. Use its full path instead — the
> bin lives one directory up from `npm root -g`, typically
> `C:\Users\<you>\AppData\Roaming\npm\drbacklog.cmd`.

### Where the backlog file lives

The file path is resolved in this order:

1. **`--file <path>`** on the command line — an explicit override for one run
   (absolute, or relative to the working directory). Works on both `drbacklog`
   and `drbacklog-tui`.
2. **`DRBACKLOG_FILE`** environment variable — the same idea, for the life of
   the process. Set it in the server's `env` block in `.mcp.json` (shown below).
3. **`.drbacklog.json`** — the nearest project config, found by walking up from
   the project directory. Its `file` key resolves relative to the config file
   itself, so the config stays correct no matter which subdirectory a command
   runs in:

   ```json
   { "file": "docs/backlog.md" }
   ```

   Commit it and the MCP server, the TUI, your teammates, and CI all agree on
   one backlog with nothing to configure per machine. The TUI offers to write
   this file for you the first time it can't find a backlog. Unknown keys are
   ignored and preserved on write; a malformed config falls through to the
   defaults rather than failing.
4. **`CLAUDE_PROJECT_DIR`/backlog.md** — Claude Code sets `CLAUDE_PROJECT_DIR`
   to the project root, so with no configuration each project automatically
   gets its own `backlog.md` — even from a single user-scoped server entry.
5. **`./backlog.md`** in the current working directory — final fallback.

### Missing or multiple backlogs

The server never creates a backlog file on its own. When nothing pins a file
(steps 1–3) it scans the project (two levels deep) for backlog-shaped markdown:

- exactly one found elsewhere (e.g. `docs/backlog.md`) → it is used;
- several found → every tool refuses to guess and lists them;
- the resolved file doesn't exist → every tool says so and asks.

The AI recovers with two tools: `list_backlog_files` shows the active and
candidate files (also as structured data, `{ active, candidates }`, for apps), and `set_backlog_file` records the user's choice in
`.drbacklog.json` and switches immediately (`create: true`, only after the user
confirms, starts a new backlog).

To pin one shared file, add an `env` block to the server entry:

```json
{
  "mcpServers": {
    "drbacklog": {
      "command": "node",
      "args": ["/absolute/path/to/drbacklog.md/dist/index.js"],
      "env": { "DRBACKLOG_FILE": "/absolute/path/to/shared/backlog.md" }
    }
  }
}
```

The file is created with an empty skeleton on first run if it doesn't exist.

## Terminal UI

DrBacklog also has a terminal UI for browsing and triaging the backlog
yourself. Run it from your project directory:

```bash
drbacklog-tui                                     # Option B (global install)
node /absolute/path/to/drbacklog.md/dist/tui.js   # Option A (from source)
npm run tui                                       # from a clone, without building
```

It finds the backlog the same way the server does (see
[Where the backlog file lives](#where-the-backlog-file-lives)), and takes
`--file <path>` to open a specific one (with `npm run tui`, pass it after `--`:
`npm run tui -- --file docs/backlog.md`). The Windows note above applies here
too: the shim is `drbacklog-tui.cmd`.

You can keep it open while the AI works on the same file. The TUI reloads when
the file changes on disk, and it won't save a change to a task that changed
since it was shown: it reloads instead, and a description edit asks before
overwriting.

| Key              | Action                                                     |
| ---------------- | ---------------------------------------------------------- |
| `←`/`→`, `1`–`3` | Switch between TODO, DONE and CLOSED                       |
| `j`/`k`, `↑`/`↓` | Move the selection                                         |
| `pgup`/`pgdn`    | Move the selection a page at a time                        |
| `home`/`end`     | Jump to the first or last task                             |
| `enter`          | Read the task (see below)                                  |
| `tab`            | Toggle list and board view                                 |
| `[`/`]`          | Narrow or widen the list beside the details panel          |
| `/`              | Fuzzy filter (`enter` keeps it, `esc` clears it)           |
| `s`              | Sort by priority or by file order (view only)              |
| `p`              | Filter by priority: all, each level, untriaged (view only) |
| `m`              | Move the task to another status                            |
| `P`              | Set or clear the task's priority                           |
| `e`              | Edit the description (`ctrl+s` saves, `esc` discards)      |
| `E`              | Show epics (see below)                                     |
| `r`              | Reload from disk                                           |
| `q`              | Quit                                                       |

In list view the selected task's details sit in a panel to the right of the
list. `enter` moves focus into that panel, and the arrows (or `j`/`k`) then
scroll the description instead of moving the selection: `pgup`/`pgdn` or
`space` page through it, `g`/`G` or `home`/`end` jump to the top or bottom, and `esc` returns
to the list. `e`, `m` and `P` still act on the task while you read. Board view,
and list view on a terminal narrower than 80 columns, have no room for the
panel, so `enter` opens the task full screen instead, with the same keys.

`E` lists the backlog's epics, each with how many of its tasks are resolved
(DONE or CLOSED) out of the total. Beside the list is the selected epic's
description and its tasks. `enter` goes back to the task list or board showing
only that epic's tasks. Like the other filters, this one is view only, and
`esc` clears it. `esc` or `E` leaves the epics screen without filtering.

## Tools

| Tool                  | Description                                                |
| --------------------- | ---------------------------------------------------------- |
| `add_task`            | Add a new task (starts as TODO).                           |
| `move_task`           | Change a task's status; optionally record a resolution.    |
| `update_task`         | Edit a task's title, description, or resolution.           |
| `remove_task`         | Permanently delete a task.                                 |
| `get_task`            | Retrieve one task's full details by id.                    |
| `get_backlog_summary` | Compact list of all tasks by status, without the details.  |
| `get_backlog_data`    | Every task and epic as structured data, for apps that display the backlog (agents should use the read tools above). |
| `export_backlog`      | Export all tasks to a CSV or JSON file for external tools. |
| `find_tasks`          | Fuzzy-search tasks by title/description, ranked best-first. |
| `add_epic`            | Add a new epic.                                            |
| `update_epic`         | Edit an epic's title or description.                       |
| `remove_epic`         | Permanently delete an epic (unlinks its tasks, not delete). |
| `set_task_epic`       | Link a task to an epic; omit `epicId` to unlink.            |
| `get_epic`            | Retrieve one epic's title and description by id.            |
| `list_epics`          | Compact list of all epics (id and title only).             |
| `get_epic_tasks`      | Compact list of all tasks linked to a given epic.           |
| `set_task_priority`   | Set a task's priority; omit `priority` to clear it.         |
| `list_tasks_by_priority` | Read-only view of tasks in priority order (untriaged last). |
| `sort_backlog_by_priority` | Rewrite `backlog.md` with its tasks reordered by priority. |

## Development

```bash
npm run dev          # run the server with live reload
npm test             # run the test suite (vitest)
npm run typecheck    # type-check without emitting
npm run lint         # eslint
npm run format       # prettier --write
```
