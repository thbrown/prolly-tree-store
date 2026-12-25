/** The costs that decide whether a large document is usable: reads, and sequential rounds of them. */
import { describe, test, expect } from 'vitest';
import { ProllyTreeStore } from '../src/partitioner.js';
import { MemoryStorageAdapter } from '../src/adapters/memory.js';
import { toPatch } from '../src/types.js';
import type { JSONValue, KeyString, StoredBlob } from '../src/types.js';

/** Counts reads, and rounds: requests issued without waiting for each other share one. */
class CountingAdapter extends MemoryStorageAdapter {
  reads: string[] = [];
  rounds = 0;
  private round: Promise<void> | null = null;

  reset() { this.reads = []; this.rounds = 0; }

  private tick(): Promise<void> {
    return (this.round ??= new Promise(resolve => setImmediate(() => {
      this.rounds++;
      this.round = null;
      resolve();
    })));
  }
  override async readBlob(key: KeyString): Promise<StoredBlob> {
    this.reads.push(key as string);
    await this.tick();
    return super.readBlob(key);
  }
  override async persistBlob(key: KeyString, value: StoredBlob): Promise<void> {
    await this.tick();
    return super.persistBlob(key, value);
  }
}

const A = ProllyTreeStore.asKey('a');
const B = ProllyTreeStore.asKey('b');

const item = (i: number) => ({ name: `Item ${i}`, stats: { hits: i % 7, runs: i % 5 } });
const makeDoc = (items: number): JSONValue => ({
  items: Object.fromEntries(
    Array.from({ length: items }, (_, i) => [`id${String(i).padStart(6, '0')}`, item(i)])),
});

async function setup(items = 5000) {
  const adapter = new CountingAdapter();
  const store = new ProllyTreeStore({
    adapter, initialState: { chunkSize: 1024 }, retainStaleChunks: true,
  });
  await store.put(A, makeDoc(items));
  await store.put(B, makeDoc(items));
  const chunks = (await adapter.listBlobs('chunks/a/')).length;
  adapter.reset();
  return { adapter, store, chunks };
}

const members = (from: number, n: number, prefix = 'id002500') =>
  Array.from({ length: n }, (_, i) => ({
    op: 'add', path: `/items/${prefix}-${String(from + i).padStart(4, '0')}`, value: item(i) }));

describe('diff on a large document', () => {
  test('stays proportional to the edit when the edit splits chunks', async () => {
    const { adapter, store, chunks } = await setup();
    // Enough new members to be certain of splitting the chunk they land in.
    await store.patch(B, toPatch(JSON.stringify(members(0, 60))));
    adapter.reset();

    const ops = JSON.parse(await store.diff(A, B) as string);

    expect(ops).toHaveLength(60);
    expect(chunks).toBeGreaterThan(200);
    expect(adapter.reads.length).toBeLessThan(40);
  });

  test('stays proportional to the edit when one tree is taller', async () => {
    const { adapter, store } = await setup(150);
    await store.patch(B, toPatch(JSON.stringify(members(0, 3000, 'zz'))));
    adapter.reset();

    const ops = JSON.parse(await store.diff(B, A) as string);

    expect(ops).toHaveLength(3000);
    expect(ops.every((op: { op: string }) => op.op === 'remove')).toBe(true);
    // Everything that differs is in B, so A's chunks should mostly go unread.
    const inA = new Set(adapter.reads.filter(k => k.startsWith('chunks/a/'))).size;
    expect(inA).toBeLessThan((await adapter.listBlobs('chunks/a/')).length / 2);
  });

  test('never reads the same blob twice', async () => {
    const { adapter, store } = await setup();
    await store.patch(B, toPatch(JSON.stringify(members(0, 60))));
    adapter.reset();
    await store.diff(A, B);
    expect(new Set(adapter.reads).size).toBe(adapter.reads.length);
  });
});

describe('patch on a large document', () => {
  test('takes no more rounds for many scattered ops than for one', async () => {
    const { adapter, store } = await setup();
    const edit = (i: number) => (
      { op: 'replace', path: `/items/id${String(i).padStart(6, '0')}/stats/hits`, value: 99 });

    await store.patch(A, toPatch(JSON.stringify([edit(2500)])));
    const one = adapter.rounds;
    adapter.reset();
    await store.patch(A, toPatch(JSON.stringify([10, 900, 1800, 2700, 3600, 4500].map(edit))));

    expect(adapter.rounds).toBeLessThanOrEqual(one);
  });

  test('removing a member does not read the rest of its container', async () => {
    const { adapter, store, chunks } = await setup();
    await store.patch(A, toPatch(JSON.stringify([{ op: 'remove', path: '/items/id002500' }])));
    expect(adapter.reads.length).toBeLessThan(chunks / 20);
  });

  test('removing every member one op at a time still leaves an empty object', async () => {
    const { store } = await setup(40);
    const ops = Array.from({ length: 40 }, (_, i) => (
      { op: 'remove', path: `/items/id${String(i).padStart(6, '0')}` }));
    await store.patch(A, toPatch(JSON.stringify(ops)));
    expect(await store.get(A)).toEqual({ items: {} });
  });
});

describe('put on a large document', () => {
  test('lets other work on the thread run while it builds', async () => {
    const { store } = await setup(10);
    const doc = makeDoc(40000);
    let turns = 0;
    const timer = setInterval(() => { turns++; }, 1);
    const started = performance.now();
    await store.put(A, doc);
    const elapsed = performance.now() - started;
    clearInterval(timer);
    // Without pausing, the whole build is one or two turns.
    expect(turns).toBeGreaterThan(Math.min(5, elapsed / 200));
  });

  test('rewrites only what changed, without reading leaves back', async () => {
    const { adapter, store, chunks } = await setup();
    const doc = makeDoc(5000) as { items: Record<string, JSONValue> };
    doc.items.id002500 = 'changed';
    const written: string[] = [];
    const persist = adapter.persistBlob.bind(adapter);
    adapter.persistBlob = async (key, value) => { written.push(key as string); return persist(key, value); };

    await store.put(A, doc);

    expect(written.length).toBeLessThan(10);
    expect(adapter.reads.length).toBeLessThan(chunks / 10);
    expect(await store.get(A)).toEqual(doc);
  });

  test('hands adapters buffers with no slack behind them', async () => {
    const { adapter } = await setup(200);
    for (const key of await adapter.listBlobs('chunks/')) {
      const blob = await adapter.readBlob(key) as Uint8Array;
      expect(blob.buffer.byteLength).toBe(blob.byteLength);
    }
  });

  test('a failed chunk write rejects and leaves the stored document alone', async () => {
    const { adapter, store } = await setup(500);
    const before = await store.get(A);
    const persist = adapter.persistBlob.bind(adapter);
    let writes = 0;
    adapter.persistBlob = async (key, value) => {
      if (++writes === 3) throw new Error('disk full');
      return persist(key, value);
    };
    await expect(store.put(A, { other: makeDoc(500) })).rejects.toThrow('disk full');
    expect(await store.get(A)).toEqual(before);
  });
});

describe('get on a large document', () => {
  test('lets other work on the thread run while it rebuilds the document', async () => {
    const { store } = await setup(10);
    const doc = makeDoc(100_000);
    await store.put(A, doc);
    let turns = 0;
    const timer = setInterval(() => { turns++; }, 1);
    const started = performance.now();
    const result = await store.get(A);
    const elapsed = performance.now() - started;
    clearInterval(timer);
    expect(turns).toBeGreaterThan(Math.min(3, elapsed / 200));
    expect(result).toEqual(doc);
  });
});
