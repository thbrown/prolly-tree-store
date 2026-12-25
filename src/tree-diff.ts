import type {
  StorageAdapter,
  KeyString,
  JSONValue,
  StoredValue,
  JSONPatchDocument,
  LeafNode,
  InternalNode,
} from './types.js';
import { toPatch } from './types.js';
import { decodeValue } from './serialization.js';
import { ancestorPrefixes, unflattenEntries, treeKeyToPointer, isUnderPrefix, relativeKey } from './encoding.js';
import * as jsonpatch from 'fast-json-patch';
import { rootKey, decodeRoot, fetchNode, newNodeCache, toHex } from './tree-utils.js';
import type { NodeCache } from './tree-utils.js';
import { existsPrefix, getEntry, kindOf } from './prefix-scan.js';
import { readSubtree } from './tree-read.js';

function arraysEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

// ─── Entry-level change collection ───────────────────────────────────────────

/**
 * One decoded-node cache per document, reused across every walk a single diff
 * performs. Without it the ancestor probes below re-read the path from the root
 * for each changed key, which costs more than reading the whole document.
 */
interface DiffCaches {
  a: NodeCache;
  b: NodeCache;
}

interface EntryChanges {
  added: Map<string, StoredValue>;
  removed: Set<string>;
  modified: Map<string, StoredValue>;
}

/** A subtree not yet known to be shared by both documents. Leaves are level 0. */
interface Subtree {
  hash: Uint8Array;
  hex: string;
  level: number;
}

/**
 * Collect the entries that differ between two trees, reading only the subtrees
 * they do not share.
 *
 * Both trees are opened one level at a time, dropping every subtree that turns
 * up on both sides. Equal hashes mean equal entries, wherever each subtree sits
 * under its own parent, so nothing has to line up: a chunk that split, or a tree
 * that gained a level, costs only the nodes that actually changed.
 *
 * Always opening the taller side first keeps the two frontiers at the same
 * level, which is where shared subtrees can be recognised. Each level is one
 * round of parallel reads.
 */
async function walkChanges(
  rootA: Uint8Array,
  rootB: Uint8Array,
  keyA: KeyString,
  keyB: KeyString,
  adapter: StorageAdapter,
  result: EntryChanges,
  caches: DiffCaches
): Promise<void> {
  const top = async (hash: Uint8Array, key: KeyString, cache: NodeCache): Promise<Subtree[]> => {
    const node = await fetchNode(hash, key, adapter, cache);
    return [{ hash, hex: toHex(hash), level: node.type === 0x01 ? node.level : 0 }];
  };
  const open = async (subtrees: Subtree[], level: number, key: KeyString, cache: NodeCache) =>
    (await Promise.all(subtrees.map(async subtree => {
      if (subtree.level < level) return [subtree];
      const node = await fetchNode(subtree.hash, key, adapter, cache) as InternalNode;
      return node.children.map(hash => ({ hash, hex: toHex(hash), level: level - 1 }));
    }))).flat();

  let [a, b] = await Promise.all([top(rootA, keyA, caches.a), top(rootB, keyB, caches.b)]);

  for (;;) {
    const inA = new Set(a.map(s => s.hex));
    const shared = new Set(b.map(s => s.hex).filter(hex => inA.has(hex)));
    a = a.filter(s => !shared.has(s.hex));
    b = b.filter(s => !shared.has(s.hex));

    const level = [...a, ...b].reduce((max, s) => Math.max(max, s.level), 0);
    if (level === 0) break;
    [a, b] = await Promise.all([
      open(a, level, keyA, caches.a),
      open(b, level, keyB, caches.b),
    ]);
  }

  const entriesOf = async (leaves: Subtree[], key: KeyString, cache: NodeCache) => {
    const nodes = await Promise.all(leaves.map(leaf => fetchNode(leaf.hash, key, adapter, cache)));
    const entries = new Map<string, Uint8Array>();
    for (const node of nodes) {
      for (const e of (node as LeafNode).entries) entries.set(e.key, e.valueMsgpack);
    }
    return entries;
  };
  const [entriesA, entriesB] = await Promise.all([
    entriesOf(a, keyA, caches.a),
    entriesOf(b, keyB, caches.b),
  ]);
  mergeEntryMaps(entriesA, entriesB, result);
}

