/** Object keys and document keys that are legal but easy to mishandle. */
import { describe, test, expect } from 'vitest';
import { ProllyTreeStore } from '../src/partitioner.js';
import { MemoryStorageAdapter } from '../src/adapters/memory.js';
import { toPatch, toPointer } from '../src/types.js';
import type { JSONValue } from '../src/types.js';

const K = ProllyTreeStore.asKey;
const makeStore = () => new ProllyTreeStore({
  adapter: new MemoryStorageAdapter(), initialState: { chunkSize: 256 } });

describe('object keys', () => {
  const docs = [
    '{"":7,"a":1}', '{"a":{"":1,"b":2}}', '{"a":{"":{"":[1,{"":null}]}},"~2":3}', '{"":{}}',
    '{"__proto__":{"x":1},"a":2}', '{"a":{"__proto__":5}}', '{"constructor":1,"toString":2}',
  ];

  test.each(docs)('%s survives put, diff and patch', async json => {
    const doc = JSON.parse(json) as JSONValue;
    const store = makeStore();
    await store.put(K('doc'), doc);
    expect(JSON.stringify(sort(await store.get(K('doc'))))).toBe(JSON.stringify(sort(doc)));

    await store.put(K('other'), { a: 'unrelated' });
    await store.patch(K('other'), await store.diff(K('other'), K('doc')));
    expect(await store.getRootHash(K('other'))).toBe(await store.getRootHash(K('doc')));
  });

  test('an empty key is addressed the RFC 6901 way', async () => {
    const store = makeStore();
    await store.put(K('doc'), { '': 7, a: { '': 1, b: 2 } });
    expect(await store.get(K('doc'), toPointer('/'))).toBe(7);
    expect(await store.get(K('doc'), toPointer('/a/'))).toBe(1);

    await store.patch(K('doc'), toPatch(JSON.stringify([
      { op: 'replace', path: '/a/', value: 9 }, { op: 'remove', path: '/' }])));
    expect(await store.get(K('doc'))).toEqual({ a: { '': 9, b: 2 } });
  });
});

describe('document keys', () => {
  test('gc and delete leave a document nested under the same path alone', async () => {
    const store = makeStore();
    for (const key of ['acct', 'acct/local', 'acct/ab']) await store.put(K(key), { key });

    expect(await store.gc(K('acct'))).toBe(0);
    await store.delete(K('acct'));
    expect(await store.gc(K('acct'))).toBe(0);

    expect(await store.get(K('acct/local'))).toEqual({ key: 'acct/local' });
    expect(await store.get(K('acct/ab'))).toEqual({ key: 'acct/ab' });
  });
});

/** Key order is not significant, and stored keys come back sorted by tree key. */
function sort(value: JSONValue): unknown {
  if (Array.isArray(value)) return value.map(sort);
  if (value === null || typeof value !== 'object') return value;
  return Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, sort(v)]);
}
