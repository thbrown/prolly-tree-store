/**
 * BLAKE3, hash mode, 32-byte output. https://github.com/BLAKE3-team/BLAKE3-specs
 *
 * Hashing dominates the cost of storing a document. This is written so that
 * engines can compile it well: the state lives in local 32-bit integers, and
 * nothing is allocated per block. The general-purpose library it replaces returns
 * an object from every mixing step, which Chrome sometimes never optimises away,
 * making it about ten times slower. Tests check it against that library.
 */

const IV = new Int32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

const CHUNK_START = 1;
const CHUNK_END = 2;
const PARENT = 4;
const ROOT = 8;

const BLOCK_BYTES = 64;
const CHUNK_BYTES = 1024;

/** Which message word each mixing step takes, for all 7 rounds in sequence. */
const SCHEDULE = (() => {
  const permutation = [2, 6, 3, 10, 7, 0, 4, 13, 1, 11, 12, 5, 9, 14, 15, 8];
  const schedule = new Uint8Array(7 * 16);
  for (let i = 0; i < 16; i++) schedule[i] = i;
  for (let i = 16; i < schedule.length; i++) schedule[i] = schedule[i - 16 - (i % 16) + permutation[i % 16]];
  return schedule;
})();

/** Compress the block `m` into `cv`, in place. */
function compress(cv: Int32Array, m: Int32Array, counter: number, length: number, flags: number): void {
  let v0 = cv[0], v1 = cv[1], v2 = cv[2], v3 = cv[3];
  let v4 = cv[4], v5 = cv[5], v6 = cv[6], v7 = cv[7];
  let v8 = IV[0], v9 = IV[1], v10 = IV[2], v11 = IV[3];
  // The high half of the counter is always 0: inputs are far below 4 TB.
  let v12 = counter | 0, v13 = 0, v14 = length | 0, v15 = flags | 0;

  for (let r = 0; r < SCHEDULE.length; r += 16) {
    // Columns
    v0 = (v0 + v4 + m[SCHEDULE[r + 0]]) | 0; v12 ^= v0; v12 = (v12 >>> 16) | (v12 << 16);
    v8 = (v8 + v12) | 0; v4 ^= v8; v4 = (v4 >>> 12) | (v4 << 20);
    v0 = (v0 + v4 + m[SCHEDULE[r + 1]]) | 0; v12 ^= v0; v12 = (v12 >>> 8) | (v12 << 24);
    v8 = (v8 + v12) | 0; v4 ^= v8; v4 = (v4 >>> 7) | (v4 << 25);
    v1 = (v1 + v5 + m[SCHEDULE[r + 2]]) | 0; v13 ^= v1; v13 = (v13 >>> 16) | (v13 << 16);
    v9 = (v9 + v13) | 0; v5 ^= v9; v5 = (v5 >>> 12) | (v5 << 20);
    v1 = (v1 + v5 + m[SCHEDULE[r + 3]]) | 0; v13 ^= v1; v13 = (v13 >>> 8) | (v13 << 24);
    v9 = (v9 + v13) | 0; v5 ^= v9; v5 = (v5 >>> 7) | (v5 << 25);
    v2 = (v2 + v6 + m[SCHEDULE[r + 4]]) | 0; v14 ^= v2; v14 = (v14 >>> 16) | (v14 << 16);
    v10 = (v10 + v14) | 0; v6 ^= v10; v6 = (v6 >>> 12) | (v6 << 20);
    v2 = (v2 + v6 + m[SCHEDULE[r + 5]]) | 0; v14 ^= v2; v14 = (v14 >>> 8) | (v14 << 24);
    v10 = (v10 + v14) | 0; v6 ^= v10; v6 = (v6 >>> 7) | (v6 << 25);
    v3 = (v3 + v7 + m[SCHEDULE[r + 6]]) | 0; v15 ^= v3; v15 = (v15 >>> 16) | (v15 << 16);
    v11 = (v11 + v15) | 0; v7 ^= v11; v7 = (v7 >>> 12) | (v7 << 20);
    v3 = (v3 + v7 + m[SCHEDULE[r + 7]]) | 0; v15 ^= v3; v15 = (v15 >>> 8) | (v15 << 24);
    v11 = (v11 + v15) | 0; v7 ^= v11; v7 = (v7 >>> 7) | (v7 << 25);
    // Diagonals
    v0 = (v0 + v5 + m[SCHEDULE[r + 8]]) | 0; v15 ^= v0; v15 = (v15 >>> 16) | (v15 << 16);
    v10 = (v10 + v15) | 0; v5 ^= v10; v5 = (v5 >>> 12) | (v5 << 20);
    v0 = (v0 + v5 + m[SCHEDULE[r + 9]]) | 0; v15 ^= v0; v15 = (v15 >>> 8) | (v15 << 24);
    v10 = (v10 + v15) | 0; v5 ^= v10; v5 = (v5 >>> 7) | (v5 << 25);
    v1 = (v1 + v6 + m[SCHEDULE[r + 10]]) | 0; v12 ^= v1; v12 = (v12 >>> 16) | (v12 << 16);
    v11 = (v11 + v12) | 0; v6 ^= v11; v6 = (v6 >>> 12) | (v6 << 20);
    v1 = (v1 + v6 + m[SCHEDULE[r + 11]]) | 0; v12 ^= v1; v12 = (v12 >>> 8) | (v12 << 24);
    v11 = (v11 + v12) | 0; v6 ^= v11; v6 = (v6 >>> 7) | (v6 << 25);
    v2 = (v2 + v7 + m[SCHEDULE[r + 12]]) | 0; v13 ^= v2; v13 = (v13 >>> 16) | (v13 << 16);
    v8 = (v8 + v13) | 0; v7 ^= v8; v7 = (v7 >>> 12) | (v7 << 20);
    v2 = (v2 + v7 + m[SCHEDULE[r + 13]]) | 0; v13 ^= v2; v13 = (v13 >>> 8) | (v13 << 24);
    v8 = (v8 + v13) | 0; v7 ^= v8; v7 = (v7 >>> 7) | (v7 << 25);
    v3 = (v3 + v4 + m[SCHEDULE[r + 14]]) | 0; v14 ^= v3; v14 = (v14 >>> 16) | (v14 << 16);
    v9 = (v9 + v14) | 0; v4 ^= v9; v4 = (v4 >>> 12) | (v4 << 20);
    v3 = (v3 + v4 + m[SCHEDULE[r + 15]]) | 0; v14 ^= v3; v14 = (v14 >>> 8) | (v14 << 24);
    v9 = (v9 + v14) | 0; v4 ^= v9; v4 = (v4 >>> 7) | (v4 << 25);
  }

  cv[0] = v0 ^ v8; cv[1] = v1 ^ v9; cv[2] = v2 ^ v10; cv[3] = v3 ^ v11;
  cv[4] = v4 ^ v12; cv[5] = v5 ^ v13; cv[6] = v6 ^ v14; cv[7] = v7 ^ v15;
}

