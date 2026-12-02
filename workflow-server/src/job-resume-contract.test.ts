// S10 runner and orphan-sweep contracts (DEC-0022) with the S10 schema present: fenced
// stage writes, lease heartbeat, lease loss, the AssemblyAI submission marker and saved id,
// resubmission recording, resume of claimed orphans (checkpoint, saved id, unreachable
// audio, Android re-sign, unreadable request, SQL exhaustion, deferrals, persisted note) and the sweep's
// bounded loop and pre-S10 fallbacks. The pre-S10 runner and sweep stay pinned in
// job-runner-contract.test.ts; the SQL rules run on PGlite in job-lease-sql.test.ts.
// Offline only: fetch is faked, nothing reads .env.
import assert from 'node:assert/strict';
import test from 'node:test';
// Service config must exist before the server modules read env at import time. F9 is
// enabled so a raised incident is observable as a fake feedback_issues query (alerts stay
// disabled by the preload; no mail is ever sent).
process.env.SUPABASE_URL = 'https://supabase.invalid';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'synthetic-service-role';
process.env.GEMINI_API_KEY = 'synthetic-gemini';
process.env.ASSEMBLYAI_API_KEY = 'synthetic-assembly';
process.env.F9_OPS_AGENT_ENABLED = 'true';
const { audioUnavailableMessage } = await import('./pipeline/errors.js');
const { parseSummarizeInput } = await import('./pipeline/inputs.js');
const { notePersistRejectedMessage } = await import('./pipeline/errors.js');
const { workflowFixture, summarizeBody, USER, OTHER } = await import('./test-support/workflow.js');
const { processSummarizeJob, completedJobResults } = await import('./jobs/runner.js');
const {
  recoverClaimedJob, recoverOrphanedJobs, MAX_ACTIVE_RESUMES, activeResumeCount, RESUME_UNREADABLE_REQUEST_MESSAGE,
} = await import('./jobs/orphanSweep.js');
const { JOB_INSTANCE_ID, JOB_EXHAUSTED_ERROR } = await import('./jobs/lease.js');
type JobClaim = import('./jobs/lease.js').JobClaim;

type Fixture = Awaited<ReturnType<typeof workflowFixture>>;
type FetchInput = Parameters<typeof fetch>[0];
type Override = (url: URL, method: string, body: any) => Promise<Response | undefined> | Response | undefined;

const toUrl = (input: FetchInput) => new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
async function until(condition: () => boolean, label: string, ms = 8_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition() && Date.now() < deadline) await sleep(5);
  assert.ok(condition(), `timed out waiting for ${label}`);
}
const parseJson = (body: unknown) => {
  if (typeof body !== 'string') return null;
  try { return JSON.parse(body); } catch { return null; }
};
const isTable = (url: URL, table: string) => url.hostname === 'supabase.invalid' && url.pathname === `/rest/v1/${table}`;
const isRpc = (url: URL, name: string) => url.hostname === 'supabase.invalid' && url.pathname === `/rest/v1/rpc/${name}`;
const noCheckpoint: Override = (url, method) => (isTable(url, 'workflow_transcript_checkpoint') && method === 'GET' ? Response.json(null) : undefined);
// No note exists when the sweep checks (select=*); the owner read-back after the run's own
// note upsert (select=user_id) still sees the job user's note from the shared fixture.
const noNote: Override = (url, method) => (isTable(url, 'note') && method === 'GET' && url.searchParams.get('id')?.startsWith('eq.') && url.searchParams.get('select') !== 'user_id' ? Response.json(null) : undefined);

// The shared offline fixture with the S10 RPCs emulated (state.s10Schema), plus overrides.
async function fixture(t: test.TestContext, ...overrides: Override[]): Promise<Fixture> {
  const f = await workflowFixture();
  const fixtureFetch = globalThis.fetch;
  const intercept = t.mock.method(globalThis, 'fetch', async (input: FetchInput, init?: RequestInit) => {
    const url = toUrl(input);
    const method = init?.method ?? 'GET';
    const body = parseJson(init?.body);
    if (isTable(url, 'feedback_issues')) {
      f.state.calls.push({ url, method, body });
      if (method === 'HEAD') return new Response(null, { headers: { 'content-range': '0-0/0' } });
      return Response.json(method === 'GET' ? [] : null);
    }
    for (const override of overrides) {
      const replaced = await override(url, method, body);
      if (replaced) {
        f.state.calls.push({ url, method, body });
        return replaced;
      }
    }
    return fixtureFetch(input, init);
  });
  t.after(async () => { intercept.mock.restore(); await f.close(); });
  f.state.existingJob = false;
  return f;
}
const rpcCalls = (f: Fixture, name: string) => f.state.calls.filter((c) => isRpc(c.url, name));
const writes = (f: Fixture, jobId: string) => rpcCalls(f, 'workflow_job_write').filter((c) => c.body.p_job_id === jobId).map((c) => c.body.p_patch as Record<string, unknown>);
const assemblySubmits = (f: Fixture) => f.state.calls.filter((c) => c.url.hostname === 'api.assemblyai.com' && c.method === 'POST' && c.url.pathname === '/v2/transcript');
const indexOf = (f: Fixture, predicate: (c: Fixture['state']['calls'][number]) => boolean) => f.state.calls.findIndex(predicate);
const terminal = (f: Fixture, jobId: string) => writes(f, jobId).find((p) => p.status === 'completed' || p.status === 'failed');
const input = () => parseSummarizeInput({ ...summarizeBody });

// A claimed row plus the request workflow_job_load_request answers for it.
type ClaimFixture = Partial<JobClaim> & { request?: unknown };
function claimRow(overrides: ClaimFixture = {}): JobClaim & { request: unknown } {
  return {
    jobId: 'resumed-job', userId: USER, noteId: 'fixture-note', status: 'processing', stage: 'transcribing audio',
    request: { ...summarizeBody }, generation: 2, attempt: 1, claimCount: 2, transcriptId: null, submissionState: 'none', submissionCount: 0,
    ...overrides,
  };
}
async function recoverAndSettle(f: Fixture, row: JobClaim & { request: unknown }) {
  const { request, ...claim } = row;
  f.state.jobRequest = request;
  const outcome = await recoverClaimedJob(claim);
  if (outcome === 'resumed') await until(() => Boolean(terminal(f, claim.jobId)), `job ${claim.jobId} to finish`);
  await sleep(20);
  return outcome;
}

// ---------------------------------------------------------------------------
// Fresh jobs: claim, fenced writes, submission marker, saved id, heartbeat, lease loss
// ---------------------------------------------------------------------------

