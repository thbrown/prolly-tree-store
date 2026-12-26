import { describe, test, expect, vi } from 'vitest';
import { ProllyTreeStore } from '../src/partitioner.js';
import { MemoryStorageAdapter } from '../src/adapters/memory.js';
import { ConcurrentModificationError } from '../src/errors.js';

function makePartitioner(options = {}) {
  return new ProllyTreeStore({
    adapter: new MemoryStorageAdapter(),
    ...options,
  });
}

describe('ProllyTreeStore', () => {
  test('state is null before any calibration', () => {
    const p = makePartitioner();
    expect(p.state).toBeNull();
  });

  test('state is set when initialState provided', () => {
    const p = makePartitioner({
      initialState: { chunkSize: 4096 },
    });
    expect(p.state).not.toBeNull();
    expect((p.state as any).chunkSize).toBe(4096);
  });

  test('explicit calibrate() sets state', async () => {
    const p = makePartitioner();
    await p.calibrate();
    expect(p.state).not.toBeNull();
  });

  test('get does NOT trigger calibration', async () => {
    const adapter = new MemoryStorageAdapter();
    const p = new ProllyTreeStore({ adapter });
    const calibrateSpy = vi.spyOn(p, 'calibrate');

    // put directly using module functions (bypasses the class's lazy calibration)
    const { put } = await import('../src/tree-write.js');
    await put(ProllyTreeStore.asKey('doc'), { a: 1 }, adapter);

    await p.get(ProllyTreeStore.asKey('doc'));
    expect(calibrateSpy).not.toHaveBeenCalled();
  });

  test('getRootHash does NOT trigger calibration', async () => {
    const adapter = new MemoryStorageAdapter();
    const p = new ProllyTreeStore({ adapter });
    const calibrateSpy = vi.spyOn(p, 'calibrate');

    const { put } = await import('../src/tree-write.js');
    await put(ProllyTreeStore.asKey('doc'), { a: 1 }, adapter);

    await p.getRootHash(ProllyTreeStore.asKey('doc'));
    expect(calibrateSpy).not.toHaveBeenCalled();
  });

  test('put triggers calibration when no state', async () => {
    const p = makePartitioner();
    expect(p.state).toBeNull();
    await p.put(ProllyTreeStore.asKey('doc'), { x: 1 });
    expect(p.state).not.toBeNull();
  });

  test('full CRUD cycle', async () => {
    const p = makePartitioner({ initialState: { chunkSize: 4096 } });
    const key = ProllyTreeStore.asKey('doc');

    await p.put(key, { name: 'Alice', score: 10 });
    expect(await p.get(key)).toEqual({ name: 'Alice', score: 10 });

    await p.patch(key, JSON.stringify([{ op: 'replace', path: '/score', value: 20 }]) as any);
    expect(await p.get(key)).toEqual({ name: 'Alice', score: 20 });

    const hash = await p.getRootHash(key);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);

    await p.delete(key);
    await expect(p.get(key)).rejects.toThrow();
  });
});

describe('ProllyTreeStore.asKey', () => {
  test('returns branded string for non-empty input', () => {
    expect(ProllyTreeStore.asKey('my-key')).toBe('my-key');
  });

  test('throws for empty string', () => {
    expect(() => ProllyTreeStore.asKey('')).toThrow();
  });
});

describe('ProllyTreeStore.asPointer', () => {
  test('accepts empty string', () => {
    expect(ProllyTreeStore.asPointer('')).toBe('');
  });

  test('accepts valid pointer', () => {
    expect(ProllyTreeStore.asPointer('/a/b/0')).toBe('/a/b/0');
  });

  test('throws for invalid pointer (no leading /)', () => {
    expect(() => ProllyTreeStore.asPointer('a/b')).toThrow();
  });
});

describe('expectedHash', () => {
  const DOC = ProllyTreeStore.asKey('acct/doc');
  const setA = (value: number) => JSON.stringify([{ op: 'replace', path: '/a', value }]) as any;

  for (const sharedChunks of [false, true]) {
    const make = (adapter = new MemoryStorageAdapter()) =>
      new ProllyTreeStore({ adapter, initialState: { chunkSize: 512 }, sharedChunks });

    test(`writes to the expected version only (sharedChunks: ${sharedChunks})`, async () => {
      const store = make();
      const first = await store.put(DOC, { a: 1, b: 1 }, null);
      const second = await store.patch(DOC, setA(2), first);
      const third = await store.put(DOC, { a: 3, b: 1 }, second);

      await expect(store.patch(DOC, setA(9), second)).rejects.toThrow(ConcurrentModificationError);
      await expect(store.patch(DOC, '[]' as any, second)).rejects.toThrow(ConcurrentModificationError);
      await expect(store.put(DOC, { a: 9 }, second)).rejects.toThrow(ConcurrentModificationError);
      await expect(store.put(DOC, { a: 9 }, null)).rejects.toThrow(ConcurrentModificationError);
      expect(await store.getRootHash(DOC)).toBe(third);
      expect(await store.get(DOC)).toEqual({ a: 3, b: 1 });
    });

    test(`a document that is gone is not the expected one (sharedChunks: ${sharedChunks})`, async () => {
      const store = make();
      const hash = await store.put(DOC, { a: 1 });
      await store.delete(DOC);
      await expect(store.put(DOC, { a: 2 }, hash)).rejects.toThrow(ConcurrentModificationError);
    });

    test(`only one of several writers based on the same version wins (sharedChunks: ${sharedChunks})`, async () => {
      const adapter = new MemoryStorageAdapter();
      const hash = await make(adapter).put(DOC, { a: 0, b: 1 });
      const results = await Promise.allSettled(
        [1, 2, 3, 4, 5].map(n => make(adapter).patch(DOC, setA(n), hash)));
      expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
      const winner = results.findIndex(r => r.status === 'fulfilled') + 1;
      expect(await make(adapter).get(DOC)).toEqual({ a: winner, b: 1 });
    });
  }
});
