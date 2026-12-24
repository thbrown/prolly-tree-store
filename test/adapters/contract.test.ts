/** Behaviour every bundled adapter must share, whatever it is backed by. */
import 'fake-indexeddb/auto';
import { describe, test, expect } from 'vitest';
import { IndexedDbStorageAdapter } from '../../src/adapters/indexeddb.js';
import { MemoryStorageAdapter } from '../../src/adapters/memory.js';
import { ProllyTreeStore } from '../../src/partitioner.js';
import { BlobNotFoundError, ConcurrentModificationError } from '../../src/errors.js';
import { toBlob, toKey, toPatch } from '../../src/types.js';
import type { JSONValue } from '../../src/types.js';

const K = toKey;
const bytes = (...b: number[]) => new Uint8Array(b);
let databases = 0;
const freshName = () => `test-${databases++}`;

describe.each([
  ['memory', () => new MemoryStorageAdapter()],
  ['indexeddb', () => new IndexedDbStorageAdapter({ database: freshName() })],
])('%s', (_name, make) => {
  test('returns text and bytes as they were stored', async () => {
    const a = make();
    await a.persistBlob(K('text'), toBlob('{"a":"é😀"}'));
    await a.persistBlob(K('bytes'), bytes(0, 255, 7));
    expect(await a.readBlob(K('text'))).toBe('{"a":"é😀"}');
    expect(await a.readBlob(K('bytes'))).toEqual(bytes(0, 255, 7));
    await a.persistBlob(K('bytes'), bytes(1));
    expect(await a.readBlob(K('bytes'))).toEqual(bytes(1));
  });

  test('reports missing blobs', async () => {
    const a = make();
    await expect(a.readBlob(K('x'))).rejects.toBeInstanceOf(BlobNotFoundError);
    await expect(a.readBlobVersioned(K('x'))).rejects.toBeInstanceOf(BlobNotFoundError);
    await a.deleteBlob(K('x'));
    await a.persistBlob(K('y'), bytes(1));
    expect([...(await a.readBlobs([K('x'), K('y')])).keys()]).toEqual(['y']);
  });

  test('lists exactly the keys under a prefix', async () => {
    const a = make();
    for (const k of ['a', 'a/', 'a/b', 'a/\uffff\uffff', 'a0', 'b/a/']) await a.persistBlob(K(k), bytes(1));
    expect((await a.listBlobs('a/')).sort()).toEqual(['a/', 'a/b', 'a/\uffff\uffff']);
    expect((await a.listBlobVersions('a/')).map(b => b.key).sort()).toEqual(['a/', 'a/b', 'a/\uffff\uffff']);
    expect(await a.listBlobs('')).toHaveLength(6);
    expect(await a.listBlobVersions('')).toHaveLength(6);
  });

  test('versions agree between reads and listings, and change on every write', async () => {
    const a = make();
    const seen = new Set<string>();
    const before = Date.now();
    for (let i = 0; i < 3; i++) {
      await a.persistBlob(K('k'), bytes(1));
      const { version } = await a.readBlobVersioned(K('k'));
      const [listed] = await a.listBlobVersions('k');
      expect(listed.version).toBe(version);
      expect(listed.updatedAt).toBeGreaterThanOrEqual(before);
      seen.add(version);
      await a.deleteBlob(K('k'));
    }
    expect(seen.size).toBe(3);
  });

  test('conditional writes apply only to the expected version', async () => {
    const a = make();
    await a.persistBlobIf(K('k'), bytes(1), null);
    await expect(a.persistBlobIf(K('k'), bytes(2), null)).rejects.toBeInstanceOf(ConcurrentModificationError);
    const { version } = await a.readBlobVersioned(K('k'));
    await a.persistBlobIf(K('k'), bytes(3), version);
    await expect(a.persistBlobIf(K('k'), bytes(4), version)).rejects.toBeInstanceOf(ConcurrentModificationError);
    expect(await a.readBlob(K('k'))).toEqual(bytes(3));

    expect(await a.deleteBlobIf(K('k'), version)).toBe(false);
    expect(await a.deleteBlobIf(K('k'), (await a.readBlobVersioned(K('k'))).version)).toBe(true);
    expect(await a.deleteBlobIf(K('k'), version)).toBe(false);
    await expect(a.persistBlobIf(K('k'), bytes(5), version)).rejects.toBeInstanceOf(ConcurrentModificationError);
  });

  test('exactly one of several racing conditional writes wins', async () => {
    const a = make();
    await a.persistBlob(K('k'), bytes(0));
    const { version } = await a.readBlobVersioned(K('k'));
    const results = await Promise.allSettled(
      [1, 2, 3, 4, 5].map(i => a.persistBlobIf(K('k'), bytes(i), version)));
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
  });

  test('syncs a document end to end with shared chunks', async () => {
    const store = new ProllyTreeStore({ adapter: make(), initialState: { chunkSize: 512 }, sharedChunks: true });
    const [LOCAL, ANCESTOR] = [K('acct/local'), K('acct/ancestor')];
    const doc: JSONValue = { items: Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`id${i}`, { n: i }])) };

    await store.snapshot(LOCAL, ANCESTOR, await store.put(LOCAL, doc));
    const hash = await store.patch(LOCAL, toPatch('[{"op":"add","path":"/items/new","value":1}]'));
    expect(JSON.parse(await store.diff(ANCESTOR, LOCAL) as string))
      .toEqual([{ op: 'add', path: '/items/new', value: 1 }]);
    await store.snapshot(LOCAL, ANCESTOR, hash);
    expect(await store.gc(LOCAL, { graceMs: -1, settleMs: 0 })).toBeGreaterThan(0);
    expect(await store.get(ANCESTOR)).toEqual(await store.get(LOCAL));
  });
});