test('a fresh owned run: start claim, fenced stages, submission marker, id saved before the first poll, completed', async (t) => {
  t.mock.method(console, 'log', () => undefined);
  const f = await fixture(t, noCheckpoint);
  await processSummarizeJob('job-owned', input());
  const [claim] = rpcCalls(f, 'workflow_job_claim');
  assert.deepEqual(claim!.body, { p_job_id: 'job-owned', p_owner: JOB_INSTANCE_ID, p_mode: 'start', p_lease_seconds: 300, p_legacy_stale_seconds: 300,
    p_max_attempts: 3, p_max_claims: 10, p_exhausted_error_en: JOB_EXHAUSTED_ERROR.en, p_exhausted_error_ko: JOB_EXHAUSTED_ERROR.ko });
  const patches = writes(f, 'job-owned');
  assert.deepEqual(patches.slice(0, 2), [
    { status: 'processing', stage: 'loading inputs', progress: 10 },
    { stage: 'transcribing audio', progress: 25 },
  ]);
  assert.deepEqual(patches[2], { assembly_transcript_id: 'fixture-transcript', transcript_submission_state: 'submitted' });
  assert.deepEqual(patches.slice(3, -1), [{ stage: 'generating summary', progress: 75 }, { stage: 'saving note', progress: 92 }]);
  assert.deepEqual([patches.at(-1)!.status, patches.at(-1)!.error], ['completed', null]);
  assert.ok(rpcCalls(f, 'workflow_job_write').every((c) => c.body.p_generation === 1 && c.body.p_owner === JOB_INSTANCE_ID), 'every write is fenced by owner and generation');
  const order = [
    indexOf(f, (c) => isRpc(c.url, 'workflow_job_begin_transcript_submission')),
    indexOf(f, (c) => c.url.hostname === 'api.assemblyai.com' && c.method === 'POST'),
    indexOf(f, (c) => isRpc(c.url, 'workflow_job_write') && c.body.p_patch.assembly_transcript_id === 'fixture-transcript'),
    indexOf(f, (c) => c.url.pathname === '/v2/transcript/fixture-transcript'),
  ];
  assert.ok(order.every((at) => at >= 0), JSON.stringify(order));
  assert.deepEqual([...order].sort((a, b) => a - b), order, `marker, submit, saved id, then poll: ${JSON.stringify(order)}`);
  assert.ok(!f.state.calls.some((c) => isTable(c.url, 'workflow_usage') && c.body?.stage === 'transcription-resubmission'), 'a first submission is not a resubmission');
  assert.ok(!f.state.calls.some((c) => isTable(c.url, 'workflow_job') && c.method === 'PATCH'), 'no unfenced job write');
  completedJobResults.delete('job-owned');
});

test('claim outcomes: an owned row is not started twice, and an unknown claim leaves the job to the sweep', async (t) => {
  const warn = t.mock.method(console, 'warn', () => undefined);
  let mode: 'empty' | 'error' = 'empty';
  const f = await fixture(t, (url) => (isRpc(url, 'workflow_job_claim')
    ? (mode === 'empty' ? Response.json([]) : Response.json({ message: 'claim timeout' }, { status: 500 })) : undefined));
  await processSummarizeJob('job-taken', input());
  assert.ok(warn.mock.calls.some((c) => c.arguments[0] === 'Workflow job job-taken is already owned by another execution; not starting it again.'), 'not-claimable is logged');
  mode = 'error';
  await processSummarizeJob('job-unknown', input());
  assert.ok(warn.mock.calls.some((c) => String(c.arguments[0]).startsWith('Could not claim workflow job job-unknown (claim timeout); the orphan sweep resumes it')), 'an unknown claim defers to the sweep');
  await sleep(20);
  assert.equal(rpcCalls(f, 'workflow_job_write').length, 0, 'no job write without ownership');
  assert.ok(!f.state.calls.some((c) => isTable(c.url, 'workflow_job') && c.method === 'PATCH'), 'never falls back to an unfenced run');
  assert.ok(!f.state.calls.some((c) => c.url.hostname === 'api.assemblyai.com'), 'no provider call');
});

test('a transient start-claim error is retried; a lost response is recognized as this process\'s own claim', { timeout: 30_000 }, async (t) => {
  t.mock.method(console, 'log', () => undefined);
  const warn = t.mock.method(console, 'warn', () => undefined);
  let script: Array<'error' | 'ok' | 'taken'> = ['error', 'ok'];
  let renewAnswer = true;
  const f = await fixture(t, noCheckpoint,
    (url, _method, body) => {
      if (!isRpc(url, 'workflow_job_claim')) return undefined;
      const step = script.shift() ?? 'ok';
      if (step === 'error') return Response.json({ message: 'claim blip' }, { status: 503 });
      if (step === 'taken') return Response.json([]);
      return Response.json([{ id: body.p_job_id, user_id: USER, note_id: 'fixture-note', status: 'queued', stage: 'queued', execution_generation: 1,
        attempt_count: 1, claim_count: 1, assembly_transcript_id: null, transcript_submission_state: 'none', transcript_submission_count: 0, claim_outcome: 'claimed' }]);
    },
    (url) => (isRpc(url, 'workflow_job_renew_lease') ? Response.json(renewAnswer) : undefined));
  await processSummarizeJob('retry-job', input());
  assert.equal(rpcCalls(f, 'workflow_job_claim').length, 2, 'one retry after the blip');
  assert.equal(terminal(f, 'retry-job')!.status, 'completed', 'the retried claim runs the job');
  assert.ok(warn.mock.calls.some((c) => c.arguments[0] === 'Could not claim workflow job retry-job (claim blip); retrying (2/3).'), 'the retry is logged');

  // The first try committed but its response was lost; the retry sees the row as taken.
  f.reset(); script = ['error', 'taken'];
  await processSummarizeJob('lost-response-job', input());
  const [probe] = rpcCalls(f, 'workflow_job_renew_lease');
  assert.deepEqual(probe!.body, { p_job_id: 'lost-response-job', p_owner: JOB_INSTANCE_ID, p_generation: 1, p_lease_seconds: 300 }, 'ownership is proven by a fenced renewal');
  assert.equal(terminal(f, 'lost-response-job')!.status, 'completed', 'its own committed claim runs');

  f.reset(); script = ['error', 'taken']; renewAnswer = false;
  await processSummarizeJob('someone-elses-job', input());
  assert.equal(writes(f, 'someone-elses-job').length, 0, 'a claim that was not ours never runs here');

  f.reset(); script = ['error', 'error', 'error'];
  await processSummarizeJob('deferred-job', input());
  assert.equal(rpcCalls(f, 'workflow_job_claim').length, 3, 'bounded to three tries');
  assert.equal(writes(f, 'deferred-job').length, 0, 'then the sweep owns it');
  for (const id of ['retry-job', 'lost-response-job']) completedJobResults.delete(id);
});

test('a rollback during a run (RPCs gone) falls back to pre-S10 heartbeats and id-only writes', { timeout: 30_000 }, async (t) => {
  t.mock.method(console, 'log', () => undefined);
  let rolledBack = false;
  let polls = 0;
  const gone = () => Response.json({ code: 'PGRST202', message: 'Could not find the function in the schema cache' }, { status: 404 });
  const f = await fixture(t, noCheckpoint,
    (url) => (rolledBack && (isRpc(url, 'workflow_job_renew_lease') || isRpc(url, 'workflow_job_write')) ? gone() : undefined),
    (url, method) => {
      if (url.hostname !== 'api.assemblyai.com' || method !== 'GET') return undefined;
      polls += 1;
      return polls < 3 ? Response.json({ id: 'fixture-transcript', status: 'processing' }) : undefined;
    });
  t.mock.timers.enable({ apis: ['setInterval'] });
  const run = processSummarizeJob('rollback-job', input());
  await until(() => polls >= 1, 'the first poll');
  rolledBack = true;
  t.mock.timers.tick(60_000);
  await until(() => f.state.calls.some((c) => isTable(c.url, 'workflow_job') && c.method === 'PATCH'), 'the pre-S10 heartbeat');
  const heartbeat = f.state.calls.find((c) => isTable(c.url, 'workflow_job') && c.method === 'PATCH')!;
  assert.equal(heartbeat.url.searchParams.get('id'), 'eq.rollback-job');
  assert.deepEqual(Object.keys(heartbeat.body), ['updated_at'], 'an empty patch only bumps updated_at');
  await Promise.race([run, sleep(15_000).then(() => { throw new Error('the run did not finish after the rollback'); })]);
  t.mock.timers.reset();
  const patches = f.state.calls.filter((c) => isTable(c.url, 'workflow_job') && c.method === 'PATCH').map((c) => c.body as Record<string, unknown>);
  assert.equal(patches.at(-1)!.status, 'completed', 'the completed write lands by id');
  assert.ok(patches.every((p) => !('assembly_transcript_id' in p) && !('transcript_submission_state' in p)), 'S10-only fields are dropped');
  const statusWrites = f.state.calls.filter((c) => isTable(c.url, 'workflow_job') && c.method === 'PATCH' && Object.keys(c.body).some((k) => k !== 'updated_at'));
  assert.ok(statusWrites.length > 0, 'the fallback wrote job fields by id');
  assert.ok(statusWrites.every((c) => c.url.searchParams.get('status') === 'in.(queued,processing)'),
    'a fallback write never overwrites a terminal row (an execution that lost its lease during the rollback window)');
  completedJobResults.delete('rollback-job');
});

