// A17 / S10 contention harness (DEC-0022): runs the real workflow_job migrations and the
// real jobs/lease.ts store against pinned PGlite (devDependency, exact version), so the
// claim, fencing and submission rules are checked as SQL, not as a fake that assumes
// atomicity. PGlite has one backend, so "concurrent" calls are queued and run in some
// serial order; the assertions hold for every order. On hosted Postgres each RPC is one
// UPDATE, whose row lock and WHERE re-check give the same single winner under true
// concurrency. Offline only: no network, no .env, no hosted database.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import {
  createJobLeaseStore, executionFromClaim, JOB_EXHAUSTED_ERROR, JOB_LEASE_SECONDS, MAX_JOB_CLAIMS, MAX_JOB_EXECUTION_ATTEMPTS,
  type JobClaim, type JobLeaseRpc,
} from './jobs/lease.js';

const CHAIN = [
  'supabase/tests/workflow_job_fixture_schema.sql',
  'supabase/migrations/20260601120000_create_workflow_usage_table.sql',
  'supabase/migrations/20260601121000_add_latency_to_workflow_usage.sql',
  'supabase/migrations/20260601122000_create_workflow_job_table.sql',
  'supabase/migrations/20260602123000_enable_backend_table_rls.sql',
  'supabase/migrations/20261009120100_reliability_transcript_checkpoint_and_active_job_uniq.sql',
];
const S10 = 'supabase/migrations/20261026120000_workflow_job_s10_lease_and_resume.sql';
const S12 = 'supabase/migrations/20261201120000_workflow_job_s12_shutdown.sql';
const TABLE_FUNCTIONS = new Set(['workflow_job_claim']);
const sql = (path: string) => readFile(new URL('../../' + path, import.meta.url), 'utf8');

async function database(options: { s10: boolean; s12?: boolean }) {
  const db = new PGlite();
  for (const path of CHAIN) await db.exec(await sql(path));
  if (options.s10) {
    await db.exec(await sql(S10));
    // Re-applying must be a no-op (the operator may run the file twice).
    await db.exec(await sql(S10));
  }
  if (options.s12) {
    const migration = await sql(S12);
    await db.exec(migration);
    await db.exec(migration);
  }
  return db;
}

// The PostgREST RPC contract the backend relies on: named arguments, a set-returning
// function answers an array, a scalar function answers the scalar, errors carry the code.
function pgliteRpc(db: PGlite): JobLeaseRpc {
  return async (name, args) => {
    const keys = Object.keys(args);
    const params = keys.map((key) => {
      const value = args[key];
      return value !== null && typeof value === 'object' ? JSON.stringify(value) : value;
    });
    const named = keys.map((key, index) => `${key} => $${index + 1}`).join(', ');
    try {
      if (TABLE_FUNCTIONS.has(name)) {
        return { data: (await db.query(`select * from public.${name}(${named})`, params)).rows, error: null };
      }
      const { rows } = await db.query<{ v: unknown }>(`select public.${name}(${named}) as v`, params);
      return { data: rows[0]?.v ?? null, error: null };
    } catch (error) {
      const e = error as { code?: string; message: string };
      return { data: null, error: { code: e.code, message: e.message } };
    }
  };
}

async function asRole<T>(db: PGlite, role: string, run: () => PromiseLike<T>): Promise<T> {
  await db.exec(`set role ${role}`);
  try { return await run(); } finally { await db.exec('reset role'); }
}

async function insertJob(db: PGlite, fields: { status?: string; stage?: string; noteId?: string; updatedAgo?: string; language?: string } = {}): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `insert into public.workflow_job (user_id, note_id, type, status, stage, progress, request, updated_at)
     values ('fixture-user', $1, 'summarize_audio', $2, $3, 0, jsonb_build_object('noteId', 'fixture', 'language', $5::text), now() - $4::interval)
     returning id`,
    [fields.noteId ?? `note-${Math.random().toString(36).slice(2)}`, fields.status ?? 'queued', fields.stage ?? 'queued', fields.updatedAgo ?? '0 seconds', fields.language ?? 'en'],
  );
  return rows[0]!.id;
}

const row = async (db: PGlite, id: string) => (await db.query<Record<string, any>>('select * from public.workflow_job where id = $1', [id])).rows[0]!;
const expireLease = (db: PGlite, id: string) => db.query("update public.workflow_job set lease_expires_at = clock_timestamp() - interval '1 second' where id = $1", [id]);

async function race(db: PGlite, id: string, mode: 'start' | 'recover', workers = 8) {
  const rpc = pgliteRpc(db);
  const outcomes = await asRole(db, 'service_role', () => Promise.all(
    Array.from({ length: workers }, (_, index) => createJobLeaseStore(rpc, `worker-${index}`).claim(id, mode)),
  ));
  const winners = outcomes.flatMap((outcome, index) => (outcome.kind === 'claimed' ? [{ owner: `worker-${index}`, claim: outcome.claim }] : []));
  for (const outcome of outcomes) assert.ok(outcome.kind === 'claimed' || outcome.kind === 'not-claimable', `unexpected claim outcome ${JSON.stringify(outcome)}`);
  assert.ok(winners.length <= 1, `at most one winner, got ${winners.length}`);
  return winners;
}

