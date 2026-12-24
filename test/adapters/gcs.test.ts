/**
 * GcsStorageAdapter. Error translation runs against a stub; everything that
 * depends on what GCS actually does runs against a real bucket, and only when
 * one is supplied:
 *
 *   GCS_TEST_BUCKET=my-bucket GCS_ACCESS_TOKEN=$(gcloud auth print-access-token) \
 *     npx vitest run test/adapters/gcs.test.ts
 *
 * Without GCS_ACCESS_TOKEN, application default credentials are used.
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { PassThrough } from 'node:stream';
import { GcsStorageAdapter } from '../../src/adapters/gcs.js';
import type { GcsBucket } from '../../src/adapters/gcs.js';
import { ProllyTreeStore } from '../../src/partitioner.js';
import {
  BlobNotFoundError,
  ConcurrentModificationError,
  RetryableStorageError,
} from '../../src/errors.js';
import type { JSONValue } from '../../src/types.js';

const K = (s: string) => ProllyTreeStore.asKey(s);
const patchOps = (ops: unknown[]) => JSON.stringify(ops) as never;
const httpError = (code: number) => Object.assign(new Error(String(code)), { code });
const bytes = (...b: number[]) => new Uint8Array(b);

describe('error translation', () => {
  const failingWith = (code: number, stored?: Uint8Array) => new GcsStorageAdapter({
    bucket: {
      file: () => ({
        save: async () => { throw httpError(code); },
        delete: async () => { throw httpError(code); },
        createReadStream: () => {
          const s = new PassThrough();
          queueMicrotask(() => {
            if (!stored) { s.destroy(httpError(404)); return; }
            s.emit('response', { headers: { 'x-goog-generation': '7' } });
            s.end(Buffer.from(stored));
          });
          return s;
        },
      }),
      getFiles: async () => { throw httpError(code); },
    } as GcsBucket,
    retries: 1,
    retryDelayMs: 1,
  });

  test('transient failures are retryable, others are not', async () => {
    await expect(failingWith(503).persistBlob(K('k'), bytes(1))).rejects.toBeInstanceOf(RetryableStorageError);
    await expect(failingWith(429).listBlobs('k')).rejects.toBeInstanceOf(RetryableStorageError);
    await expect(failingWith(403).deleteBlob(K('k'))).rejects.toThrow('403');
  });

  test('a read that hits a dropped connection is retried', async () => {
    let attempts = 0;
    const adapter = new GcsStorageAdapter({
      retryDelayMs: 1,
      bucket: {
        file: () => ({
          createReadStream: () => {
            const s = new PassThrough();
            queueMicrotask(() => {
              if (++attempts === 1) {
                s.write('partial');
                s.destroy(Object.assign(new Error('reset'), { code: 'ECONNRESET' }));
                return;
              }
              s.emit('response', { headers: { 'x-goog-generation': '7' } });
              s.end(Buffer.from([1, 2]));
            });
            return s;
          },
        }),
      } as unknown as GcsBucket,
    });
    expect(await adapter.readBlobVersioned(K('k'))).toEqual({ value: bytes(1, 2), version: '7' });
    expect(attempts).toBe(2);
  });

  test('deleting a missing blob is a no-op', async () => {
    await expect(failingWith(404).deleteBlob(K('k'))).resolves.toBeUndefined();
  });

  test('a failed precondition is a conflict only if the blob differs from what was sent', async () => {
    await expect(failingWith(412, bytes(9)).persistBlobIf(K('k'), bytes(1), '5'))
      .rejects.toBeInstanceOf(ConcurrentModificationError);
    // Our own earlier attempt landed and only its response was lost.
    await expect(failingWith(412, bytes(1)).persistBlobIf(K('k'), bytes(1), '5'))
      .resolves.toBeUndefined();
  });
});

const BUCKET = process.env.GCS_TEST_BUCKET;

describe.skipIf(!BUCKET)('against a real bucket', () => {
  const prefix = `test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}/`;
  let adapter: GcsStorageAdapter;
  let bucket: any;
  const makeStore = (options = {}) =>
    new ProllyTreeStore({ adapter, initialState: { chunkSize: 2048 }, ...options });

  const doc: Record<string, JSONValue> = {};
  for (let i = 0; i < 1500; i++) doc[`k${i}`] = { v: i, s: `héllo ${i}` };

  beforeAll(async () => {
    const { Storage } = await import('@google-cloud/storage');
    const token = process.env.GCS_ACCESS_TOKEN;
    let auth = {};
    if (token) {
      const { OAuth2Client } = await import('google-auth-library');
      const authClient = new OAuth2Client();
      authClient.setCredentials({ access_token: token });
      auth = { authClient, projectId: 'unused' };
    }
    bucket = new Storage(auth as never).bucket(BUCKET!);
    adapter = new GcsStorageAdapter({ bucket, prefix });
  });

  afterAll(async () => { await bucket?.deleteFiles({ prefix, force: true }); }, 60_000);

  test('blob contract', async () => {
    await expect(adapter.readBlob(K('missing'))).rejects.toBeInstanceOf(BlobNotFoundError);
    await adapter.persistBlob(K('b/1'), bytes(0, 255, 128, 10));
    expect(await adapter.readBlob(K('b/1'))).toEqual(bytes(0, 255, 128, 10));

    await expect(adapter.persistBlobIf(K('b/1'), bytes(1), null)).rejects.toBeInstanceOf(ConcurrentModificationError);
    const { version } = await adapter.readBlobVersioned(K('b/1'));
    await adapter.persistBlobIf(K('b/1'), bytes(2), version);
    await expect(adapter.persistBlobIf(K('b/1'), bytes(3), version)).rejects.toBeInstanceOf(ConcurrentModificationError);

    // A listing reflects a write or delete as soon as it returns.
    expect(await adapter.listBlobs('b/')).toEqual(['b/1']);
    await adapter.deleteBlob(K('b/1'));
    expect(await adapter.listBlobs('b/')).toEqual([]);
    await adapter.deleteBlob(K('b/1'));
  }, 60_000);

  test('put, patch, diff, gc and delete', async () => {
    const store = makeStore();
    await store.put(K('a'), doc);
    await store.put(K('b'), doc);
    await store.patch(K('a'), patchOps([{ op: 'replace', path: '/k700/v', value: -5 }]));
    expect(JSON.parse(await store.diff(K('b'), K('a')))).toEqual([{ op: 'replace', path: '/k700/v', value: -5 }]);
    expect(await store.get(K('a'))).toEqual({ ...doc, k700: { v: -5, s: 'héllo 700' } });
    expect(await store.gc(K('a'))).toBe(0);
    await store.delete(K('a'));
    expect(await adapter.listBlobs('chunks/a/')).toEqual([]);
    expect(await store.get(K('b'))).toEqual(doc);
  }, 60_000);

  test('racing patches: exactly one commits', async () => {
    const store = makeStore({ retainStaleChunks: true });
    await store.put(K('r'), doc);
    const results = await Promise.allSettled([1, 2, 3, 4].map(n =>
      makeStore({ retainStaleChunks: true })
        .patch(K('r'), patchOps([{ op: 'replace', path: `/k${n * 300}/v`, value: 'x' }]))));
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of results) {
      if (r.status === 'rejected') expect(r.reason).toBeInstanceOf(ConcurrentModificationError);
    }
    const after = await store.get(K('r')) as Record<string, { v: unknown }>;
    expect(Object.values(after).filter(e => e.v === 'x')).toHaveLength(1);
  }, 60_000);
});
