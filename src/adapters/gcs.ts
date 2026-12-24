import type { Readable } from 'node:stream';
import type { StorageAdapter, KeyString, StoredBlob, VersionedBlob, BlobVersion } from '../types.js';
import {
  BlobNotFoundError,
  ConcurrentModificationError,
  RetryableStorageError,
} from '../errors.js';

/**
 * The parts of a `@google-cloud/storage` Bucket this adapter uses. Declared
 * structurally so the library does not depend on the client: callers pass the
 * bucket they already have, with their own credentials and retry settings.
 */
export interface GcsBucket {
  file(name: string): GcsFile;
  getFiles(query: object): Promise<[Array<{
    name: string;
    generation?: string | number;
    timeCreated?: string;
  }>, ...unknown[]]>;
}

export interface GcsFile {
  createReadStream(options?: object): Readable;
  save(data: Buffer, options?: object): Promise<unknown>;
  delete(options?: object): Promise<unknown>;
}

export interface GcsStorageAdapterOptions {
  bucket: GcsBucket;
  /** Prepended to every object name, e.g. `accounts/`. */
  prefix?: string;
  /** Most requests in flight at once. Defaults to 64. */
  concurrency?: number;
  /** Extra attempts after a transient failure. Defaults to 4. */
  retries?: number;
  /** Delay before the first retry, doubling each time. Defaults to 100 ms. */
  retryDelayMs?: number;
}

const TRANSIENT_HTTP = new Set([408, 429, 500, 502, 503, 504]);
const TRANSIENT_NETWORK = new Set(['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN', 'ECONNREFUSED']);

const codeOf = (e: unknown) => (e as { code?: unknown } | null)?.code;

/** Google Cloud Storage adapter. Blobs are always read back as bytes. */
export class GcsStorageAdapter implements StorageAdapter {
  private readonly bucket: GcsBucket;
  private readonly prefix: string;
  private readonly retries: number;
  private readonly retryDelayMs: number;
  private available: number;
  private readonly waiting: Array<() => void> = [];

  constructor(options: GcsStorageAdapterOptions) {
    this.bucket = options.bucket;
    this.prefix = options.prefix ?? '';
    this.available = options.concurrency ?? 64;
    this.retries = options.retries ?? 4;
    this.retryDelayMs = options.retryDelayMs ?? 100;
  }

  async persistBlob(key: KeyString, value: StoredBlob): Promise<void> {
    await this.request(key, () => this.save(key, value));
  }

  async persistBlobIf(
    key: KeyString,
    value: StoredBlob,
    expectedVersion: string | null
  ): Promise<void> {
    try {
      // Generation 0 is GCS's spelling of "must not exist".
      await this.request(key, () =>
        this.save(key, value, { ifGenerationMatch: expectedVersion ?? 0 }));
    } catch (e) {
      if (!(e instanceof ConcurrentModificationError)) throw e;
      // If a write lands but its response is lost, the retry fails its own
      // precondition. The write succeeded if the blob holds what was sent.
      if (!(await this.holds(key, value))) throw e;
    }
  }

  async readBlob(key: KeyString): Promise<StoredBlob> {
    return (await this.readBlobVersioned(key)).value;
  }

