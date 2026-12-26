import type { StorageAdapter, KeyString, ContentHash, TreeNode, RootPointer, VersionedBlob } from './types.js';
import { ROOT_PREFIX, CHUNK_PREFIX, toKey } from './types.js';
import { entryHashToContentHash, toHex } from './hashing.js';
import { decodeNode, blobToNodeBytes, decodeRootPointer, encodeRootPointer } from './serialization.js';
import { ConcurrentModificationError, SharedChunksMismatchError } from './errors.js';

export { toHex };
export { hexToBytes } from './hashing.js';

export function rootKey(docKey: KeyString): KeyString {
  return toKey(ROOT_PREFIX + (docKey as string));
}

/** Key prefix under which all of a document's chunk blobs live. */
export function chunkPrefix(docKey: KeyString): string {
  return `${CHUNK_PREFIX}${docKey as string}/`;
}

/**
 * Whether `blobKey` is a chunk directly under `prefix`.
 *
 * Document keys may contain slashes, so listing `chunks/a/` also returns the
 * chunks of a document named `a/b`. Only what `chunkKey` could have produced for
 * this prefix belongs to it.
 */
export function isChunkUnder(prefix: string, blobKey: string): boolean {
  return blobKey.startsWith(prefix) && /^([0-9a-f]{2})\/\1[0-9a-f]{62}$/.test(blobKey.slice(prefix.length));
}

export function chunkKey(docKey: KeyString, chunkHashBytes: Uint8Array): KeyString {
  const hex = toHex(chunkHashBytes);
  return toKey(`${chunkPrefix(docKey)}${hex.slice(0, 2)}/${hex}`);
}

/** Marks the adapters `withSharedChunks` makes, which keep chunks somewhere else. */
export const SHARES_CHUNKS = Symbol('sharesChunks');

const sharesChunks = (adapter: StorageAdapter): boolean => SHARES_CHUNKS in adapter;

/** Decode a root pointer, making sure its chunks are where `adapter` will look for them. */
export function decodeRoot(
  docKey: KeyString,
  blob: VersionedBlob['value'],
  adapter: StorageAdapter
): RootPointer {
  const root = decodeRootPointer(blob);
  if (root.shared !== sharesChunks(adapter)) {
    throw new SharedChunksMismatchError(docKey, root.shared);
  }
  return root;
}

/**
 * Fail unless a document is at the version the caller expects; `null` means it must not exist.
 * Only for what a write is about to be based on: the commit then fails if that changes.
 */
export function checkExpected(
  docKey: KeyString,
  current: RootPointer | null,
  expectedHash: ContentHash | null | undefined
): void {
  if (expectedHash === undefined) return;
  const hash = current && entryHashToContentHash(current.entryHash);
  if (hash !== expectedHash) throw new ConcurrentModificationError(docKey);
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
  root: Omit<RootPointer, 'shared'>,
  baseVersion: string | null | undefined,
  adapter: StorageAdapter
): Promise<void> {
  const blob = encodeRootPointer({ ...root, shared: sharesChunks(adapter) });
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
