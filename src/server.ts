// MCP server wiring: registers the DrBacklog tools against a BacklogStore.
//
// Tool names and result strings are plain and conventional. Mutations go
// through store.mutate so they are serialized and persisted atomically; reads
// use store.load.

import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { writeFile } from 'node:fs/promises';
import { stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import {
  addEpic,
  addTask,
  EpicNotFoundError,
  exportBacklog,
  findTasks,
  getEpic,
  getEpicTasks,
  getTask,
  listEpics,
  listTasksByPriority,
  moveTask,
  removeEpic,
  removeTask,
  setTaskEpic,
  setTaskPriority,
  sortTasksByPriority,
  TaskNotFoundError,
  updateEpic,
  updateTask,
} from './operations.js';
import { writeConfiguredPath } from './config.js';
import { discoverBacklogFiles, displayPath, type BacklogLocation } from './discover.js';
import { renderSummary } from './render.js';
import { LegacyFormatError, type BacklogStore, type LoadOptions } from './store.js';
import type { Epic, Task, TaskPriority } from './model.js';

const idSchema = z.coerce.number().int().positive();

const statusSchema = z.enum(['TODO', 'DONE', 'CLOSED']);

// Spelled out rather than derived from PRIORITIES so the generated JSON schema
// stays a plain string enum. The `satisfies` keeps it honest: dropping a level
// from the model without updating this list is a compile error.
const prioritySchema = z.enum(['HIGH', 'MEDIUM', 'LOW']);
const _priorityValuesMatchModel = prioritySchema.options satisfies readonly TaskPriority[];

// Output shapes for the structured (app-facing) results. Apps parse these, so
// they are a contract: change them only additively.
const taskDataSchema = z.object({
  id: z.number().int(),
  title: z.string(),
  description: z.string(),
  status: statusSchema,
  created: z.string(),
  resolution: z.string().optional(),
  priority: prioritySchema.optional(),
  epicId: z.number().int().optional(),
});

const epicDataSchema = z.object({
  id: z.number().int(),
  title: z.string(),
  description: z.string(),
});

const backlogDataSchema = {
  file: z.string().describe('Absolute path of the active backlog file.'),
  title: z.string().describe("The backlog document's H1 title."),
  tasks: z.array(taskDataSchema).describe('Every task, in document order.'),
  epics: z.array(epicDataSchema),
};

const backlogFilesSchema = {
  active: z
    .string()
    .nullable()
    .describe('Absolute path of the backlog file in use, or null while the choice is ambiguous.'),
  candidates: z
    .array(z.string())
    .describe('Absolute paths of the backlog files found in the project.'),
};

// Every tool takes this: the file is only migrated from the pre-rename format
// when a caller passes migrate: true, so an old file is never rewritten
// without an explicit, per-call opt-in (see LegacyFormatError below).
const migrateSchema = z
  .boolean()
  .optional()
  .describe(
    'Set true to migrate backlog.md from the old pre-rename format before running this tool. ' +
      'Only set this after the user has confirmed migrating is OK.',
  );

interface CreateServerOptions {
  /** Directory to write export files into (trusted; filenames are fixed). Defaults to the backlog's directory. */
  exportDir?: string;
  /**
   * How the backlog file was resolved. When it is `ambiguous`, every backlog
   * tool refuses to run until `set_backlog_file` picks one.
   */
  location?: BacklogLocation;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

function text(body: string): CallToolResult {
  return { content: [{ type: 'text' as const, text: body }] };
}

function errorText(body: string): CallToolResult {
  return { content: [{ type: 'text' as const, text: body }], isError: true };
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/** A task as plain data for structured output: no passthrough lines, no undefined keys. */
function taskData(task: Task) {
  return {
    id: task.id,
    title: task.title,
    description: task.description,
    status: task.status,
    created: task.created,
    ...(task.resolution !== undefined && { resolution: task.resolution }),
    ...(task.priority !== undefined && { priority: task.priority }),
    ...(task.epicId !== undefined && { epicId: task.epicId }),
  };
}

function notFound(id: number) {
  return errorText(`No task #${id} found.`);
}

function notFoundEpic(id: number) {
  return errorText(`No epic #${id} found.`);
}

function legacyFormat() {
  return errorText(
    'backlog.md is in the old pre-rename format (CRITICAL/STABLE/ARCHIVED headings, ' +
      '"Admitted" field) and needs a one-time migration before this can run. Migration only ' +
      'renames headings and the Admitted field to Created — no tasks are changed. Confirm ' +
      'with the user that migrating now is OK, then retry this exact call with migrate: true.',
  );
}

/** Run a tool body, translating known store/operation errors to a text result. */
async function handleErrors(fn: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof LegacyFormatError) return legacyFormat();
    throw err;
  }
}

/** Today's date as YYYY-MM-DD from the server clock. */
function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function formatTaskDetail(task: Task): string {
  const lines = [
    `Task #${task.id}:`,
    `* Status: ${task.status}`,
    `* Created: ${task.created}`,
    `* Title: ${task.title}`,
    `* Description: ${task.description}`,
  ];
  if (task.priority !== undefined) lines.push(`* Priority: ${task.priority}`);
  if (task.epicId !== undefined) lines.push(`* Epic: #${task.epicId}`);
  if (task.resolution !== undefined) lines.push(`* Resolution: ${task.resolution}`);
  return lines.join('\n');
}

function formatTaskList(tasks: Task[], emptyMessage: string): string {
  if (tasks.length === 0) return emptyMessage;
  return tasks
    .map((task) => {
      const priority = task.priority === undefined ? '' : ` · ${task.priority}`;
      return `- [#${task.id}: ${task.title}](#task-${task.id}) — ${task.status}${priority}`;
    })
    .join('\n');
}

function formatEpicDetail(epic: Epic): string {
  return [`Epic #${epic.id}: ${epic.title}`, `* Description: ${epic.description}`].join('\n');
}

function formatEpicList(epics: Epic[]): string {
  if (epics.length === 0) return 'No epics.';
  return epics.map((epic) => `- #${epic.id}: ${epic.title}`).join('\n');
}

function formatEpicTaskList(epicId: number, tasks: Task[]): string {
  return formatTaskList(tasks, `No tasks linked to epic #${epicId}.`);
}

export function createServer(store: BacklogStore, options: CreateServerOptions): McpServer {
  const server = new McpServer({ name: 'drbacklog', version: '0.1.0' });

  // Set while several backlogs exist and nothing pins one; cleared by set_backlog_file.
  let ambiguous = options.location?.ambiguous;
  const projectDir = (): string => options.location?.projectDir ?? dirname(store.path);

  function chooseFileMessage(candidates: readonly string[]): string {
    const dir = projectDir();
    return (
      'Multiple backlog files were found and none is configured, so DrBacklog will not guess:\n' +
      candidates.map((c) => `- ${displayPath(dir, c)}`).join('\n') +
      `\nAsk the user which one is the project's backlog (or whether to create a new one), then ` +
      `call set_backlog_file with it. That records the choice in .drbacklog.json so every ` +
      'later session picks the right file automatically.'
    );
  }

  function missingFileMessage(): string {
    const dir = projectDir();
    const rel = displayPath(dir, store.path);
    const others = discoverBacklogFiles(dir);
    return (
      `No backlog file exists at ${rel}, and DrBacklog will not create one on its own.\n` +
      (others.length > 0
        ? `Other backlog files found: ${others.map((c) => displayPath(dir, c)).join(', ')}. ` +
          'If one of those is the real backlog, confirm with the user and call set_backlog_file with it.\n'
        : '') +
      `Ask the user whether to create a new backlog at ${rel}; if they agree, call ` +
      `set_backlog_file with file: "${rel}" and create: true.`
    );
  }

  /** Refuse to touch any file while the target is ambiguous, else run the tool body. */
  async function guarded(fn: () => Promise<CallToolResult>): Promise<CallToolResult> {
    if (ambiguous) return errorText(chooseFileMessage(ambiguous));
    if (!(await fileExists(store.path))) return errorText(missingFileMessage());
    return handleErrors(fn);
  }

  server.registerTool(
    'list_backlog_files',
    {
      title: 'List backlog files',
      description:
        'Show which backlog file DrBacklog is using and any other backlog files found in the ' +
        'project. Use this when a tool reports multiple or missing backlogs, or when the tasks ' +
        'you expected are not there — a different file may hold the real backlog.',
      inputSchema: {},
      outputSchema: backlogFilesSchema,
    },
    (): CallToolResult => {
      const dir = projectDir();
      const candidates = discoverBacklogFiles(dir);
      const lines = [
        ambiguous
          ? 'Active backlog: none chosen yet (ambiguous).'
          : `Active backlog: ${displayPath(dir, store.path)}`,
        candidates.length > 0
          ? `Backlog files found in the project:\n${candidates.map((c) => `- ${displayPath(dir, c)}`).join('\n')}`
          : 'No backlog files found in the project.',
      ];
      if (candidates.length > 1 || ambiguous) {
        lines.push('To pick one, confirm with the user and call set_backlog_file.');
      }
      return {
        ...text(lines.join('\n')),
        structuredContent: {
          active: ambiguous ? null : resolve(store.path),
          candidates: candidates.map((c) => resolve(c)),
        },
      };
    },
  );

  server.registerTool(
    'set_backlog_file',
    {
      title: 'Choose the backlog file',
      description:
        "Record which file holds this project's backlog by writing it to .drbacklog.json, and " +
        'switch to it immediately. Use after list_backlog_files when several backlogs exist, or ' +
        'when the real backlog is not at backlog.md. The path is relative to the project root. ' +
        'Only pass create: true to start a brand-new backlog, after the user confirms.',
      inputSchema: {
        file: z.string().min(1),
        create: z.boolean().optional(),
      },
    },
    async ({ file, create }) => {
      const dir = projectDir();
      const target = resolve(dir, file);
      let exists = false;
      try {
        const info = await stat(target);
        if (info.isDirectory()) return errorText(`${file} is a directory — name a backlog file.`);
        exists = true;
      } catch {
        // Missing — only acceptable with create: true.
      }
      if (!exists && !create) {
        return errorText(
          `${file} does not exist. Run list_backlog_files to see the real backlog files, or ` +
            'pass create: true (after the user confirms) to start a new one there.',
        );
      }
      await writeConfiguredPath(dir, target);
      await store.setPath(target);
      if (!exists) await store.ensureInitialized();
      ambiguous = undefined;
      return text(
        `${exists ? 'Using' : 'Created'} ${displayPath(dir, target)} and saved it to .drbacklog.json.`,
      );
    },
  );

  server.registerTool(
    'add_task',
    {
      title: 'Add a task',
      description:
        'Add a new task to the backlog. New tasks start with status TODO. Set priority only ' +
        'if the user indicated how urgent this is — leaving it off marks the task untriaged, ' +
        'which is more honest than guessing a level.',
      inputSchema: {
        title: z.string().min(1),
        description: z.string(),
        priority: prioritySchema.optional(),
        migrate: migrateSchema,
      },
    },
    async ({ title, description, priority, migrate }) =>
      guarded(async () => {
        const loadOptions: LoadOptions = { migrate };
        const task = await store.mutate(
          (doc) => addTask(doc, { title, description, created: today(), priority }),
          loadOptions,
        );
        return text(`Created task #${task.id}.`);
      }),
  );

  server.registerTool(
    'move_task',
    {
      title: "Change a task's status",
      description:
        'Move a task to a new status: TODO, DONE, or CLOSED. Optionally record a resolution note (applied when DONE or CLOSED).',
      inputSchema: {
        id: idSchema,
        status: statusSchema,
        resolution: z.string().optional(),
        migrate: migrateSchema,
      },
    },
    async ({ id, status, resolution, migrate }) =>
      guarded(async () => {
        try {
          await store.mutate((doc) => moveTask(doc, { id, status, resolution }), { migrate });
          return text(`Task #${id} moved to ${status}.`);
        } catch (err) {
          if (err instanceof TaskNotFoundError) return notFound(id);
          throw err;
        }
      }),
  );

  server.registerTool(
    'update_task',
    {
      title: 'Update a task field',
      description: "Edit a task's title, description, or resolution.",
      inputSchema: {
        id: idSchema,
        field: z.enum(['title', 'description', 'resolution']),
        value: z.string(),
        migrate: migrateSchema,
      },
    },
    async ({ id, field, value, migrate }) =>
      guarded(async () => {
        try {
          await store.mutate((doc) => updateTask(doc, { id, field, value }), { migrate });
          return text(`Task #${id}'s ${field} updated.`);
        } catch (err) {
          if (err instanceof TaskNotFoundError) return notFound(id);
          throw err;
        }
      }),
  );

  server.registerTool(
    'remove_task',
    {
      title: 'Delete a task',
      description: 'Permanently remove a task from the backlog.',
      inputSchema: { id: idSchema, migrate: migrateSchema },
    },
    async ({ id, migrate }) =>
      guarded(async () => {
        try {
          await store.mutate((doc) => removeTask(doc, id), { migrate });
          return text(`Task #${id} removed.`);
        } catch (err) {
          if (err instanceof TaskNotFoundError) return notFound(id);
          throw err;
        }
      }),
  );

  server.registerTool(
    'get_task',
    {
      title: 'Get a task',
      description: "Retrieve a single task's full details by id.",
      inputSchema: { id: idSchema, migrate: migrateSchema },
    },
    async ({ id, migrate }) =>
      guarded(async () => {
        const task = getTask(await store.load({ migrate }), id);
        return task ? text(formatTaskDetail(task)) : notFound(id);
      }),
  );

  server.registerTool(
    'get_backlog_summary',
    {
      title: 'Summarize the backlog',
      description:
        'Return a compact list of all tasks grouped by status (TODO, DONE, CLOSED), without full details. Token-efficient.',
      inputSchema: { migrate: migrateSchema },
    },
    async ({ migrate }) =>
      guarded(async () => {
        const summary = renderSummary(await store.load({ migrate }));
        return text(summary);
      }),
  );

  server.registerTool(
    'get_backlog_data',
    {
      title: 'Read the backlog as data',
      description:
        'Return every task and epic as structured data, for apps and tools that display the ' +
        'backlog. The text result is only a one-line count. Agents should not use this to read ' +
        'the backlog: use get_backlog_summary, find_tasks, or get_task instead.',
      inputSchema: { migrate: migrateSchema },
      outputSchema: backlogDataSchema,
    },
    async ({ migrate }) =>
      guarded(async () => {
        const doc = await store.load({ migrate });
        const file = resolve(store.path);
        return {
          ...text(
            `${plural(doc.tasks.length, 'task')}, ${plural(doc.epics.length, 'epic')} in ` +
              `${displayPath(projectDir(), file)}.`,
          ),
          structuredContent: {
            file,
            title: doc.title,
            tasks: doc.tasks.map(taskData),
            epics: doc.epics.map(({ id, title, description }) => ({ id, title, description })),
          },
        };
      }),
  );

  server.registerTool(
    'export_backlog',
    {
      title: 'Export the backlog',
      description: 'Export all tasks to a CSV or JSON file for external tools.',
      inputSchema: { format: z.enum(['csv', 'json']), migrate: migrateSchema },
    },
    async ({ format, migrate }) =>
      guarded(async () => {
        const { filename, content } = exportBacklog(await store.load({ migrate }), format);
        const outPath = join(options.exportDir ?? dirname(store.path), filename);
        await writeFile(outPath, content, 'utf8');
        return text(`Exported to ${format} format. Saved to ${outPath}.`);
      }),
  );

  server.registerTool(
    'find_tasks',
    {
      title: 'Fuzzy-search tasks',
      description:
        'Fuzzy-search tasks by title and description, ranked best-match-first. Use this instead ' +
        'of get_backlog_summary when looking for tasks matching a topic or keyword — it searches ' +
        'server-side instead of dumping the whole backlog to scan by eye.',
      inputSchema: {
        query: z.string().min(1),
        status: statusSchema.optional(),
        epicId: idSchema.optional(),
        priority: prioritySchema.optional(),
        limit: z.coerce.number().int().positive().max(50).optional(),
        migrate: migrateSchema,
      },
    },
    async ({ query, status, epicId, priority, limit, migrate }) =>
      guarded(async () => {
        const doc = await store.load({ migrate });
        const matches = findTasks(doc, { query, status, epicId, priority, limit });
        return text(formatTaskList(matches, `No matches for '${query}'.`));
      }),
  );

  server.registerTool(
    'add_epic',
    {
      title: 'Add an epic',
      description:
        'Add a new epic: a named grouping of tasks. Opt-in — use only if the user wants to organize tasks into epics.',
      inputSchema: {
        title: z.string().min(1),
        description: z.string(),
        migrate: migrateSchema,
      },
    },
    async ({ title, description, migrate }) =>
      guarded(async () => {
        const epic = await store.mutate((doc) => addEpic(doc, { title, description }), {
          migrate,
        });
        return text(`Created epic #${epic.id}.`);
      }),
  );

  server.registerTool(
    'update_epic',
    {
      title: "Update an epic's field",
      description: "Edit an epic's title or description.",
      inputSchema: {
        id: idSchema,
        field: z.enum(['title', 'description']),
        value: z.string(),
        migrate: migrateSchema,
      },
    },
    async ({ id, field, value, migrate }) =>
      guarded(async () => {
        try {
          await store.mutate((doc) => updateEpic(doc, { id, field, value }), { migrate });
          return text(`Epic #${id}'s ${field} updated.`);
        } catch (err) {
          if (err instanceof EpicNotFoundError) return notFoundEpic(id);
          throw err;
        }
      }),
  );

  server.registerTool(
    'remove_epic',
    {
      title: 'Delete an epic',
      description: 'Permanently remove an epic. Tasks linked to it are unlinked, not deleted.',
      inputSchema: { id: idSchema, migrate: migrateSchema },
    },
    async ({ id, migrate }) =>
      guarded(async () => {
        try {
          await store.mutate((doc) => removeEpic(doc, id), { migrate });
          return text(`Epic #${id} removed. Any linked tasks were unlinked.`);
        } catch (err) {
          if (err instanceof EpicNotFoundError) return notFoundEpic(id);
          throw err;
        }
      }),
  );

  server.registerTool(
    'set_task_epic',
    {
      title: "Link or unlink a task's epic",
      description:
        'Link a task to an epic. Omit epicId to unlink the task from whatever epic it was in.',
      inputSchema: { id: idSchema, epicId: idSchema.optional(), migrate: migrateSchema },
    },
    async ({ id, epicId, migrate }) =>
      guarded(async () => {
        try {
          await store.mutate((doc) => setTaskEpic(doc, { id, epicId }), { migrate });
          return text(
            epicId !== undefined
              ? `Task #${id} linked to epic #${epicId}.`
              : `Task #${id} unlinked from its epic.`,
          );
        } catch (err) {
          if (err instanceof TaskNotFoundError) return notFound(id);
          if (err instanceof EpicNotFoundError) return notFoundEpic(epicId ?? -1);
          throw err;
        }
      }),
  );

  server.registerTool(
    'get_epic',
    {
      title: 'Get an epic',
      description: "Retrieve a single epic's title and description by id.",
      inputSchema: { id: idSchema, migrate: migrateSchema },
    },
    async ({ id, migrate }) =>
      guarded(async () => {
        const epic = getEpic(await store.load({ migrate }), id);
        return epic ? text(formatEpicDetail(epic)) : notFoundEpic(id);
      }),
  );

  server.registerTool(
    'list_epics',
    {
      title: 'List all epics',
      description: 'Return a compact list of all epics (id and title only). Token-efficient.',
      inputSchema: { migrate: migrateSchema },
    },
    async ({ migrate }) =>
      guarded(async () => {
        const epics = listEpics(await store.load({ migrate }));
        return text(formatEpicList(epics));
      }),
  );

  server.registerTool(
    'get_epic_tasks',
    {
      title: 'List the tasks in an epic',
      description: 'Return a compact list of all tasks linked to the given epic.',
      inputSchema: { id: idSchema, migrate: migrateSchema },
    },
    async ({ id, migrate }) =>
      guarded(async () => {
        const doc = await store.load({ migrate });
        if (!getEpic(doc, id)) return notFoundEpic(id);
        return text(formatEpicTaskList(id, getEpicTasks(doc, id)));
      }),
  );

  server.registerTool(
    'set_task_priority',
    {
      title: "Set or clear a task's priority",
      description:
        "Set a task's priority to HIGH, MEDIUM, or LOW. Omit priority to clear it, returning " +
        'the task to untriaged. Untriaged is a real state, distinct from MEDIUM — it means ' +
        'nobody has decided yet.',
      inputSchema: {
        id: idSchema,
        priority: prioritySchema.optional(),
        migrate: migrateSchema,
      },
    },
    async ({ id, priority, migrate }) =>
      guarded(async () => {
        try {
          await store.mutate((doc) => setTaskPriority(doc, { id, priority }), { migrate });
          return text(
            priority !== undefined
              ? `Task #${id} set to ${priority} priority.`
              : `Task #${id}'s priority cleared.`,
          );
        } catch (err) {
          if (err instanceof TaskNotFoundError) return notFound(id);
          throw err;
        }
      }),
  );

  server.registerTool(
    'list_tasks_by_priority',
    {
      title: 'List tasks in priority order',
      description:
        'Return tasks ordered by priority, HIGH first, with untriaged tasks last. Read-only: ' +
        'the backlog file is not reordered. By default nothing is filtered out — untriaged ' +
        'tasks are included at the end — so this is the tool for "what should I work on next". ' +
        'Pass status or priority to narrow it.',
      inputSchema: {
        status: statusSchema.optional(),
        priority: prioritySchema.optional(),
        migrate: migrateSchema,
      },
    },
    async ({ status, priority, migrate }) =>
      guarded(async () => {
        const doc = await store.load({ migrate });
        const tasks = listTasksByPriority(doc, { status, priority });
        return text(formatTaskList(tasks, 'No tasks match.'));
      }),
  );

  server.registerTool(
    'sort_backlog_by_priority',
    {
      title: 'Reorder the backlog file by priority',
      description:
        'Rewrite backlog.md with its tasks reordered by priority, HIGH first and untriaged ' +
        'last. This changes the file itself and touches every task line, so use it only when ' +
        'the user explicitly asks to sort or reorder the backlog. To simply view tasks in ' +
        'priority order without modifying the file, use list_tasks_by_priority instead.',
      inputSchema: { migrate: migrateSchema },
    },
    async ({ migrate }) =>
      guarded(async () => {
        const tasks = await store.mutate((doc) => sortTasksByPriority(doc), { migrate });
        return text(`Backlog reordered by priority (${tasks.length} tasks).`);
      }),
  );

  return server;
}