test('S10 lease SQL on an isolated PostgreSQL engine', async (t) => {
  const db = await database({ s10: true });
  t.after(() => db.close());
  const rpc = pgliteRpc(db);
  const store = (owner: string) => createJobLeaseStore(rpc, owner);
  const service = <T>(run: () => PromiseLike<T>) => asRole(db, 'service_role', run);

  await t.test('pre-S10 inserts and id-only updates keep working with defaulted S10 columns', async () => {
    const id = await insertJob(db);
    await db.query("update public.workflow_job set status = 'failed', stage = 'failed', error = 'legacy', updated_at = now() where id = $1", [id]);
    const r = await row(db, id);
    assert.deepEqual(
      [r.status, r.lease_owner, r.lease_expires_at, r.execution_generation, r.attempt_count, r.assembly_transcript_id, r.transcript_submission_state, r.transcript_submission_count],
      ['failed', null, null, 0, 0, null, 'none', 0],
    );
  });

  await t.test('start: exactly one of eight concurrent workers claims a fresh row, with a database-time lease', async () => {
    const id = await insertJob(db);
    const winners = await race(db, id, 'start');
    assert.equal(winners.length, 1, 'one winner');
    const { claim, owner } = winners[0]!;
    assert.deepEqual([claim.generation, claim.attempt, claim.submissionState, claim.transcriptId], [1, 1, 'none', null]);
    const { rows } = await db.query<{ lease_owner: string; seconds: number }>(
      'select lease_owner, extract(epoch from lease_expires_at - clock_timestamp())::float8 as seconds from public.workflow_job where id = $1', [id]);
    assert.equal(rows[0]!.lease_owner, owner);
    assert.ok(rows[0]!.seconds > JOB_LEASE_SECONDS - 30 && rows[0]!.seconds <= JOB_LEASE_SECONDS, `lease is ${JOB_LEASE_SECONDS}s from database now, got ${rows[0]!.seconds}`);
    assert.equal((await race(db, id, 'start')).length, 0, 'a claimed row is never started again');
    await expireLease(db, id);
    assert.equal((await race(db, id, 'start')).length, 0, 'start ignores an expired lease; only recover may take over');
  });

  await t.test('recover: a live lease is protected; once expired exactly one worker takes over with the next generation', async () => {
    const id = await insertJob(db);
    const [first] = await race(db, id, 'start', 1);
    assert.equal((await race(db, id, 'recover')).length, 0, 'no takeover while the lease is live');
    await expireLease(db, id);
    const winners = await race(db, id, 'recover');
    assert.equal(winners.length, 1, 'one winner after expiry');
    assert.deepEqual([winners[0]!.claim.generation, winners[0]!.claim.attempt, winners[0]!.claim.claimCount], [first!.claim.generation + 1, 1, 2],
      'a recover claim counts a claim, not an execution');
    assert.equal((await race(db, id, 'recover')).length, 0, 'the new lease is live again');
  });

  await t.test('recover: a pre-S10 row without a lease is claimable only once its heartbeat is stale', async () => {
    const fresh = await insertJob(db, { status: 'processing', stage: 'transcribing audio' });
    assert.equal((await race(db, fresh, 'recover')).length, 0, 'a live pre-S10 instance keeps its job');
    const stale = await insertJob(db, { status: 'processing', stage: 'transcribing audio', updatedAgo: '6 minutes' });
    const winners = await race(db, stale, 'recover');
    assert.equal(winners.length, 1);
    const execution = executionFromClaim(winners[0]!.claim, { resumed: true, owner: winners[0]!.owner });
    assert.equal(execution.unknownPriorSubmission, 'pre-s10-run-outcome-unknown', 'a pre-S10 run past input loading may have paid AssemblyAI');
    const queued = await insertJob(db, { updatedAgo: '6 minutes' });
    const [q] = await race(db, queued, 'recover', 1);
    assert.equal(executionFromClaim(q!.claim, { resumed: true }).unknownPriorSubmission, null, 'a never-started row cannot have submitted');
  });

  await t.test('terminal rows are never claimed', async () => {
    for (const status of ['completed', 'failed']) {
      const id = await insertJob(db, { status, updatedAgo: '1 hour' });
      assert.equal((await race(db, id, 'recover')).length, 0, status);
      assert.equal((await race(db, id, 'start')).length, 0, status);
    }
  });

  await t.test('fencing: a worker that lost its lease cannot renew, write terminal status or begin a submission', async () => {
    const id = await insertJob(db);
    const [old] = await race(db, id, 'start', 1);
    await expireLease(db, id);
    const [current] = await race(db, id, 'recover', 1);
    const stale = executionFromClaim(old!.claim, { resumed: false, owner: old!.owner });
    const owner = executionFromClaim(current!.claim, { resumed: true, owner: current!.owner });
    await service(async () => {
      assert.equal(await store(old!.owner).renew(stale), 'lost');
      for (const patch of [{ status: 'completed' as const, stage: 'completed', progress: 100, result: { stale: true }, error: null },
        { status: 'failed' as const, stage: 'failed', progress: 100, error: 'stale failure' }, { stage: 'saving note' }]) {
        assert.equal(await store(old!.owner).write(stale, patch), 'lost', JSON.stringify(patch));
      }
      assert.deepEqual(await store(old!.owner).beginTranscriptSubmission(stale), { outcome: 'lost', count: null });
      // The same owner name with an old generation is still fenced out (instance restarted with a reused id).
      assert.equal(await store(current!.owner).write({ ...owner, generation: stale.generation }, { status: 'failed' }), 'lost');
    });
    let r = await row(db, id);
    assert.deepEqual([r.status, r.stage, r.result, r.error, r.transcript_submission_count], ['queued', 'queued', null, null, 0], 'nothing the stale worker sent was written');
    await service(async () => {
      assert.equal(await store(current!.owner).renew(owner), 'ok');
      assert.equal(await store(current!.owner).write(owner, { status: 'processing', stage: 'loading inputs', progress: 10 }), 'ok');
    });
    r = await row(db, id);
    assert.deepEqual([r.status, r.stage, r.progress], ['processing', 'loading inputs', 10]);
  });

  await t.test('completed and failed are final even for the owner; the owner may still heartbeat during enrichment', async () => {
    const id = await insertJob(db);
    const [w] = await race(db, id, 'start', 1);
    const execution = executionFromClaim(w!.claim, { resumed: false, owner: w!.owner });
    await service(async () => {
      const s = store(w!.owner);
      assert.equal(await s.write(execution, { status: 'completed', stage: 'completed', progress: 100, result: { ok: 1 }, error: null }), 'ok');
      assert.equal(await s.write(execution, { status: 'failed', stage: 'failed', error: 'late failure' }), 'lost', 'completed never turns into failed');
      assert.equal(await s.renew(execution), 'ok', 'post-completion heartbeat keeps updated_at fresh');
    });
    assert.deepEqual([(await row(db, id)).status, (await row(db, id)).result], ['completed', { ok: 1 }]);
    await expireLease(db, id);
    assert.equal((await race(db, id, 'recover')).length, 0, 'a completed job is never resumed');
  });

  await t.test('fenced write: present keys are written, JSON null clears, unknown keys and statuses are rejected', async () => {
    const id = await insertJob(db);
    const [w] = await race(db, id, 'start', 1);
    const execution = executionFromClaim(w!.claim, { resumed: false, owner: w!.owner });
    await service(async () => {
      const s = store(w!.owner);
      assert.equal(await s.write(execution, { stage: 'transcribing audio', progress: 25, error: 'transient', result: { partial: true } }), 'ok');
      assert.equal(await s.write(execution, { error: null, result: null }), 'ok');
      assert.equal(await s.write(execution, { lease_owner: 'thief' } as never), 'error', 'unknown keys raise instead of looking like a lost lease');
      assert.equal(await s.write(execution, { status: 'queued' } as never), 'error', 'a job never goes back to queued through a fenced write');
    });
    const r = await row(db, id);
    assert.deepEqual([r.stage, r.progress, r.error, r.result, r.lease_owner], ['transcribing audio', 25, null, null, w!.owner]);
  });

  await t.test('submission state survives a takeover: an in-flight marker without an id, then a saved id', async () => {
    const id = await insertJob(db);
    const [w] = await race(db, id, 'start', 1);
    const first = executionFromClaim(w!.claim, { resumed: false, owner: w!.owner });
    await service(async () => {
      assert.deepEqual(await store(w!.owner).beginTranscriptSubmission(first), { outcome: 'ok', count: 1 });
    });
    await expireLease(db, id);
    const [second] = await race(db, id, 'recover', 1);
    assert.deepEqual([second!.claim.submissionState, second!.claim.transcriptId, second!.claim.submissionCount], ['submitting', null, 1],
      'the recovering worker learns that a submission outcome is unknown');
    const resumed = executionFromClaim(second!.claim, { resumed: true, owner: second!.owner });
    await service(async () => {
      const s = store(second!.owner);
      assert.deepEqual(await s.beginTranscriptSubmission(resumed), { outcome: 'ok', count: 2 }, 'the resubmission is counted');
      assert.equal(await s.write(resumed, { assembly_transcript_id: 'provider-id', transcript_submission_state: 'submitted' }), 'ok');
    });
    await expireLease(db, id);
    const [third] = await race(db, id, 'recover', 1);
    assert.deepEqual([third!.claim.submissionState, third!.claim.transcriptId, third!.claim.submissionCount, third!.claim.claimCount], ['submitted', 'provider-id', 2, 3]);
  });

  await t.test('the claim never returns the stored request; the fenced load does, only to the current owner', async () => {
    const id = await insertJob(db);
    const { rows } = await asRole(db, 'service_role', () => db.query<Record<string, unknown>>(
      `select * from public.workflow_job_claim($1, 'raw-worker', 'start', 300, 300, 3, 10, 'en', 'ko')`, [id]));
    assert.equal(rows.length, 1, 'claimed');
    assert.ok(!('request' in rows[0]!), `no request column in the claim result: ${Object.keys(rows[0]!).join(',')}`);
    const owner = executionFromClaim({ jobId: id, userId: 'fixture-user', noteId: null, status: 'queued', stage: 'queued', generation: 1, attempt: 1, claimCount: 1,
      transcriptId: null, submissionState: 'none', submissionCount: 0 }, { resumed: true, owner: 'raw-worker' });
    await service(async () => {
      assert.deepEqual(await store('raw-worker').loadRequest(owner), { outcome: 'ok', request: { noteId: 'fixture', language: 'en' } });
      assert.deepEqual(await store('other').loadRequest({ ...owner, owner: 'other' }), { outcome: 'lost', request: null }, 'another owner reads nothing');
      assert.deepEqual(await store('raw-worker').loadRequest({ ...owner, generation: 0 }), { outcome: 'lost', request: null }, 'a stale generation reads nothing');
    });
  });

  await t.test('begin execution counts started runs, is fenced, and stops at the cap', async () => {
    const id = await insertJob(db);
    const [w] = await race(db, id, 'start', 1);
    const execution = executionFromClaim(w!.claim, { resumed: true, owner: w!.owner });
    await service(async () => {
      const s = store(w!.owner);
      assert.deepEqual(await s.beginExecution(execution), { outcome: 'ok', attempt: 2 });
      assert.deepEqual(await s.beginExecution(execution), { outcome: 'ok', attempt: 3 });
      assert.deepEqual(await s.beginExecution(execution), { outcome: 'lost', attempt: null }, `never past ${MAX_JOB_EXECUTION_ATTEMPTS}`);
      assert.deepEqual(await store('other').beginExecution({ ...execution, owner: 'other' }), { outcome: 'lost', attempt: null }, 'fenced');
    });
    assert.equal((await row(db, id)).attempt_count, MAX_JOB_EXECUTION_ATTEMPTS);
  });

  await t.test('SQL cap: a recover claim after the last execution fails the row atomically with the localized error', async () => {
    const id = await insertJob(db, { language: 'ko', stage: 'transcribing audio' });
    const [w] = await race(db, id, 'start', 1);
    let execution = executionFromClaim(w!.claim, { resumed: false, owner: w!.owner });
    for (let run = 2; run <= MAX_JOB_EXECUTION_ATTEMPTS; run += 1) {
      await expireLease(db, id);
      const [r] = await race(db, id, 'recover', 1);
      execution = executionFromClaim(r!.claim, { resumed: true, owner: r!.owner });
      await service(async () => assert.deepEqual(await store(r!.owner).beginExecution(execution), { outcome: 'ok', attempt: run }));
    }
    await expireLease(db, id);
    const outcome = await service(() => store('next-worker').claim(id, 'recover'));
    assert.equal(outcome.kind, 'exhausted', JSON.stringify(outcome));
    const r = await row(db, id);
    assert.deepEqual([r.status, r.stage, r.progress, r.error, r.lease_owner], ['failed', 'failed', 100, JOB_EXHAUSTED_ERROR.ko, 'next-worker']);
    await service(async () => {
      assert.equal(await store(execution.owner).write(execution, { status: 'completed', stage: 'completed' }), 'lost', 'the previous owner is fenced out');
    });
    await expireLease(db, id);
    assert.equal((await race(db, id, 'recover')).length, 0, 'a terminated row is never claimed again');
  });

  await t.test('over a cap but the note is already saved: a normal claim, never failed (the worker converges it to completed)', async () => {
    for (const cap of ['attempts', 'claims'] as const) {
      const noteId = `saved-note-${cap}`;
      const id = await insertJob(db, { noteId, status: 'processing', stage: 'saving note', updatedAgo: '1 hour' });
      await db.query(cap === 'attempts'
        ? 'update public.workflow_job set attempt_count = $2, claim_count = $2 where id = $1'
        : 'update public.workflow_job set claim_count = $2 where id = $1', [id, cap === 'attempts' ? MAX_JOB_EXECUTION_ATTEMPTS : MAX_JOB_CLAIMS]);
      await db.query("insert into public.note (id, user_id) values ($1, 'fixture-user')", [noteId]);
      const outcome = await service(() => store('converging-worker').claim(id, 'recover'));
      assert.equal(outcome.kind, 'claimed', `${cap}: ${JSON.stringify(outcome)}`);
      const r = await row(db, id);
      assert.deepEqual([r.status, r.error], ['processing', null], `${cap}: a saved note is never failed`);
      await db.query("update public.note set user_id = 'someone-else' where id = $1", [noteId]);
      await expireLease(db, id);
      assert.equal((await service(() => store('next-worker').claim(id, 'recover'))).kind, 'exhausted', `${cap}: another user's note does not count; the cap applies`);
    }
  });

  await t.test('claim committed but response lost, repeated: the job still terminates, bounded by the claim cap', async () => {
    const id = await insertJob(db, { status: 'processing', stage: 'transcribing audio', updatedAgo: '1 hour' });
    // The RPC runs and commits, then the client times out (large row, slow instance).
    const lossy: JobLeaseRpc = async (name, args, timeoutMs) => {
      await pgliteRpc(db)(name, args, timeoutMs);
      return { data: null, error: { message: 'This operation was aborted' } };
    };
    const s = createJobLeaseStore(lossy, 'unlucky-worker');
    let rounds = 0;
    while (rounds < MAX_JOB_CLAIMS + 5 && (await row(db, id)).status !== 'failed') {
      const outcome = await asRole(db, 'service_role', () => s.claim(id, 'recover'));
      assert.equal(outcome.kind, 'error', 'every response is lost');
      await expireLease(db, id);
      rounds += 1;
    }
    const r = await row(db, id);
    assert.deepEqual([r.status, r.error, r.attempt_count], ['failed', JOB_EXHAUSTED_ERROR.en, 0], 'terminated without ever running');
    assert.equal(rounds, MAX_JOB_CLAIMS + 1, `claims ${MAX_JOB_CLAIMS} times, the next one fails it (took ${rounds})`);
  });

  await t.test('the six RPCs match the documented post-check: invoker, empty search_path, no PUBLIC/anon/authenticated ACL', async () => {
    const { rows } = await db.query<{ proname: string; acl: string[]; config: string[] | null; prosecdef: boolean }>(
      "select proname, proacl::text[] as acl, proconfig as config, prosecdef from pg_proc where pronamespace = 'public'::regnamespace and proname like 'workflow\\_job\\_%' order by proname");
    assert.deepEqual(rows.map((r) => r.proname), ['workflow_job_begin_execution', 'workflow_job_begin_transcript_submission', 'workflow_job_claim',
      'workflow_job_load_request', 'workflow_job_renew_lease', 'workflow_job_write']);
    for (const r of rows) {
      assert.equal(r.prosecdef, false, `${r.proname} is security invoker`);
      assert.deepEqual(r.config, ['search_path=""'], `${r.proname} pins an empty search_path`);
      assert.ok(r.acl.some((entry) => entry.startsWith('service_role=X')), `${r.proname} grants service_role: ${r.acl.join(' ')}`);
      assert.ok(!r.acl.some((entry) => entry.startsWith('=') || entry.startsWith('anon=') || entry.startsWith('authenticated=')), `${r.proname} ACL has no PUBLIC/anon/authenticated: ${r.acl.join(' ')}`);
    }
  });

  await t.test('the RPCs and the table stay closed to anon and authenticated', async () => {
    const id = await insertJob(db);
    for (const role of ['anon', 'authenticated']) {
      await asRole(db, role, async () => {
        for (const statement of [
          `select * from public.workflow_job_claim('${id}', 'x', 'start', 60, 60, 3, 10, 'en', 'ko')`,
          `select public.workflow_job_load_request('${id}', 'x', 1)`,
          `select public.workflow_job_begin_execution('${id}', 'x', 1, 3)`,
          `select public.workflow_job_renew_lease('${id}', 'x', 1, 60)`,
          `select public.workflow_job_write('${id}', 'x', 1, '{}'::jsonb)`,
          `select public.workflow_job_begin_transcript_submission('${id}', 'x', 1)`,
          'select id from public.workflow_job',
        ]) await assert.rejects(db.query(statement), /permission denied/, `${role}: ${statement}`);
      });
    }
    assert.equal((await row(db, id)).execution_generation, 0, 'denied calls changed nothing');
  });

  await t.test('the active-note unique index still allows one active job per note', async () => {
    await insertJob(db, { noteId: 'shared-note' });
    await assert.rejects(insertJob(db, { noteId: 'shared-note' }), (error: { code?: string }) => error.code === '23505');
  });
});

