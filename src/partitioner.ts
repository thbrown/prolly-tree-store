import type {
  PartitionerOptions,
  PartitionerState,
  StorageAdapter,
  JSONValue,
  JSONPatchDocument,
  JSONPointer,
  ContentHash,
  KeyString,
} from './types.js';
import { DEFAULT_CALIBRATION_TTL_MS } from './types.js';
import { BlobNotFoundError, RetryableStorageError } from './errors.js';
import { get as treeGet, getRootHash as treeGetRootHash } from './tree-read.js';
import { put as treePut, remove as treeRemove, gc as treeGc } from './tree-write.js';
import { patch as treePatch } from './tree-patch.js';
import { diff as treeDiff } from './tree-diff.js';
import { diffPage as treeDiffPage } from './diff-page.js';
import type { DiffPage, DiffPageOptions } from './diff-page.js';
import { calibrate, loadState } from './calibration.js';
import { withSharedChunks, snapshot as treeSnapshot, removeShared, gcGroup } from './shared-chunks.js';

function withWriteRetries(adapter: StorageAdapter, retries: number): StorageAdapter {
  const retry = async <T>(fn: () => Promise<T>): Promise<T> => {
    let lastErr: unknown;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try { return await fn(); } catch (e) {
        if (!(e instanceof RetryableStorageError)) throw e;
        lastErr = e;
      }
    }
    throw lastErr;
  };
  return {
    persistBlob: (key, value) => retry(() => adapter.persistBlob(key, value)),
    readBlob: adapter.readBlob.bind(adapter),
    deleteBlob: (key) => retry(() => adapter.deleteBlob(key)),
    ...(adapter.readBlobs ? { readBlobs: adapter.readBlobs.bind(adapter) } : {}),
    ...(adapter.listBlobs ? { listBlobs: adapter.listBlobs.bind(adapter) } : {}),
    ...(adapter.readBlobVersioned
      ? { readBlobVersioned: adapter.readBlobVersioned.bind(adapter) } : {}),
    ...(adapter.persistBlobIf
      ? { persistBlobIf: (key, value, version) => retry(() => adapter.persistBlobIf!(key, value, version)) }
      : {}),
    ...(adapter.listBlobVersions ? { listBlobVersions: adapter.listBlobVersions.bind(adapter) } : {}),
    ...(adapter.deleteBlobIf
      ? { deleteBlobIf: (key, version) => retry(() => adapter.deleteBlobIf!(key, version)) } : {}),
  };
}

export interface GcOptions {
  /**
   * Leave chunks written more recently than this alone, in case the document
   * that will reference them is still being written. Must exceed the longest
   * `put` or `patch`. Defaults to one hour.
   */
  graceMs?: number;
  /**
   * How long the group's documents must go unchanged before anything is deleted.
   * Must exceed the time `snapshot` takes. Defaults to 10 seconds.
   */
  settleMs?: number;
}

const READ_ATTEMPTS = 3;

export class ProllyTreeStore {
  private readonly adapter: StorageAdapter;
  private readonly shared: ReturnType<typeof withSharedChunks> | null;
  private readonly calibrationTtlMs: number;
  private readonly retainStaleChunks: boolean;
  private readonly encoder: ((doc: JSONValue) => JSONValue) | undefined;
  private readonly decoder: ((doc: JSONValue) => JSONValue) | undefined;
  private _state: Readonly<PartitionerState> | null;
  private _calibratePromise: Promise<PartitionerState> | null = null;

  constructor(options: PartitionerOptions) {
    const retries = options.writeRetries ?? 0;
    const adapter = retries > 0 ? withWriteRetries(options.adapter, retries) : options.adapter;
    this.shared = options.sharedChunks ? withSharedChunks(adapter) : null;
    this.adapter = this.shared ?? adapter;
    this.calibrationTtlMs = options.calibrationTtlMs ?? DEFAULT_CALIBRATION_TTL_MS;
    this.retainStaleChunks = options.retainStaleChunks ?? this.shared !== null;
    this.encoder = options.encoder;
    this.decoder = options.decoder;
    this._state = options.initialState
      ? (options.initialState as PartitionerState)
      : null;
  }

  get state(): Readonly<PartitionerState> | null {
    return this._state;
  }

  // ── Calibration ────────────────────────────────────────────────────────────

  async calibrate(): Promise<PartitionerState> {
    const state = await calibrate(this.adapter);
    this._state = state;
    return state;
  }

  private async ensureState(): Promise<PartitionerState> {
    if (this._state) return this._state;

    if (!this._calibratePromise) {
      this._calibratePromise = (async () => {
        const loaded = await loadState(this.adapter, this.calibrationTtlMs);
        const result = loaded ?? await this.calibrate();
        this._calibratePromise = null;
        return result;
      })();
    }

    return this._calibratePromise;
  }

