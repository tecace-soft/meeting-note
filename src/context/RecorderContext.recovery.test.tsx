import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RecorderProvider, useRecorder } from './RecorderContext';

// Real RecorderProvider and real (fake-indexeddb) IndexedDB; only auth and the Supabase client are faked.
interface CloudDraftRow {
  id: string;
  user_id: string;
  file_name: string;
  mime_type: string;
  started_at: string;
  chunk_count: number;
}

const h = vi.hoisted(() => ({
  auth: { user: { id: 'user-a' } as { id: string } | null },
  latestDraft: null as unknown,
  latestGate: null as Promise<void> | null,
  lookups: 0,
  deleteFails: false,
  deleteGate: null as Promise<void> | null,
  events: [] as string[],
}));
vi.mock('./AuthContext', () => ({ useAuth: () => h.auth }));
vi.mock('./LanguageContext', () => ({
  useLanguage: () => ({ appLanguage: 'en', t: (key: string) => key }),
}));
vi.mock('../config/supabaseConfig', () => {
  // Minimal chainable query builder. Plain `{ data, error }` results, no truthy function fields.
  const builder = (kind: 'select' | 'delete') => {
    const q: Record<string, unknown> = {};
    const settle = async () => {
      if (kind === 'delete') {
        if (h.deleteGate) await h.deleteGate;
        h.events.push('cloud-delete-finished');
        return { data: null, error: h.deleteFails ? new Error('delete failed') : null };
      }
      return { data: [], error: null };
    };
    for (const name of ['select', 'eq', 'gt', 'order', 'limit']) q[name] = () => q;
    q.maybeSingle = async () => {
      h.lookups += 1;
      if (h.latestGate) await h.latestGate;
      return { data: h.latestDraft, error: null };
    };
    q.then = (resolve: (value: unknown) => void, reject: (reason: unknown) => void) => settle().then(resolve, reject);
    return q;
  };
  return {
    RECORDING_DRAFT_BUCKET: 'recording-drafts',
    supabase: {
      from: () => ({
        select: () => builder('select'),
        delete: () => builder('delete'),
        upsert: async () => ({ data: null, error: null }),
      }),
      storage: { from: () => ({ remove: async () => ({ data: [], error: null }), upload: async () => ({ error: null }) }) },
    },
  };
});

const DB_NAME = 'meeting-note-recorder';

interface SeedSession {
  userId: string | null;
  chunkCount: number;
  chunkRows: number;
}