test('S10 lease store reports unsupported before the migration so callers keep pre-S10 behavior', async (t) => {
  const db = await database({ s10: false });
  t.after(() => db.close());
  const id = await insertJob(db);
  const s = createJobLeaseStore(pgliteRpc(db), 'worker');
  await asRole(db, 'service_role', async () => {
    const outcome = await s.claim(id, 'start');
    assert.equal(outcome.kind, 'unsupported', JSON.stringify(outcome));
    const execution = executionFromClaim({ jobId: id, userId: 'u', noteId: null, status: 'queued', stage: 'queued', generation: 1, attempt: 1, claimCount: 1,
      transcriptId: null, submissionState: 'none', submissionCount: 0 } satisfies JobClaim, { resumed: false, owner: 'worker' });
    assert.equal(await s.renew(execution), 'unsupported');
    assert.equal(await s.write(execution, { stage: 'x' }), 'unsupported');
  });
});


test('S12 SQL: release hands off immediately and stale writers cannot persist notes', { timeout: 120000 }, async (t) => {
  const db = await database({ s10: true, s12: true });
  t.after(() => db.close());
  const rpc = pgliteRpc(db);
  const service = <T>(run: () => PromiseLike<T>) => asRole(db, 'service_role', run);
  const id = await insertJob(db, { noteId: 's12-note' });
  assert.equal((await service(() => createJobLeaseStore(rpc, 'old').claim(id, 'start'))).kind, 'claimed');
  const fence = { p_job_id: id, p_owner: 'old', p_generation: 1 };
  const note = { id: 's12-note', user_id: 'fixture-user', summary: 'first', diarization: [] };
  const persist = (patch: Record<string, unknown>, mode = 'insert') => service(() => rpc('workflow_job_persist_note', { ...fence, p_note: patch, p_mode: mode }, 5000));
  assert.deepEqual(await persist({ ...note, user_id: 'other' }), { data: false, error: null });
  assert.deepEqual(await persist(note), { data: true, error: null });
  assert.deepEqual(await persist({ ...note, summary: 'overwrite' }), { data: true, error: null });
  assert.equal((await db.query<{ summary: string }>("select summary from public.note where id='s12-note'")).rows[0]?.summary, 'first');
  await db.query("update public.workflow_job set assembly_transcript_id='saved', transcript_submission_state='submitted' where id=$1", [id]);
  assert.deepEqual(await service(() => rpc('workflow_job_release', fence, 5000)), { data: true, error: null });
  assert.equal((await row(db, id)).status, 'queued');
  assert.equal((await row(db, id)).assembly_transcript_id, 'saved');
  assert.equal((await row(db, id)).transcript_submission_state, 'submitted');
  assert.deepEqual(await persist(note), { data: false, error: null });
  assert.equal((await service(() => createJobLeaseStore(rpc, 'new').claim(id, 'recover'))).kind, 'claimed');
  assert.deepEqual(await service(() => rpc('workflow_job_release', fence, 5000)), { data: false, error: null });
  assert.deepEqual(await persist({ ...note, diarization: [{ speaker: 'stale' }] }, 'diarization'), { data: false, error: null });
  assert.equal((await row(db, id)).lease_owner, 'new');
  for (const role of ['anon', 'authenticated']) {
    assert.equal((await asRole(db, role, () => rpc('workflow_job_persist_note', { ...fence, p_note: note, p_mode: 'insert' }, 5000))).error?.code, '42501');
    assert.equal((await asRole(db, role, () => rpc('workflow_job_release', fence, 5000))).error?.code, '42501');
  }
});

