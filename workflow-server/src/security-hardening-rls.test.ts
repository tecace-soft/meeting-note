import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

// Executes the real hardening migration on an isolated PostgreSQL engine (synthetic fixture).
test('security audit hardening migration (2026-11-07)', { timeout: 30000 }, async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  const sql = (path: string) => readFile(new URL('../../' + path, import.meta.url), 'utf8');
  await db.exec(await sql('supabase/tests/security_hardening_fixture_schema.sql'));
  await db.exec(await sql('supabase/migrations/20261107120000_security_audit_hardening.sql'));
  // Idempotent: a second apply must not fail.
  await db.exec(await sql('supabase/migrations/20261107120000_security_audit_hardening.sql'));
  const asUser = async <T>(sub: string, run: () => Promise<T>): Promise<T> => {
    await db.query("select set_config('request.jwt.claims', $1, false)", [JSON.stringify({ sub })]);
    await db.exec('set role authenticated');
    try { return await run(); } finally { await db.exec('reset role'); }
  };
  const visibleObjects = (sub: string) => asUser(sub, async () =>
    (await db.query<{ name: string }>("select name from storage.objects where bucket_id = 'meeting-note-images' order by name")).rows.map((r) => r.name));

  await t.test('service-only RPCs are not executable by anon or authenticated', async () => {
    for (const fn of ['add_note_to_project_for_user', 'remove_note_from_project_for_user']) {
      const sig = `public.${fn}(text, text, text)`;
      for (const role of ['anon', 'authenticated']) {
        const { rows } = await db.query<{ ok: boolean }>('select has_function_privilege($1, $2, \'execute\') as ok', [role, sig]);
        assert.equal(rows[0].ok, false, `${role} on ${fn}`);
      }
      const { rows } = await db.query<{ ok: boolean }>('select has_function_privilege(\'service_role\', $1, \'execute\') as ok', [sig]);
      assert.equal(rows[0].ok, true, `service_role on ${fn}`);
    }
  });

  await t.test('owner and share recipient still read the images; a forged note_image row grants nothing', async () => {
    const all = ['victim/victim-note/img1-thumb.jpg', 'victim/victim-note/img1.png'];
    assert.deepEqual(await visibleObjects('victim'), all);
    assert.deepEqual(await visibleObjects('reader'), all);
    assert.deepEqual(await visibleObjects('attacker'), []);
  });

  await t.test('note_image rows can only reference the author\'s own folder', async () => {
    await asUser('attacker', async () => {
      await db.query("insert into public.note_image (id, note_id, user_id, storage_path) values ('own', 'attacker-note', 'attacker', 'attacker/attacker-note/ok.png')");
      await assert.rejects(db.query("insert into public.note_image (id, note_id, user_id, storage_path) values ('bad1', 'attacker-note', 'attacker', 'victim/victim-note/img1.png')"), /row-level security/);
      await assert.rejects(db.query("insert into public.note_image (id, note_id, user_id, storage_path, thumbnail_storage_path) values ('bad2', 'attacker-note', 'attacker', 'attacker/attacker-note/a.png', 'victim/victim-note/img1-thumb.jpg')"), /row-level security/);
      await assert.rejects(db.query("update public.note_image set thumbnail_storage_path = 'victim/victim-note/img1-thumb.jpg' where id = 'own'"), /row-level security/);
      await db.query("update public.note_image set thumbnail_storage_path = 'attacker/attacker-note/ok-thumb.jpg' where id = 'own'");
    });
  });

  await t.test('a chat author cannot move a message into a project they cannot access', async () => {
    await asUser('attacker', async () => {
      await assert.rejects(db.query("update public.chat set project_id = 'victim-project' where id = 'attacker-msg'"), /row-level security/);
      const edited = await db.query("update public.chat set message = 'edited' where id = 'attacker-msg' returning id");
      assert.equal(edited.rows.length, 1);
    });
  });
});

