import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RecorderProvider, useRecorder } from './RecorderContext';

// Real RecorderProvider and real (fake-indexeddb) IndexedDB; only auth and the Supabase client are faked.
const h = vi.hoisted(() => ({ auth: { user: { id: 'user-a' } as { id: string } | null } }));
vi.mock('./AuthContext', () => ({ useAuth: () => h.auth }));
vi.mock('./LanguageContext', () => ({
  useLanguage: () => ({
    appLanguage: 'en',
    t: (key: string) => key,
  }),
}));
vi.mock('../config/supabaseConfig', () => {
  const empty = { data: null, error: null };
  const chain: Record<string, unknown> = new Proxy({}, {
    get: (_target, prop) => (prop === 'then' ? undefined : () => chain),
  });
  const query = new Proxy({}, {
    get: (_target, prop) => {
      if (prop === 'maybeSingle') return () => Promise.resolve(empty);
      if (prop === 'then') return (resolve: (value: unknown) => void) => resolve(empty);
      return () => query;
    },
  });
  return {
    RECORDING_DRAFT_BUCKET: 'recording-drafts',
    supabase: { from: () => query, storage: { from: () => chain } },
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

function Probe() {
  const r = useRecorder();
  return (
    <div>
      <span data-testid="offered">{r.recoverableSession ? 'yes' : 'no'}</span>
      <span data-testid="error">{r.recorderError ?? ''}</span>
      <span data-testid="recovered">{r.recordedBlob ? 'yes' : 'no'}</span>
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

describe('RecorderProvider interrupted-recording recovery', () => {
  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    h.auth.user = { id: 'user-a' };
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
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

  it('ignores a session saved by a different user without deleting it', async () => {
    await seed({ userId: 'someone-else', chunkCount: 2, chunkRows: 2 });
    mount();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    expect(screen.getByTestId('offered')).toHaveTextContent('no');
    expect(await counts()).toEqual({ sessions: 1, chunks: 2 });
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
    expect(screen.getByTestId('error')).toHaveTextContent('Recover or discard the interrupted recording');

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

    mount();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    expect(screen.getByTestId('offered')).toHaveTextContent('no');
  });

  it('Recover loads the audio when chunks exist', async () => {
    await seed({ userId: 'user-a', chunkCount: 2, chunkRows: 2 });
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:test', revokeObjectURL: () => undefined }));
    mount();
    await waitFor(() => expect(screen.getByTestId('offered')).toHaveTextContent('yes'));
    await click('recover');
    await waitFor(() => expect(screen.getByTestId('recovered')).toHaveTextContent('yes'));
    expect(screen.getByTestId('error')).toHaveTextContent('');
  });
});