test('S12 SQL: expired leases and null note owners never authorize or converge work', { timeout: 120000 }, async (t) => {
  const db = await database({ s10: true, s12: true });
  t.after(() => db.close());
  const rpc = pgliteRpc(db);
  const id = await insertJob(db, { noteId: 'null-owner' });
  await db.exec("insert into public.note(id,user_id) values ('null-owner',null)");
  const store = createJobLeaseStore(rpc, 'owner');
  await asRole(db, 'service_role', () => store.claim(id, 'start'));
  const args = { p_job_id: id, p_owner: 'owner', p_generation: 1, p_note: { id: 'null-owner', user_id: 'fixture-user', summary: 'forbidden' }, p_mode: 'insert' };
  assert.deepEqual(await asRole(db, 'service_role', () => rpc('workflow_job_persist_note', args, 5000)), { data: false, error: null });
  await expireLease(db, id);
  assert.deepEqual(await asRole(db, 'service_role', () => rpc('workflow_job_persist_note', args, 5000)), { data: false, error: null });
  await db.query('update public.workflow_job set attempt_count=3 where id=$1', [id]);
  assert.equal((await asRole(db, 'service_role', () => createJobLeaseStore(rpc, 'new').claim(id, 'recover'))).kind, 'exhausted');
  assert.equal((await row(db, id)).status, 'failed');
  assert.equal((await db.query<{ user_id: unknown }>("select user_id from public.note where id='null-owner'")).rows[0]?.user_id, null);
});

