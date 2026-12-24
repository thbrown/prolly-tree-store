import type { LeafNode, InternalNode, TreeNode, StoredValue, LeafEntry } from './types.js';
import { AVG_ENTRY_SIZE, MAX_CHUNK_FACTOR } from './types.js';
import { encodeValue, encodeNode } from './serialization.js';
import { chunkHashOf, entryHashOf, combineEntryHashes, toHex, hexToBytes } from './hashing.js';

// ─── Rolling hash for boundary detection ──────────────────────────────────────

/**
 * djb2-style rolling hash of a string key.
 * Deterministic across runtimes — does not use Math.random or Date.
 */
export function rollingHash(key: string): number {
  let h = 5381;
  for (let i = 0; i < key.length; i++) {
    h = (((h << 5) + h) + key.charCodeAt(i)) >>> 0; // force unsigned 32-bit
  }
  return h;
}

/**
 * Mix `h` so that every input bit influences the low bits.
 *
 * `isBoundary` takes `h % fanout`, and fanout is a power of two for every
 * power-of-two chunk size, so only the low bits of the hash decide anything.
 * djb2's low bits are nearly determined by the last few characters of the key,
 * and a flat keyspace spells out paths that share long structured tails
 * (`.../_location/_x`, `.../_location/_y`), so boundaries came out far rarer
 * than the fanout implies: on 4,000 zero-padded keys at fanout 32, djb2 found
 * 52 boundaries where 125 were expected, making every chunk 2.4x the target.
 *
 * This is the xorshift-multiply finalizer from splitmix; it leaves the hash
 * deterministic and position-independent, which is all the tree requires.
 */
function mix32(h: number): number {
  h ^= h >>> 16;
  h = Math.imul(h, 0x7feb352d) >>> 0;
  h ^= h >>> 15;
  h = Math.imul(h, 0x846ca68b) >>> 0;
  h ^= h >>> 16;
  return h >>> 0;
}

const modulusCache = new Map<string, number>();

export function fanoutFor(chunkSize: number): number {
  return Math.max(2, Math.round(chunkSize / AVG_ENTRY_SIZE));
}

function getModulus(level: number, chunkSize: number): number {
  const k = `${level}:${chunkSize}`;
  let m = modulusCache.get(k);
  if (m === undefined) {
    m = Math.pow(fanoutFor(chunkSize), level);
    modulusCache.set(k, m);
  }
  return m;
}

/**
 * True if `key` at `level` is a Prolly tree chunk boundary.
 *
 * Boundaries are content-defined: the same key at the same level always
 * produces the same answer, regardless of insertion order. Moduli are nested
 * powers of the fanout, so a level-2 boundary is always a level-1 boundary —
 * which is what makes the levels compose (see `groupChildren`).
 *
 * A hash of exactly zero would be a boundary at every level, which would nest
 * for ever, so it is excluded.
 */
export function isBoundary(key: string, level: number, chunkSize: number): boolean {
  const h = mix32(rollingHash(key));
  return h !== 0 && (h % getModulus(level, chunkSize)) === 0;
}

// ─── Nodes as seen by their parent ────────────────────────────────────────────

/**
 * What a parent needs to know about a child: where to find it, what it
 * contributes to the parent's entry hash, and the last key it covers.
 *
 * The last key does double duty. It routes lookups — a child holds every key up
 * to and including it — and it is the key the child's chunk closed on, which is
 * what the level above groups by.
 *
 * Internal nodes store all three for every child, which is what lets `patch`
 * split or drop a node without fetching its siblings: the parent already holds
 * each sibling's entry hash and last key.
 */
export interface Child {
  chunkHash: Uint8Array;
  entryHash: Uint8Array;
  lastKey: string;
}

export interface BuiltNode {
  node: TreeNode;
  bytes: Uint8Array;
  child: Child;
}

