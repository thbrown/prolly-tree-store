import { describe, it, expect } from 'vitest';
import * as jsonpatch from 'fast-json-patch';
import { ProllyTreeStore, MemoryStorageAdapter, ConcurrentModificationError } from '../src/index.js';
import type { DiffPageOptions, JSONPointer, JSONValue, KeyString } from '../src/index.js';

const k = ProllyTreeStore.asKey;
const p = ProllyTreeStore.asPointer;
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

function makeStore(chunkSize = 128, sharedChunks = false) {
  const adapter = new MemoryStorageAdapter();
  return new ProllyTreeStore({
    adapter,
    sharedChunks,
    initialState: { overheadLatency: 0, perKbLatency: 0, chunkSize, calibratedAt: '', detectedBackend: 'unknown' },
  });
}

/** Every page in order. Fails if it never ends. */
async function pages(store: ProllyTreeStore, a: KeyString | null, b: KeyString, options: DiffPageOptions = {}) {
  const patches: string[] = [];
  let after: string | undefined;
  do {
    const page = await store.diffPage(a, b, { ...options, after });
    patches.push(page.patch);
    after = page.next ?? undefined;
    if (patches.length > 5000) throw new Error('never ends');
  } while (after !== undefined);
  return patches;
}

const applyAll = (doc: JSONValue, patches: string[]): JSONValue =>
  patches.reduce<JSONValue>(
    (d, patch) => jsonpatch.applyPatch(d, JSON.parse(patch), true).newDocument as JSONValue,
    clone(doc)
  );

/** Lumpy on purpose: one team is most of the document. */
function account(bigTeamGames = 40): { [x: string]: JSONValue } {
  const team = (id: string, games: number) => ({
    id,
    name: `Team ${id}`,
    games: Object.fromEntries(Array.from({ length: games }, (_, g) => [`$g${g}`, {
      opponent: `Opponent ${g}`,
      lineup: ['p1', 'p2', 'p3'],
      pas: Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`$pa${i}`, { result: '1B', x: i * 7, y: g }])),
    }])),
  });
  return {
    players: { $p1: { name: 'Ann' }, $p2: { name: 'Bo' }, $p3: { name: 'Cy' } },
    teams: { $a: team('a', 1), $b: team('b', bigTeamGames), $c: team('c', 0) },
  };
}