test('S12 SQL: completed remains completed, pending enrichment is durable and fenced', { timeout: 120000 }, async (t) => {
  const db = await database({ s10: true, s12: true });
  t.after(() => db.close());
  const rpc = pgliteRpc(db);
  const service = <T>(run: () => PromiseLike<T>) => asRole(db, 'service_role', run);
  const id = await insertJob(db, { noteId: 'enrichment-note' });
  const store = createJobLeaseStore(rpc, 'worker');
  const claim = await service(() => store.claim(id, 'start'));
  assert.equal(claim.kind, 'claimed');
  const execution = executionFromClaim((claim as { claim: JobClaim }).claim, { resumed: false, owner: 'worker' });
  await db.exec("insert into public.note(id,user_id,diarization) values ('enrichment-note','fixture-user','[]')");
  await service(() => store.write(execution, { status: 'completed', result: { transcript: [] } }));
  const fence = { p_job_id: id, p_owner: 'worker', p_generation: 1 };
  const write = (p_kind: string, p_payload: Record<string, unknown>) => service(() => rpc('workflow_job_write_enrichment', { ...fence, p_kind, p_payload }, 5000));
  const memory = { user_id: 'fixture-user', memory: { version: 2, items: [] }, processed_note_ids: ['enrichment-note'] };
  assert.deepEqual(await write('memory', { ...memory, user_id: 'foreign' }), { data: false, error: null });
  assert.deepEqual(await write('memory', memory), { data: true, error: null });
  assert.deepEqual(await write('memory', { ...memory, memory: { version: 2, items: ['duplicate'] } }), { data: true, error: null });
  assert.deepEqual((await db.query<{ memory: unknown }>('select memory from public.user_memory')).rows[0]?.memory, memory.memory);
  assert.equal((await row(db, id)).postprocessing_status, 'pending');
  assert.deepEqual(await service(() => rpc('workflow_job_release', fence, 5000)), { data: true, error: null });
  assert.equal((await row(db, id)).status, 'completed');
  assert.equal((await row(db, id)).postprocessing_status, 'pending');
  assert.deepEqual(await write('memory', memory), { data: false, error: null });
  assert.deepEqual(await service(() => rpc('workflow_job_postprocessing_done', fence, 5000)), { data: false, error: null });
  assert.equal((await service(() => createJobLeaseStore(rpc, 'new').claim(id, 'recover'))).kind, 'not-claimable', 'this PR does not auto-resume completed enrichment');
  const other = await insertJob(db, { noteId: 'done-note' });
  const owned = await service(() => store.claim(other, 'start'));
  assert.equal(owned.kind, 'claimed');
  const e = executionFromClaim((owned as { claim: JobClaim }).claim, { resumed: false, owner: 'worker' });
  await service(() => store.write(e, { status: 'completed' }));
  assert.deepEqual(await service(() => rpc('workflow_job_postprocessing_done', { ...fence, p_job_id: other }, 5000)), { data: true, error: null });
  assert.equal((await row(db, other)).postprocessing_status, 'done');
});