/** Length of the prefix `key` shares with `previous`, in UTF-16 code units. */
function sharedPrefixLength(previous: string, key: string): number {
  const limit = Math.min(previous.length, key.length);
  let shared = 0;
  while (shared < limit && previous.charCodeAt(shared) === key.charCodeAt(shared)) shared++;
  return shared;
}

/**
 * What a key costs once front-coded against its predecessor: the suffix, plus
 * a couple of bytes of msgpack framing for the suffix and its prefix length.
 */
function keyCost(previous: string, key: string): number {
  return (key.length - sharedPrefixLength(previous, key)) + 3;
}

/**
 * Group sorted leaf entries into leaves at content-defined boundaries.
 *
 * A group also closes once it reaches `MAX_CHUNK_FACTOR * chunkSize` bytes, to
 * bound the geometric tail of run lengths. The accumulator resets at every
 * boundary, so a forced split depends only on the contents of the run it falls
 * in, and the layout stays a pure function of the entries.
 */
export function groupLeafEntries(
  entries: Iterable<LeafEntry>,
  chunkSize: number
): LeafEntry[][] {
  return [...leafGroups(entries, chunkSize)];
}

/** `groupLeafEntries`, holding only the group being filled. */
function* leafGroups(
  entries: Iterable<LeafEntry>,
  chunkSize: number
): Generator<LeafEntry[], void, undefined> {
  const maxBytes = MAX_CHUNK_FACTOR * chunkSize;
  let current: LeafEntry[] = [];
  let bytes = 0;
  let previousKey = '';

  for (const entry of entries) {
    current.push(entry);
    bytes += keyCost(previousKey, entry.key) + entry.valueMsgpack.length + 2;
    previousKey = entry.key;

    if (isBoundary(entry.key, 1, chunkSize) || bytes >= maxBytes) {
      yield current;
      current = [];
      bytes = 0;
      previousKey = '';
    }
  }

  if (current.length > 0) yield current;
}

/**
 * Group a level's nodes into parents at content-defined boundaries.
 *
 * A group closes on a child whose last key is a boundary at the parent's level.
 * It has to be the *last* key, not the first: a chunk closes exactly when it
 * reaches a boundary key, so the next chunk's first key is by construction the
 * successor of a boundary and almost never a boundary itself. Grouping on first
 * keys therefore never splits a level — measured on a 1101-entry document, 0 of
 * 138 leaf first keys were boundaries at any level, so the tree came out as one
 * root with 138 children.
 *
 * Because each child's last key already cleared the level below, testing it
 * against this level's larger modulus closes a group with probability
 * 1/fanout — so the levels compose and the tree keeps its shape.
 *
 * The rule depends only on the child, never on its position, which is what lets
 * `patch` regroup one node's children and get the same answer a full rebuild
 * would.
 */
export function groupChildren(
  children: Child[],
  parentLevel: number,
  chunkSize: number
): Child[][] {
  const groups: Child[][] = [];
  const maxBytes = MAX_CHUNK_FACTOR * chunkSize;
  let current: Child[] = [];
  let bytes = 0;
  let previousKey = '';

  for (const child of children) {
    current.push(child);
    // Two 32-byte hashes per child, plus the front-coded last key.
    bytes += keyCost(previousKey, child.lastKey) + 68;
    previousKey = child.lastKey;

    if (isBoundary(child.lastKey, parentLevel + 1, chunkSize) || bytes >= maxBytes) {
      groups.push(current);
      current = [];
      bytes = 0;
      previousKey = '';
    }
  }

  if (current.length > 0) groups.push(current);

  // Every child closing its own group would leave the level the same size and
  // never terminate. Vanishingly rare, but cheap to rule out.
  return groups.length === children.length && children.length > 1 ? [children] : groups;
}