const block = new Int32Array(16);

/** Load up to 64 bytes from `start` as little-endian words, padding with zeros. */
function loadBlock(input: Uint8Array, start: number, end: number): void {
  if (end - start === BLOCK_BYTES) {
    for (let i = 0, p = start; i < 16; i++, p += 4) {
      block[i] = input[p] | (input[p + 1] << 8) | (input[p + 2] << 16) | (input[p + 3] << 24);
    }
    return;
  }
  block.fill(0);
  for (let p = start; p < end; p++) block[(p - start) >> 2] |= input[p] << (((p - start) & 3) * 8);
}

/** Compress one chunk, or the whole input when it is the only one, into `cv`. */
function hashChunk(
  cv: Int32Array, input: Uint8Array, start: number, end: number, counter: number, rootFlag: number
): void {
  cv.set(IV);
  let flags = CHUNK_START;
  let at = start;
  while (end - at > BLOCK_BYTES) {
    loadBlock(input, at, at + BLOCK_BYTES);
    compress(cv, block, counter, BLOCK_BYTES, flags);
    flags = 0;
    at += BLOCK_BYTES;
  }
  loadBlock(input, at, end);
  compress(cv, block, counter, end - at, flags | CHUNK_END | rootFlag);
}

/** Replace `right` with the parent of `left` and `right`. */
function hashParent(left: Int32Array, right: Int32Array, rootFlag: number): void {
  block.set(left, 0);
  block.set(right, 8);
  right.set(IV);
  compress(right, block, 0, BLOCK_BYTES, PARENT | rootFlag);
}

/**
 * Hash the first `length` bytes of `input` into `out`, as 8 little-endian words.
 */
export function blake3Words(input: Uint8Array, length: number, out: Int32Array): void {
  if (length <= CHUNK_BYTES) {
    hashChunk(out, input, 0, length, 0, ROOT);
    return;
  }

  // Finished subtrees, largest first. As many as there are 1 bits in the number
  // of chunks so far, so a chunk merges once for every trailing 0 bit.
  const subtrees: Int32Array[] = [];
  const last = Math.ceil(length / CHUNK_BYTES) - 1;
  for (let i = 0; i < last; i++) {
    const cv = new Int32Array(8);
    hashChunk(cv, input, i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES, i, 0);
    for (let n = i + 1; (n & 1) === 0; n >>>= 1) hashParent(subtrees.pop()!, cv, 0);
    subtrees.push(cv);
  }

  hashChunk(out, input, last * CHUNK_BYTES, length, last, 0);
  while (subtrees.length > 0) {
    const left = subtrees.pop()!;
    hashParent(left, out, subtrees.length === 0 ? ROOT : 0);
  }
}

/** Little-endian bytes of 8 hash words. */
export function wordsToBytes(words: Int32Array): Uint8Array {
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++) bytes[i] = words[i >> 2] >>> ((i & 3) * 8);
  return bytes;
}

export function blake3(input: Uint8Array): Uint8Array {
  const out = new Int32Array(8);
  blake3Words(input, input.length, out);
  return wordsToBytes(out);
}