test('fenced usage: a superseded execution records what it polled once, flagged, then stops; usage is record-once by id', { timeout: 30_000 }, async (t) => {
  t.mock.method(console, 'log', () => undefined);
  const warn = t.mock.method(console, 'warn', () => undefined);
  let idWrite: 'ok' | 'error' = 'ok';
  let renewAnswer = false;
  let alreadyRecorded = false;
  const f = await fixture(t, noCheckpoint,
    // The lease is taken while AssemblyAI transcribes: the renewal before the usage row fails.
    (url) => (isRpc(url, 'workflow_job_renew_lease') ? Response.json(renewAnswer) : undefined),
    (url, _method, body) => (idWrite === 'error' && isRpc(url, 'workflow_job_write') && body.p_patch.assembly_transcript_id
      ? Response.json({ message: 'write blip' }, { status: 503 }) : undefined),
    (url, method) => (isTable(url, 'workflow_usage') && method === 'GET' ? Response.json(alreadyRecorded ? [{ id: 1 }] : []) : undefined));
  const usageRows = () => f.state.calls.filter((c) => isTable(c.url, 'workflow_usage') && c.method === 'POST' && c.body?.stage === 'transcription');

  // Saved id: if the new owner's claim is exhausted nobody else records it, so record it here.
  await processSummarizeJob('saved-id-job', input());
  await sleep(20);
  assert.deepEqual(usageRows().map((c) => [c.body.usage_metadata.transcriptId, c.body.usage_metadata.leaseLostIdSaved]), [['fixture-transcript', true]]);
  const lookup = f.state.calls.find((c) => isTable(c.url, 'workflow_usage') && c.method === 'GET')!;
  assert.deepEqual([lookup.url.searchParams.get('stage'), lookup.url.searchParams.get('usage_metadata->>transcriptId')], ['eq.transcription', 'eq.fixture-transcript'], 'record-once looks the id up first');
  assert.ok(!terminal(f, 'saved-id-job'), 'the superseded execution writes no terminal status');
  assert.ok(warn.mock.calls.some((c) => String(c.arguments[0]).includes('lost its lease after AssemblyAI finished transcript fixture-transcript (saved on the row)')), 'the loss is logged');

  // Unsaved id: a separate charge the owner cannot know about.
  f.reset(); idWrite = 'error';
  await processSummarizeJob('unsaved-id-job', input());
  await sleep(20);
  assert.deepEqual(usageRows().map((c) => c.body.usage_metadata.supersededExecution), [true]);
  assert.ok(!terminal(f, 'unsaved-id-job'), 'and the execution still stops without a terminal write');

  // The owner polling an id another execution already recorded does not record it twice.
  f.reset(); idWrite = 'ok'; renewAnswer = true; alreadyRecorded = true;
  await recoverAndSettle(f, claimRow({ jobId: 'owner-job', transcriptId: 'fixture-transcript', submissionState: 'submitted', submissionCount: 1 }));
  assert.equal(usageRows().length, 0, 'record-once by transcript id');
  assert.equal(terminal(f, 'owner-job')!.status, 'completed');
  completedJobResults.delete('owner-job');
});

test('a lost lease at a stage write stops the run without a failure write, incident or enrichment', async (t) => {
  const warn = t.mock.method(console, 'warn', () => undefined);
  const log = t.mock.method(console, 'log', () => undefined);
  const error = t.mock.method(console, 'error', () => undefined);
  const f = await fixture(t, (url, _method, body) => (isRpc(url, 'workflow_job_write') && body.p_patch.stage === 'generating summary' ? Response.json(false) : undefined));
  await processSummarizeJob('job-lost-stage', input());
  await sleep(30);
  const patches = writes(f, 'job-lost-stage');
  assert.equal(patches.at(-1)!.stage, 'generating summary', 'nothing is written after the lost write');
  assert.ok(!patches.some((p) => p.status === 'failed' || p.status === 'completed'), 'no terminal write');
  assert.ok(!f.state.calls.some((c) => c.url.hostname === 'generativelanguage.googleapis.com' && c.url.pathname.includes('generateContent') && indexOf(f, (x) => x === c) > indexOf(f, (x) => isRpc(x.url, 'workflow_job_write') && x.body.p_patch.stage === 'generating summary')),
    'no summary call after losing the lease');
  assert.ok(warn.mock.calls.some((c) => String(c.arguments[0]).startsWith('Workflow job job-lost-stage lost its lease (generation 1) during the \'generating summary\' stage write.')), 'the loss is logged');
  assert.equal(error.mock.callCount(), 0, 'no failure log');
  assert.ok(!log.mock.calls.some((c) => String(c.arguments[0]).startsWith('Memory fold')), 'no enrichment');
  assert.ok(!f.state.calls.some((c) => isTable(c.url, 'feedback_issues')), 'no incident');
  assert.ok(!completedJobResults.has('job-lost-stage'), 'nothing cached');
});

test('a heartbeat that finds the lease taken stops the AssemblyAI poll at its next turn', { timeout: 30_000 }, async (t) => {
  t.mock.method(console, 'log', () => undefined);
  const warn = t.mock.method(console, 'warn', () => undefined);
  let polls = 0;
  const f = await fixture(t, noCheckpoint,
    (url) => (isRpc(url, 'workflow_job_renew_lease') ? Response.json(false) : undefined),
    (url, method) => {
      if (url.hostname === 'api.assemblyai.com' && method === 'GET') { polls += 1; return Response.json({ id: 'fixture-transcript', status: 'processing' }); }
      return undefined;
    });
  t.mock.timers.enable({ apis: ['setInterval'] });
  const run = processSummarizeJob('job-hb-lost', input());
  await until(() => polls >= 1, 'the first poll');
  t.mock.timers.tick(60_000);
  await until(() => rpcCalls(f, 'workflow_job_renew_lease').length === 1, 'the heartbeat renewal');
  await Promise.race([run, sleep(10_000).then(() => { throw new Error('the run did not stop after losing its lease'); })]);
  t.mock.timers.reset();
  assert.deepEqual(rpcCalls(f, 'workflow_job_renew_lease')[0]!.body, { p_job_id: 'job-hb-lost', p_owner: JOB_INSTANCE_ID, p_generation: 1, p_lease_seconds: 300 });
  assert.ok(warn.mock.calls.some((c) => String(c.arguments[0]).includes('lost its lease (generation 1) at a heartbeat')), 'the heartbeat logs the loss');
  assert.ok(warn.mock.calls.some((c) => String(c.arguments[0]).includes('during the AssemblyAI poll')), 'the poll stops on the loss');
  assert.ok(!writes(f, 'job-hb-lost').some((p) => p.status && p.status !== 'processing'), `no terminal write: ${JSON.stringify(writes(f, 'job-hb-lost'))}`);
  assert.ok(polls <= 2, `polling stopped (${polls} polls)`);
});

