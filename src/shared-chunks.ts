/**
 * Documents that share one set of chunks.
 *
 * With `sharedChunks`, documents whose keys differ only after the last slash —
 * `acct1/local` and `acct1/ancestor` — form a group and store their chunks
 * together. Identical content is stored once, and copying a document is a single
 * root pointer write.
 *
 * A chunk may then be in use by any document in the group, so writers never
 * delete chunks. `gc` does, for the whole group at once, and stays safe against
 * concurrent writers on these terms:
 *
 * - Writers rewrite every chunk they did not find in the version they are
 *   replacing, even if it is already stored, which renews its age. Chunks they
 *   did find there need no renewal: if that version has been replaced since, the
 *   compare-and-swap on the root pointer rejects the write.
 * - `gc` leaves chunks younger than a grace period alone, since the root pointer
 *   that will reference them may not be committed yet, and deletes only the
 *   exact version of a chunk that it listed.
 * - `snapshot` writes no chunks, so age does not protect it. Instead `gc` acts
 *   only if no root pointer in the group changed over a settling period longer
 *   than a snapshot takes: one that was already under way would have shown up.
 */
import type { ContentHash, KeyString, StorageAdapter, VersionedBlob } from './types.js';
import { CHUNK_PREFIX, ROOT_PREFIX, toKey } from './types.js';
import { BlobNotFoundError, ConcurrentModificationError, UnsupportedFormatError } from './errors.js';
import { decodeRootPointer } from './serialization.js';
import { entryHashToContentHash } from './hashing.js';
import { SHARES_CHUNKS, decodeRoot, isChunkUnder, rootKey } from './tree-utils.js';
import { collectAllChunkHexes } from './tree-write.js';

const SHARED_PREFIX = 'shared/';
/** Length of the `/{xx}/{64-char-hex}` that ends every chunk key. */
const CHUNK_SUFFIX_LENGTH = 68;

export const DEFAULT_GRACE_MS = 60 * 60 * 1000;
export const DEFAULT_SETTLE_MS = 10_000;
const MAX_ATTEMPTS = 5;

type SharedCapable = StorageAdapter & Required<Pick<StorageAdapter,
  'listBlobs' | 'readBlobVersioned' | 'persistBlobIf' | 'listBlobVersions' | 'deleteBlobIf'>>
  & { [SHARES_CHUNKS]?: true };

/** The part of a document key that names its group: everything before the last slash. */
export function groupOf(docKey: KeyString): string {
  const key = docKey as string;
  const slash = key.lastIndexOf('/');
  if (slash <= 0 || slash === key.length - 1) {
    throw new Error(`With sharedChunks, document keys must look like "group/name" (got "${key}")`);
  }
  return key.slice(0, slash);
}

/** Wrap an adapter so that a document's chunk keys resolve to its group's. */
export function withSharedChunks(adapter: StorageAdapter): SharedCapable {
  const required = [
    'listBlobs', 'readBlobVersioned', 'persistBlobIf', 'listBlobVersions', 'deleteBlobIf',
  ] as const;
  const missing = required.filter(name => !adapter[name]);
  if (missing.length > 0) {
    throw new Error(`sharedChunks requires the storage adapter to implement ${missing.join(', ')}`);
  }
  const a = adapter as SharedCapable;

  const locate = (key: KeyString): KeyString => {
    const k = key as string;
    if (!k.startsWith(CHUNK_PREFIX)) return key;
    const docKey = toKey(k.slice(CHUNK_PREFIX.length, -CHUNK_SUFFIX_LENGTH));
    return toKey(SHARED_PREFIX + groupOf(docKey) + k.slice(-CHUNK_SUFFIX_LENGTH));
  };

  return {
    [SHARES_CHUNKS]: true,
    persistBlob: (key, value) => a.persistBlob(locate(key), value),
    readBlob: key => a.readBlob(locate(key)),
    deleteBlob: key => a.deleteBlob(locate(key)),
    listBlobs: prefix => a.listBlobs(prefix),
    listBlobVersions: prefix => a.listBlobVersions(prefix),
    readBlobVersioned: key => a.readBlobVersioned(locate(key)),
    persistBlobIf: (key, value, version) => a.persistBlobIf(locate(key), value, version),
    deleteBlobIf: (key, version) => a.deleteBlobIf(locate(key), version),
  };
}

async function readRootIfExists(
  key: KeyString,
  adapter: SharedCapable
): Promise<VersionedBlob | null> {
  try {
    return await adapter.readBlobVersioned(rootKey(key));
  } catch (e) {
    if (e instanceof BlobNotFoundError) return null;
    throw e;
  }
}

/**
 * Read a root pointer that is about to be replaced or deleted, if there is one.
 * Fails if the document does not share chunks, since nothing would clean them up.
 */
async function readReplaceableRoot(
  key: KeyString,
  adapter: SharedCapable
): Promise<VersionedBlob | null> {
  const blob = await readRootIfExists(key, adapter);
  try {
    if (blob) decodeRoot(key, blob.value, adapter);
  } catch (e) {
    if (!(e instanceof UnsupportedFormatError)) throw e; // Too old to use anyway
  }
  return blob;
}

