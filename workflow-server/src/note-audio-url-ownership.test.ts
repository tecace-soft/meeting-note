import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';

// note-audio-url is a Deno edge function. Its signing decision lives in a pure module with no
// imports (supabase/functions/note-audio-url/audioOwnership.ts) so this node suite can test it.
// It sits outside this package's rootDir, so it is loaded at run time (tsx) and typed here.
type SigningStep =
  | { action: 'sign'; basis: 'object-owner' | 'android-path' | 'owner-file-row' }
  | { action: 'reject'; reason: string }
  | { action: 'check-owner-file-row' };
interface AudioOwnership {
  AUDIO_BUCKET: string;
  androidPathOwner(storagePath: string): string | null;
  decideAudioSigning(input: { bucket: string; storagePath: string; noteOwnerId: string; objectOwnerId: string | null }): SigningStep;
  decideFromOwnerFileRow(ownerFileRowExists: boolean): SigningStep;
}
const moduleUrl = new URL('../../supabase/functions/note-audio-url/audioOwnership.ts', import.meta.url);
const indexUrl = new URL('../../supabase/functions/note-audio-url/index.ts', import.meta.url);
const load = async (): Promise<AudioOwnership> => (await import(moduleUrl.href)) as AudioOwnership;

const OWNER = 'owner-oid';
const OTHER = 'recipient-oid';
const BUCKET = 'meeting-recordings';
const android = (uid: string) => `android/${uid}/note-1/recording.m4a`;
const decide = async (bucket: string, storagePath: string, objectOwnerId: string | null, noteOwnerId = OWNER) =>
  (await load()).decideAudioSigning({ bucket, storagePath, noteOwnerId, objectOwnerId });

test('a recorded storage owner is authoritative in every bucket', async () => {
  assert.deepEqual(await decide(BUCKET, 'uuid/a.webm', OWNER), { action: 'sign', basis: 'object-owner' });
  assert.deepEqual(await decide(BUCKET, 'uuid/a.webm', OTHER), { action: 'reject', reason: 'object-owner-mismatch' });
  // A client-uploaded object under someone else's android/ prefix carries the uploader's
  // owner_id, so the path never overrides a recorded owner.
  assert.deepEqual(await decide(BUCKET, android(OWNER), OTHER), { action: 'reject', reason: 'object-owner-mismatch' });
  assert.deepEqual(await decide('meeting-note-images', 'x/y.png', OWNER), { action: 'sign', basis: 'object-owner' });
});

test('an owner-less android recording is signed from its path uid, never from file rows', async () => {
  // Service-role uploads leave owner_id null; the server writes android/<uid>/<noteId>/<file>.
  assert.deepEqual(await decide(BUCKET, android(OWNER), null), { action: 'sign', basis: 'android-path' });
  // A forged file row cannot matter here: no file-row lookup is requested at all.
  assert.deepEqual(await decide(BUCKET, android(OTHER), null), { action: 'reject', reason: 'android-path-mismatch' });
  assert.deepEqual(await decide(BUCKET, android(OWNER), ''), { action: 'sign', basis: 'android-path' }, 'empty owner_id is owner-less');
});

test('a malformed android path is rejected instead of falling back to file rows', async () => {
  for (const path of ['android/', 'android//note/a.m4a', `android/${OWNER}`, `android/${OWNER}/`]) {
    assert.deepEqual(await decide(BUCKET, path, null), { action: 'reject', reason: 'android-path-mismatch' }, path);
  }
  const { androidPathOwner } = await load();
  assert.equal(androidPathOwner(android(OWNER)), OWNER);
  assert.equal(androidPathOwner(`android/${OWNER}/note-1/sub/recording.m4a`), OWNER);
  assert.equal(androidPathOwner(`web/${OWNER}/a.m4a`), null);
  assert.equal(androidPathOwner(`Android/${OWNER}/n/a.m4a`), null, 'the prefix is exact');
});

test('other owner-less audio objects need an owner-owned file row; foreign rows never veto', async () => {
  const { decideFromOwnerFileRow } = await load();
  assert.deepEqual(await decide(BUCKET, 'legacy-uuid/a.webm', null), { action: 'check-owner-file-row' });
  // The lookup is filtered to the note owner, so a recipient's forged row is not an input.
  assert.deepEqual(decideFromOwnerFileRow(true), { action: 'sign', basis: 'owner-file-row' });
  assert.deepEqual(decideFromOwnerFileRow(false), { action: 'reject', reason: 'no-owner-file-row' });
});

test('owner-less objects outside meeting-recordings and blank note owners are rejected', async () => {
  assert.deepEqual(await decide('meeting-note-images', `android/${OWNER}/n/a.png`, null), { action: 'reject', reason: 'not-audio-bucket' });
  assert.deepEqual(await decide('recording-drafts', 'legacy/a.webm', null), { action: 'reject', reason: 'not-audio-bucket' });
  assert.deepEqual(await decide(BUCKET, android(OWNER), OWNER, ''), { action: 'reject', reason: 'missing-note-owner' });
  assert.deepEqual(await decide(BUCKET, 'legacy/a.webm', null, '  '), { action: 'reject', reason: 'missing-note-owner' });
  assert.equal((await load()).AUDIO_BUCKET, BUCKET);
});

test('the edge function uses the pure decision and a bounded owner-scoped file-row query', async () => {
  const source = await readFile(indexUrl, 'utf8');
  assert.match(source, /from '\.\/audioOwnership\.ts'/);
  assert.match(source, /decideAudioSigning\(/);
  assert.match(source, /decideFromOwnerFileRow\(/);
  assert.doesNotMatch(source, /LEGACY_FILE_ROW_SCAN_LIMIT/, 'the unbounded-veto row scan is gone');
  const lookup = source.slice(source.indexOf("from('file')", source.indexOf('async function ownerHasFileRow')));
  const query = lookup.slice(0, lookup.indexOf(';'));
  for (const part of [".select('id')", ".eq('user_id', ownerId)", ".eq('bucket', bucket)", ".eq('storage_path', storagePath)", '.limit(1)']) {
    assert.ok(query.includes(part), `owner file-row lookup includes ${part}`);
  }
});
