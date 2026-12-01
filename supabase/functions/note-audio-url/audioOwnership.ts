// Pure signing decision for note-audio-url: no I/O and no imports, so the Deno edge function
// and the node test suite (workflow-server/src/note-audio-url-ownership.test.ts) share it.
//
// Who may an audio object be signed for? Only the note owner's own object. The signals, from
// strongest to weakest:
//   1. storage.objects.owner_id. Supabase sets it to the uploader's JWT sub at upload time and
//      clients cannot choose it, so when present it decides alone, in every bucket.
//   2. owner_id is null in meeting-recordings. Clients cannot create such objects (an
//      authenticated upload always gets owner_id), so they come from the service role or
//      predate owner tracking:
//      a. android/<uid>/<noteId>/<file>: written only by workflow-server with the service
//         key, and <uid> is the uploading user. The path uid decides; file rows are ignored.
//      b. anything else (legacy web uploads under a random prefix): the note owner must have
//         a public.file row for this exact object. Only the owner's row counts.
//   3. owner_id is null anywhere else: never signed (other buckets always carry owner_id).

export const AUDIO_BUCKET = 'meeting-recordings';
const ANDROID_PREFIX = 'android';

export type SigningStep =
  | { action: 'sign'; basis: 'object-owner' | 'android-path' | 'owner-file-row' }
  | {
    action: 'reject';
    reason: 'missing-note-owner' | 'object-owner-mismatch' | 'not-audio-bucket' | 'android-path-mismatch' | 'no-owner-file-row';
  }
  | { action: 'check-owner-file-row' };

export interface SigningInput {
  bucket: string;
  storagePath: string;
  noteOwnerId: string;
  /** storage.objects.owner_id; null or empty when the object has no recorded owner. */
  objectOwnerId: string | null;
}

/** The uid of an android/<uid>/<rest> path, or null when the path is not one (or is malformed). */
export function androidPathOwner(storagePath: string): string | null {
  const segments = storagePath.split('/');
  if (segments.length < 3 || segments[0] !== ANDROID_PREFIX) return null;
  const uid = segments[1];
  const fileName = segments[segments.length - 1];
  return uid && fileName ? uid : null;
}

export function decideAudioSigning(input: SigningInput): SigningStep {
  const noteOwnerId = input.noteOwnerId.trim();
  if (!noteOwnerId) return { action: 'reject', reason: 'missing-note-owner' };
  if (input.objectOwnerId) {
    return input.objectOwnerId === noteOwnerId
      ? { action: 'sign', basis: 'object-owner' }
      : { action: 'reject', reason: 'object-owner-mismatch' };
  }
  if (input.bucket !== AUDIO_BUCKET) return { action: 'reject', reason: 'not-audio-bucket' };
  if (input.storagePath.startsWith(`${ANDROID_PREFIX}/`)) {
    // The path is the authority for service-written recordings. A malformed android/ path is
    // rejected rather than handed to the weaker file-row rule.
    return androidPathOwner(input.storagePath) === noteOwnerId
      ? { action: 'sign', basis: 'android-path' }
      : { action: 'reject', reason: 'android-path-mismatch' };
  }
  return { action: 'check-owner-file-row' };
}

/**
 * Legacy owner-less objects. The caller looks up a file row with user_id = note owner for the
 * exact bucket and path; rows by anyone else are never read.
 *
 * Why a foreign row is not an authority: public.file is client-writable (its RLS checks only
 * user_id = self), so anyone who has seen an object path, such as a share recipient, can add a
 * row in their own name pointing at it. That row says nothing about who uploaded the object.
 * Letting it veto signing (the earlier "every row must be the owner's" rule) let one forged row
 * permanently break playback for the owner and every recipient; letting it grant signing would
 * hand the object to the forger. So such rows are simply not consulted.
 *
 * Known residual: a user who already knows a legacy path can add their own row, attach it to a
 * note they own, and get that object signed for themselves. Paths are random and are only
 * visible to people who could already play the recording through the share, and the set
 * shrinks to zero once owner_id is backfilled for the legacy objects.
 */
export function decideFromOwnerFileRow(ownerFileRowExists: boolean): SigningStep {
  return ownerFileRowExists
    ? { action: 'sign', basis: 'owner-file-row' }
    : { action: 'reject', reason: 'no-owner-file-row' };
}