/** Delete a document but not its chunks, which `gc` does once nothing uses them. */
export async function removeShared(key: KeyString, adapter: SharedCapable): Promise<void> {
  if (await readReplaceableRoot(key, adapter)) await adapter.deleteBlob(rootKey(key));
}

/** Make `to` identical to `from` by pointing it at the same tree. */
export async function snapshot(
  from: KeyString,
  to: KeyString,
  adapter: SharedCapable,
  expectedHash?: ContentHash
): Promise<ContentHash> {
  if (groupOf(from) !== groupOf(to)) {
    throw new Error(`snapshot: "${from}" and "${to}" are in different groups and share no chunks`);
  }

  for (let attempt = 1; ; attempt++) {
    const started = Date.now();
    const [source, target] = await Promise.all([
      adapter.readBlobVersioned(rootKey(from)),
      readReplaceableRoot(to, adapter),
    ]);
    const hash = entryHashToContentHash(decodeRoot(from, source.value, adapter).entryHash);
    if (expectedHash !== undefined && hash !== expectedHash) {
      throw new ConcurrentModificationError(from);
    }
    if (from === to) return hash;

    await adapter.persistBlobIf(rootKey(to), source.value, target?.version ?? null);

    // `gc` relies on this being quick. If it was not, a collection may have
    // missed it, so make sure the source still vouches for these chunks.
    if (Date.now() - started < DEFAULT_SETTLE_MS / 2) return hash;
    const now = await readRootIfExists(from, adapter);
    if (now?.version === source.version) return hash;
    if (attempt === MAX_ATTEMPTS) throw new ConcurrentModificationError(from);
  }
}

interface GroupRoots {
  roots: Array<{ key: KeyString; blob: VersionedBlob }>;
  /** Identifies this exact set of documents at these exact versions. */
  state: string;
}

async function readGroupRoots(group: string, adapter: SharedCapable): Promise<GroupRoots> {
  const prefix = `${ROOT_PREFIX}${group}/`;
  const keys = (await adapter.listBlobs(prefix))
    .map(k => (k as string).slice(ROOT_PREFIX.length))
    .filter(k => !k.slice(group.length + 1).includes('/')) // `group/x/y` is in group `group/x`
    .sort();
  const read = await Promise.all(keys.map(async k => {
    const blob = await readRootIfExists(toKey(k), adapter);
    return blob && { key: toKey(k), blob };
  }));
  const roots = read.filter(root => root !== null);
  return { roots, state: JSON.stringify(roots.map(r => [r.key, r.blob.version])) };
}

/**
 * Delete the chunks no document in `key`'s group references, and return how many.
 *
 * Throws `ConcurrentModificationError`, having deleted nothing, if the group is
 * too busy to get a settled view of.
 */
export async function gcGroup(
  key: KeyString,
  adapter: SharedCapable,
  graceMs: number = DEFAULT_GRACE_MS,
  settleMs: number = DEFAULT_SETTLE_MS
): Promise<number> {
  const group = groupOf(key);
  const prefix = `${SHARED_PREFIX}${group}/`;

  const cutoff = Date.now() - graceMs;
  const candidates = (await adapter.listBlobVersions(prefix))
    .filter(blob => blob.updatedAt <= cutoff && isChunkUnder(prefix, blob.key as string));
  if (candidates.length === 0) return 0;

  let before = await readGroupRoots(group, adapter);
  for (let attempt = 1; ; attempt++) {
    const [reachable] = await Promise.all([
      collectReachable(before, adapter),
      new Promise(resolve => setTimeout(resolve, settleMs)),
    ]);
    const after = await readGroupRoots(group, adapter);

    if (after.state === before.state) {
      // Nothing moved in between, so a chunk missing now is really missing.
      if (reachable instanceof BlobNotFoundError) throw reachable;
      const deleted = await Promise.all(candidates
        .filter(blob => !reachable.has((blob.key as string).slice(-64)))
        .map(blob => adapter.deleteBlobIf(blob.key, blob.version)));
      return deleted.filter(Boolean).length;
    }
    if (attempt === MAX_ATTEMPTS) throw new ConcurrentModificationError(key);
    before = after;
  }
}

/** Every chunk the roots reference, or the error if one of them is missing. */
async function collectReachable(
  { roots }: GroupRoots,
  adapter: SharedCapable
): Promise<Set<string> | BlobNotFoundError> {
  const reachable = new Set<string>();
  try {
    // One set for all of them: a subtree the group shares is walked only once.
    await Promise.all(roots.map(async ({ key, blob }) => {
      const root = decodeRootPointer(blob.value);
      // Documents stored without sharedChunks have chunks of their own
      if (root.shared) await collectAllChunkHexes(root.chunkHash, key, adapter, reachable);
    }));
    return reachable;
  } catch (e) {
    if (e instanceof BlobNotFoundError) return e;
    throw e;
  }
}
