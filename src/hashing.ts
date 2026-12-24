import { blake3, blake3Words, wordsToBytes } from './blake3.js';
import { toHash } from './types.js';
import type { ContentHash } from './types.js';

const encoder = new TextEncoder();

const ENTRY_PREFIX = encoder.encode('entry:');
/** Scratch space for one entry, starting with ENTRY_PREFIX. Reused: there is one per stored value. */
let payload = new Uint8Array(1024);
payload.set(ENTRY_PREFIX, 0);

const HEX = Array.from({ length: 256 }, (_, b) => b.toString(16).padStart(2, '0'));

export function toHex(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < bytes.length; i++) hex += HEX[bytes[i]];
  return hex;
}

export function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

/**
 * BLAKE3 hash of raw bytes → 64-char hex ContentHash.
 * Used for chunkHash: content-addresses a serialised node blob.
 */
export function chunkHashOf(bytes: Uint8Array): ContentHash {
  return toHash(toHex(blake3(bytes)));
}

/**
 * XOR-folded BLAKE3 entry hash — chunk-size independent.
 *
 * Each (key, valueMsgpack) pair contributes BLAKE3("entry:" || key || valueMsgpack).
 * The contributions are XOR-folded so the result is independent of how entries
 * are grouped into chunks: XOR is commutative and associative.
 *
 * An empty set of entries returns 32 zero bytes (all-zero hash).
 */
export function entryHashOf(
  entries: { key: string; valueMsgpack: Uint8Array }[]
): Uint8Array {
  const acc = new Int32Array(8);
  const hash = new Int32Array(8);

  for (const { key, valueMsgpack } of entries) {
    // A UTF-16 code unit takes at most 3 bytes in UTF-8.
    const needed = ENTRY_PREFIX.length + key.length * 3 + valueMsgpack.length;
    if (payload.length < needed) {
      payload = new Uint8Array(needed * 2);
      payload.set(ENTRY_PREFIX, 0);
    }
    let length = ENTRY_PREFIX.length;
    length += encoder.encodeInto(key, payload.subarray(length)).written;
    payload.set(valueMsgpack, length);
    length += valueMsgpack.length;

    blake3Words(payload, length, hash);
    for (let i = 0; i < 8; i++) acc[i] ^= hash[i];
  }
  return wordsToBytes(acc);
}

/**
 * XOR-combine two 32-byte entry hashes.
 * Used to compute a parent's entryHash from its children's entryHashes.
 */
export function combineEntryHashes(hashes: Uint8Array[]): Uint8Array {
  const acc = new Uint8Array(32);
  for (const h of hashes) {
    for (let i = 0; i < 32; i++) acc[i] ^= h[i];
  }
  return acc;
}

/** Convert a 32-byte entryHash to a 64-char hex ContentHash. */
export function entryHashToContentHash(bytes: Uint8Array): ContentHash {
  return toHash(toHex(bytes));
}