async function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('session', { keyPath: 'id' });
      request.result.createObjectStore('chunks', { keyPath: 'id' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function seed({ userId, chunkCount, chunkRows }: SeedSession): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(['session', 'chunks'], 'readwrite');
    tx.objectStore('session').put({
      id: 'active', draftId: null, userId, fileName: 'Recording_test.webm', mimeType: 'audio/webm',
      startedAt: 1000, lastChunkAt: 5000, chunkCount, totalBytes: chunkCount * 3,
    });
    for (let index = 0; index < chunkRows; index += 1) {
      tx.objectStore('chunks').put({ id: `active:${index}`, sessionId: 'active', index, blob: new Blob(['abc']) });
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

async function counts(): Promise<{ sessions: number; chunks: number }> {
  const db = await openDb();
  const result = await new Promise<{ sessions: number; chunks: number }>((resolve, reject) => {
    const tx = db.transaction(['session', 'chunks'], 'readonly');
    const sessions = tx.objectStore('session').count();
    const chunks = tx.objectStore('chunks').count();
    tx.oncomplete = () => resolve({ sessions: sessions.result, chunks: chunks.result });
    tx.onerror = () => reject(tx.error);
  });
  db.close();
  return result;
}

function cloudDraft(): CloudDraftRow {
  return {
    id: 'draft-1', user_id: 'user-a', file_name: 'Cloud.webm', mime_type: 'audio/webm',
    started_at: new Date(1000).toISOString(), chunk_count: 2,
  };
}

function deferred(): { promise: Promise<void>; release: () => void } {
  let release = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function Probe() {
  const r = useRecorder();
  return (
    <div>
      <span data-testid="offered">{r.recoverableSession ? 'yes' : 'no'}</span>
      <span data-testid="error">{r.recorderError ?? ''}</span>
      <span data-testid="recovered">{r.recordedBlob ? 'yes' : 'no'}</span>
      <span data-testid="recording">{r.isRecording ? 'yes' : 'no'}</span>
      <button onClick={() => void r.recoverRecording()}>recover</button>
      <button onClick={() => void r.discardRecording()}>discard</button>
      <button onClick={() => void r.startRecording()}>record</button>
    </div>
  );
}

function mount() {
  return render(<RecorderProvider><Probe /></RecorderProvider>);
}

async function click(name: string): Promise<void> {
  await act(async () => {
    screen.getByText(name).click();
  });
}

// Waits until the mount effect has asked for the cloud draft (the last step it takes), then lets
// its remaining microtasks run.
async function settleMountEffect(): Promise<void> {
  await waitFor(() => expect(h.lookups).toBeGreaterThan(0));
  await act(async () => {});
}

const GUARD = 'Recover or discard the interrupted recording';

function stubRecordingApis(): void {
  class FakeMediaRecorder {
    static isTypeSupported = () => true;
    state = 'inactive';
    mimeType = 'audio/webm';
    ondataavailable: unknown = null;
    onstop: unknown = null;
    onerror: unknown = null;
    start() {
      this.state = 'recording';
      h.events.push('recorder-start');
    }
    stop() {
      this.state = 'inactive';
    }
    requestData() {}
  }
  vi.stubGlobal('MediaRecorder', FakeMediaRecorder);
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia: async () => ({ getTracks: () => [] }) },
  });
}

describe('RecorderProvider interrupted-recording recovery', () => {
  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    h.auth.user = { id: 'user-a' };
    h.latestDraft = null;
    h.latestGate = null;
    h.lookups = 0;
    h.deleteFails = false;
    h.deleteGate = null;
    h.events = [];
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    Reflect.deleteProperty(navigator, 'mediaDevices');
  });

  it('offers a session whose chunks exist', async () => {
    await seed({ userId: 'user-a', chunkCount: 2, chunkRows: 2 });
    mount();
    await waitFor(() => expect(screen.getByTestId('offered')).toHaveTextContent('yes'));
  });

  it('does not offer a session with chunkCount > 0 but no chunk rows, and cleans it', async () => {
    await seed({ userId: 'user-a', chunkCount: 3, chunkRows: 0 });
    mount();
    await waitFor(async () => expect(await counts()).toEqual({ sessions: 0, chunks: 0 }));
    expect(screen.getByTestId('offered')).toHaveTextContent('no');
  });

  it('does not offer a different user\'s session and does not delete it on mount', async () => {
    await seed({ userId: 'someone-else', chunkCount: 2, chunkRows: 2 });
    mount();
    await settleMountEffect();
    expect(screen.getByTestId('offered')).toHaveTextContent('no');
    expect(await counts()).toEqual({ sessions: 1, chunks: 2 });
  });

  it('Discard of a cloud draft does not wipe a different user\'s local session', async () => {
    await seed({ userId: 'someone-else', chunkCount: 2, chunkRows: 2 });
    h.latestDraft = cloudDraft();
    mount();
    await waitFor(() => expect(screen.getByTestId('offered')).toHaveTextContent('yes'));
    await click('discard');
    await waitFor(() => expect(screen.getByTestId('offered')).toHaveTextContent('no'));
    expect(await counts()).toEqual({ sessions: 1, chunks: 2 });
  });

  it('Recover with only a different user\'s local session shows the recover-failed error', async () => {
    await seed({ userId: 'someone-else', chunkCount: 2, chunkRows: 2 });
    mount();
    await settleMountEffect();
    await click('recover');
    await waitFor(() => expect(screen.getByTestId('error')).toHaveTextContent('recoverRecordingFailed'));
    expect(screen.getByTestId('recovered')).toHaveTextContent('no');
  });

  it('Recover with no loadable chunks shows an error, Discard still clears, and Record is unblocked', async () => {
    await seed({ userId: 'user-a', chunkCount: 2, chunkRows: 2 });
    mount();
    await waitFor(() => expect(screen.getByTestId('offered')).toHaveTextContent('yes'));

    // Lose the chunk rows after the card was shown (the stuck state from the bug report).
    const db = await openDb();
    await new Promise<void>((resolve) => {
      const tx = db.transaction('chunks', 'readwrite');
      tx.objectStore('chunks').clear();
      tx.oncomplete = () => resolve();
    });
    db.close();

    await click('recover');
    await waitFor(() => expect(screen.getByTestId('error')).toHaveTextContent('recoverRecordingFailed'));
    expect(screen.getByTestId('offered')).toHaveTextContent('yes');

    await click('record');
    expect(screen.getByTestId('error')).toHaveTextContent(GUARD);

    await click('discard');
    await waitFor(() => expect(screen.getByTestId('offered')).toHaveTextContent('no'));
    expect(await counts()).toEqual({ sessions: 0, chunks: 0 });

    await click('record');
    // No microphone in jsdom, so start fails later; what matters is the recovery guard no longer fires.
    await waitFor(() => expect(screen.getByTestId('error')).toHaveTextContent('Could not access microphone'));
  });

  it('Discard removes the session and chunks, and a remount finds nothing', async () => {
    await seed({ userId: 'user-a', chunkCount: 2, chunkRows: 2 });
    const first = mount();
    await waitFor(() => expect(screen.getByTestId('offered')).toHaveTextContent('yes'));
    await click('discard');
    await waitFor(() => expect(screen.getByTestId('offered')).toHaveTextContent('no'));
    expect(await counts()).toEqual({ sessions: 0, chunks: 0 });
    first.unmount();

    h.lookups = 0;
    mount();
    await settleMountEffect();
    expect(screen.getByTestId('offered')).toHaveTextContent('no');
  });

  it('a failed local clear still unblocks recording and shows an error', async () => {
    await seed({ userId: 'user-a', chunkCount: 2, chunkRows: 2 });
    mount();
    await waitFor(() => expect(screen.getByTestId('offered')).toHaveTextContent('yes'));

    const original = IDBDatabase.prototype.transaction;
    vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (
      this: IDBDatabase,
      ...args: Parameters<typeof original>
    ) {
      if (Array.isArray(args[0]) && args[1] === 'readwrite') throw new Error('clear failed');
      return original.apply(this, args);
    });
    await click('discard');
    await waitFor(() => expect(screen.getByTestId('error')).toHaveTextContent('discardRecordingFailed'));
    expect(screen.getByTestId('offered')).toHaveTextContent('no');
    vi.restoreAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await click('record');
    await waitFor(() => expect(screen.getByTestId('error')).not.toHaveTextContent(GUARD));
  });

  it('a failed cloud delete shows the cloud-copy message and does not block recording', async () => {
    h.latestDraft = cloudDraft();
    h.deleteFails = true;
    mount();
    await waitFor(() => expect(screen.getByTestId('offered')).toHaveTextContent('yes'));
    await click('discard');
    await waitFor(() => expect(screen.getByTestId('error')).toHaveTextContent('discardCloudCopyFailed'));
    expect(screen.getByTestId('offered')).toHaveTextContent('no');
    await click('record');
    await waitFor(() => expect(screen.getByTestId('error')).not.toHaveTextContent(GUARD));
  });

  it('a never-settling cloud delete does not block startRecording, and the new session survives', async () => {
    stubRecordingApis();
    h.latestDraft = cloudDraft();
    const gate = deferred();
    h.deleteGate = gate.promise; // held open for the whole test: the cloud delete never settles
    mount();
    await waitFor(() => expect(screen.getByTestId('offered')).toHaveTextContent('yes'));

    await click('discard');
    await click('record');
    await waitFor(() => expect(screen.getByTestId('recording')).toHaveTextContent('yes'));
    expect(h.events).not.toContain('cloud-delete-finished');
    expect(screen.getByTestId('error')).toBeEmptyDOMElement();
    expect((await counts()).sessions).toBe(1);
    gate.release();
  });

  it('a double click on Record starts once and shows no lock error', async () => {
    stubRecordingApis();
    mount();
    await settleMountEffect();
    await act(async () => {
      screen.getByText('record').click();
      screen.getByText('record').click();
    });
    await waitFor(() => expect(screen.getByTestId('recording')).toHaveTextContent('yes'));
    expect(h.events.filter((event) => event === 'recorder-start')).toHaveLength(1);
    expect(screen.getByTestId('error')).toBeEmptyDOMElement();
  });

  it('does not clear the local backup when its owner cannot be read', async () => {
    await seed({ userId: 'user-a', chunkCount: 2, chunkRows: 2 });
    mount();
    await waitFor(() => expect(screen.getByTestId('offered')).toHaveTextContent('yes'));

    vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(() => {
      throw new Error('read failed');
    });
    await click('discard');
    await waitFor(() => expect(screen.getByTestId('error')).toHaveTextContent('discardRecordingFailed'));
    vi.restoreAllMocks();
    expect(await counts()).toEqual({ sessions: 1, chunks: 2 });
  });

  it('the mount cloud lookup is skipped when a recording started while it was pending', async () => {
    stubRecordingApis();
    h.latestDraft = cloudDraft();
    const gate = deferred();
    h.latestGate = gate.promise;
    mount();
    await waitFor(() => expect(h.lookups).toBeGreaterThan(0));

    await click('record');
    await waitFor(() => expect(screen.getByTestId('recording')).toHaveTextContent('yes'));
    await act(async () => {
      gate.release();
    });
    await act(async () => {});
    expect(screen.getByTestId('offered')).toHaveTextContent('no');
  });

  it('Recover loads the audio when chunks exist', async () => {
    await seed({ userId: 'user-a', chunkCount: 2, chunkRows: 2 });
    // jsdom has no object-URL support; provide placeholders so they can be spied on and restored.
    const created = URL.createObjectURL;
    const revoked = URL.revokeObjectURL;
    URL.createObjectURL = () => '';
    URL.revokeObjectURL = () => undefined;
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:test');
    try {
      mount();
      await waitFor(() => expect(screen.getByTestId('offered')).toHaveTextContent('yes'));
      await click('recover');
      await waitFor(() => expect(screen.getByTestId('recovered')).toHaveTextContent('yes'));
      expect(screen.getByTestId('error')).toBeEmptyDOMElement();
    } finally {
      cleanup(); // unmount while the URL placeholders still exist
      vi.restoreAllMocks();
      URL.createObjectURL = created;
      URL.revokeObjectURL = revoked;
    }
  });
});
