declare const brand: unique symbol;
type Brand<T, B extends string> = T & { readonly [brand]: B };

// ─── Primitive branded types ──────────────────────────────────────────────────

export type KeyString = Brand<string, 'Key'>;
export type JSONValue =
  | string
  | number
  | boolean
  | null
  | { [x: string]: JSONValue }
  | JSONValue[];
export type JSONBlob = Brand<string, 'JSONBlob'>;
/**
 * What an adapter stores: either a JSON string (the root pointer, calibration
 * state) or raw bytes (tree nodes).
 *
 * Nodes used to be base64-encoded so that everything could be a string, which
 * cost a flat 33% on every byte written, read and billed. Both targets this
 * library exists for store bytes natively -- GCS objects and IndexedDB values
 * -- so adapters take bytes directly and only genuinely textual blobs stay
 * strings. An adapter may hand textual blobs back as UTF-8 bytes.
 */
export type StoredBlob = JSONBlob | Uint8Array;
export type JSONPatchDocument = Brand<string, 'JSONPatchDocument'>;
export type JSONPointer = Brand<string, 'JSONPointer'>;
export type ContentHash = Brand<string, 'ContentHash'>;

// ─── Array marker ─────────────────────────────────────────────────────────────

declare const arrayMarkerBrand: unique symbol;
export interface ArrayMarker {
  readonly [arrayMarkerBrand]: true;
}

/**
 * Sentinel stored at an array's own tree key to record that the container is an
 * array rather than an object. Serialised as a msgpack extension type, which no
 * JSON value can produce, so it is unambiguous — and because it lives inside
 * `valueMsgpack` it contributes to `entryHash`, making container shape part of
 * the content identity.
 */
export const ARRAY_MARKER = Object.freeze({}) as unknown as ArrayMarker;

/** A value as stored in a leaf entry: any JSON value, or the array marker. */
export type StoredValue = JSONValue | ArrayMarker;

// ─── Internal cast helpers (no validation) ───────────────────────────────────

export const toKey = (s: string): KeyString => s as KeyString;
export const toBlob = (s: string): JSONBlob => s as JSONBlob;
export const toHash = (s: string): ContentHash => s as ContentHash;
export const toPatch = (s: string): JSONPatchDocument => s as JSONPatchDocument;
export const toPointer = (s: string): JSONPointer => s as JSONPointer;

// ─── Storage adapter ─────────────────────────────────────────────────────────

export interface StorageAdapter {
  persistBlob(key: KeyString, value: StoredBlob): Promise<void>;
  readBlob(key: KeyString): Promise<StoredBlob>;
  deleteBlob(key: KeyString): Promise<void>;
  /** Optional batch read, used to skip writing chunks that already exist. */
  readBlobs?(keys: KeyString[]): Promise<Map<KeyString, StoredBlob>>;
  /**
   * Optional prefix listing. Required by `gc()`, which has no other way to find
   * blobs that are no longer referenced. Both IndexedDB (key ranges) and GCS
   * (prefix queries) support this.
   */
  listBlobs?(prefix: string): Promise<KeyString[]>;
  /**
   * Optional compare-and-swap pair, used to commit the root pointer. With it, a
   * writer whose base version has been replaced gets a
   * `ConcurrentModificationError` instead of silently discarding the other
   * writer's change. Implement both or neither.
   */
  readBlobVersioned?(key: KeyString): Promise<VersionedBlob>;
  /**
   * Write only if the blob is still at `expectedVersion`; `null` means it must
   * not exist. Throws `ConcurrentModificationError` otherwise.
   */
  persistBlobIf?(key: KeyString, value: StoredBlob, expectedVersion: string | null): Promise<void>;
  /**
   * Optional: like `listBlobs`, with each blob's version and age. Required, with
   * `deleteBlobIf`, by `sharedChunks`, whose `gc` runs alongside writers.
   */
  listBlobVersions?(prefix: string): Promise<BlobVersion[]>;
  /** Delete the blob only if it is still at `expectedVersion`; says whether it did. */
  deleteBlobIf?(key: KeyString, expectedVersion: string): Promise<boolean>;
}

export interface BlobVersion {
  key: KeyString;
  version: string;
  /** When this version was written, in unix ms. */
  updatedAt: number;
}

export interface VersionedBlob {
  value: StoredBlob;
  /** Opaque token that changes on every write, e.g. a GCS object generation. */
  version: string;
}

// ─── Calibration ─────────────────────────────────────────────────────────────

export interface PartitionerState {
  /** Measured fixed cost of one read, in milliseconds. */
  overheadLatency: number;
  /** Measured marginal cost of reading one further KB, in milliseconds. */
  perKbLatency: number;
  /** Target size of a tree node blob, in bytes — the only tuned parameter. */
  chunkSize: number;
  calibratedAt: string;
  detectedBackend: 'indexeddb' | 'gcp' | 'unknown';
}

// ─── Constructor options ──────────────────────────────────────────────────────