describe('indexeddb connections', () => {
  test('two connections, as in two tabs, race safely on one document', async () => {
    const database = freshName();
    const tabs = [0, 1].map(() => new ProllyTreeStore({
      adapter: new IndexedDbStorageAdapter({ database }), initialState: { chunkSize: 512 } }));
    await tabs[0].put(K('doc'), { n: 0 });
    const results = await Promise.allSettled(tabs.map((tab, i) =>
      tab.patch(K('doc'), toPatch(`[{"op":"add","path":"/tab${i}","value":1}]`))));

    const lost = results.filter(r => r.status === 'rejected');
    for (const r of lost) expect((r as PromiseRejectedResult).reason).toBeInstanceOf(ConcurrentModificationError);
    const members = Object.keys(await tabs[0].get(K('doc')) as object).length;
    expect(members).toBe(1 + results.length - lost.length);
  });

  test('reconnects after closing, and steps aside when the database is deleted', async () => {
    const database = freshName();
    const a = new IndexedDbStorageAdapter({ database });
    await a.persistBlob(K('k'), bytes(1));
    await a.close();
    expect(await a.readBlob(K('k'))).toEqual(bytes(1));

    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.deleteDatabase(database);
      request.onsuccess = () => resolve();
      request.onerror = request.onblocked = () => reject(new Error('blocked'));
    });
    await expect(a.readBlob(K('k'))).rejects.toBeInstanceOf(BlobNotFoundError);
  });

  test('a value that cannot be stored rejects its write and the adapter keeps working', async () => {
    const a = new IndexedDbStorageAdapter({ database: freshName() });
    await expect(a.persistBlob(K('bad'), (() => {}) as never)).rejects.toThrow();
    await a.persistBlob(K('good'), bytes(1));
    expect(await a.readBlob(K('good'))).toEqual(bytes(1));

    // Whatever is reported as failed must not have been stored.
    const keys = ['one', 'two', 'bad', 'three'];
    const results = await Promise.allSettled(
      keys.map(k => a.persistBlob(K(k), k === 'bad' ? (() => {}) as never : bytes(1))));
    const stored = await a.readBlobs(keys.map(K));
    results.forEach((r, i) => expect(stored.has(K(keys[i]))).toBe(r.status === 'fulfilled'));
  });

  test('writes issued together share transactions', async () => {
    const a = new IndexedDbStorageAdapter({ database: freshName() });
    await a.persistBlob(K('first'), bytes(0));
    const original = IDBDatabase.prototype.transaction;
    let transactions = 0;
    IDBDatabase.prototype.transaction = function (...args) { transactions++; return original.apply(this, args); };
    try {
      await Promise.all(Array.from({ length: 200 }, (_, i) => a.persistBlob(K(`k${i}`), bytes(1))));
    } finally {
      IDBDatabase.prototype.transaction = original;
    }
    expect(transactions).toBeLessThan(5);
    expect(await a.listBlobs('k')).toHaveLength(200);
  });
});
