import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { BacklogStore } from './store.js';
import { createServer } from './server.js';
import { resolveBacklogLocation } from './discover.js';

interface TextResult {
  content: { type: string; text: string }[];
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
}

function resultText(result: unknown): string {
  return (result as TextResult).content.map((c) => c.text).join('\n');
}

describe('MCP server', () => {
  let dir: string;
  let client: Client;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'drbacklog-mcp-'));
    const store = new BacklogStore(join(dir, 'backlog.md'));
    await store.ensureInitialized();
    const server = createServer(store, { exportDir: dir });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'test-client', version: '0.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  });

  afterEach(async () => {
    await client.close();
    await rm(dir, { recursive: true, force: true });
  });

  async function call(name: string, args?: Record<string, unknown>): Promise<TextResult> {
    return (await client.callTool({ name, arguments: args })) as TextResult;
  }

  it('exposes every tool', async () => {
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(
      [
        'add_task',
        'export_backlog',
        'get_backlog_summary',
        'get_backlog_data',
        'get_task',
        'move_task',
        'remove_task',
        'update_task',
        'find_tasks',
        'add_epic',
        'update_epic',
        'remove_epic',
        'set_task_epic',
        'get_epic',
        'list_epics',
        'get_epic_tasks',
        'set_task_priority',
        'list_tasks_by_priority',
        'sort_backlog_by_priority',
        'list_backlog_files',
        'set_backlog_file',
      ].sort(),
    );
  });

  it('add_task creates a task and reports its id', async () => {
    const result = await call('add_task', { title: 'Login', description: 'OAuth2 flow.' });
    expect(resultText(result)).toContain('Created task #1');
  });

  it('moves a task to DONE with a resolution and reads it back', async () => {
    await call('add_task', { title: 'Login', description: 'OAuth2 flow.' });
    const moved = await call('move_task', { id: 1, status: 'DONE', resolution: 'Shipped.' });
    expect(resultText(moved)).toContain('Task #1 moved to DONE');

    const detail = resultText(await call('get_task', { id: 1 }));
    expect(detail).toContain('Status: DONE');
    expect(detail).toContain('Resolution: Shipped.');
  });

  it('coerces a string id from the client', async () => {
    await call('add_task', { title: 'Login', description: 'OAuth2 flow.' });
    const detail = resultText(await call('get_task', { id: '1' }));
    expect(detail).toContain('Task #1:');
  });

  it('returns an error result for an unknown id', async () => {
    const result = await call('move_task', { id: 999, status: 'DONE' });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('No task #999');
  });

  it('get_backlog_summary lists tasks but omits the task details', async () => {
    await call('add_task', { title: 'Login', description: 'OAuth2 flow.' });
    const summary = resultText(await call('get_backlog_summary', {}));
    expect(summary).toContain('[#1: Login](#task-1)');
    expect(summary).not.toContain('* **Status:**');
  });

  it('export_backlog writes a JSON file to the export directory', async () => {
    await call('add_task', { title: 'Login', description: 'OAuth2 flow.' });
    const result = resultText(await call('export_backlog', { format: 'json' }));
    expect(result).toContain('Exported to json');

    const written = await readFile(join(dir, 'backlog.json'), 'utf8');
    const parsed = JSON.parse(written) as Array<{ id: number; title: string }>;
    expect(parsed).toEqual([expect.objectContaining({ id: 1, title: 'Login' })]);
  });

  describe('get_backlog_data', () => {
    it('returns every task and epic as structured data, in document order', async () => {
      await call('add_epic', { title: 'Auth overhaul', description: 'Replace sessions.' });
      await call('add_task', { title: 'Login', description: 'OAuth2 flow.', priority: 'HIGH' });
      await call('add_task', { title: 'Logout', description: 'Clear the session.' });
      await call('set_task_epic', { id: 1, epicId: 1 });
      await call('move_task', { id: 2, status: 'DONE', resolution: 'Shipped.' });

      const result = await call('get_backlog_data', {});
      expect(result.isError).toBeUndefined();
      expect(resultText(result)).toBe('2 tasks, 1 epic in backlog.md.');

      const created = new Date().toISOString().slice(0, 10);
      expect(result.structuredContent).toEqual({
        file: resolve(dir, 'backlog.md'),
        title: 'DrBacklog',
        tasks: [
          {
            id: 1,
            title: 'Login',
            description: 'OAuth2 flow.',
            status: 'TODO',
            created,
            priority: 'HIGH',
            epicId: 1,
          },
          {
            id: 2,
            title: 'Logout',
            description: 'Clear the session.',
            status: 'DONE',
            created,
            resolution: 'Shipped.',
          },
        ],
        epics: [{ id: 1, title: 'Auth overhaul', description: 'Replace sessions.' }],
      });
    });

    it('returns empty lists for an empty backlog', async () => {
      const result = await call('get_backlog_data', {});
      expect(resultText(result)).toBe('0 tasks, 0 epics in backlog.md.');
      expect(result.structuredContent).toMatchObject({ tasks: [], epics: [] });
    });

    it('advertises output schemas for get_backlog_data and list_backlog_files', async () => {
      const tools = (await client.listTools()).tools;
      const schema = (name: string) => tools.find((t) => t.name === name)?.outputSchema;
      expect(schema('get_backlog_data')?.required).toEqual(['file', 'title', 'tasks', 'epics']);
      expect(schema('list_backlog_files')?.required).toEqual(['active', 'candidates']);
    });
  });

  it('list_backlog_files reports the active file and candidates as absolute paths', async () => {
    // Discovery only counts a file with at least one task as a candidate.
    await call('add_task', { title: 'Login', description: 'OAuth2 flow.' });
    const result = await call('list_backlog_files', {});
    expect(resultText(result)).toContain('Active backlog: backlog.md');
    expect(result.structuredContent).toEqual({
      active: resolve(dir, 'backlog.md'),
      candidates: [resolve(dir, 'backlog.md')],
    });
  });

  describe('find_tasks', () => {
    it('ranks a matching task and omits a non-matching one', async () => {
      await call('add_task', { title: 'Implement OAuth login', description: 'Google + GitHub.' });
      await call('add_task', { title: 'Fix CSS bug', description: 'Button alignment.' });

      const result = resultText(await call('find_tasks', { query: 'oauth' }));
      expect(result).toContain('[#1: Implement OAuth login](#task-1)');
      expect(result).not.toContain('#2');
    });

    it('filters by status', async () => {
      await call('add_task', { title: 'Login page', description: '' });
      await call('add_task', { title: 'Login retry logic', description: '' });
      await call('move_task', { id: 2, status: 'DONE' });

      const result = resultText(await call('find_tasks', { query: 'login', status: 'DONE' }));
      expect(result).toContain('#2');
      expect(result).not.toContain('#1');
    });

    it('returns a message when nothing matches', async () => {
      await call('add_task', { title: 'Login page', description: '' });
      const result = resultText(await call('find_tasks', { query: 'zzz' }));
      expect(result).toContain("No matches for 'zzz'");
    });
  });

  describe('epics', () => {
    it('add_epic creates an epic and reports its id', async () => {
      const result = await call('add_epic', {
        title: 'Auth overhaul',
        description: 'Replace sessions.',
      });
      expect(resultText(result)).toContain('Created epic #1');
    });

    it('set_task_epic links a task, get_epic_tasks lists it, then unlinks', async () => {
      await call('add_task', { title: 'Add OAuth', description: 'OAuth2 flow.' });
      await call('add_epic', { title: 'Auth overhaul', description: 'Replace sessions.' });

      const linked = await call('set_task_epic', { id: 1, epicId: 1 });
      expect(resultText(linked)).toContain('Task #1 linked to epic #1');

      const detail = resultText(await call('get_task', { id: 1 }));
      expect(detail).toContain('* Epic: #1');

      const tasks = resultText(await call('get_epic_tasks', { id: 1 }));
      expect(tasks).toContain('[#1: Add OAuth](#task-1)');

      const unlinked = await call('set_task_epic', { id: 1 });
      expect(resultText(unlinked)).toContain('Task #1 unlinked from its epic');
      expect(resultText(await call('get_epic_tasks', { id: 1 }))).toContain('No tasks linked');
    });

    it('get_epic and list_epics report epic details', async () => {
      await call('add_epic', { title: 'Auth overhaul', description: 'Replace sessions.' });
      expect(resultText(await call('get_epic', { id: 1 }))).toContain('Epic #1: Auth overhaul');
      expect(resultText(await call('list_epics', {}))).toContain('#1: Auth overhaul');
    });

    it('update_epic edits a field', async () => {
      await call('add_epic', { title: 'Auth overhaul', description: 'Replace sessions.' });
      await call('update_epic', { id: 1, field: 'title', value: 'Auth revamp' });
      expect(resultText(await call('get_epic', { id: 1 }))).toContain('Epic #1: Auth revamp');
    });

    it('remove_epic deletes the epic and unlinks its tasks', async () => {
      await call('add_task', { title: 'Add OAuth', description: 'OAuth2 flow.' });
      await call('add_epic', { title: 'Auth overhaul', description: 'Replace sessions.' });
      await call('set_task_epic', { id: 1, epicId: 1 });

      const removed = await call('remove_epic', { id: 1 });
      expect(resultText(removed)).toContain('Epic #1 removed');

      expect(await call('get_epic', { id: 1 })).toMatchObject({ isError: true });
      expect(resultText(await call('get_epic_tasks', { id: 1 }))).toContain('No epic #1 found');

      const detail = resultText(await call('get_task', { id: 1 }));
      expect(detail).not.toContain('Epic');
    });

    it('returns an error for an unknown epic id', async () => {
      const result = await call('get_epic', { id: 999 });
      expect(result.isError).toBe(true);
      expect(resultText(result)).toContain('No epic #999');
    });

    it('set_task_epic rejects linking to an unknown epic', async () => {
      await call('add_task', { title: 'Add OAuth', description: 'OAuth2 flow.' });
      const result = await call('set_task_epic', { id: 1, epicId: 999 });
      expect(result.isError).toBe(true);
      expect(resultText(result)).toContain('No epic #999');
    });
  });

  describe('priorities', () => {
    /** Three TODO tasks added out of rank order, one deliberately untriaged. */
    async function seed(): Promise<void> {
      await call('add_task', { title: 'low one', description: '', priority: 'LOW' });
      await call('add_task', { title: 'untriaged one', description: '' });
      await call('add_task', { title: 'high one', description: '', priority: 'HIGH' });
    }

    it('add_task records a priority and get_task reports it', async () => {
      await call('add_task', { title: 'Urgent', description: 'now', priority: 'HIGH' });
      expect(resultText(await call('get_task', { id: 1 }))).toContain('Priority: HIGH');
    });

    it('add_task without a priority leaves the task untriaged', async () => {
      await call('add_task', { title: 'Whatever', description: '' });
      expect(resultText(await call('get_task', { id: 1 }))).not.toContain('Priority:');
    });

    it('set_task_priority sets and then clears a priority', async () => {
      await call('add_task', { title: 'A task', description: '' });
      expect(resultText(await call('set_task_priority', { id: 1, priority: 'MEDIUM' }))).toContain(
        'set to MEDIUM priority',
      );
      expect(resultText(await call('get_task', { id: 1 }))).toContain('Priority: MEDIUM');

      expect(resultText(await call('set_task_priority', { id: 1 }))).toContain('priority cleared');
      expect(resultText(await call('get_task', { id: 1 }))).not.toContain('Priority:');
    });

    it('set_task_priority reports an unknown id as an error', async () => {
      const result = await call('set_task_priority', { id: 999, priority: 'HIGH' });
      expect(result.isError).toBe(true);
      expect(resultText(result)).toContain('No task #999');
    });

    it('set_task_priority rejects a level outside the enum', async () => {
      await call('add_task', { title: 'A task', description: '' });
      const result = await call('set_task_priority', { id: 1, priority: 'URGENT' });
      expect(result.isError).toBe(true);
    });

    it('the index marker lands in backlog.md', async () => {
      await call('add_task', { title: 'Urgent', description: '', priority: 'HIGH' });
      const onDisk = await readFile(join(dir, 'backlog.md'), 'utf8');
      expect(onDisk).toContain('- [ ] [#1: Urgent](#task-1) !!!');
      expect(onDisk).toContain('* **Priority:** HIGH');
    });

    it('list_tasks_by_priority orders HIGH first and keeps untriaged tasks last', async () => {
      await seed();
      const lines = resultText(await call('list_tasks_by_priority', {})).split('\n');
      expect(lines.map((l) => l.slice(l.indexOf(': ') + 2, l.indexOf(']')))).toEqual([
        'high one',
        'low one',
        'untriaged one',
      ]);
    });

    it('list_tasks_by_priority leaves the file untouched', async () => {
      await seed();
      const before = await readFile(join(dir, 'backlog.md'), 'utf8');
      await call('list_tasks_by_priority', {});
      expect(await readFile(join(dir, 'backlog.md'), 'utf8')).toBe(before);
    });

    it('sort_backlog_by_priority reorders the file itself', async () => {
      await seed();
      expect(resultText(await call('sort_backlog_by_priority', {}))).toContain('3 tasks');

      const onDisk = await readFile(join(dir, 'backlog.md'), 'utf8');
      expect(onDisk.indexOf('#3: high one')).toBeLessThan(onDisk.indexOf('#1: low one'));
      expect(onDisk.indexOf('#1: low one')).toBeLessThan(onDisk.indexOf('#2: untriaged one'));
    });
  });

  describe('legacy format', () => {
    const LEGACY_FILE = [
      '# 🏥 DrBacklog Patient Chart',
      '',
      '## 🚨 CRITICAL (TODO)',
      '- [ ] [#1: Legacy task](#task-1)',
      '',
      '## 🩺 STABLE (DONE)',
      '',
      '## 🗂️ ARCHIVED (CLOSED)',
      '',
      '---',
      '',
      '## 🔬 Patient Ledger (Task Details)',
      '',
      '<a id="task-1"></a>',
      '### #1: Legacy task',
      '* **Status:** TODO',
      '* **Admitted:** 2026-07-16',
      '* **Description:** Predates the rename.',
      '',
    ].join('\n');

    beforeEach(async () => {
      await writeFile(join(dir, 'backlog.md'), LEGACY_FILE, 'utf8');
    });

    it('refuses to run and asks for migrate:true, without touching the file', async () => {
      const result = await call('get_task', { id: 1 });
      expect(result.isError).toBe(true);
      expect(resultText(result)).toContain('migrate: true');
      expect(await readFile(join(dir, 'backlog.md'), 'utf8')).toBe(LEGACY_FILE);
    });

    it('migrate:true migrates the file, then runs the originally requested tool call', async () => {
      const result = await call('move_task', { id: 1, status: 'DONE', migrate: true });
      expect(resultText(result)).toContain('Task #1 moved to DONE');

      const onDisk = await readFile(join(dir, 'backlog.md'), 'utf8');
      expect(onDisk).toContain('## TODO');
      expect(onDisk).not.toContain('CRITICAL');

      const detail = resultText(await call('get_task', { id: 1 }));
      expect(detail).toContain('Status: DONE');
    });
  });
});

