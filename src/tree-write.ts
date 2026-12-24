import type {
  StorageAdapter,
  KeyString,
  JSONValue,
  ContentHash,
  PartitionerState,
  RootPointer,
  InternalNode,
} from './types.js';
import { DEFAULT_CHUNK_SIZE, FORMAT_VERSION } from './types.js';
import { flattenEntries } from './encoding.js';
import { buildNodes } from './prolly.js';
import type { Child } from './prolly.js';
import { nodeBytesToBlob, decodeRootPointer, decodeNode, blobToNodeBytes } from './serialization.js';
import { entryHashToContentHash, toHex, hexToBytes } from './hashing.js';
import { rootKey, chunkKey, chunkPrefix, isChunkUnder, readRootBlob, commitRoot } from './tree-utils.js';
import { BlobNotFoundError, UnsupportedFormatError } from './errors.js';

/**
 * Walk the tree rooted at `nodeHash` and collect every chunk hex hash into `out`.
 * Used to find the full set of blobs owned by a document before cleanup.
 */
export async function collectAllChunkHexes(
  nodeHash: Uint8Array,
  docKey: KeyString,
  adapter: StorageAdapter,
  out: Set<string>
): Promise<void> {
  const hex = toHex(nodeHash);
  if (out.has(hex)) return;
  out.add(hex);

  const blob = await adapter.readBlob(chunkKey(docKey, nodeHash));
  const node = decodeNode(blobToNodeBytes(blob), nodeHash);

  if (node.type === 0x01) {
    // Level-1 children are leaves, which reference nothing: their hashes are
    // all that is needed, so the bulk of the document is never fetched.
    if (node.level === 1) {
      for (const child of node.children) out.add(toHex(child));
      return;
    }
    await Promise.all(
      (node as InternalNode).children.map(ch => collectAllChunkHexes(ch, docKey, adapter, out))
    );
  }
}

/** Longest `put` computes before letting anything else on the thread run, in ms. */
const MAX_BLOCKING_MS = 25;

/**
 * Resolves on a later turn of the event loop, so that rendering, input and other
 * requests get a chance to run. Unlike a timer, a message is not slowed down in
 * a background tab.
 */
function nextTurn(): Promise<void> {
  return new Promise(resolve => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => { port1.close(); resolve(); };
    port2.postMessage(null);
  });
}

/** Bytes of finished chunks `put` lets queue for storage before it waits. */
const MAX_IN_FLIGHT_BYTES = 16 * 1024 * 1024;

/**
 * Runs writes concurrently while bounding the bytes held for them, so a large
 * document is written as it is built rather than collected first.
 */
class WriteQueue {
  private readonly pending = new Set<Promise<void>>();
  private bytes = 0;
  private failure: { error: unknown } | null = null;

  async add(size: number, write: () => Promise<void>): Promise<void> {
    this.bytes += size;
    const task: Promise<void> = write()
      .catch(error => { this.failure ??= { error }; })
      .finally(() => { this.bytes -= size; this.pending.delete(task); });
    this.pending.add(task);
    while (this.bytes > MAX_IN_FLIGHT_BYTES && !this.failure) await Promise.race(this.pending);
    if (this.failure) await this.drain();
  }

  /** Wait for every write to settle, then report the first failure if any. */
  async drain(): Promise<void> {
    await Promise.all(this.pending);
    if (this.failure) throw this.failure.error;
  }
}

/**
 * Store a full document at `key`, replacing any existing value.
 * Returns the new entry hash (chunk-size independent fingerprint).
 *
 * Chunks are namespaced under `chunks/{key}/` so they are exclusively owned
 * by this document. Stale chunks from the previous version are deleted after
 * the new root pointer is committed.
 *
 * Chunks are written while the tree is still being built, so a `put` that fails
 * part-way can leave some behind for `gc`. The stored document is untouched
 * until the root pointer is committed. `value` must not be modified until the
 * returned promise settles.
 */
