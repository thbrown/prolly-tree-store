/** `sharedChunks`: documents in a group store their chunks together. */
import { describe, test, expect } from 'vitest';
import { ProllyTreeStore } from '../src/partitioner.js';
import { MemoryStorageAdapter } from '../src/adapters/memory.js';
import { BlobNotFoundError, ConcurrentModificationError, SharedChunksMismatchError } from '../src/errors.js';
import { toPatch } from '../src/types.js';
import type { JSONValue, KeyString, StoredBlob } from '../src/types.js';

const K = ProllyTreeStore.asKey;
const LOCAL = K('acct/local');
const ANCESTOR = K('acct/ancestor');
const NOW = { graceMs: -1, settleMs: 0 }; // everything is old enough, nobody else is writing

const makeDoc = (n: number, tag = ''): JSONValue => ({
  items: Object.fromEntries(Array.from({ length: n }, (_, i) => [`id${i}`, { name: `Item ${tag}${i}`, n: i }])),
});
const set = (path: string, value: JSONValue) => toPatch(JSON.stringify([{ op: 'add', path, value }]));

function makeStore(adapter = new MemoryStorageAdapter()) {
  const store = new ProllyTreeStore({ adapter, initialState: { chunkSize: 512 }, sharedChunks: true });
  const chunks = () => adapter.keys().filter(k => k.startsWith('shared/')).length;
  return { adapter, store, chunks };
}

describe('sharing', () => {
  test('identical documents in a group are stored once', async () => {
    const { store, chunks } = makeStore();
    await store.put(LOCAL, makeDoc(300));
    const one = chunks();
    await store.put(ANCESTOR, makeDoc(300));
    expect(chunks()).toBe(one);
    expect(await store.get(ANCESTOR)).toEqual(makeDoc(300));
  });

  test('snapshot copies a document with a single write', async () => {
    const { adapter, store } = makeStore();
    await store.put(LOCAL, makeDoc(300));
    const written: string[] = [];
    const persistIf = adapter.persistBlobIf.bind(adapter), persist = adapter.persistBlob.bind(adapter);
    adapter.persistBlobIf = (k, v, e) => { written.push(k as string); return persistIf(k, v, e); };

    const hash = await store.snapshot(LOCAL, ANCESTOR);
    adapter.persistBlob = persist;

    expect(written).toEqual(['__root__/acct/ancestor']);
    expect(hash).toBe(await store.getRootHash(LOCAL));
    expect(await store.diff(LOCAL, ANCESTOR)).toBe('[]');
  });

  test('a snapshot is independent of later edits to its source', async () => {
    const { store } = makeStore();
    await store.put(LOCAL, makeDoc(300));
    await store.snapshot(LOCAL, ANCESTOR);
    await store.patch(LOCAL, set('/items/new', 1));
    await store.gc(LOCAL, NOW);

    expect(await store.get(ANCESTOR)).toEqual(makeDoc(300));
    expect(JSON.parse(await store.diff(ANCESTOR, LOCAL) as string))
      .toEqual([{ op: 'add', path: '/items/new', value: 1 }]);
  });

  test('snapshot refuses a source that is not the expected version', async () => {
    const { store } = makeStore();
    const seen = await store.put(LOCAL, makeDoc(10));
    await store.put(ANCESTOR, { old: true });
    await store.patch(LOCAL, set('/items/new', 1));
    await expect(store.snapshot(LOCAL, ANCESTOR, seen)).rejects.toBeInstanceOf(ConcurrentModificationError);
    expect(await store.get(ANCESTOR)).toEqual({ old: true });
  });
});

