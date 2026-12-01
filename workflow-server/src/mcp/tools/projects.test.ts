import assert from 'node:assert/strict';
import test from 'node:test';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
// Synthetic service config before the data context is created; every query is faked below.
process.env.SUPABASE_URL = 'https://supabase.invalid';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'synthetic-service-role';
const { getDataContext, runWithScopedUserId } = await import('../lib/supabase.js');
const { registerProjectTools } = await import('./projects.js');

const ME = '11111111-1111-4111-8111-111111111111';
const OWNER = '22222222-2222-4222-8222-222222222222';
const STRANGER = '33333333-3333-4333-8333-333333333333';

type Row = Record<string, unknown>;
type Call = { table: string; columns: string; filters: [string, string, unknown][] };

const PROJECTS: Row[] = [
  { id: 1, user_id: ME, name: 'Mine', notes: [10, 11], created_at: '2026-11-01', shared_users: [] },
  // Shared with me at the project level; no accessible note references it.
  { id: 2, user_id: OWNER, name: 'Shared with me', notes: [20, 21, 22], created_at: '2026-11-02', shared_users: [ME] },
  // Someone else's project, referenced only by a forged note.projects entry.
  { id: 3, user_id: STRANGER, name: 'Victim secret', notes: [30], created_at: '2026-11-03', shared_users: [] },
  // Referenced by a note its own owner shared with me (the existing note-derived path).
  { id: 4, user_id: OWNER, name: 'Note-derived', notes: [40, 41], created_at: '2026-11-04', shared_users: [] },
];
const NOTES: Row[] = [
  { id: 10, user_id: ME, projects: [1] },
  // I own this note and wrote someone else's project id into it.
  { id: 12, user_id: ME, projects: [3] },
  // OWNER shared this note with me; it is in OWNER's project 4.
  { id: 40, user_id: OWNER, projects: [4] },
  // OWNER shared a note that also lists the stranger's project (forged by OWNER).
  { id: 41, user_id: OWNER, projects: [3] },
];

const has = (row: Row, column: string, value: unknown) => Array.isArray(row[column]) && (row[column] as unknown[]).includes(value);
function answer(call: Call): { data: unknown; error: null } {
  if (call.table === 'note') return { data: NOTES, error: null };
  let rows = PROJECTS;
  for (const [op, column, value] of call.filters) {
    if (op === 'eq') rows = rows.filter((r) => r[column] === value);
    if (op === 'in') rows = rows.filter((r) => (value as unknown[]).map(String).includes(String(r[column])));
    if (op === 'contains') rows = rows.filter((r) => (value as unknown[]).every((v) => has(r, column, v)));
  }
  return { data: rows, error: null };
}

function fakeSupabase(t: test.TestContext): Call[] {
  const calls: Call[] = [];
  t.mock.method(getDataContext().supabase, 'from', (table: string) => {
    const call: Call = { table, columns: '', filters: [] };
    calls.push(call);
    const chain: any = {
      select: (columns: string) => { call.columns = columns; return chain; },
      eq: (column: string, value: unknown) => { call.filters.push(['eq', column, value]); return chain; },
      in: (column: string, value: unknown) => { call.filters.push(['in', column, value]); return chain; },
      contains: (column: string, value: unknown) => { call.filters.push(['contains', column, value]); return chain; },
      or: (value: string) => { call.filters.push(['or', '', value]); return chain; },
      order: () => chain,
      limit: () => chain,
      then: (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) => Promise.resolve(answer(call)).then(resolve, reject),
    };
    return chain;
  });
  return calls;
}

type Handler = (args: Record<string, unknown>) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>;
function listProjects(): Handler {
  const handlers = new Map<string, Handler>();
  registerProjectTools({ registerTool: (name: string, _config: unknown, handler: Handler) => { handlers.set(name, handler); } } as unknown as McpServer);
  return handlers.get('list_projects')!;
}

async function run(t: test.TestContext) {
  const calls = fakeSupabase(t);
  const result = await runWithScopedUserId(ME, true, () => listProjects()({}));
  assert.ok(!result.isError, result.content[0]?.text);
  const body = JSON.parse(result.content[0].text) as { projects: Array<{ id: number; name: string; noteCount: number | null; access: string }> };
  return { calls, projects: body.projects };
}

test('list_projects includes projects shared with me at the project level', async (t) => {
  const { calls, projects } = await run(t);
  assert.deepEqual(projects.find((p) => p.id === 2), { id: 2, name: 'Shared with me', noteCount: 0, createdAt: '2026-11-02', access: 'shared' });
  const shared = calls.find((c) => c.table === 'project' && c.filters.some(([op, column]) => op === 'contains' && column === 'shared_users') && c.columns.includes('notes'));
  assert.ok(shared, 'a project query filters on shared_users @> {me}');
  assert.deepEqual(shared.filters.find(([op]) => op === 'contains'), ['contains', 'shared_users', [ME]]);
});

test('list_projects keeps owned and note-derived projects with their counts', async (t) => {
  const { projects } = await run(t);
  assert.deepEqual(projects.find((p) => p.id === 1), { id: 1, name: 'Mine', noteCount: 2, createdAt: '2026-11-01', access: 'owned' });
  assert.deepEqual(projects.find((p) => p.id === 4), { id: 4, name: 'Note-derived', noteCount: 1, createdAt: '2026-11-04', access: 'from-accessible-shared-notes' });
});

test('list_projects never reveals a project reached only through a forged note.projects reference', async (t) => {
  const { calls, projects } = await run(t);
  assert.equal(projects.some((p) => p.id === 3), false, 'neither my own forged reference nor a sharer\'s forged reference surfaces it');
  assert.deepEqual(projects.map((p) => p.id).sort(), [1, 2, 4]);
  const byIds = calls.find((c) => c.table === 'project' && c.filters.some(([op]) => op === 'in'));
  assert.ok(byIds?.columns.split(',').map((c) => c.trim()).includes('shared_users'), 'the by-id lookup selects shared_users');
});

test('list_projects reveals a note-referenced project that is shared with me even when the note owner is not its owner', async (t) => {
  // Project 3 becomes shared with me: then my own reference to it is legitimate.
  const original = PROJECTS[2].shared_users;
  PROJECTS[2].shared_users = [ME];
  t.after(() => { PROJECTS[2].shared_users = original; });
  const { projects } = await run(t);
  assert.deepEqual(projects.find((p) => p.id === 3), { id: 3, name: 'Victim secret', noteCount: 2, createdAt: '2026-11-03', access: 'shared' });
});
