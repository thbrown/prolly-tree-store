import type { StorageAdapter, KeyString, TreeNode, RootPointer, VersionedBlob } from './types.js';
import { ROOT_PREFIX, CHUNK_PREFIX, toKey } from './types.js';
import { toHex } from './hashing.js';
import { decodeNode, blobToNodeBytes, encodeRootPointer } from './serialization.js';

export { toHex };
export { hexToBytes } from './hashing.js';

export function rootKey(docKey: KeyString): KeyString {
  return toKey(ROOT_PREFIX + (docKey as string));
}

/** Key prefix under which all of a document's chunk blobs live. */
export function chunkPrefix(docKey: KeyString): string {
  return `${CHUNK_PREFIX}${docKey as string}/`;
}

export function chunkKey(docKey: KeyString, chunkHashBytes: Uint8Array): KeyString {
  const hex = toHex(chunkHashBytes);
  return toKey(`${chunkPrefix(docKey)}${hex.slice(0, 2)}/${hex}`);
}

/** Read a root pointer blob, with the version to commit against if there is one. */
export async function readRootBlob(
  docKey: KeyString,
  adapter: StorageAdapter
): Promise<{ value: VersionedBlob['value']; version?: string }> {
  return adapter.readBlobVersioned
    ? adapter.readBlobVersioned(rootKey(docKey))
    : { value: await adapter.readBlob(rootKey(docKey)) };
}

/**
 * Commit a root pointer over the version the caller read (`null` if there was
 * none). Unconditional on adapters without compare-and-swap.
 */
export async function commitRoot(
  docKey: KeyString,
  root: RootPointer,
  baseVersion: string | null | undefined,
  adapter: StorageAdapter
): Promise<void> {
  const blob = encodeRootPointer(root);
  if (adapter.persistBlobIf && baseVersion !== undefined) {
    await adapter.persistBlobIf(rootKey(docKey), blob, baseVersion);
  } else {
    await adapter.persistBlob(rootKey(docKey), blob);
  }
}

/**
 * Per-operation cache of decoded nodes, keyed by hex chunk hash.
 *
 * A single `get` or `patch` walks the tree several times — resolving the
 * pointer, reading the target subtree, then rewriting the path — and those walks
 * share every node above the leaf. Nodes are content-addressed and immutable, so
 * caching them for the duration of one operation is always safe, and it turns
 * repeated walks into one read per node. Callers must not mutate what they get
 * back; the read paths all copy before changing anything.
 *
 * Holds promises rather than nodes so that concurrent walks reaching the same
 * node share one read instead of each issuing their own.
 */
export type NodeCache = Map<string, Promise<TreeNode>>;

export const newNodeCache = (): NodeCache => new Map();

export async function fetchNode(
  chunkHashBytes: Uint8Array,
  docKey: KeyString,
  adapter: StorageAdapter,
  cache?: NodeCache
): Promise<TreeNode> {
  const read = async () =>
    decodeNode(blobToNodeBytes(await adapter.readBlob(chunkKey(docKey, chunkHashBytes))), chunkHashBytes);
  if (!cache) return read();

  const hex = toHex(chunkHashBytes);
  let node = cache.get(hex);
  if (!node) cache.set(hex, (node = read()));
  return node;
}