function mergeEntryMaps(
  entriesA: Map<string, Uint8Array>,
  entriesB: Map<string, Uint8Array>,
  result: EntryChanges
): void {
  for (const [key, vb] of entriesB) {
    const va = entriesA.get(key);
    if (va === undefined) {
      result.added.set(key, decodeValue(vb));
    } else if (!arraysEqual(va, vb)) {
      result.modified.set(key, decodeValue(vb));
    }
  }
  for (const key of entriesA.keys()) {
    if (!entriesB.has(key)) result.removed.add(key);
  }
}

// ─── Kind-change detection ────────────────────────────────────────────────────

/**
 * The shallowest paths at which the two documents disagree about the kind of
 * value stored, considering every changed key and its ancestors.
 *
 * A path where one side is absent is left alone: that is an ordinary add or
 * remove, which the rollup below already expresses as a single op.
 */
async function findKindChangeRoots(
  changes: EntryChanges,
  rootAHash: Uint8Array,
  rootBHash: Uint8Array,
  keyA: KeyString,
  keyB: KeyString,
  adapter: StorageAdapter,
  caches: DiffCaches
): Promise<string[]> {
  const changedKeys = new Set<string>([
    ...changes.added.keys(),
    ...changes.removed,
    ...changes.modified.keys(),
  ]);

  // Everything below asks about these paths one at a time; read them in parallel
  // first so the answers come from the cache.
  const paths = new Set([...changedKeys].flatMap(key => [...ancestorPrefixes(key), key]));
  paths.delete('');
  await Promise.all([...paths].flatMap(path => [
    getEntry(rootAHash, path, keyA, adapter, caches.a),
    getEntry(rootBHash, path, keyB, adapter, caches.b),
  ]));

  const roots: string[] = [];
  const settled = new Map<string, boolean>();

  for (const key of [...changedKeys].sort()) {
    const segments = key.split('\x00');

    for (let depth = 1; depth <= segments.length; depth++) {
      const path = segments.slice(0, depth).join('\x00');
      if (roots.some(root => isUnderPrefix(path, root))) break;

      let differs = settled.get(path);
      if (differs === undefined) {
        const [kindA, kindB] = await Promise.all([
          kindOf(rootAHash, path, keyA, adapter, caches.a),
          kindOf(rootBHash, path, keyB, adapter, caches.b),
        ]);
        // An absent side means a plain add or remove; stop descending.
        if (kindA === 'absent' || kindB === 'absent') break;
        differs = kindA !== kindB;
        settled.set(path, differs);
      }

      if (differs) {
        roots.push(path);
        break;
      }
    }
  }

  return roots;
}

// ─── RFC 6902 op generation ───────────────────────────────────────────────────