test('a lease lost right after AssemblyAI accepted the submission logs the paid id and stops', async (t) => {
  t.mock.method(console, 'log', () => undefined);
  const warn = t.mock.method(console, 'warn', () => undefined);
  const f = await fixture(t, noCheckpoint, (url, _method, body) => (isRpc(url, 'workflow_job_write') && body.p_patch.assembly_transcript_id ? Response.json(false) : undefined));
  await processSummarizeJob('job-lost-id', input());
  await sleep(20);
  assert.ok(warn.mock.calls.some((c) => String(c.arguments[0]).includes('AssemblyAI had already accepted transcript fixture-transcript; this execution stops and the new owner resubmits.')), 'the paid id stays traceable');
  assert.ok(!f.state.calls.some((c) => c.url.pathname === '/v2/transcript/fixture-transcript'), 'no poll after losing the lease');
  assert.ok(!writes(f, 'job-lost-id').some((p) => p.status === 'failed'), 'no failure write');
});

test('a rejected AssemblyAI submit clears the in-flight marker before the job fails', async (t) => {
  t.mock.method(console, 'log', () => undefined);
  t.mock.method(console, 'error', () => undefined);
  const f = await fixture(t, noCheckpoint, (url, method) => (url.hostname === 'api.assemblyai.com' && method === 'POST' ? Response.json({ error: 'bad audio' }, { status: 400 }) : undefined));
  await processSummarizeJob('job-rejected', input());
  const patches = writes(f, 'job-rejected');
  const cleared = patches.findIndex((p) => p.transcript_submission_state === 'none');
  const failed = patches.findIndex((p) => p.status === 'failed');
  assert.ok(cleared >= 0 && cleared < failed, 'a provider rejection is not left looking like an unknown outcome');
  assert.match(String(patches[failed]!.error), /AssemblyAI transcript submit failed \(400\)/);
});

test('a completed write that finds the lease taken skips caching and enrichment', async (t) => {
  const log = t.mock.method(console, 'log', () => undefined);
  t.mock.method(console, 'warn', () => undefined);
  const f = await fixture(t, (url, _method, body) => (isRpc(url, 'workflow_job_write') && body.p_patch.status === 'completed' ? Response.json(false) : undefined));
  await processSummarizeJob('job-lost-done', input());
  await sleep(20);
  assert.ok(!completedJobResults.has('job-lost-done'), 'no cached result');
  assert.ok(!log.mock.calls.some((c) => String(c.arguments[0]).startsWith('Memory fold')), 'no enrichment');
  assert.ok(!writes(f, 'job-lost-done').some((p) => p.status === 'failed'), 'completed work is never written as failed');
});

// ---------------------------------------------------------------------------
// Resume of a claimed orphan
// ---------------------------------------------------------------------------

test('resume with a saved transcript id polls it without a submission marker or resubmission', async (t) => {
  t.mock.method(console, 'log', () => undefined);
  const f = await fixture(t, noCheckpoint, noNote);
  assert.equal(await recoverAndSettle(f, claimRow({ transcriptId: 'saved-transcript', submissionState: 'submitted', submissionCount: 1 })), 'resumed');
  assert.equal(terminal(f, 'resumed-job')!.status, 'completed');
  assert.equal(assemblySubmits(f).length, 0, 'no resubmission');
  assert.equal(rpcCalls(f, 'workflow_job_begin_transcript_submission').length, 0, 'no new submission marker');
  assert.ok(f.state.calls.some((c) => c.url.pathname === '/v2/transcript/saved-transcript' && c.method === 'GET'), 'the saved id is polled');
  const usage = f.state.calls.find((c) => isTable(c.url, 'workflow_usage') && c.body?.provider === 'assemblyai')!;
  assert.deepEqual([usage.body.usage_metadata.transcriptId, usage.body.usage_metadata.resumedPoll], ['saved-transcript', true]);
  completedJobResults.delete('resumed-job');
});

test('resume after an unknown submission outcome resubmits and records it before submitting (DEC-0022)', async (t) => {
  t.mock.method(console, 'log', () => undefined);
  const warn = t.mock.method(console, 'warn', () => undefined);
  const f = await fixture(t, noCheckpoint, noNote, (url) => (isRpc(url, 'workflow_job_begin_transcript_submission') ? Response.json(2) : undefined));
  await recoverAndSettle(f, claimRow({ submissionState: 'submitting', submissionCount: 1 }));
  assert.equal(assemblySubmits(f).length, 1, 'the recording is resubmitted, never dropped');
  const recordAt = indexOf(f, (c) => isTable(c.url, 'workflow_usage') && c.body?.stage === 'transcription-resubmission');
  assert.ok(recordAt >= 0 && recordAt < indexOf(f, (c) => c.url.hostname === 'api.assemblyai.com' && c.method === 'POST'), 'the record lands before the new submission');
  const record = f.state.calls[recordAt]!.body;
  assert.deepEqual([record.provider, record.note_id, record.user_id, record.estimated_cost_usd], ['assemblyai', 'fixture-note', USER, 0]);
  assert.deepEqual(record.usage_metadata, { jobId: 'resumed-job', executionGeneration: 2, attempt: 2, submissionCount: 2, reason: 'submit-outcome-unknown', priorSubmissionOutcome: 'unknown' });
  const usage = f.state.calls.find((c) => isTable(c.url, 'workflow_usage') && c.body?.stage === 'transcription')!;
  assert.deepEqual([usage.body.usage_metadata.resubmission, usage.body.usage_metadata.resubmissionReason], [true, 'submit-outcome-unknown'], 'the paid transcription row is flagged');
  assert.ok(warn.mock.calls.some((c) => String(c.arguments[0]).startsWith('AssemblyAI resubmission for workflow job resumed-job')), 'the resubmission is logged even if the insert fails');
  assert.equal(terminal(f, 'resumed-job')!.status, 'completed');
  completedJobResults.delete('resumed-job');
});

test('resume past input loading without a submission marker records a possible duplicate; a never-started row does not', async (t) => {
  t.mock.method(console, 'log', () => undefined);
  t.mock.method(console, 'warn', () => undefined);
  const f = await fixture(t, noCheckpoint, noNote);
  await recoverAndSettle(f, claimRow({ jobId: 'legacy-job', generation: 1, attempt: 1, stage: 'transcribing audio' }));
  const records = () => f.state.calls.filter((c) => isTable(c.url, 'workflow_usage') && c.body?.stage === 'transcription-resubmission');
  assert.deepEqual(records().map((c) => c.body.usage_metadata.reason), ['pre-s10-run-outcome-unknown']);
  await recoverAndSettle(f, claimRow({ jobId: 'queued-job', generation: 1, attempt: 1, stage: 'queued' }));
  assert.equal(records().length, 1, 'no record without a possible earlier charge');
  // F7: an S10 run whose marker failed twice submitted anyway; the next recovery sees
  // state 'none' past input loading at generation >= 2 and records it.
  await recoverAndSettle(f, claimRow({ jobId: 's10-job', generation: 3, attempt: 2, stage: 'transcribing audio' }));
  assert.deepEqual(records().map((c) => c.body.usage_metadata.reason), ['pre-s10-run-outcome-unknown', 'submit-marker-missing']);
  await recoverAndSettle(f, claimRow({ jobId: 's10-loading-job', generation: 3, attempt: 2, stage: 'loading inputs' }));
  assert.equal(records().length, 2, 'a run that never reached transcription cannot have submitted');
  for (const id of ['legacy-job', 'queued-job', 's10-job', 's10-loading-job']) completedJobResults.delete(id);
});