describe('diffPage', () => {
  it('sends a whole lumpy document in pages of about the requested size', async () => {
    const store = makeStore(1024);
    const doc = account();
    await store.put(k('doc'), doc);
    const patches = await pages(store, null, k('doc'), { maxBytes: 2000 });

    expect(applyAll({}, patches)).toEqual(doc);
    const sizes = patches.map(patch => patch.length);
    expect(Math.max(...sizes)).toBeLessThan(2600);
    // None but the last is wastefully small, either.
    expect(Math.min(...sizes.slice(0, -1))).toBeGreaterThan(1000);
  });

  it('sends a small change in one small page', async () => {
    const store = makeStore(1024);
    const before = account();
    const after = clone(before) as any;
    after.teams.$b.games.$g7.pas.$pa3.result = 'HR';
    await store.put(k('a'), before);
    await store.put(k('b'), after);
    expect(await store.diffPage(k('a'), k('b'))).toEqual({
      patch: JSON.stringify([{ op: 'replace', path: '/teams/$b/games/$g7/pas/$pa3/result', value: 'HR' }]),
      next: null,
    });
    expect(await store.diffPage(k('a'), k('a'))).toEqual({ patch: '[]', next: null });
  });

  it('sends the requested parts first, and only once', async () => {
    const store = makeStore(1024);
    const doc = account();
    await store.put(k('doc'), doc);
    const first = [p('/players'), p('/teams/$c'), p('/teams/$b/games/$g9'), p('/missing/thing')];
    const patches = await pages(store, null, k('doc'), { maxBytes: 1500, first });

    const early = applyAll({}, patches.slice(0, 2)) as any;
    expect(early.players).toEqual(doc.players);
    expect(early.teams.$c).toEqual((doc.teams as any).$c);
    expect(early.teams.$b.games.$g9).toEqual((doc.teams as any).$b.games.$g9);
    expect(applyAll({}, patches)).toEqual(doc);

    const paths = patches.flatMap(patch => JSON.parse(patch).map((op: any) => op.path));
    expect(new Set(paths).size).toEqual(paths.length);
  });

  it('removes the container of a part that was requested first', async () => {
    const store = makeStore();
    await store.put(k('a'), { b: { c: { d: 1 } }, e: 1 });
    await store.put(k('b'), { e: 1 });
    const patches = await pages(store, k('a'), k('b'), { first: [p('/b/c')] });
    expect(patches.flatMap(patch => JSON.parse(patch))).toEqual([{ op: 'remove', path: '/b' }]);
  });

  it('still sends a string larger than a page, and carries on after it', async () => {
    const store = makeStore(1024);
    const doc = { a: 1, note: 'é"'.repeat(500_000), players: account(3).players, teams: account(3).teams };
    await store.put(k('doc'), doc);
    const patches = await pages(store, null, k('doc'), { maxBytes: 1000 });
    expect(applyAll({}, patches)).toEqual(doc);
    // Only the page with the string is large.
    expect(patches.filter(patch => patch.length > 1500)).toHaveLength(1);

    const client = makeStore(256);
    await client.put(k('copy'), {});
    for (const patch of patches) await client.patch(k('copy'), patch as any);
    expect(await client.getRootHash(k('copy'))).toEqual(await store.getRootHash(k('doc')));
  });

  it('lets a client edit what has arrived without losing or deleting anything', async () => {
    const server = makeStore(1024);
    const client = makeStore(256, true);
    const doc = account(10);
    await server.put(k('doc'), doc);
    const [local, ancestor] = [k('acct/local'), k('acct/ancestor')];
    await client.put(local, {});
    await client.put(ancestor, {});

    let after: string | undefined;
    let edits = 0;
    do {
      const page = await server.diffPage(null, k('doc'), { maxBytes: 1500, first: [p('/players')], after });
      await client.patch(ancestor, page.patch);
      await client.patch(local, page.patch);
      // The user renames a player between every two pages.
      await client.patch(local, JSON.stringify([{ op: 'replace', path: '/players/$p1/name', value: `Ann ${++edits}` }]) as any);
      expect(JSON.parse(await client.diff(ancestor, local)))
        .toEqual([{ op: 'replace', path: '/players/$p1/name', value: `Ann ${edits}` }]);
      after = page.next ?? undefined;
    } while (after !== undefined);

    expect(edits).toBeGreaterThan(5);
    // Chunk sizes differ, but the documents are the same.
    expect(await client.getRootHash(ancestor)).toEqual(await server.getRootHash(k('doc')));
  });

  it('refuses to mix versions, or to resume from nonsense', async () => {
    const store = makeStore();
    await store.put(k('a'), {});
    await store.put(k('b'), account(2));
    const { next } = await store.diffPage(k('a'), k('b'), { maxBytes: 200 });
    await store.put(k('b'), account(3));
    await expect(store.diffPage(k('a'), k('b'), { after: next! })).rejects.toThrow(ConcurrentModificationError);
    for (const after of ['', 'x', '[]', '[null,"",[],0,null,false]']) {
      await expect(store.diffPage(k('a'), k('b'), { after })).rejects.toThrow('`after` must be');
    }
    await expect(store.diffPage(k('a'), k('b'), { maxBytes: 0 })).rejects.toThrow('maxBytes');
  });

  it('reads about as much per page as it sends', async () => {
    const adapter = new MemoryStorageAdapter();
    let bytes = 0;
    const read = adapter.readBlob.bind(adapter);
    adapter.readBlob = async key => { const blob = await read(key); bytes += blob.length; return blob; };
    const store = new ProllyTreeStore({
      adapter,
      initialState: { overheadLatency: 0, perKbLatency: 0, chunkSize: 4096, calibratedAt: '', detectedBackend: 'unknown' },
    });
    const doc = account(300);
    await store.put(k('doc'), doc);
    const total = JSON.stringify(doc).length;
    let after = (await store.diffPage(null, k('doc'), { maxBytes: 20_000 })).next!;
    for (let i = 0; i < 8; i++) {
      bytes = 0;
      after = (await store.diffPage(null, k('doc'), { maxBytes: 20_000, after })).next!;
      expect(bytes).toBeLessThan(total / 5);
    }
  });

  it('always ends up at the target, whatever the documents and page sizes', async () => {
    let seed = Number(process.env.SEED ?? 1);
    const rand = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const names = ['a', 'b', 'c', '$id', 'a/b', 'm~n', '', '0', '12', 'aa', 'a!'];
    const value = (depth: number): JSONValue => {
      const kind = rand(depth > 3 ? 4 : 10);
      if (kind < 3) return [rand(5), 'text', null, true, 'x'.repeat(rand(60))][rand(5)];
      if (kind === 3) return rand(2) ? {} : [];
      if (kind < 6) return Array.from({ length: rand(5) }, () => value(depth + 1));
      return Object.fromEntries(Array.from({ length: rand(6) }, () => [names[rand(names.length)], value(depth + 1)]));
    };
    const mutate = (v: any, depth: number): any => {
      if (v === null || typeof v !== 'object' || rand(6) === 0) return value(depth);
      const keys = Object.keys(v);
      if (Array.isArray(v)) {
        const what = rand(4);
        if (what === 0) v.splice(rand(v.length + 1), 1 + rand(2));
        else if (what === 1 || v.length === 0) v.splice(rand(v.length + 1), 0, value(depth + 1));
        else { const i = rand(v.length); v[i] = mutate(v[i], depth + 1); }
      } else if (keys.length === 0 || rand(4) === 0) v[names[rand(names.length)]] = value(depth + 1);
      else {
        const key = keys[rand(keys.length)];
        if (rand(4) === 0) delete v[key];
        else v[key] = mutate(v[key], depth + 1);
      }
      return v;
    };
    const pointer = (): JSONPointer => p('/' + Array.from({ length: 1 + rand(3) }, () =>
      names[rand(names.length)].replace(/~/g, '~0').replace(/\//g, '~1')).join('/'));

    for (let round = 0; round < Number(process.env.ROUNDS ?? 1500); round++) {
      const store = makeStore([64, 256, 4096][rand(3)]);
      const from = rand(4) === 0 ? null : value(0);
      let to: JSONValue = from === null ? value(0) : clone(from);
      if (from !== null) for (let i = rand(5); i-- > 0;) to = mutate(to, 0);
      if (from !== null) await store.put(k('a'), from);
      await store.put(k('b'), to);
      const options = {
        maxBytes: [1, 40, 120, 400, 100000][rand(5)],
        first: Array.from({ length: rand(4) }, pointer),
      };
      const context = JSON.stringify({ from, to, options });
      const patches = await pages(store, from === null ? null : k('a'), k('b'), options)
        .catch(e => { throw new Error(`${e.stack}\n${context}`); });
      let result: JSONValue;
      try { result = applyAll(from ?? {}, patches); } catch (e) { throw new Error(`${e}\n${context}\n${patches.join('\n')}`); }
      expect(result, `${context}\n${patches.join('\n')}`).toEqual(to);

      // And through this library's own patch.
      await store.put(k('c'), from ?? {});
      for (const patch of patches) await store.patch(k('c'), patch as any);
      expect(await store.getRootHash(k('c')), `patch: ${context}\n${patches.join('\n')}`).toEqual(await store.getRootHash(k('b')));
    }
  }, 60_000);
});