async function changesToOps(
  changes: EntryChanges,
  rootAHash: Uint8Array,
  rootBHash: Uint8Array,
  keyA: KeyString,
  keyB: KeyString,
  adapter: StorageAdapter,
  caches: DiffCaches
): Promise<jsonpatch.Operation[]> {
  const ops: jsonpatch.Operation[] = [];

  // ── Kind changes ───────────────────────────────────────────────────────────
  // A path that holds a different *kind* of value in each document — an array
  // where the other has an object, an object where the other has a scalar —
  // cannot be reconciled entry by entry: the entry-level adds and removes would
  // mix with array index shifting and leave debris behind. Replace the whole
  // value at the shallowest such path and suppress everything beneath it.
  const shapeRoots = await findKindChangeRoots(changes, rootAHash, rootBHash, keyA, keyB, adapter, caches);

  for (const key of shapeRoots) {
    const value = await readSubtree(rootBHash, key, keyB, adapter, caches.b);
    ops.push({
      op: 'replace',
      path: treeKeyToPointer(key) as string,
      value: value === undefined ? null : value,
    });
  }

  const suppressed = (key: string) => shapeRoots.some(root => isUnderPrefix(key, root));

  // ── Removes ────────────────────────────────────────────────────────────────
  const coveredRemovals = new Set<string>();

  for (const key of [...changes.removed].sort()) {
    if (suppressed(key) || isCovered(key, coveredRemovals)) continue;

    const segments = key.split('\x00');
    let removeAt = key;

    for (let depth = 1; depth < segments.length; depth++) {
      const prefix = segments.slice(0, depth).join('\x00');
      if (!(await existsPrefix(rootBHash, prefix, keyB, adapter, undefined, caches.b))) {
        removeAt = prefix;
        break;
      }
    }

    const pointer = treeKeyToPointer(removeAt) as string;
    if (!coveredRemovals.has(pointer)) {
      ops.push({ op: 'remove', path: pointer });
      coveredRemovals.add(pointer);
      coveredRemovals.add(removeAt + '\x00');
    }
  }

  // ── Adds ───────────────────────────────────────────────────────────────────
  const coveredAdds = new Set<string>();
  const added = [...changes.added].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  for (const [i, [key]] of added.entries()) {
    if (suppressed(key) || isCovered(key, coveredAdds)) continue;

    // Roll the add up to the outermost ancestor that does not exist in A, so a
    // whole new subtree becomes one op instead of one op per leaf.
    const segments = key.split('\x00');
    let addAt = key;

    for (let depth = 1; depth < segments.length; depth++) {
      const prefix = segments.slice(0, depth).join('\x00');
      if (!(await existsPrefix(rootAHash, prefix, keyA, adapter, undefined, caches.a))) {
        addAt = prefix;
        break;
      }
    }

    // Always rebuild the value from every added entry at or beneath `addAt`,
    // including any array marker. Taking the entry's own value instead would
    // emit the marker as the value whenever the added thing is an array.
    // Those entries are contiguous in key order, and this is the first of them.
    const subEntries: [string, StoredValue][] = [];
    for (let n = i; n < added.length && isUnderPrefix(added[n][0], addAt); n++) {
      subEntries.push([relativeKey(added[n][0], addAt), added[n][1]]);
    }
    const addValue = unflattenEntries(subEntries);

    const pointer = treeKeyToPointer(addAt) as string;
    if (!coveredAdds.has(pointer)) {
      ops.push({ op: 'add', path: pointer, value: addValue });
      coveredAdds.add(pointer);
      coveredAdds.add(addAt + '\x00');
    }
  }

  // ── Modifies ───────────────────────────────────────────────────────────────
  for (const [key, newValue] of changes.modified) {
    if (suppressed(key)) continue;
    ops.push({
      op: 'replace',
      path: treeKeyToPointer(key) as string,
      value: newValue as JSONValue,
    });
  }

  const removes = ops.filter(o => o.op === 'remove').sort((a, b) => b.path.localeCompare(a.path));
  const adds = ops.filter(o => o.op === 'add').sort((a, b) => a.path.localeCompare(b.path));
  const replaces = ops.filter(o => o.op !== 'remove' && o.op !== 'add').sort((a, b) => a.path.localeCompare(b.path));

  return [...removes, ...adds, ...replaces];
}

function isCovered(key: string, covered: Set<string>): boolean {
  const segments = key.split('\x00');
  for (let depth = 1; depth < segments.length; depth++) {
    const prefix = segments.slice(0, depth).join('\x00') + '\x00';
    if (covered.has(prefix)) return true;
  }
  return false;
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Produce an RFC 6902 patch that transforms the document at `keyA` into
 * the document at `keyB`, both on the same adapter.
 *
 * Uses chunkHash pruning to skip unchanged subtrees — O(changed nodes) reads
 * in the common case. Returns "[]" if the documents are identical.
 */
export async function diff(
  keyA: KeyString,
  keyB: KeyString,
  adapter: StorageAdapter,
): Promise<JSONPatchDocument> {
  const [blobA, blobB] = await Promise.all([
    adapter.readBlob(rootKey(keyA)),
    adapter.readBlob(rootKey(keyB)),
  ]);

  const rootA = decodeRoot(keyA, blobA, adapter);
  const rootB = decodeRoot(keyB, blobB, adapter);

  if (arraysEqual(rootA.entryHash, rootB.entryHash)) return toPatch('[]');

  const caches: DiffCaches = { a: newNodeCache(), b: newNodeCache() };

  const changes: EntryChanges = {
    added: new Map(),
    removed: new Set(),
    modified: new Map(),
  };

  await walkChanges(rootA.chunkHash, rootB.chunkHash, keyA, keyB, adapter, changes, caches);

  if (changes.added.size === 0 && changes.removed.size === 0 && changes.modified.size === 0) {
    return toPatch('[]');
  }

  const ops = await changesToOps(changes, rootA.chunkHash, rootB.chunkHash, keyA, keyB, adapter, caches);
  return toPatch(JSON.stringify(ops));
}