export function makeLeaf(entries: LeafEntry[]): BuiltNode {
  const entryHash = entryHashOf(entries);

  // Encode with a zero chunkHash: the hash covers these very bytes.
  const partial: LeafNode = {
    type: 0x02,
    chunkHash: new Uint8Array(32),
    entryHash,
    entries,
  };
  const bytes = encodeNode(partial);
  const chunkHash = hexToBytes(chunkHashOf(bytes) as string);

  return {
    node: { type: 0x02, chunkHash, entryHash, entries },
    bytes,
    child: { chunkHash, entryHash, lastKey: entries[entries.length - 1]?.key ?? '' },
  };
}

/** Encode values, then build a leaf. Used by the full-document build path. */
export function makeLeafFromValues(entries: [string, StoredValue][]): BuiltNode {
  return makeLeaf(
    entries.map(([key, value]) => ({ key, valueMsgpack: encodeValue(value) }))
  );
}

export function makeInternal(children: Child[], level: number): BuiltNode {
  const entryHash = combineEntryHashes(children.map(c => c.entryHash));

  const partial: InternalNode = {
    type: 0x01,
    chunkHash: new Uint8Array(32),
    entryHash,
    level,
    keys: children.map(c => c.lastKey),
    children: children.map(c => c.chunkHash),
    childEntryHashes: children.map(c => c.entryHash),
  };
  const bytes = encodeNode(partial);
  const chunkHash = hexToBytes(chunkHashOf(bytes) as string);

  return {
    node: { ...partial, chunkHash },
    bytes,
    child: { chunkHash, entryHash, lastKey: children[children.length - 1].lastKey },
  };
}

/** Read an internal node's children back out in `Child` form. */
export function childrenOf(node: InternalNode): Child[] {
  return node.children.map((chunkHash, i) => ({
    chunkHash,
    entryHash: node.childEntryHashes[i],
    lastKey: node.keys[i],
  }));
}

// ─── Full-document build ──────────────────────────────────────────────────────

export interface BuiltTree {
  root: TreeNode;
  rootBytes: Uint8Array;
  /** All nodes keyed by hex(chunkHash). Values are the serialised node bytes. */
  allNodes: Map<string, Uint8Array>;
}

/**
 * Build a complete Prolly tree from `(key, value)` entries in key order,
 * yielding each node as it is finished and the root last.
 *
 * This defines the canonical layout for a given set of entries and chunk size;
 * `compact()` restores a patched document to exactly this shape.
 *
 * Only hashes and last keys are kept once a node has been yielded, so memory
 * stays a small fraction of the document as long as the caller lets go of the
 * nodes too.
 */
export function* buildNodes(
  entries: Iterable<[string, StoredValue]>,
  chunkSize: number
): Generator<BuiltNode, void, undefined> {
  function* encoded(): Generator<LeafEntry, void, undefined> {
    for (const [key, value] of entries) yield { key, valueMsgpack: encodeValue(value) };
  }

  let children: Child[] = [];
  for (const group of leafGroups(encoded(), chunkSize)) {
    const leaf = makeLeaf(group);
    children.push(leaf.child);
    yield leaf;
  }

  // An empty document is a single empty leaf.
  if (children.length === 0) yield makeLeaf([]);

  // Each pass closes a group on at most every second child, so the level always
  // shrinks and the loop terminates.
  for (let level = 1; children.length > 1; level++) {
    const parents: Child[] = [];
    for (const group of groupChildren(children, level, chunkSize)) {
      const parent = makeInternal(group, level);
      parents.push(parent.child);
      yield parent;
    }
    children = parents;
  }
}

/** Build a whole tree in memory. Entries may be in any order. */
export function buildTree(
  entries: [string, StoredValue][],
  chunkSize: number
): BuiltTree {
  const sorted = [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const allNodes = new Map<string, Uint8Array>();
  let root!: BuiltNode;
  for (const built of buildNodes(sorted, chunkSize)) {
    allNodes.set(toHex(built.child.chunkHash), built.bytes);
    root = built;
  }
  return { root: root.node, rootBytes: root.bytes, allNodes };
}