test('resume with a checkpoint skips AssemblyAI entirely', async (t) => {
  t.mock.method(console, 'log', () => undefined);
  const f = await fixture(t, noNote);
  await recoverAndSettle(f, claimRow({ submissionState: 'submitting' }));
  assert.ok(!f.state.calls.some((c) => c.url.hostname === 'api.assemblyai.com'), 'no provider call');
  assert.ok(!f.state.calls.some((c) => isTable(c.url, 'workflow_usage') && c.body?.stage === 'transcription-resubmission'), 'nothing resubmitted, nothing recorded');
  assert.equal(terminal(f, 'resumed-job')!.status, 'completed');
  completedJobResults.delete('resumed-job');
});

test('resume probes a storage link before resubmitting and fails clearly when it no longer answers', async (t) => {
  t.mock.method(console, 'log', () => undefined);
  t.mock.method(console, 'error', () => undefined);
  const storageUrl = 'https://supabase.invalid/storage/v1/object/sign/meeting-recordings/u/a.ogg?token=t';
  let probeStatus = 400;
  const f = await fixture(t, noCheckpoint, noNote, (url) => (url.pathname === '/storage/v1/object/sign/meeting-recordings/u/a.ogg'
    ? new Response('x', { status: probeStatus }) : undefined));
  const request = { ...summarizeBody, downloadUrl: storageUrl, language: 'ko' };
  await recoverAndSettle(f, claimRow({ request }));
  const failed = terminal(f, 'resumed-job')!;
  assert.deepEqual([failed.status, failed.error], ['failed', audioUnavailableMessage('ko')]);
  assert.equal(assemblySubmits(f).length, 0, 'no paid submission for an unreachable link');
  assert.equal(f.state.calls.filter((c) => c.url.pathname.endsWith('/a.ogg')).length, 1, 'a 4xx is not retried');
  const probe = f.state.calls.find((c) => c.url.pathname.endsWith('/a.ogg'))!;
  assert.equal(probe.method, 'GET');
  await sleep(30);
  assert.ok(!f.state.calls.some((c) => isTable(c.url, 'feedback_issues')), 'an expired link is a user outcome, not an ops incident');

  f.reset(); probeStatus = 206;
  await recoverAndSettle(f, claimRow({ jobId: 'reachable-job', request }));
  assert.equal(terminal(f, 'reachable-job')!.status, 'completed', 'a reachable link resumes');
  assert.equal(assemblySubmits(f)[0]!.body.audio_url, storageUrl);
  completedJobResults.delete('reachable-job');
});

test('the audio probe refuses redirects and treats a refused redirect as unreachable', async (t) => {
  const { assertAudioReachable } = await import('./pipeline/transcription.js');
  const inits: RequestInit[] = [];
  t.mock.method(globalThis, 'fetch', async (_input: FetchInput, init?: RequestInit) => {
    inits.push(init ?? {});
    throw new TypeError('fetch failed: unexpected redirect');
  });
  await assert.rejects(assertAudioReachable('https://supabase.invalid/storage/v1/object/sign/a.ogg?token=t', 'en'),
    (error: Error & { detail?: string }) => error.name === 'AudioUnavailableError' && String(error.detail).includes('unexpected redirect'));
  assert.equal(inits.length, 2, 'a network-level failure is retried once');
  assert.ok(inits.every((init) => init.redirect === 'error'), 'never follow a redirect off the storage host');
});

test('resume never probes a link outside the project storage host', async (t) => {
  t.mock.method(console, 'log', () => undefined);
  const f = await fixture(t, noCheckpoint, noNote);
  await recoverAndSettle(f, claimRow());
  assert.ok(!f.state.calls.some((c) => c.url.hostname === 'audio.invalid'), 'the server does not fetch client-supplied hosts');
  assert.equal(assemblySubmits(f)[0]!.body.audio_url, summarizeBody.downloadUrl);
  completedJobResults.delete('resumed-job');
});

test('resume of an Android recording signs a fresh link from the stored object path', async (t) => {
  t.mock.method(console, 'log', () => undefined);
  const f = await fixture(t, noCheckpoint, noNote);
  const request = { ...summarizeBody, downloadUrl: 'https://supabase.invalid/storage/v1/object/sign/old?token=expired', source: 'android_recording', storagePath: `${USER}/fixture-note/a.ogg` };
  await recoverAndSettle(f, claimRow({ request }));
  const sign = f.state.calls.find((c) => c.url.pathname.includes('/storage/v1/object/sign/') && c.method === 'POST')!;
  assert.ok(sign.url.pathname.endsWith(`${USER}/fixture-note/a.ogg`), 'the stored path is signed again');
  assert.notEqual(assemblySubmits(f)[0]!.body.audio_url, request.downloadUrl, 'the expired link is not submitted');
  assert.equal(terminal(f, 'resumed-job')!.status, 'completed');
  completedJobResults.delete('resumed-job');
});

test('resume fails an unreadable or foreign stored request instead of running it', async (t) => {
  t.mock.method(console, 'log', () => undefined);
  const f = await fixture(t, noNote);
  for (const [jobId, request] of [['array-request', []], ['blank-request', { userId: USER }], ['foreign-request', { ...summarizeBody, userId: OTHER }],
    ['other-note', { ...summarizeBody, noteId: 'other-note' }]] as const) {
    assert.equal(await recoverAndSettle(f, claimRow({ jobId, request })), 'failed', jobId);
    assert.deepEqual([terminal(f, jobId)!.status, terminal(f, jobId)!.error], ['failed', RESUME_UNREADABLE_REQUEST_MESSAGE], jobId);
  }
  assert.ok(!f.state.calls.some((c) => c.url.hostname === 'api.assemblyai.com' || c.url.hostname === 'generativelanguage.googleapis.com'), 'nothing ran');
});

test('an exhausted claim (failed in SQL) is only reported: no request load, execution or write', async (t) => {
  t.mock.method(console, 'log', () => undefined);
  const warn = t.mock.method(console, 'warn', () => undefined);
  const f = await fixture(t,
    (url) => (isTable(url, 'workflow_job') && url.searchParams.has('or') ? Response.json([{ id: 'poison-job', lease_expires_at: null }]) : undefined),
    (url, _method, body) => (isRpc(url, 'workflow_job_claim') ? Response.json([{ id: body.p_job_id, user_id: USER, note_id: 'fixture-note', status: 'failed', stage: 'failed',
      execution_generation: 5, attempt_count: 3, claim_count: 5, assembly_transcript_id: null, transcript_submission_state: 'none', transcript_submission_count: 0,
      claim_outcome: 'exhausted' }]) : undefined));
  await recoverOrphanedJobs();
  const [claim] = rpcCalls(f, 'workflow_job_claim');
  assert.deepEqual([claim!.body.p_max_attempts, claim!.body.p_max_claims, claim!.body.p_exhausted_error_en, claim!.body.p_exhausted_error_ko],
    [3, 10, JOB_EXHAUSTED_ERROR.en, JOB_EXHAUSTED_ERROR.ko], 'the caps and the localized error travel to SQL');
  for (const name of ['workflow_job_load_request', 'workflow_job_begin_execution', 'workflow_job_write']) assert.equal(rpcCalls(f, name).length, 0, `${name} is not called`);
  assert.ok(!f.state.calls.some((c) => c.url.hostname === 'api.assemblyai.com' || isTable(c.url, 'note')), 'a poison job does not run again');
  assert.ok(warn.mock.calls.some((c) => c.arguments[0] === 'Workflow job poison-job stopped after 3 execution(s) and 5 claim(s); the claim marked it failed.'), 'the stop is logged');
  await until(() => f.state.calls.some((c) => isTable(c.url, 'feedback_issues')), 'the incident');
});