  /**
   * Run an operation again if a chunk disappears under it.
   *
   * That happens when another writer replaces the document, and the version being
   * read is cleaned up, part-way through a walk. Starting over reads the new
   * version. A chunk that is really missing still fails.
   */
  private async onLiveTree<T>(operation: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await operation();
      } catch (e) {
        const lostChunk = e instanceof BlobNotFoundError &&
          /\/[0-9a-f]{2}\/[0-9a-f]{64}$/.test(e.key as string);
        if (!lostChunk || attempt === READ_ATTEMPTS) throw e;
      }
    }
  }

  // ── Document reads ─────────────────────────────────────────────────────────

  async get(key: KeyString, pointer?: JSONPointer): Promise<JSONValue> {
    const result = await this.onLiveTree(() => treeGet(key, this.adapter, pointer));
    return this.decoder ? this.decoder(result) : result;
  }

  async getRootHash(key: KeyString): Promise<ContentHash> {
    return treeGetRootHash(key, this.adapter);
  }

  // ── Document writes ────────────────────────────────────────────────────────

  /**
   * Store a document, replacing any that is already at `key`.
   *
   * With `expectedHash`, throws `ConcurrentModificationError` and changes nothing
   * unless the stored document has that root hash. `null` means there must be none.
   */
  async put(key: KeyString, value: JSONValue, expectedHash?: ContentHash | null): Promise<ContentHash> {
    const state = await this.ensureState();
    return treePut(
      key,
      this.encoder ? this.encoder(value) : value,
      this.adapter,
      state,
      this.retainStaleChunks,
      expectedHash
    );
  }

  /**
   * Apply an RFC 6902 patch.
   *
   * With `expectedHash`, throws `ConcurrentModificationError` and changes nothing
   * unless the stored document still has that root hash.
   */
  async patch(key: KeyString, patches: JSONPatchDocument, expectedHash?: ContentHash): Promise<ContentHash> {
    await this.ensureState();
    return this.onLiveTree(() => treePatch(key, patches, this.adapter, this.retainStaleChunks, expectedHash));
  }

  /**
   * Make the document at `to` identical to the one at `from`, replacing it.
   *
   * Requires `sharedChunks`, and two keys in the same group. Writes one root
   * pointer whatever the size of the document.
   *
   * With `expectedHash`, throws `ConcurrentModificationError` unless `from` still
   * has that root hash — so a version that nobody has looked at is never copied.
   */
  async snapshot(from: KeyString, to: KeyString, expectedHash?: ContentHash): Promise<ContentHash> {
    if (!this.shared) throw new Error('snapshot() requires the sharedChunks option');
    return treeSnapshot(from, to, this.shared, expectedHash);
  }

  // ── Diffing ────────────────────────────────────────────────────────────────

  async diff(keyA: KeyString, keyB: KeyString): Promise<JSONPatchDocument> {
    return this.onLiveTree(() => treeDiff(keyA, keyB, this.adapter));
  }

  /**
   * Like `diff`, in pieces of limited size, for sending over a network.
   *
   * Apply the patches in order; each page's `next` is the following one's `after`.
   * `keyA` null starts from an empty document, `{}`, so a first download and a
   * small update work the same way.
   *
   * Throws `ConcurrentModificationError` if either document has changed since the
   * first page. To avoid that, give the reader its own `snapshot` of each.
   */
  async diffPage(keyA: KeyString | null, keyB: KeyString, options?: DiffPageOptions): Promise<DiffPage> {
    return this.onLiveTree(() => treeDiffPage(keyA, keyB, this.adapter, options));
  }

  // ── Maintenance ────────────────────────────────────────────────────────────

  /**
   * Rebuild the document at `key` in canonical form and return its root hash.
   *
   * `patch` routes mutations straight to the affected leaves and does not
   * re-chunk, so a document edited only by patches drifts away from the chunk
   * layout `put` would produce: leaves grow past `chunkSize` as entries are
   * added. Reads and hashes stay correct — `entryHash` is independent of chunk
   * layout — but oversized leaves cost more to fetch and rewrite. Compacting
   * restores the canonical layout; it reads and rewrites the whole document.
   */
  async compact(key: KeyString): Promise<ContentHash> {
    const state = await this.ensureState();
    const value = await this.onLiveTree(() => treeGet(key, this.adapter));
    return treePut(key, value, this.adapter, state, this.retainStaleChunks);
  }

  /**
   * Delete chunk blobs under `key` that the current tree no longer references,
   * returning how many were removed.
   *
   * Reclaims chunks left behind by an interrupted write, and by `put` when
   * `retainStaleChunks` is set. Requires `listBlobs` on the adapter.
   *
   * With `sharedChunks` this covers every document in `key`'s group, whether or
   * not `key` itself exists, and is safe to run alongside writers. The options
   * apply only then.
   */
  async gc(key: KeyString, options: GcOptions = {}): Promise<number> {
    if (this.shared) return gcGroup(key, this.shared, options.graceMs, options.settleMs);
    return treeGc(key, this.adapter);
  }

  // ── Deletion ───────────────────────────────────────────────────────────────

  async delete(key: KeyString): Promise<void> {
    if (this.shared) return removeShared(key, this.shared);
    return treeRemove(key, this.adapter);
  }

  // ── Helpers ────────────────────────────────────────────────────────────────

  static asKey(raw: string): KeyString {
    if (!raw) throw new Error('Key must not be empty');
    return raw as KeyString;
  }

  static asPointer(raw: string): JSONPointer {
    if (raw !== '' && !raw.startsWith('/')) {
      throw new Error('JSON Pointer must be empty or start with "/"');
    }
    return raw as JSONPointer;
  }
}