describe('gc', () => {
  test('deleting one document keeps the chunks another still uses', async () => {
    const { adapter, store, chunks } = makeStore();
    await store.put(LOCAL, makeDoc(300));
    await store.snapshot(LOCAL, ANCESTOR);
    await store.delete(LOCAL);
    expect(await store.gc(LOCAL, NOW)).toBe(0);
    expect(await store.get(ANCESTOR)).toEqual(makeDoc(300));

    await store.delete(ANCESTOR);
    expect(await store.gc(ANCESTOR, NOW)).toBeGreaterThan(0);
    expect(chunks()).toBe(0);
    expect(adapter.size).toBe(0);
  });

  test('leaves recent chunks alone by default', async () => {
    const { store, chunks } = makeStore();
    await store.put(LOCAL, makeDoc(300));
    await store.delete(LOCAL);
    const before = chunks();
    expect(await store.gc(LOCAL, { settleMs: 0 })).toBe(0);
    expect(chunks()).toBe(before);
  });

  test('does not reach into groups nested under or alongside this one', async () => {
    const { store } = makeStore();
    for (const key of ['acct/local', 'acct/local/x', 'acct/ab/x', 'acct2/local']) await store.put(K(key), { key });
    await store.delete(LOCAL);
    expect(await store.gc(LOCAL, NOW)).toBe(1);
    for (const key of ['acct/local/x', 'acct/ab/x', 'acct2/local']) expect(await store.get(K(key))).toEqual({ key });
  });

  test('does not delete a chunk that a writer renewed after it was listed', async () => {
    const { adapter, store } = makeStore();
    await store.put(LOCAL, makeDoc(300));
    await store.delete(LOCAL);
    const deleteIf = adapter.deleteBlobIf.bind(adapter);
    let raced = false;
    adapter.deleteBlobIf = async (key, version) => {
      if (!raced) { raced = true; await store.put(ANCESTOR, makeDoc(300)); }
      return deleteIf(key, version);
    };
    await store.gc(LOCAL, NOW);
    expect(raced).toBe(true);
    expect(await store.get(ANCESTOR)).toEqual(makeDoc(300));
  });

  test('leaves the chunks of a write that has not committed yet', async () => {
    const { adapter, store } = makeStore();
    const commit = adapter.persistBlobIf.bind(adapter);
    adapter.persistBlobIf = async (key, value, version) => {
      // Every chunk is stored and nothing references them.
      expect(await store.gc(LOCAL, { settleMs: 0 })).toBe(0);
      return commit(key, value, version);
    };
    await store.put(LOCAL, makeDoc(300));
    expect(await store.get(LOCAL)).toEqual(makeDoc(300));
  });

  test('leaves the chunks of a snapshot whose source is replaced before it commits', async () => {
    const { adapter, store } = makeStore();
    await store.put(LOCAL, makeDoc(300));
    const commit = adapter.persistBlobIf.bind(adapter);
    let collecting: Promise<number> | undefined;
    adapter.persistBlobIf = async (key, value, version) => {
      if ((key as string).endsWith('ancestor')) {
        await store.put(LOCAL, makeDoc(300, 'v2'));
        collecting = store.gc(LOCAL, { graceMs: -1, settleMs: 100 });
        await new Promise(resolve => setTimeout(resolve, 30)); // let it read the roots
      }
      return commit(key, value, version);
    };
    await store.snapshot(LOCAL, ANCESTOR);
    expect(await collecting).toBe(0);
    expect(await store.get(ANCESTOR)).toEqual(makeDoc(300));
  });

  test('refuses to run on a group that will not settle', async () => {
    const { adapter, store, chunks } = makeStore();
    await store.put(LOCAL, makeDoc(300));
    await store.put(LOCAL, makeDoc(300, 'v2'));
    const before = chunks();
    const read = adapter.readBlobVersioned.bind(adapter);
    let n = 0;
    adapter.readBlobVersioned = async key => {
      const blob = await read(key);
      return { ...blob, version: `${blob.version}.${n++}` };
    };
    await expect(store.gc(LOCAL, NOW)).rejects.toBeInstanceOf(ConcurrentModificationError);
    expect(chunks()).toBe(before);
  });

  test('a read whose tree is collected part-way starts over on the new version', async () => {
    const { adapter, store } = makeStore();
    await store.put(LOCAL, makeDoc(300));
    const read = adapter.readBlob.bind(adapter);
    let replaced = false;
    adapter.readBlob = async key => {
      if (!replaced && (key as string).startsWith('shared/')) {
        replaced = true;
        await store.put(LOCAL, makeDoc(300, 'v2'));
        await store.gc(LOCAL, NOW);
      }
      return read(key);
    };
    expect(await store.get(LOCAL)).toEqual(makeDoc(300, 'v2'));
  });

  test('nothing in use is ever collected while writers race', async () => {
    const latency = () => new Promise(resolve => setTimeout(resolve, Math.random() * 2));
    class Slow extends MemoryStorageAdapter {
      override async persistBlob(k: KeyString, v: StoredBlob) { await latency(); return super.persistBlob(k, v); }
      override async readBlob(k: KeyString) { await latency(); return super.readBlob(k); }
      override async deleteBlobIf(k: KeyString, v: string) { await latency(); return super.deleteBlobIf(k, v); }
    }
    const { store, chunks } = makeStore(new Slow());
    const keys = ['g/a', 'g/b', 'g/c'].map(K);
    const pick = <T>(from: T[]): T => from[Math.floor(Math.random() * from.length)];
    const until = Date.now() + 3000;
    let commits = 0, collected = 0;

    // A few distinct values, so that writers keep recreating chunks others dropped.
    const step = [
      () => store.put(pick(keys), makeDoc(120, pick(['x', 'y', 'z']))),
      () => store.patch(pick(keys), set(`/items/id${pick([1, 50, 99])}`, pick([1, 2, 3]))),
      () => store.snapshot(pick(keys), pick(keys)),
      () => store.delete(pick(keys)),
      () => store.get(pick(keys)),
    ];
    const tolerate = (e: unknown) => {
      if (e instanceof ConcurrentModificationError) return;
      if (e instanceof BlobNotFoundError && (e.key as string).startsWith('__root__/')) return;
      throw e;
    };
    const writer = async () => {
      while (Date.now() < until) {
        await pick(step)().then(() => { commits++; }, tolerate);
        await new Promise(resolve => setTimeout(resolve, Math.random() * 400));
      }
    };
    const collector = async () => {
      while (Date.now() < until) {
        await store.gc(keys[0], { graceMs: 150, settleMs: 30 }).then(n => { collected += n; }, tolerate);
        for (const key of keys) await store.get(key).catch(tolerate); // throws if a chunk is gone
        await latency();
      }
    };
    await Promise.all([writer(), writer(), writer(), collector()]);

    expect(commits).toBeGreaterThan(10);
    expect(collected).toBeGreaterThan(0);
    for (const key of keys) await store.get(key).catch(tolerate);
    for (const key of keys) await store.delete(key);
    await store.gc(keys[0], NOW);
    expect(chunks()).toBe(0);
  }, 15000);
});