  async readBlobVersioned(key: KeyString): Promise<VersionedBlob> {
    return this.request(key, () => new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let version = '';
      this.file(key).createReadStream()
        // The response carries the generation of the bytes that follow, so one
        // request yields a consistent pair.
        .on('response', (r: { headers: Record<string, string> }) => {
          version = r.headers['x-goog-generation'];
        })
        .on('data', (chunk: Buffer) => chunks.push(chunk))
        .on('error', reject)
        .on('end', () => resolve({ value: new Uint8Array(Buffer.concat(chunks)), version }));
    }));
  }

  async readBlobs(keys: KeyString[]): Promise<Map<KeyString, StoredBlob>> {
    const result = new Map<KeyString, StoredBlob>();
    await Promise.all(keys.map(async key => {
      try {
        result.set(key, await this.readBlob(key));
      } catch (e) {
        if (!(e instanceof BlobNotFoundError)) throw e;
      }
    }));
    return result;
  }

  async deleteBlob(key: KeyString): Promise<void> {
    try {
      await this.request(key, () => this.file(key).delete());
    } catch (e) {
      if (!(e instanceof BlobNotFoundError)) throw e;
    }
  }

  async listBlobs(prefix: string): Promise<KeyString[]> {
    // `autoPaginate` (the default) follows every page.
    const [files] = await this.request(prefix as KeyString, () =>
      this.bucket.getFiles({ prefix: this.prefix + prefix, fields: 'items(name),nextPageToken' }));
    return files.map(f => f.name.slice(this.prefix.length) as KeyString);
  }

  async listBlobVersions(prefix: string): Promise<BlobVersion[]> {
    const [files] = await this.request(prefix as KeyString, () => this.bucket.getFiles({
      prefix: this.prefix + prefix,
      fields: 'items(name,generation,timeCreated),nextPageToken',
    }));
    // Given `fields`, the client returns the listed objects as they are, not as
    // Files. An overwrite makes a new generation, so `timeCreated` is its write time.
    return files.map(f => ({
      key: f.name.slice(this.prefix.length) as KeyString,
      version: String(f.generation),
      updatedAt: Date.parse(f.timeCreated!),
    }));
  }

  async deleteBlobIf(key: KeyString, expectedVersion: string): Promise<boolean> {
    try {
      await this.request(key, () => this.file(key).delete({ ifGenerationMatch: expectedVersion }));
      return true;
    } catch (e) {
      if (e instanceof ConcurrentModificationError || e instanceof BlobNotFoundError) return false;
      throw e;
    }
  }

  private file(key: KeyString): GcsFile {
    return this.bucket.file(this.prefix + (key as string));
  }

  private save(key: KeyString, value: StoredBlob, preconditionOpts?: object): Promise<unknown> {
    const text = typeof value === 'string';
    return this.file(key).save(text ? Buffer.from(value) : Buffer.from(value as Uint8Array), {
      // One request instead of the resumable protocol's two.
      resumable: false,
      contentType: text ? 'application/json' : 'application/octet-stream',
      metadata: { cacheControl: 'no-store' },
      ...(preconditionOpts ? { preconditionOpts } : {}),
    });
  }

  private async holds(key: KeyString, value: StoredBlob): Promise<boolean> {
    try {
      const current = await this.readBlob(key) as Uint8Array;
      return Buffer.from(value as string).equals(current);
    } catch (e) {
      if (e instanceof BlobNotFoundError) return false;
      throw e;
    }
  }

  /**
   * Run a request, retrying transient failures.
   *
   * The Google client does not retry streamed reads, nor writes it cannot tell
   * are idempotent. Everything here is: reads and listings trivially, deletes
   * because a missing blob is success, writes because they send the same bytes,
   * and conditional writes because `persistBlobIf` recognises its own.
   */
  private async request<T>(key: KeyString, fn: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.attempt(key, fn);
      } catch (e) {
        if (!(e instanceof RetryableStorageError) || attempt >= this.retries) throw e;
        const delay = this.retryDelayMs * 2 ** attempt * (0.5 + Math.random());
        await new Promise(resolve => setTimeout(resolve, delay));
      }
    }
  }

  /** Run one request under the concurrency limit, translating its errors. */
  private async attempt<T>(key: KeyString, fn: () => Promise<T>): Promise<T> {
    if (this.available > 0) this.available--;
    else await new Promise<void>(resolve => this.waiting.push(resolve));
    try {
      return await fn();
    } catch (e) {
      const code = codeOf(e);
      if (code === 404) throw new BlobNotFoundError(key);
      if (code === 412) throw new ConcurrentModificationError(key);
      if (TRANSIENT_HTTP.has(code as number) || TRANSIENT_NETWORK.has(code as string)) {
        throw new RetryableStorageError(`GCS request for ${key} failed (${String(code)})`, e);
      }
      throw e;
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.available++;
    }
  }
}