describe('MCP server with ambiguous backlogs', () => {
  let dir: string;
  let client: Client;
  const BACKLOG = (title: string) =>
    `# ${title}\n\n## TODO\n\n---\n\n## Task Details\n\n<a id="task-1"></a>\n\n### #1: T\n\n- **Status:** TODO\n- **Created:** 2026-01-01\n- **Description:** d\n`;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'drbacklog-amb-'));
    await mkdir(join(dir, 'docs'));
    await writeFile(join(dir, 'backlog.md'), BACKLOG('A'));
    await writeFile(join(dir, 'docs', 'backlog.md'), BACKLOG('B'));
    const location = resolveBacklogLocation(dir, {});
    const store = new BacklogStore(location.path);
    const server = createServer(store, { location });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'test-client', version: '0.0.0' });
    await Promise.all([server.connect(st), client.connect(ct)]);
  });

  afterEach(async () => {
    await client.close();
    await rm(dir, { recursive: true, force: true });
  });

  async function call(name: string, args?: Record<string, unknown>): Promise<TextResult> {
    return (await client.callTool({ name, arguments: args })) as TextResult;
  }

  it('refuses tools and lists the candidates instead of guessing', async () => {
    const result = await call('get_backlog_summary', {});
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('set_backlog_file');
    expect(resultText(result)).toContain(join('docs', 'backlog.md'));
  });

  it('get_backlog_data refuses with the same error as the other tools', async () => {
    const result = await call('get_backlog_data', {});
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    expect(resultText(result)).toContain('set_backlog_file');
  });

  it('list_backlog_files reports no active file and every candidate', async () => {
    const result = await call('list_backlog_files', {});
    expect(result.structuredContent?.active).toBeNull();
    expect([...(result.structuredContent?.candidates as string[])].sort()).toEqual(
      [resolve(dir, 'backlog.md'), resolve(dir, 'docs', 'backlog.md')].sort(),
    );
  });

  it('set_backlog_file writes the config, switches, and unblocks the tools', async () => {
    const set = await call('set_backlog_file', { file: 'docs/backlog.md' });
    expect(set.isError).toBeUndefined();
    expect(JSON.parse(await readFile(join(dir, '.drbacklog.json'), 'utf8'))).toEqual({
      file: 'docs/backlog.md',
    });
    expect(resultText(await call('get_task', { id: 1 }))).toContain('Title: T');
  });

  it('set_backlog_file rejects a missing file unless create is true', async () => {
    expect((await call('set_backlog_file', { file: 'nope.md' })).isError).toBe(true);
    expect(
      (await call('set_backlog_file', { file: 'nope.md', create: true })).isError,
    ).toBeUndefined();
  });
});

