/** The bundled BLAKE3 must agree with a reference implementation on every input length. */
import { describe, test, expect } from 'vitest';
import { blake3 as reference } from '@noble/hashes/blake3';
import { blake3 } from '../src/blake3.js';
import { entryHashOf, toHex } from '../src/hashing.js';

const input = (n: number, seed = 1) => Uint8Array.from({ length: n }, (_, i) => (Math.imul(i + seed, 2654435761) >>> 13) & 255);

describe('blake3', () => {
  test('matches the published digest of the empty input', () => {
    expect(toHex(blake3(new Uint8Array()))).toBe('af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262');
  });

  test('matches the reference across block, chunk and tree boundaries', () => {
    const lengths = new Set<number>();
    for (let n = 0; n <= 200; n++) lengths.add(n);
    for (let chunks = 1; chunks <= 33; chunks++) {
      for (const d of [-65, -64, -1, 0, 1, 63, 64, 65]) lengths.add(chunks * 1024 + d);
    }
    lengths.add(100_000).add(262_144).add(1_000_003);
    for (const n of lengths) {
      const bytes = input(n, n);
      if (toHex(blake3(bytes)) !== toHex(reference(bytes))) throw new Error(`differs at length ${n}`);
    }
  });

  test('entry hashes match a direct computation, whatever was hashed before', () => {
    const encode = (s: string) => new TextEncoder().encode(s);
    const entries = [
      { key: 'x'.repeat(5000), valueMsgpack: input(3000) }, { key: 'é😀\x00b', valueMsgpack: input(9) },
      { key: '', valueMsgpack: input(1) }, { key: 'a', valueMsgpack: input(70000) }, { key: 'b', valueMsgpack: input(0) },
    ];
    const expected = new Uint8Array(32);
    for (const { key, valueMsgpack } of entries) {
      reference(new Uint8Array([...encode('entry:'), ...encode(key), ...valueMsgpack])).forEach((b, i) => { expected[i] ^= b; });
    }
    expect(toHex(entryHashOf(entries))).toBe(toHex(expected));
  });
});
