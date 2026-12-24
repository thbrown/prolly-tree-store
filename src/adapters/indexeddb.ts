import type { StorageAdapter, KeyString, StoredBlob, VersionedBlob, BlobVersion } from '../types.js';
import { BlobNotFoundError, ConcurrentModificationError } from '../errors.js';

export interface IndexedDbStorageAdapterOptions {
  /** Name of the IndexedDB database, which this adapter owns. Defaults to `prolly-tree-store`. */
  database?: string;
}

/** One stored blob. Short names: they are repeated in every record. */
interface BlobRecord {
  /** Blob key. */
  k: string;
  /** Version: unique to one write, never reused. */
  n: string;
  /** When it was written, in unix ms. */
  t: number;
  /** The blob itself. */
  v: StoredBlob;
}

interface Write {
  key: string;
  /** Issues the requests, and reports the outcome once the transaction commits. */
  run(store: IDBObjectStore): void;
  resolve(): void;
  reject(error: unknown): void;
}

interface Read {
  key: string;
  resolve(record: BlobRecord | undefined): void;
  reject(error: unknown): void;
}

const STORE = 'blobs';
/** Covers everything about a blob but its contents, so listing never loads those. */
const META_INDEX = 'meta';

/** Every record whose key starts with `prefix`, as a range over the primary key. */
function keysUnder(prefix: string): IDBKeyRange | undefined {
  if (prefix === '') return undefined;
  return IDBKeyRange.bound(prefix, nextAfterPrefix(prefix), false, true);
}

/** The first string that sorts after everything starting with `prefix`. */
function nextAfterPrefix(prefix: string): string {
  const last = prefix.length - 1;
  return prefix.slice(0, last) + String.fromCharCode(prefix.charCodeAt(last) + 1);
}

/** Matches a blob's index entry only while it is at exactly this version. */
const atVersion = (key: string, version: string) =>
  // An array sorts after every number, so this spans any timestamp.
  IDBKeyRange.bound([key, version], [key, version, []]);

/** Matches a blob's index entry at any version. */
const atAnyVersion = (key: string) => IDBKeyRange.bound([key], [key, []]);

/**
 * IndexedDB adapter, for browsers and web workers.
 *
 * A transaction costs far more than the requests inside it, so requests made
 * together share one: reads issued in the same turn, and writes issued while an
 * earlier write is still committing. A write resolves only when its transaction
 * has committed.
 */
export class IndexedDbStorageAdapter implements StorageAdapter {
  private readonly name: string;
  private opening: Promise<IDBDatabase> | null = null;

  private readonly reads: Read[] = [];
  private readonly writes: Write[] = [];
  private writing = false;

  private readonly writerId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
  private writeCount = 0;

  constructor(options: IndexedDbStorageAdapterOptions = {}) {
    this.name = options.database ?? 'prolly-tree-store';
  }

  /** Close the connection. The next operation opens it again. */
  async close(): Promise<void> {
    const opening = this.opening;
    this.opening = null;
    if (opening) (await opening).close();
  }

  // ── Reads ──────────────────────────────────────────────────────────────────

  async readBlob(key: KeyString): Promise<StoredBlob> {
    return (await this.readRecord(key)).v;
  }

  async readBlobVersioned(key: KeyString): Promise<VersionedBlob> {
    const record = await this.readRecord(key);
    return { value: record.v, version: record.n };
  }

  async readBlobs(keys: KeyString[]): Promise<Map<KeyString, StoredBlob>> {
    const result = new Map<KeyString, StoredBlob>();
    await Promise.all(keys.map(async key => {
      const record = await this.findRecord(key);
      if (record) result.set(key, record.v);
    }));
    return result;
  }

  async listBlobs(prefix: string): Promise<KeyString[]> {
    const tx = await this.begin('readonly');
    return await requested(tx.objectStore(STORE).getAllKeys(keysUnder(prefix))) as KeyString[];
  }