describe('MCP server with a missing backlog', () => {
  let dir: string;
  let client: Client;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'drbacklog-miss-'));
    const location = resolveBacklogLocation(dir, {});
    const server = createServer(new BacklogStore(location.path), { location });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'test-client', version: '0.0.0' });
    await Promise.all([server.connect(st), client.connect(ct)]);
  });

  afterEach(async () => {
    await client.close();
    await rm(dir, { recursive: true, force: true });
  });

  async function call(name: string, args: Record<string, unknown> = {}): Promise<TextResult> {
    return (await client.callTool({ name, arguments: args })) as TextResult;
  }

  it('does not create the file on a miss; it asks the user first', async () => {
    const result = await call('add_task', { title: 'X', description: 'y' });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('create: true');
    await expect(readFile(join(dir, 'backlog.md'), 'utf8')).rejects.toThrow();
  });

  it('get_backlog_data reports the missing file as an error', async () => {
    const result = await call('get_backlog_data');
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('create: true');
  });

  it('list_backlog_files names the missing file as active, with no candidates', async () => {
    const result = await call('list_backlog_files');
    expect(result.structuredContent).toEqual({
      active: resolve(dir, 'backlog.md'),
      candidates: [],
    });
  });

  it('set_backlog_file with create: true creates it and unblocks the tools', async () => {
    await call('set_backlog_file', { file: 'backlog.md', create: true });
    expect(resultText(await call('add_task', { title: 'X', description: 'y' }))).toContain(
      'Created task #1',
    );
  });
});