export async function put(
  key: KeyString,
  value: JSONValue,
  adapter: StorageAdapter,
  state?: Partial<PartitionerState>,
  retainStaleChunks = false
): Promise<ContentHash> {
  const chunkSize = state?.chunkSize ?? DEFAULT_CHUNK_SIZE;

  // The chunks of the version being replaced. Those the new version shares need
  // no write, and those it does not are deleted after the commit. Only internal
  // nodes are read to find them. Chunks left over from any other version are
  // written again rather than relied on: `gc` may be about to delete them.
  let oldChunkHexes = new Set<string>();
  let baseVersion: string | null | undefined = null;
  try {
    const base = await readRootBlob(key, adapter);
    baseVersion = base.version;
    const oldRootPtr = decodeRootPointer(base.value);
    await collectAllChunkHexes(oldRootPtr.chunkHash, key, adapter, oldChunkHexes);
  } catch (e) {
    // No existing document, or one that cannot be walked and is being replaced.
    // Any other failure must surface: it says nothing about what is stored.
    if (!(e instanceof BlobNotFoundError || e instanceof UnsupportedFormatError)) throw e;
    // A walk cut short by a missing chunk has already listed that chunk.
    oldChunkHexes = new Set();
  }

  const writes = new WriteQueue();
  const newChunkHexes = new Set<string>();
  let root!: Child;
  let turnStarted = performance.now();
  for (const { child, bytes } of buildNodes(flattenEntries(value), chunkSize)) {
    if (performance.now() - turnStarted > MAX_BLOCKING_MS) {
      await nextTurn();
      turnStarted = performance.now();
    }
    root = child;
    const hex = toHex(child.chunkHash);
    newChunkHexes.add(hex);
    if (oldChunkHexes.has(hex)) continue;
    await writes.add(bytes.length, () =>
      adapter.persistBlob(chunkKey(key, child.chunkHash), nodeBytesToBlob(bytes)));
  }
  await writes.drain();

  // Write the root pointer
  const rootPointer: RootPointer = {
    format: FORMAT_VERSION,
    chunkHash: root.chunkHash,
    entryHash: root.entryHash,
    chunkSize,
    calibratedAt: Date.now(),
  };
  await commitRoot(key, rootPointer, baseVersion, adapter);

  // Delete chunks that belonged to the old tree but not the new one
  if (!retainStaleChunks) {
    await Promise.all(
      [...oldChunkHexes]
        .filter(hex => !newChunkHexes.has(hex))
        .map(hex => adapter.deleteBlob(chunkKey(key, hexToBytes(hex))))
    );
  }

  return entryHashToContentHash(root.entryHash);
}

/**
 * Reclaim chunk blobs under `key` that the current tree no longer references.
 *
 * Needed because a crash between writing chunks and committing the root pointer
 * leaves the written chunks behind, and because `retainStaleChunks` defers
 * reclamation on purpose. Requires `listBlobs` on the adapter: orphans are by
 * definition unreachable from the root, so there is no other way to find them.
 *
 * Returns the number of blobs deleted.
 */
export async function gc(key: KeyString, adapter: StorageAdapter): Promise<number> {
  if (!adapter.listBlobs) {
    throw new Error(
      'gc() requires the storage adapter to implement listBlobs(prefix)'
    );
  }

  const prefix = chunkPrefix(key);
  const stored = (await adapter.listBlobs(prefix)).filter(k => isChunkUnder(prefix, k as string));

  let rootPtr: RootPointer;
  try {
    rootPtr = decodeRootPointer(await adapter.readBlob(rootKey(key)));
  } catch (e) {
    // Only a definite "not found" means the chunks are unreachable. Treating a
    // timeout or a 503 the same way would delete a live document.
    if (!(e instanceof BlobNotFoundError)) throw e;
    await Promise.all(stored.map(blobKey => adapter.deleteBlob(blobKey)));
    return stored.length;
  }

  const reachable = new Set<string>();
  await collectAllChunkHexes(rootPtr.chunkHash, key, adapter, reachable);

  const reachableKeys = new Set(
    [...reachable].map(hex => chunkKey(key, hexToBytes(hex)) as string)
  );
  const orphans = stored.filter(blobKey => !reachableKeys.has(blobKey as string));

  await Promise.all(orphans.map(blobKey => adapter.deleteBlob(blobKey)));
  return orphans.length;
}

/**
 * Delete a document and all of its chunk blobs.
 *
 * Chunks are scoped to this document's key prefix, so deletion is always
 * safe — no other document can reference them.
 * No-ops silently if the document does not exist.
 */
export async function remove(
  key: KeyString,
  adapter: StorageAdapter
): Promise<void> {
  const rKey = rootKey(key);
  let rootPtr: RootPointer;
  try {
    rootPtr = decodeRootPointer(await adapter.readBlob(rKey));
  } catch (e) {
    if (!(e instanceof BlobNotFoundError)) throw e;
    return; // Key doesn't exist — no-op
  }

  // Walk the tree to collect all chunk hashes
  const chunkHexes = new Set<string>();
  await collectAllChunkHexes(rootPtr.chunkHash, key, adapter, chunkHexes);

  // Root first: an interruption then leaves orphans for `gc`, not a root that
  // points at missing chunks.
  await adapter.deleteBlob(rKey);
  await Promise.all(
    [...chunkHexes].map(hex => adapter.deleteBlob(chunkKey(key, hexToBytes(hex))))
  );
}

