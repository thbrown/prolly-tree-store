import type {
  StorageAdapter,
  KeyString,
  JSONValue,
  ContentHash,
  RootPointer,
  JSONPointer,
} from './types.js';
import { toKey } from './types.js';
import { BlobNotFoundError } from './errors.js';
import { decodeValue } from './serialization.js';
import { entryHashToContentHash } from './hashing.js';
import { Unflattener, relativeKey } from './encoding.js';
import { MAX_BLOCKING_MS, nextTurn } from './scheduling.js';
import { resolvePointer } from './pointer.js';
import { treeReader, scanPrefix } from './prefix-scan.js';
import { newNodeCache } from './tree-utils.js';
import type { NodeCache } from './tree-utils.js';
import { rootKey, decodeRoot } from './tree-utils.js';

async function fetchRootPointer(
  key: KeyString,
  adapter: StorageAdapter
): Promise<RootPointer> {
  const blob = await adapter.readBlob(rootKey(key));
  return decodeRoot(key, blob, adapter);
}

/**
 * Return the entry-hash (chunk-size-independent fingerprint) of the document at `key`.
 * Only fetches the root pointer blob — never fetches leaf or internal nodes.
 */
export async function getRootHash(
  key: KeyString,
  adapter: StorageAdapter
): Promise<ContentHash> {
  const root = await fetchRootPointer(key, adapter);
  return entryHashToContentHash(root.entryHash);
}

/**
 * Rebuild the JSON value stored at `treeKey`, or undefined if nothing is there.
 * Fetches only the nodes covering that key's subtree.
 */
export async function readSubtree(
  rootHash: Uint8Array,
  treeKey: string,
  docKey: KeyString,
  adapter: StorageAdapter,
  cache?: NodeCache
): Promise<JSONValue | undefined> {
  const entries = await scanPrefix(rootHash, treeKey, docKey, adapter, cache);
  if (entries.length === 0) return undefined;

  const unflattener = new Unflattener();
  let blockedSince = performance.now();
  for (const [i, entry] of entries.entries()) {
    unflattener.add(relativeKey(entry.key, treeKey), decodeValue(entry.valueMsgpack));
    if (i % 256 === 255 && performance.now() - blockedSince > MAX_BLOCKING_MS) {
      await nextTurn();
      blockedSince = performance.now();
    }
  }
  return unflattener.finish();
}

/**
 * Retrieve a full document or the sub-value at `pointer`.
 *
 * Without `pointer` (or with an empty one): returns the entire stored document.
 * With `pointer`: resolves it against the stored container shapes (so a numeric
 * segment indexes an array only where an array is actually stored) and walks
 * only the subtree covering that key.
 */
export async function get(
  key: KeyString,
  adapter: StorageAdapter,
  pointer?: JSONPointer
): Promise<JSONValue> {
  const rootPtr = await fetchRootPointer(key, adapter);

  if (pointer === undefined || (pointer as string) === '') {
    const value = await readSubtree(rootPtr.chunkHash, '', key, adapter);
    return value === undefined ? {} : value;
  }

  // Resolving the pointer and reading the target share every node above the
  // leaf, so one cache serves both walks.
  const cache = newNodeCache();
  const reader = treeReader(rootPtr.chunkHash, key, adapter, cache);
  const resolved = await resolvePointer(pointer, reader);

  const value = await readSubtree(rootPtr.chunkHash, resolved.treeKey, key, adapter, cache);
  if (value === undefined) {
    throw new BlobNotFoundError(toKey(`${key as string}${pointer as string}`));
  }
  return value;
}