  async listBlobVersions(prefix: string): Promise<BlobVersion[]> {
    const tx = await this.begin('readonly');
    const range = prefix === ''
      ? undefined
      : IDBKeyRange.bound([prefix], [nextAfterPrefix(prefix)], false, true);
    const request = tx.objectStore(STORE).index(META_INDEX).openKeyCursor(range);

    return new Promise((resolve, reject) => {
      const found: BlobVersion[] = [];
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) { resolve(found); return; }
        const [key, version, updatedAt] = cursor.key as [string, string, number];
        found.push({ key: key as KeyString, version, updatedAt });
        cursor.continue();
      };
    });
  }

  private async readRecord(key: KeyString): Promise<BlobRecord> {
    const record = await this.findRecord(key);
    if (!record) throw new BlobNotFoundError(key);
    return record;
  }

  private findRecord(key: KeyString): Promise<BlobRecord | undefined> {
    return new Promise((resolve, reject) => {
      this.reads.push({ key: key as string, resolve, reject });
      if (this.reads.length === 1) queueMicrotask(() => { void this.flushReads(); });
    });
  }

  private async flushReads(): Promise<void> {
    let batch: Read[] = [];
    try {
      const tx = await this.begin('readonly');
      batch = this.reads.splice(0);
      const store = tx.objectStore(STORE);
      for (const read of batch) {
        const request = store.get(read.key);
        request.onsuccess = () => read.resolve(request.result as BlobRecord | undefined);
        request.onerror = () => read.reject(request.error);
      }
      // Covers a transaction that dies without failing each request.
      tx.addEventListener('abort', () => { for (const read of batch) read.reject(tx.error); });
    } catch (error) {
      for (const read of [...batch, ...this.reads.splice(0)]) read.reject(error);
    }
  }

  // ── Writes ─────────────────────────────────────────────────────────────────

  persistBlob(key: KeyString, value: StoredBlob): Promise<void> {
    return this.write(key, (store, done) => {
      store.put(this.record(key, value));
      done();
    });
  }

  async persistBlobIf(
    key: KeyString,
    value: StoredBlob,
    expectedVersion: string | null
  ): Promise<void> {
    const k = key as string;
    const written = await this.write<boolean>(key, (store, done) => {
      const current = store.index(META_INDEX)
        .getKey(expectedVersion === null ? atAnyVersion(k) : atVersion(k, expectedVersion));
      current.onsuccess = () => {
        const exists = current.result !== undefined;
        const matches = expectedVersion === null ? !exists : exists;
        if (matches) store.put(this.record(key, value));
        done(matches);
      };
    });
    if (!written) throw new ConcurrentModificationError(key);
  }

  deleteBlob(key: KeyString): Promise<void> {
    return this.write(key, (store, done) => {
      store.delete(key as string);
      done();
    });
  }

  deleteBlobIf(key: KeyString, expectedVersion: string): Promise<boolean> {
    return this.write<boolean>(key, (store, done) => {
      const current = store.index(META_INDEX).getKey(atVersion(key as string, expectedVersion));
      current.onsuccess = () => {
        const matches = current.result !== undefined;
        if (matches) store.delete(key as string);
        done(matches);
      };
    });
  }

  private record(key: KeyString, value: StoredBlob): BlobRecord {
    return { k: key as string, n: `${this.writerId}.${this.writeCount++}`, t: Date.now(), v: value };
  }

  private write<T = void>(
    key: KeyString,
    run: (store: IDBObjectStore, done: (result: T) => void) => void
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let result: T;
      this.writes.push({
        key: key as string,
        run: store => run(store, value => { result = value; }),
        resolve: () => resolve(result),
        reject,
      });
      if (!this.writing) void this.flushWrites();
    });
  }

  private async flushWrites(): Promise<void> {
    this.writing = true;
    try {
      while (this.writes.length > 0) {
        let batch: Write[] = [];
        try {
          const tx = await this.begin('readwrite');
          batch = this.takeWriteBatch();
          const store = tx.objectStore(STORE);
          const done = committed(tx);
          try {
            for (const write of batch) write.run(store);
          } catch (error) {
            // A value that cannot be cloned, say. Take back the ones before it.
            done.catch(() => {});
            tx.abort();
            throw error;
          }
          await done;
          for (const write of batch) write.resolve();
        } catch (error) {
          // A transaction is all or nothing, so none of these were stored.
          if (batch.length === 0) batch = this.writes.splice(0);
          for (const write of batch) write.reject(error);
        }
      }
    } finally {
      this.writing = false;
    }
  }

  /**
   * Take queued writes up to the first that repeats a key. A conditional write
   * checks and then acts in two requests, and another write to the same key
   * within the transaction could land in between.
   */
  private takeWriteBatch(): Write[] {
    const keys = new Set<string>();
    let n = 0;
    while (n < this.writes.length && !keys.has(this.writes[n].key)) keys.add(this.writes[n++].key);
    return this.writes.splice(0, n);
  }

  // ── Connection ─────────────────────────────────────────────────────────────

  private async begin(mode: IDBTransactionMode): Promise<IDBTransaction> {
    try {
      return (await this.open()).transaction(STORE, mode);
    } catch (e) {
      // The browser can close a connection at any time, for instance when a
      // backgrounded page is suspended. Reconnect, once.
      if ((e as DOMException).name !== 'InvalidStateError') throw e;
      this.opening = null;
      return (await this.open()).transaction(STORE, mode);
    }
  }

  private open(): Promise<IDBDatabase> {
    if (this.opening) return this.opening;
    const opening = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(this.name, 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore(STORE, { keyPath: 'k' })
          .createIndex(META_INDEX, ['k', 'n', 't'], { unique: true });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    this.opening = opening;

    const forget = () => { if (this.opening === opening) this.opening = null; };
    opening.then(db => {
      db.onclose = forget;
      // Another tab wants to delete or upgrade the database; do not block it.
      db.onversionchange = () => { forget(); db.close(); };
    }, forget);
    return opening;
  }
}

function requested<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function committed(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new DOMException('Transaction aborted', 'AbortError'));
  });
}