test('resume order: note check, then the request load, then the execution count; deferrals use no execution', async (t) => {
  t.mock.method(console, 'log', () => undefined);
  const warn = t.mock.method(console, 'warn', () => undefined);
  let load: 'ok' | 'timeout' | 'lost' = 'timeout';
  let begin: 'ok' | 'error' | 'lost' = 'ok';
  const f = await fixture(t, noCheckpoint, noNote,
    (url) => {
      if (!isRpc(url, 'workflow_job_load_request') || load === 'ok') return undefined;
      return load === 'lost' ? Response.json(null) : Response.json({ message: 'canceling statement due to statement timeout' }, { status: 500 });
    },
    (url) => {
      if (!isRpc(url, 'workflow_job_begin_execution') || begin === 'ok') return undefined;
      return begin === 'lost' ? Response.json(null) : Response.json({ message: 'begin blip' }, { status: 500 });
    });
  assert.equal(await recoverAndSettle(f, claimRow()), 'deferred', 'a request load timeout defers');
  assert.equal(rpcCalls(f, 'workflow_job_begin_execution').length, 0, 'a deferral before the run uses no execution attempt');
  assert.ok(warn.mock.calls.some((c) => String(c.arguments[0]).startsWith('Could not load the stored request of orphaned workflow job resumed-job (error)')), 'the deferral is logged');
  f.reset(); load = 'lost';
  assert.equal(await recoverAndSettle(f, claimRow()), 'lost', 'a lost lease at the load stops');
  f.reset(); load = 'ok'; begin = 'error';
  assert.equal(await recoverAndSettle(f, claimRow()), 'deferred', 'an uncounted execution does not run');
  f.reset(); begin = 'lost';
  assert.equal(await recoverAndSettle(f, claimRow()), 'lost');
  assert.ok(!f.state.calls.some((c) => c.url.hostname === 'api.assemblyai.com' || c.url.hostname === 'generativelanguage.googleapis.com'), 'nothing ran in any of these');
  assert.equal(rpcCalls(f, 'workflow_job_write').length, 0, 'and nothing was written');
  f.reset(); begin = 'ok';
  assert.equal(await recoverAndSettle(f, claimRow({ jobId: 'ordered-job' })), 'resumed');
  const order = [
    indexOf(f, (c) => isTable(c.url, 'note') && c.url.searchParams.get('id') === 'eq.fixture-note'),
    indexOf(f, (c) => isRpc(c.url, 'workflow_job_load_request')),
    indexOf(f, (c) => isRpc(c.url, 'workflow_job_begin_execution')),
    indexOf(f, (c) => isRpc(c.url, 'workflow_job_write')),
  ];
  assert.ok(order.every((at) => at >= 0), JSON.stringify(order));
  assert.deepEqual([...order].sort((a, b) => a - b), order, `note, load, begin, then the run: ${JSON.stringify(order)}`);
  assert.deepEqual(rpcCalls(f, 'workflow_job_load_request')[0]!.body, { p_job_id: 'ordered-job', p_owner: JOB_INSTANCE_ID, p_generation: 2 }, 'the load is fenced');
  completedJobResults.delete('ordered-job');
});

test('resume converges to completed from a persisted note of the same user; a lookup error defers', async (t) => {
  t.mock.method(console, 'log', () => undefined);
  t.mock.method(console, 'warn', () => undefined);
  let noteMode: 'mine' | 'foreign' | 'null' | 'error' = 'mine';
  const note = { id: 'fixture-note', user_id: USER, summary: 'Saved summary', name: 'Saved', diarization: [], tags: [] };
  const f = await fixture(t, noCheckpoint, (url, method) => {
    if (!(isTable(url, 'note') && method === 'GET' && url.searchParams.get('id') === 'eq.fixture-note')) return undefined;
    if (noteMode === 'error') return Response.json({ message: 'note read timeout' }, { status: 500 });
    return Response.json(noteMode === 'mine' ? note : { ...note, user_id: noteMode === 'null' ? null : OTHER });
  });
  assert.equal(await recoverAndSettle(f, claimRow()), 'completed');
  const done = terminal(f, 'resumed-job')!;
  assert.deepEqual([done.status, (done.result as { summary: string }).summary], ['completed', 'Saved summary']);
  assert.ok(!f.state.calls.some((c) => c.url.hostname === 'api.assemblyai.com' || c.url.hostname === 'generativelanguage.googleapis.com'), 'finished work is not rerun');
  assert.equal(rpcCalls(f, 'workflow_job_load_request').length, 0, 'finished work never loads the stored request');
  f.reset(); noteMode = 'error';
  assert.equal(await recoverAndSettle(f, claimRow()), 'deferred');
  assert.equal(rpcCalls(f, 'workflow_job_write').length, 0, 'unknown note state: neither rerun nor fail');
  assert.equal(rpcCalls(f, 'workflow_job_begin_execution').length, 0, 'a note lookup deferral uses no execution attempt');
  f.reset(); noteMode = 'foreign';
  // Terminal without a rerun (DEC-0027 F3 inside S12): the claim fails the job with the
  // ownership message under its fence, pays for nothing and enriches nothing.
  assert.equal(await recoverAndSettle(f, claimRow({ jobId: 'foreign-note-job' })), 'failed', 'another user\'s note never completes this job');
  const foreign = terminal(f, 'foreign-note-job')!;
  assert.deepEqual([foreign.status, foreign.error], ['failed', 'This note belongs to another user.']);
  assert.equal(rpcCalls(f, 'workflow_job_begin_execution').length, 0, 'a foreign note does not pay for a rerun');
  assert.equal(rpcCalls(f, 'workflow_job_load_request').length, 0, 'a foreign note never loads the stored request');
  assert.ok(!f.state.calls.some((c) => c.url.hostname === 'api.assemblyai.com'), 'no transcription is paid for a foreign note');
  await until(() => f.state.calls.some((c) => isTable(c.url, 'feedback_issues')), 'the ownership incident');
  assert.ok(!completedJobResults.has('foreign-note-job'), 'nothing cached for the foreign note');
  assert.ok(!f.state.calls.some((c) => isTable(c.url, 'user_memory') && c.method !== 'GET'), 'no memory fold for the foreign note');
  assert.ok(!f.state.calls.some((c) => isTable(c.url, 'note_insight')), 'no insight for the foreign note');
  assert.ok(!f.state.calls.some((c) => isTable(c.url, 'note') && c.method !== 'GET'), 'the foreign note is never written');
  completedJobResults.delete('foreign-note-job');
  f.reset(); noteMode = 'null';
  // A note without an owner is not the job user's either (the same rule as the post-save check).
  assert.equal(await recoverAndSettle(f, claimRow({ jobId: 'null-owner-job' })), 'failed');
  const nullOwner = terminal(f, 'null-owner-job')!;
  assert.deepEqual([nullOwner.status, nullOwner.error], ['failed', 'This note belongs to another user.'], 'null owner never completes another user job');
  assert.equal(rpcCalls(f, 'workflow_job_begin_execution').length, 0, 'unknown ownership does not pay for a rerun');
});

// ---------------------------------------------------------------------------
// Sweep loop
// ---------------------------------------------------------------------------