export interface PartitionerOptions {
  adapter: StorageAdapter;
  initialState?: Partial<PartitionerState>;
  calibrationTtlMs?: number;
  writeRetries?: number;
  /**
   * Keep chunks that a `put` replaced instead of deleting them immediately.
   *
   * Deleting straight away can break a reader that is midway through the old
   * version of the tree — another tab, or a peer that read the root pointer a
   * moment ago. Retaining them trades storage for that safety; `gc(key)`
   * reclaims them once readers have moved on. Defaults to false.
   */
  retainStaleChunks?: boolean;
  /**
   * Let documents whose keys differ only after the last slash, such as
   * `acct1/local` and `acct1/ancestor`, share their chunks. Identical content is
   * then stored once, and `snapshot` copies a document with one small write.
   *
   * Nothing but `gc` ever deletes chunks in this mode, so it has to be run now
   * and then. Every store that opens these documents must set this option: one
     * that does not gets a `SharedChunksMismatchError`.
   */
  sharedChunks?: boolean;
  /**
   * Optional document-level transform applied to the value before it is
   * flattened and stored. `decoder` is the inverse, applied after the
   * document is reconstructed from the tree on `get()`.
   *
   * When set, `diff()` and `patch()` operate on the *encoded* stored form, so
   * patches produced by `diff()` reference encoded paths (e.g. `/$abc/_name`).
   * Manual RFC 6902 patches passed to `patch()` must also use encoded paths.
   * Pointers passed to `get(key, pointer)` must reference the encoded form.
   */
  encoder?: (doc: JSONValue) => JSONValue;
  decoder?: (doc: JSONValue) => JSONValue;
}

// ─── Internal node types ──────────────────────────────────────────────────────

export interface LeafEntry {
  key: string;
  valueMsgpack: Uint8Array;
}

export interface LeafNode {
  type: 0x02;
  chunkHash: Uint8Array; // 32 bytes, BLAKE3 of serialised node bytes
  entryHash: Uint8Array; // 32 bytes, XOR-folded BLAKE3 of leaf entries
  entries: LeafEntry[];
}

export interface InternalNode {
  type: 0x01;
  chunkHash: Uint8Array;
  entryHash: Uint8Array;
  level: number;
  /**
   * Last key covered by each child, one per child. A child holds every key up to
   * and including its entry here, which routes lookups; it is also the key the
   * child's chunk closed on, which the level above groups by.
   */
  keys: string[];
  /** chunkHash of each child. */
  children: Uint8Array[];
  /**
   * entryHash of each child, one per child.
   *
   * Carrying these lets `patch` split a node, or drop an emptied one, using only
   * the node in hand: a new node's entryHash is the XOR of its children's, so no
   * sibling has to be fetched to recompute it. Without them, re-chunking during
   * a patch would cost a read per sibling.
   */
  childEntryHashes: Uint8Array[];
}

export interface RootPointer {
  format: number; // on-disk format version — see FORMAT_VERSION
  chunkHash: Uint8Array; // chunkHash of the root node blob
  entryHash: Uint8Array; // chunk-size-independent fingerprint
  chunkSize: number;
  calibratedAt: number; // unix ms
  shared: boolean; // whether the chunks are stored with the group's — see sharedChunks
}

export type TreeNode = LeafNode | InternalNode;

// ─── Constants ────────────────────────────────────────────────────────────────

/**
 * On-disk format version, written into every root pointer.
 *
 * v2 made container shape explicit (see ARRAY_MARKER), fixed array indices to be
 * dense, and stopped double-escaping pointer segments. v3 added per-child entry
 * hashes and first keys to internal nodes so `patch` can re-chunk incrementally.
 * v5 records in the root pointer whether a document uses `sharedChunks`.
 * Earlier trees are not readable.
 */
export const FORMAT_VERSION = 5;

export const ROOT_PREFIX = '__root__/';
export const CHUNK_PREFIX = 'chunks/';
export const CALIBRATION_KEY = toKey('__calibration__');
/**
 * Rough encoded size of one leaf entry, used to derive fanout from chunkSize.
 *
 * Keys are front-coded against their predecessor (see `frontCode`), so an
 * entry costs its key's *suffix* plus its value, not its whole path. Measured
 * across the test corpus that lands near 30 bytes; the constant only has to be
 * the right order of magnitude, because `MAX_CHUNK_FACTOR` bounds the tail.
 *
 * Measured at 17.1 bytes/entry over a 17,603-entry document; with this value
 * the median chunk lands within a few percent of `chunkSize`.
 */
export const AVG_ENTRY_SIZE = 16;

/**
 * Hard ceiling on a chunk, as a multiple of the target chunk size.
 *
 * Boundaries are content-defined, so run lengths are geometric and unbounded:
 * before this cap a 32 KB target produced a 235 KB chunk, and a 256 KB target
 * produced a 1.1 MB one. Since every patch rewrites whole chunks, that tail is
 * what decides the cost of a small edit.
 *
 * The accumulator resets at every content-defined boundary, so the forced
 * splits inside a run depend only on that run's contents -- never on where the
 * run sits in the document -- which is what keeps the layout canonical.
 *
 * At this factor the cap closes 11-21% of chunks, so the content-defined
 * boundary still decides the large majority and the cap only trims the tail.
 */
export const MAX_CHUNK_FACTOR = 2;
export const DEFAULT_CHUNK_SIZE = 4096;
export const DEFAULT_CALIBRATION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