test('S12 SQL: SIGKILL recovery reopens durable state and rejects the dead generation', { timeout: 60000 }, async (t) => {
  const { spawn } = await import('node:child_process');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const folder = await mkdtemp(join(tmpdir(), 'meeting-note-durable-lease-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const child = spawn(process.execPath, ['--import','tsx','--import','./src/test-setup.ts','src/test-support/lease-durable-child.ts',folder], {
    cwd: fileURLToPath(new URL('../', import.meta.url)), env: process.env, stdio: ['ignore','ignore','pipe','ipc'],
  });
  let diagnostic = '';
  child.stderr!.on('data', (chunk) => { diagnostic += String(chunk); });
  const deadline = setTimeout(() => child.kill('SIGKILL'), 30000);
  t.after(() => { clearTimeout(deadline); if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  const exited = new Promise<void>((resolve, reject) => { child.once('exit', () => resolve()); child.once('error', reject); });
  const id = await new Promise<string>((resolve, reject) => {
    child.once('message', (message: { id: string }) => resolve(message.id));
    child.once('exit', () => reject(new Error('Durable fixture exited before ready: ' + diagnostic)));
    child.once('error', reject);
  });
  child.kill('SIGKILL');
  await exited;
  assert.equal(child.signalCode, 'SIGKILL');
  const db = new PGlite(folder);
  t.after(() => db.close());
  const saved = await row(db, id);
  assert.equal(saved.lease_owner, 'killed-worker');
  assert.equal(saved.execution_generation, 1);
  assert.equal(saved.assembly_transcript_id, 'persisted-transcript');
  assert.equal(saved.transcript_submission_state, 'submitted');
  assert.ok(saved.lease_expires_at, 'an abrupt kill retains the durable lease');
  await expireLease(db, id);
  const rpc = pgliteRpc(db);
  const outcome = await asRole(db, 'service_role', () => createJobLeaseStore(rpc, 'restart-worker').claim(id, 'recover'));
  assert.equal(outcome.kind, 'claimed');
  if (outcome.kind !== 'claimed') throw new Error('Expected a recovered claim');
  assert.equal(outcome.claim.generation, 2);
  assert.equal(outcome.claim.transcriptId, 'persisted-transcript', 'recovery reuses the paid transcript');
  assert.equal((await rpc('workflow_job_persist_note', { p_job_id: id, p_owner: 'killed-worker', p_generation: 1,
    p_note: { id: 'durable-note', user_id: 'fixture-user', summary: 'stale' }, p_mode: 'insert' }, 5000)).data, false);
  assert.equal((await rpc('workflow_job_persist_note', { p_job_id: id, p_owner: 'restart-worker', p_generation: 2,
    p_note: { id: 'durable-note', user_id: 'fixture-user', summary: 'recovered' }, p_mode: 'insert' }, 5000)).data, true);
  assert.equal((await db.query('select id from public.note')).rows.length, 1, 'restart converges to one note');
});

// The operator document's SQL blocks in order: the 1-0 type check, PRE, then POST.
const operatorQueries = (document: string) => [...document.matchAll(/```sql\n([\s\S]*?)```/g)].map((match) => match[1]!);
// What the 1-0 type check answers for the synthetic note fixture (all allowed values).
const FIXTURE_NOTE_TYPES = {
  id: 'text notnull', user_id: 'text', user_name: 'text', transcription: 'text', transcription_language: 'text',
  transcription_translations: 'jsonb', summary: 'text', summary_translations: 'jsonb', audio_file: 'text', name: 'text',
  tags: '_text', diarization: 'jsonb', diarization_translations: 'jsonb', meeting_at: 'timestamptz', audio_file_id: 'uuid',
  duration_seconds: 'float8',
};

test('S12: operator PRE/POST documents execute as single aggregate queries', { timeout: 120000 }, async (t) => {
  const db = await database({ s10: true });
  t.after(() => db.close());
  const document = await sql('docs/refactor/S12_MIGRATION_CHECKS.md');
  const queries = operatorQueries(document);
  assert.equal(queries.length, 3, 'one 1-0 type check, one PRE and one POST query');
  const types = (await db.query<{ note_cols: Record<string, string> }>(queries[0]!)).rows[0]!.note_cols;
  assert.deepEqual(types, FIXTURE_NOTE_TYPES, 'the 1-0 type check reports every RPC column with type, NOT NULL and default');
  const pre = (await db.query<{ s12_pre: Record<string, unknown> }>(queries[1]!)).rows[0]!.s12_pre;
  assert.deepEqual(pre, { missing_columns: [], active_jobs: 0, recent_completed: 0, active_null_or_foreign_note_owners: 0 });
  await db.exec(await sql(S12));
  const post = (await db.query<{ s12_post: Record<string, unknown> }>(queries[2]!)).rows[0]!.s12_post;
  assert.deepEqual(post, { schema_ok: true, functions_ok: true, grants_ok: true, strict_note_ownership: true,
    pending_enrichment: 0, invalid_postprocessing_states: 0, active_jobs: 0 });
});

// Production apply order (S10, then the deployed 2026-11 hardening migration, then S12). The
// workflow fixture lacks the objects the hardening file alters, so this adds synthetic stubs
// for them; the hardening and S12 files then run unchanged. S12 must apply cleanly on top,
// leave the hardening policies and RPC grants intact, and pass the operator PRE/POST checks.
const HARDENING = 'supabase/migrations/20261107120000_security_audit_hardening.sql';
const HARDENING_STUBS = `
create schema auth;
create schema storage;
grant usage on schema auth, storage to anon, authenticated, service_role;
create function auth.jwt() returns jsonb language sql stable as $$ select nullif(current_setting('request.jwt.claims', true), '')::jsonb $$;
create function storage.foldername(name text) returns text[] language sql immutable as $$ select (string_to_array(name, '/'))[1:array_length(string_to_array(name, '/'), 1) - 1] $$;
create table storage.objects (id serial primary key, bucket_id text, name text, owner_id text);
alter table storage.objects enable row level security;
alter table public.note add column shared_users text[] default array[]::text[];
create table public.project (id text primary key, user_id text, shared_users text[] default array[]::text[]);
create table public.note_image (id text primary key, note_id text, user_id text, bucket text, storage_path text, thumbnail_storage_path text);
alter table public.note_image enable row level security;
create table public.chat (id text primary key, user_id text, project_id text, message text);
alter table public.chat enable row level security;
create function public.add_note_to_project_for_user(p_note_id text, p_project_id text, p_user_id text) returns void language sql security definer as $$ select null::void $$;
create function public.remove_note_from_project_for_user(p_note_id text, p_project_id text, p_user_id text) returns void language sql security definer as $$ select null::void $$;
`;

test('S12 applies after the 2026-11 hardening migration in production order and keeps both sets of guarantees', { timeout: 120000 }, async (t) => {
  const db = await database({ s10: true });
  t.after(() => db.close());
  await db.exec(HARDENING_STUBS);
  await db.exec(await sql(HARDENING));
  const document = await sql('docs/refactor/S12_MIGRATION_CHECKS.md');
  const [, preQuery, postQuery] = operatorQueries(document);
  const pre = (await db.query<{ s12_pre: Record<string, unknown> }>(preQuery!)).rows[0]!.s12_pre;
  assert.deepEqual(pre, { missing_columns: [], active_jobs: 0, recent_completed: 0, active_null_or_foreign_note_owners: 0 });
  const migration = await sql(S12);
  await db.exec(migration);
  await db.exec(migration);
  const post = (await db.query<{ s12_post: Record<string, unknown> }>(postQuery!)).rows[0]!.s12_post;
  assert.deepEqual(post, { schema_ok: true, functions_ok: true, grants_ok: true, strict_note_ownership: true,
    pending_enrichment: 0, invalid_postprocessing_states: 0, active_jobs: 0 });
  // The hardening grants and policies survive S12 untouched.
  for (const fn of ['add_note_to_project_for_user', 'remove_note_from_project_for_user']) {
    for (const role of ['anon', 'authenticated']) {
      const { rows } = await db.query<{ ok: boolean }>('select has_function_privilege($1, $2, \'execute\') as ok', [role, `public.${fn}(text, text, text)`]);
      assert.equal(rows[0]!.ok, false, `${role} still cannot run ${fn}`);
    }
  }
  const policies = (await db.query<{ policyname: string }>(
    "select policyname from pg_policies where policyname in ('meeting_note_images_authenticated_select','note_image_owner_insert','note_image_owner_update','chat_author_update') order by policyname")).rows.map((r) => r.policyname);
  assert.deepEqual(policies, ['chat_author_update', 'meeting_note_images_authenticated_select', 'note_image_owner_insert', 'note_image_owner_update']);
  // And the S12 fence still refuses another user's note on the merged schema.
  const rpc = pgliteRpc(db);
  const id = await insertJob(db, { noteId: 'victim-note' });
  await db.exec("insert into public.note(id,user_id) values ('victim-note','victim')");
  assert.equal((await asRole(db, 'service_role', () => createJobLeaseStore(rpc, 'owner').claim(id, 'start'))).kind, 'claimed');
  const args = { p_job_id: id, p_owner: 'owner', p_generation: 1, p_note: { id: 'victim-note', user_id: 'fixture-user', summary: 'overwrite' }, p_mode: 'insert' };
  assert.deepEqual(await asRole(db, 'service_role', () => rpc('workflow_job_persist_note', args, 5000)), { data: false, error: null });
  assert.equal((await db.query<{ user_id: string; summary: string | null }>("select user_id, summary from public.note where id='victim-note'")).rows[0]?.user_id, 'victim');
});

test('S12 SQL: the lease store classifies a real RPC payload error as rejected and a refused write as lost', { timeout: 120000 }, async (t) => {
  const db = await database({ s10: true, s12: true });
  t.after(() => db.close());
  const store = createJobLeaseStore(pgliteRpc(db), 'owner');
  const service = <T>(run: () => PromiseLike<T>) => asRole(db, 'service_role', run);
  const id = await insertJob(db, { noteId: 'classified-note' });
  const claimed = await service(() => store.claim(id, 'start'));
  assert.equal(claimed.kind, 'claimed');
  const execution = executionFromClaim((claimed as { claim: JobClaim }).claim, { resumed: false, owner: 'owner' });
  const note = { id: 'classified-note', user_id: 'fixture-user', summary: 'saved' };
  // The RPC's own payload guard raises 22023: deterministic, so the caller fails the job.
  const unsupportedField = await service(() => store.persistNote(execution, { ...note, unexpected: true }, 'insert'));
  assert.deepEqual([unsupportedField.outcome, 'code' in unsupportedField ? unsupportedField.code : null], ['rejected', '22023']);
  // Privilege: anon cannot execute the service-only RPC (42501), also deterministic.
  const denied = await asRole(db, 'anon', () => store.persistNote(execution, note, 'insert'));
  assert.deepEqual([denied.outcome, 'code' in denied ? denied.code : null], ['rejected', '42501']);
  // Another user's note: the RPC answers false (the caller then reads the owner).
  assert.deepEqual(await service(() => store.persistNote(execution, { ...note, user_id: 'someone-else' }, 'insert')), { outcome: 'lost' });
  assert.deepEqual(await service(() => store.persistNote(execution, note, 'insert')), { outcome: 'ok' });
});

// A note table whose diarization and translation columns are json, not jsonb: the RPC reads
// them through ::jsonb, so the first insert, the manual-edit guard and the speaker write keep
// working without weakening the comparison.
test('S12 SQL: the note RPC works the same on json diarization and translation columns', { timeout: 120000 }, async (t) => {
  const db = await database({ s10: true });
  t.after(() => db.close());
  await db.exec(`alter table public.note
    alter column diarization type json using diarization::json,
    alter column transcription_translations type json using transcription_translations::json,
    alter column summary_translations type json using summary_translations::json,
    alter column diarization_translations type json using diarization_translations::json`);
  const types = (await db.query<{ note_cols: Record<string, string> }>(operatorQueries(await sql('docs/refactor/S12_MIGRATION_CHECKS.md'))[0]!)).rows[0]!.note_cols;
  assert.deepEqual([types.diarization, types.transcription_translations], ['json', 'json'], 'the 1-0 check shows the json columns');
  await db.exec(await sql(S12));
  const rpc = pgliteRpc(db);
  const service = <T>(run: () => PromiseLike<T>) => asRole(db, 'service_role', run);
  const id = await insertJob(db, { noteId: 'json-note' });
  assert.equal((await service(() => createJobLeaseStore(rpc, 'owner').claim(id, 'start'))).kind, 'claimed');
  const fence = { p_job_id: id, p_owner: 'owner', p_generation: 1 };
  const segments = [{ speaker: 'Speaker A', text: 'Hi', start: 0, end: 1 }];
  const insert = await service(() => rpc('workflow_job_persist_note', { ...fence, p_mode: 'insert',
    p_note: { id: 'json-note', user_id: 'fixture-user', summary: 'saved', diarization: segments, transcription_translations: null } }, 5000));
  assert.deepEqual(insert, { data: true, error: null });
  const saved = (await db.query<{ t: string; d: string }>("select transcription_translations::text as t, diarization::text as d from public.note where id='json-note'")).rows[0]!;
  assert.deepEqual([JSON.parse(saved.t), JSON.parse(saved.d)], [{}, segments]);
  await db.query("update public.workflow_job set status='completed', postprocessing_status='pending' where id=$1", [id]);
  const named = segments.map((segment) => ({ ...segment, speaker: 'Andrew' }));
  const stale = await service(() => rpc('workflow_job_persist_note', { ...fence, p_mode: 'diarization',
    p_note: { id: 'json-note', user_id: 'fixture-user', diarization: named, diarization_before: [{ ...segments[0], text: 'edited' }] } }, 5000));
  assert.deepEqual(stale, { data: false, error: null }, 'a manual edit still blocks the speaker write');
  const written = await service(() => rpc('workflow_job_persist_note', { ...fence, p_mode: 'diarization',
    p_note: { id: 'json-note', user_id: 'fixture-user', diarization: named, diarization_before: segments } }, 5000));
  assert.deepEqual(written, { data: true, error: null });
  assert.deepEqual(JSON.parse((await db.query<{ d: string }>("select diarization::text as d from public.note where id='json-note'")).rows[0]!.d), named);
});