test('the sweep claims expired rows by database time and runs at most MAX_ACTIVE_RESUMES resumes at once', { timeout: 30_000 }, async (t) => {
  t.mock.method(console, 'log', () => undefined);
  const ids = Array.from({ length: MAX_ACTIVE_RESUMES + 2 }, (_, i) => `orphan-${i}`);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const f = await fixture(t, noCheckpoint, noNote,
    (url) => (isTable(url, 'workflow_job') && url.searchParams.has('or') ? Response.json(ids.map((id) => ({ id, lease_expires_at: null }))) : undefined),
    (url, _method, body) => (isRpc(url, 'workflow_job_claim') ? Response.json([{ id: body.p_job_id, user_id: USER, note_id: 'fixture-note', status: 'processing', stage: 'queued',
      execution_generation: 2, attempt_count: 1, claim_count: 2, assembly_transcript_id: null, transcript_submission_state: 'none', transcript_submission_count: 0,
      claim_outcome: 'claimed' }]) : undefined),
    // Hold every resumed run at its provider submit so the resumes stay active.
    async (url, method) => {
      if (url.hostname === 'api.assemblyai.com' && method === 'POST') await held;
      return undefined;
    });
  assert.equal(MAX_ACTIVE_RESUMES, 2);
  await recoverOrphanedJobs();
  const claimed = () => rpcCalls(f, 'workflow_job_claim').map((c) => c.body.p_job_id as string);
  assert.deepEqual(claimed(), ids.slice(0, MAX_ACTIVE_RESUMES), 'the rest wait unclaimed');
  assert.equal(activeResumeCount(), MAX_ACTIVE_RESUMES);
  await recoverOrphanedJobs();
  assert.deepEqual(claimed(), ids.slice(0, MAX_ACTIVE_RESUMES), 'a sweep at the cap claims nothing');
  release();
  await until(() => ids.slice(0, MAX_ACTIVE_RESUMES).every((id) => terminal(f, id)), 'the resumed runs');
  await until(() => activeResumeCount() === 0, 'the slots to free');
  await recoverOrphanedJobs();
  assert.deepEqual(claimed().slice(MAX_ACTIVE_RESUMES), ids.slice(0, MAX_ACTIVE_RESUMES), 'freed slots take the next candidates (the scan fixture lists the same rows)');
  await until(() => activeResumeCount() === 0, 'the second wave');
  for (const id of ids) completedJobResults.delete(id);
  const scan = f.state.calls.find((c) => isTable(c.url, 'workflow_job') && c.url.searchParams.has('or'))!;
  assert.equal(scan.url.searchParams.get('limit'), '200');
});

test('sweeps never overlap: a sweep that starts while one is running does nothing, and the guard always releases', { timeout: 30_000 }, async (t) => {
  const log = t.mock.method(console, 'log', () => undefined);
  t.mock.method(console, 'warn', () => undefined);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let failScan = false;
  let loadsStarted = 0;
  const f = await fixture(t, noCheckpoint, noNote,
    (url) => {
      if (!(isTable(url, 'workflow_job') && url.searchParams.has('or'))) return undefined;
      return failScan ? Response.json({ message: 'scan blip' }, { status: 500 }) : Response.json([{ id: 'slow-orphan', lease_expires_at: null }, { id: 'second-orphan', lease_expires_at: null }]);
    },
    (url, _method, body) => (isRpc(url, 'workflow_job_claim') ? Response.json([{ id: body.p_job_id, user_id: USER, note_id: 'fixture-note', status: 'processing', stage: 'queued',
      execution_generation: 2, attempt_count: 1, claim_count: 2, assembly_transcript_id: null, transcript_submission_state: 'none', transcript_submission_count: 0,
      claim_outcome: 'claimed' }]) : undefined),
    // The first request load hangs (a large request on a slow instance).
    async (url) => {
      if (isRpc(url, 'workflow_job_load_request')) { loadsStarted += 1; await held; }
      return undefined;
    });
  const scans = () => f.state.calls.filter((c) => isTable(c.url, 'workflow_job') && c.url.searchParams.has('or')).length;
  const first = recoverOrphanedJobs();
  await until(() => loadsStarted === 1, 'the first sweep to block on the request load');
  // Bounded: without the guard the second sweep would block on its own request load.
  await Promise.race([recoverOrphanedJobs(), sleep(2_000)]);
  assert.equal(scans(), 1, 'the overlapping sweep did not scan');
  assert.equal(rpcCalls(f, 'workflow_job_claim').length, 1, 'and claimed nothing');
  assert.ok(log.mock.calls.some((c) => c.arguments[0] === 'An orphan sweep is still running; skipping this one.'), 'the skip is logged');
  release();
  await first;
  await until(() => activeResumeCount() === 0, 'the resumed runs');
  failScan = true;
  await recoverOrphanedJobs();
  failScan = false;
  const before = scans();
  await recoverOrphanedJobs();
  assert.equal(scans(), before + 1, 'a sweep that ended (even after an error) releases the guard');
  await until(() => activeResumeCount() === 0, 'the second wave');
  for (const id of ['slow-orphan', 'second-orphan']) completedJobResults.delete(id);
});

test('the sweep falls back to the pre-S10 behavior when the S10 columns or RPCs are missing', async (t) => {
  t.mock.method(console, 'log', () => undefined);
  const warn = t.mock.method(console, 'warn', () => undefined);
  let scanError: Record<string, string> | null = { code: '42703', message: 'column workflow_job.lease_expires_at does not exist' };
  const f = await fixture(t, (url) => {
    if (!(isTable(url, 'workflow_job'))) return undefined;
    if (url.searchParams.has('or')) return scanError ? Response.json(scanError, { status: 400 }) : Response.json([{ id: 'orphan', lease_expires_at: null }]);
    if (url.searchParams.has('updated_at')) return Response.json([]);
    return undefined;
  });
  await recoverOrphanedJobs();
  assert.ok(f.state.calls.some((c) => isTable(c.url, 'workflow_job') && c.url.searchParams.get('updated_at')?.startsWith('lt.')), 'missing columns: the pre-S10 stale scan runs');
  assert.equal(rpcCalls(f, 'workflow_job_claim').length, 0);

  f.reset(); scanError = null; f.state.s10Schema = false;
  await recoverOrphanedJobs();
  assert.ok(warn.mock.calls.some((c) => String(c.arguments[0]).startsWith('S10 claim RPC unavailable')), 'missing RPC is logged');
  assert.ok(f.state.calls.some((c) => isTable(c.url, 'workflow_job') && c.url.searchParams.get('updated_at')?.startsWith('lt.')), 'missing RPC: the pre-S10 stale scan runs');

  f.reset(); scanError = { code: 'FIXTURE', message: 'scan timeout' };
  await recoverOrphanedJobs();
  assert.ok(warn.mock.calls.some((c) => c.arguments[0] === 'Could not scan for orphaned workflow jobs: scan timeout'), 'other scan errors only warn');
  assert.ok(!f.state.calls.some((c) => c.url.searchParams.get('updated_at')?.startsWith('lt.')), 'no fallback that would fail live S10 jobs');
  await turn();
});

// The fenced note write never falls back to an unfenced insert. A deterministic database
// error fails the job once under the fence with a localized message and an incident; an
// unknown outcome (timeout, network, 5xx, retryable SQLSTATE) or a refusal for the job
// user's own note defers to recovery without a terminal write.
type PersistReply = () => Response | Promise<Response>;
const rpcError = (code: string, status: number) => () => Response.json({ code, message: `Synthetic ${code}`, details: null, hint: null }, { status });
const DETERMINISTIC: Array<[string, PersistReply]> = [
  ['22P02 invalid text representation', rpcError('22P02', 400)],
  ['22023 invalid parameter (the RPC payload guard)', rpcError('22023', 400)],
  ['23502 not-null violation', rpcError('23502', 400)],
  ['42501 permission denied', rpcError('42501', 403)],
  ['42883 undefined function', rpcError('42883', 404)],
  ['PGRST202 function missing from the schema cache (unsupported)', rpcError('PGRST202', 404)],
];
const UNKNOWN: Array<[string, PersistReply]> = [
  ['network failure', () => { throw new TypeError('fetch failed'); }],
  ['timeout', () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); }],
  ['502 without a code', () => new Response('bad gateway', { status: 502 })],
  ['40001 serialization failure', rpcError('40001', 500)],
  ['57014 statement timeout', rpcError('57014', 500)],
  ['23 (a DOMException code, not a SQLSTATE)', rpcError('23', 500)],
  ['false for the job user\'s own note (fence mismatch)', () => Response.json(false)],
];