describe('misuse', () => {
  test('a key with no group is rejected', async () => {
    const { store } = makeStore();
    await expect(store.put(K('acct'), { a: 1 })).rejects.toThrow('group/name');
  });

  test('snapshot needs the option, and one group', async () => {
    const plain = new ProllyTreeStore({ adapter: new MemoryStorageAdapter() });
    await expect(plain.snapshot(LOCAL, ANCESTOR)).rejects.toThrow('sharedChunks');
    const { store } = makeStore();
    await expect(store.snapshot(LOCAL, K('other/ancestor'))).rejects.toThrow('different groups');
  });

  test('an adapter without compare-and-swap is rejected up front', () => {
    const adapter = { persistBlob: async () => {}, readBlob: async () => new Uint8Array(), deleteBlob: async () => {} };
    expect(() => new ProllyTreeStore({ adapter, sharedChunks: true })).toThrow('persistBlobIf');
  });
});

describe('a store with a different sharedChunks setting', () => {
  const OTHER = K('acct/other');
  const operations: Record<string, (store: ProllyTreeStore) => Promise<unknown>> = {
    get: s => s.get(LOCAL),
    'get with a pointer': s => s.get(LOCAL, ProllyTreeStore.asPointer('/items/id1')),
    getRootHash: s => s.getRootHash(LOCAL),
    put: s => s.put(LOCAL, { a: 1 }),
    patch: s => s.patch(LOCAL, set('/items/new', 1)),
    'diff from': s => s.diff(LOCAL, OTHER),
    'diff to': s => s.diff(OTHER, LOCAL),
    'diffPage from': s => s.diffPage(LOCAL, OTHER),
    'diffPage to': s => s.diffPage(null, LOCAL),
    compact: s => s.compact(LOCAL),
    delete: s => s.delete(LOCAL),
  };
  const sharedOnly: typeof operations = {
    'snapshot from': s => s.snapshot(LOCAL, OTHER),
    'snapshot to': s => s.snapshot(OTHER, LOCAL),
  };

  for (const storedShared of [true, false]) {
    const cases = storedShared
      ? { ...operations, gc: (s: ProllyTreeStore) => s.gc(LOCAL) }
      : { ...operations, ...sharedOnly };
    test.each(Object.entries(cases))(`stored ${storedShared ? 'with' : 'without'} it: %s fails and changes nothing`, async (_name, run) => {
      const adapter = new MemoryStorageAdapter();
      const make = (sharedChunks: boolean) =>
        new ProllyTreeStore({ adapter, initialState: { chunkSize: 512 }, sharedChunks });
      const owner = make(storedShared), wrong = make(!storedShared);
      await owner.put(LOCAL, makeDoc(100));
      await wrong.put(OTHER, makeDoc(20));
      const before = adapter.keys().sort();
      const hash = await owner.getRootHash(LOCAL);

      await expect(run(wrong)).rejects.toThrow(SharedChunksMismatchError);

      expect(await owner.getRootHash(LOCAL)).toBe(hash);
      expect(await owner.get(LOCAL)).toEqual(makeDoc(100));
      for (const key of before) expect(adapter.keys()).toContain(key);
    });
  }

  test('gc ignores documents in the group that keep their own chunks', async () => {
    const { adapter, store, chunks } = makeStore();
    const own = new ProllyTreeStore({ adapter, initialState: { chunkSize: 512 } });
    await own.put(OTHER, makeDoc(50));
    await store.put(LOCAL, makeDoc(100));
    const before = chunks();
    await store.patch(LOCAL, set('/items/id1/n', -1));
    expect(chunks()).toBeGreaterThan(before);

    expect(await store.gc(LOCAL, NOW)).toBeGreaterThan(0);
    expect(chunks()).toBe(before);
    expect(await own.get(OTHER)).toEqual(makeDoc(50));
  });

  test('a document can be switched over', async () => {
    const { adapter, store } = makeStore();
    const own = new ProllyTreeStore({ adapter, initialState: { chunkSize: 512 } });
    await own.put(LOCAL, makeDoc(50));
    const value = await own.get(LOCAL);
    await own.delete(LOCAL);
    await store.put(LOCAL, value);
    expect(await store.get(LOCAL)).toEqual(makeDoc(50));
    expect(adapter.keys().filter(k => k.startsWith('chunks/'))).toEqual([]);
  });
});
