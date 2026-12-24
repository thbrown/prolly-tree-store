import type { StorageAdapter, KeyString, StoredBlob } from '../types.js';
import { BlobNotFoundError } from '../errors.js';

/**
 * In-process Map-backed StorageAdapter.
 * Used as the reference implementation and in all unit/integration tests.
 */
export class MemoryStorageAdapter implements StorageAdapter {
  private store = new Map<string, StoredBlob>();

  async persistBlob(key: KeyString, value: StoredBlob): Promise<void> {
    this.store.set(key as string, value);
  }

  async readBlob(key: KeyString): Promise<StoredBlob> {
    const value = this.store.get(key as string);
    if (value === undefined) throw new BlobNotFoundError(key);
    return value;
  }

  async deleteBlob(key: KeyString): Promise<void> {
    this.store.delete(key as string);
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

  /** Number of blobs currently in the store. Useful in tests. */
  get size(): number {
    return this.store.size;
  }

  /** All keys currently in the store. Useful in tests. */
  keys(): string[] {
    return [...this.store.keys()];
  }
}