test('S12: a deterministic atomic note RPC error fails the job once under the fence, with a localized message and an incident', { timeout: 30000 }, async (t) => {
  t.mock.method(console, 'log', () => undefined);
  t.mock.method(console, 'warn', () => undefined);
  t.mock.method(console, 'error', () => undefined);
  let reply: PersistReply = () => Response.json(true);
  const f = await fixture(t, (url) => (isRpc(url, 'workflow_job_persist_note') ? reply() : undefined));
  for (const [label, next] of DETERMINISTIC) {
    for (const language of ['en', 'ko'] as const) {
      f.reset(); reply = next;
      await processSummarizeJob('note-rejected', parseSummarizeInput({ ...summarizeBody, language }));
      const persisted = rpcCalls(f, 'workflow_job_persist_note');
      assert.equal(persisted.length, 1, `${label}: one fenced write, no retry`);
      const failed = terminal(f, 'note-rejected');
      assert.deepEqual([failed?.status, failed?.error], ['failed', notePersistRejectedMessage(language)], `${label} (${language})`);
      const failure = rpcCalls(f, 'workflow_job_write').find((c) => (c.body.p_patch as Record<string, unknown>).status === 'failed')!;
      assert.deepEqual([failure.body.p_owner, failure.body.p_generation], [JOB_INSTANCE_ID, 1], `${label}: failed under the held fence`);
      assert.ok(!f.state.calls.some((c) => isTable(c.url, 'note') && c.method !== 'GET'), `${label}: no unfenced note fallback`);
      assert.ok(!f.state.calls.some((c) => isRpc(c.url, 'workflow_job_write_enrichment') || isRpc(c.url, 'workflow_job_postprocessing_done')), `${label}: no enrichment`);
      assert.ok(!completedJobResults.has('note-rejected'), `${label}: nothing cached`);
      await until(() => f.state.calls.some((c) => isTable(c.url, 'feedback_issues')), `${label}: the incident`);
    }
  }
});

test('S12: an unknown atomic note RPC outcome defers to recovery and never falls back to an unfenced note write', { timeout: 30000 }, async (t) => {
  t.mock.method(console, 'log', () => undefined);
  t.mock.method(console, 'warn', () => undefined);
  let reply: PersistReply = () => Response.json(true);
  // Recorded here because a thrown reply (network failure, timeout) never reaches the call log.
  let persisted: Array<Record<string, unknown>> = [];
  const f = await fixture(t, (url, _method, body) => {
    if (!isRpc(url, 'workflow_job_persist_note')) return undefined;
    persisted.push(body as Record<string, unknown>);
    return reply();
  });
  for (const [label, next] of UNKNOWN) {
    f.reset(); reply = next; persisted = [];
    await processSummarizeJob('note-fence-lost', input());
    assert.equal(persisted.length, 1, `${label}: one fenced write, no retry in this execution`);
    assert.deepEqual([persisted[0]!.p_owner, persisted[0]!.p_generation], [JOB_INSTANCE_ID, 1]);
    assert.equal(terminal(f, 'note-fence-lost'), undefined, `${label}: neither failed nor completed`);
    assert.ok(!f.state.calls.some((c) => isTable(c.url, 'note') && c.method !== 'GET'), `${label}: no unfenced note fallback`);
    assert.ok(!f.state.calls.some((c) => (isTable(c.url, 'user_memory') && c.method !== 'GET') || isRpc(c.url, 'workflow_job_write_enrichment')),
      `${label}: enrichment does not run after an unconfirmed insert; the earlier memory context read is allowed`);
    assert.ok(!f.state.calls.some((c) => isTable(c.url, 'feedback_issues')), `${label}: no incident for an unknown outcome`);
  }
});

test('S12 with DEC-0027: a fenced insert refused for another user\'s note fails the job once, under the fence, with an incident', { timeout: 10000 }, async (t) => {
  t.mock.method(console, 'log', () => undefined);
  t.mock.method(console, 'warn', () => undefined);
  const f = await fixture(t, (url) => (isRpc(url, 'workflow_job_persist_note') ? Response.json(false) : undefined));
  for (const owner of [OTHER, null]) {
    f.reset(); f.state.noteOwner = owner as string;
    await processSummarizeJob('foreign-fenced-insert', input());
    const failed = terminal(f, 'foreign-fenced-insert');
    assert.deepEqual([failed?.status, failed?.error], ['failed', 'This note belongs to another user.'], `owner ${String(owner)}`);
    const failure = rpcCalls(f, 'workflow_job_write').find((c) => (c.body.p_patch as Record<string, unknown>).status === 'failed')!;
    assert.deepEqual([failure.body.p_owner, failure.body.p_generation], [JOB_INSTANCE_ID, 1], 'the failure is written under the held fence');
    assert.ok(!f.state.calls.some((c) => isTable(c.url, 'note') && c.method !== 'GET'), 'the foreign note is never written');
    assert.ok(!f.state.calls.some((c) => isRpc(c.url, 'workflow_job_write_enrichment') || isRpc(c.url, 'workflow_job_postprocessing_done')), 'no enrichment');
    assert.ok(!completedJobResults.has('foreign-fenced-insert'), 'nothing cached');
    await until(() => f.state.calls.some((c) => isTable(c.url, 'feedback_issues')), 'the ownership incident');
  }
  // The same refusal for the job user's own note (another execution saved it) stays a lost lease.
  f.reset(); f.state.noteOwner = USER;
  await processSummarizeJob('own-fenced-insert', input());
  assert.equal(terminal(f, 'own-fenced-insert'), undefined, 'a refused insert of an own note neither fails nor completes');
});

// Review L3: after a successful fenced save the RPC has already proved the owner, so a failed
// owner read-back (error or timeout) defers to recovery instead of failing the job; a real
// mismatch still fails it (covered above).
test('S12: a failed owner read-back after a successful fenced save defers instead of failing the job', { timeout: 10000 }, async (t) => {
  t.mock.method(console, 'log', () => undefined);
  t.mock.method(console, 'warn', () => undefined);
  const f = await fixture(t, (url, method) => (isTable(url, 'note') && method === 'GET' && url.searchParams.get('select') === 'user_id'
    ? Response.json({ code: '57014', message: 'Synthetic statement timeout', details: null, hint: null }, { status: 500 })
    : undefined));
  await processSummarizeJob('readback-failed', input());
  assert.equal(rpcCalls(f, 'workflow_job_persist_note').length, 1, 'the fenced save ran');
  assert.equal(terminal(f, 'readback-failed'), undefined, 'neither failed nor completed; recovery completes it from the saved note');
  assert.ok(!f.state.calls.some((c) => isTable(c.url, 'workflow_transcript_checkpoint') && c.method === 'DELETE'), 'the checkpoint is kept');
  assert.ok(!f.state.calls.some((c) => isRpc(c.url, 'workflow_job_write_enrichment')), 'no enrichment');
  assert.ok(!f.state.calls.some((c) => isTable(c.url, 'feedback_issues')), 'no incident');
});