test('security audit hardening migration is all-or-nothing', { timeout: 30000 }, async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  const sql = (path: string) => readFile(new URL('../../' + path, import.meta.url), 'utf8');
  const migration = await sql('supabase/migrations/20261107120000_security_audit_hardening.sql');
  assert.match(migration, /^begin;$/m, 'opens one explicit transaction');
  assert.match(migration.trimEnd(), /\ncommit;$/, 'and commits it as the last statement');
  await db.exec(await sql('supabase/tests/security_hardening_fixture_schema.sql'));
  // Make the second statement group fail: the first revoke must roll back with it. (One PGlite
  // exec is one implicit transaction anyway; the explicit begin/commit asserted above is what
  // keeps this true for runners that send the statements one at a time.)
  await db.exec('drop function public.remove_note_from_project_for_user(text, text, text)');
  await assert.rejects(db.exec(migration), /remove_note_from_project_for_user/);
  await db.exec('rollback');
  const { rows } = await db.query<{ ok: boolean }>("select has_function_privilege('anon', 'public.add_note_to_project_for_user(text, text, text)', 'execute') as ok");
  assert.equal(rows[0].ok, true, 'the earlier revoke was rolled back');
  const policies = await db.query<{ n: number }>("select count(*)::int as n from pg_policies where policyname in ('chat_author_update', 'note_image_owner_insert')");
  assert.equal(policies.rows[0].n, 0, 'no later policy was created');
});

// The PRE/POST checks Andrew runs in the SQL Editor live in the checks doc. Run them exactly as
// written, so a syntax or column error is caught here rather than in production.
test('the documented PRE and POST checks run and report the expected values', { timeout: 30000 }, async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  const read = (path: string) => readFile(new URL('../../' + path, import.meta.url), 'utf8');
  const doc = await read('docs/refactor/SECURITY_2026_11_CHECKS.md');
  const block = (heading: string) => {
    const section = doc.slice(doc.indexOf(heading));
    const start = section.indexOf('```sql\n') + '```sql\n'.length;
    return section.slice(start, section.indexOf('\n```', start));
  };
  const pre = block('## 1.');
  const post = block('## 2.');
  assert.match(pre, /recipient_regenerations_30d;$/);
  assert.match(post, /chat_update_project_check;/);

  await db.exec(await read('supabase/tests/security_hardening_fixture_schema.sql'));
  // Columns the checks read, with the names and types of the repo migrations.
  await db.exec(`
    create table public.file (id text primary key, user_id text not null, bucket text not null default 'meeting-recordings', storage_path text not null);
    create table public.workflow_job (id text primary key, user_id text not null, note_id text);
    create table public.note_insight (note_id text primary key, user_id text not null);
    create table public.workflow_usage (id serial primary key, note_id text, user_id text not null, stage text not null, created_at timestamptz not null default now());
    insert into storage.objects (bucket_id, name, owner_id) values
      ('meeting-recordings', 'android/victim/victim-note/a.m4a', null),
      ('meeting-recordings', 'legacy-uuid/b.webm', null),
      ('meeting-recordings', 'uuid/c.webm', 'victim');
    insert into public.file (id, user_id, storage_path) values ('f1', 'victim', 'legacy-uuid/b.webm'), ('f2', 'reader', 'legacy-uuid/b.webm');
    insert into public.workflow_job (id, user_id, note_id) values ('j1', 'victim', 'victim-note'), ('j2', 'attacker', 'victim-note');
    insert into public.note_insight (note_id, user_id) values ('victim-note', 'victim');
    insert into public.workflow_usage (note_id, user_id, stage) values ('victim-note', 'reader', 'summary-regeneration'), ('victim-note', 'victim', 'summary-regeneration');
  `);
  const before = (await db.query<Record<string, unknown>>(pre)).rows;
  assert.equal(before.length, 1, 'PRE returns one row');
  const counts = Object.fromEntries(Object.entries(before[0]).map(([k, v]) => [k, typeof v === 'boolean' ? v : Number(v)]));
  assert.deepEqual(counts, {
    anon_exec_add_rpc: true, auth_exec_add_rpc: true, anon_exec_remove_rpc: true, auth_exec_remove_rpc: true,
    null_owner_audio_objects: 2, null_owner_android_objects: 1, null_owner_audio_without_file_row: 1, null_owner_audio_multi_owner_rows: 1,
    note_image_rows_failing_new_rule: 1, chat_rows_author_cannot_edit_after: 0, jobs_on_foreign_note: 1, insight_owner_mismatch: 0,
    recipient_regenerations_30d: 1,
  });

  await db.exec(await read('supabase/migrations/20261107120000_security_audit_hardening.sql'));
  const after = (await db.query<Record<string, unknown>>(post)).rows;
  assert.equal(after.length, 1, 'POST returns one row');
  assert.deepEqual(Object.fromEntries(Object.entries(after[0]).map(([k, v]) => [k, typeof v === 'boolean' ? v : Number(v)])), {
    client_can_exec_rpcs: false, service_can_exec_rpcs: true, open_definer_fns_with_p_user_id: 0,
    image_select_folder_check: 1, note_image_folder_checks: 2, chat_update_project_check: 1,
  });
});
