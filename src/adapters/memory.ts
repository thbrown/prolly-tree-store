import type { StorageAdapter, KeyString, StoredBlob, VersionedBlob, BlobVersion } from '../types.js';
import { BlobNotFoundError, ConcurrentModificationError } from '../errors.js';

/**
 * In-process Map-backed StorageAdapter.
 * Used as the reference implementation and in all unit/integration tests.
 */
export class MemoryStorageAdapter implements StorageAdapter {
  private store = new Map<string, StoredBlob>();
  private versions = new Map<string, number>();
  private times = new Map<string, number>();
  private nextVersion = 1;

  async persistBlob(key: KeyString, value: StoredBlob): Promise<void> {
    this.store.set(key as string, value);
    this.versions.set(key as string, this.nextVersion++);
    this.times.set(key as string, Date.now());
  }

  async readBlob(key: KeyString): Promise<StoredBlob> {
    const value = this.store.get(key as string);
    if (value === undefined) throw new BlobNotFoundError(key);
    return value;
  }

  async deleteBlob(key: KeyString): Promise<void> {
    this.store.delete(key as string);
    this.versions.delete(key as string);
    this.times.delete(key as string);
  }

  async readBlobVersioned(key: KeyString): Promise<VersionedBlob> {
    const version = String(this.versions.get(key as string));
    return { value: await this.readBlob(key), version };
  }

  async persistBlobIf(
    key: KeyString,
    value: StoredBlob,
    expectedVersion: string | null
  ): Promise<void> {
    const current = this.versions.get(key as string);
    if ((current === undefined ? null : String(current)) !== expectedVersion) {
      throw new ConcurrentModificationError(key);
    }
    await this.persistBlob(key, value);
  }

  async readBlobs(keys: KeyString[]): Promise<Map<KeyString, StoredBlob>> {
    const result = new Map<KeyString, StoredBlob>();
    for (const key of keys) {
      const value = this.store.get(key as string);
      if (value !== undefined) result.set(key, value);
    }
    return result;
  }

  async listBlobs(prefix: string): Promise<KeyString[]> {
    const result: KeyString[] = [];
    for (const key of this.store.keys()) {
      if (key.startsWith(prefix)) result.push(key as KeyString);
    }
    return result;
  }

  async listBlobVersions(prefix: string): Promise<BlobVersion[]> {
    return (await this.listBlobs(prefix)).map(key => ({
      key,
      version: String(this.versions.get(key as string)),
      updatedAt: this.times.get(key as string)!,
    }));
  }

  async deleteBlobIf(key: KeyString, expectedVersion: string): Promise<boolean> {
    if (String(this.versions.get(key as string)) !== expectedVersion) return false;
    await this.deleteBlob(key);
    return true;
  }

  /** Number of blobs currently in the store. Useful in tests. */
  get size(): number {
    return this.store.size;
  }

  /** All keys currently in the store. Useful in tests. */
  keys(): string[] {
    return [...this.store.keys()];
  }
}
