import { Encoder, decode, ExtData } from '@msgpack/msgpack';
import type { LeafNode, InternalNode, TreeNode, RootPointer, LeafEntry } from './types.js';
import { toBlob, ARRAY_MARKER, FORMAT_VERSION } from './types.js';
import type { JSONBlob, StoredBlob, JSONValue, StoredValue } from './types.js';
import { toHex, hexToBytes } from './hashing.js';
import { UnsupportedFormatError } from './errors.js';

const NODE_TYPE_LEAF = 0x02;
const NODE_TYPE_INTERNAL = 0x01;

/**
 * Encode to a buffer of exactly the encoded size.
 *
 * msgpack's own `encode` returns a view into a scratch buffer of at least 2 KB,
 * which then lives as long as the view: 2 KB per leaf value while building a
 * tree. Structured clone copies the whole buffer behind a view too, so IndexedDB
 * would store the slack.
 */
const encoder = new Encoder();
const encode = (value: unknown): Uint8Array => encoder.encode(value);

// ─── Stored value ↔ MessagePack ───────────────────────────────────────────────

/**
 * msgpack extension type reserved for the array marker. Extension types are
 * unreachable from JSON, so the encoding of the marker cannot collide with the
 * encoding of any document value.
 */
const ARRAY_MARKER_EXT_TYPE = 0x01;

/** Encoded form of ARRAY_MARKER: the 3 bytes [0xc7, 0x00, 0x01]. */
export const ARRAY_MARKER_MSGPACK: Uint8Array = encode(
  new ExtData(ARRAY_MARKER_EXT_TYPE, new Uint8Array(0))
);

/** True if `bytes` is the encoded array marker. Compares bytes; no decode. */
export function isArrayMarkerBytes(bytes: Uint8Array): boolean {
  if (bytes.length !== ARRAY_MARKER_MSGPACK.length) return false;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] !== ARRAY_MARKER_MSGPACK[i]) return false;
  }
  return true;
}

export function encodeValue(value: StoredValue): Uint8Array {
  if (value === ARRAY_MARKER) return ARRAY_MARKER_MSGPACK;
  return encode(value as JSONValue);
}

export function decodeValue(bytes: Uint8Array): StoredValue {
  if (isArrayMarkerBytes(bytes)) return ARRAY_MARKER;
  return decode(bytes) as JSONValue;
}

/** Decode a value known not to be the array marker. */
export function decodeJsonValue(bytes: Uint8Array): JSONValue {
  return decode(bytes) as JSONValue;
}


// ─── Front-coded key lists ────────────────────────────────────────────────────

/**
 * Keys within a node are sorted and share long prefixes, because a flat
 * keyspace spells out the whole path on every entry. Measured on a real
 * 410 KB document: 17,603 entries, 1.73 MB of keys against 107 KB of values,
 * and 94% of those key bytes repeated the previous key.
 *
 * So a key list is stored as (shared-prefix length, remaining suffix) against
 * its predecessor. Nodes are read start-to-finish anyway, so giving up random
 * access inside a node costs nothing.
 *
 * Lengths are UTF-16 code units, the unit JS string slicing works in. A shared
 * prefix is never allowed to end between the halves of a surrogate pair, which
 * would leave a lone surrogate that is not valid UTF-8 and would not survive
 * being encoded as a msgpack string.
 */
export function frontCode(keys: string[]): { prefixLens: number[]; suffixes: string[] } {
  const prefixLens: number[] = [];
  const suffixes: string[] = [];
  let previous = '';

  for (const key of keys) {
    const limit = Math.min(previous.length, key.length);
    let shared = 0;
    while (shared < limit && previous.charCodeAt(shared) === key.charCodeAt(shared)) shared++;

    // Never split a surrogate pair.
    if (shared > 0) {
      const last = key.charCodeAt(shared - 1);
      if (last >= 0xd800 && last <= 0xdbff) shared--;
    }

    prefixLens.push(shared);
    suffixes.push(key.slice(shared));
    previous = key;
  }

  return { prefixLens, suffixes };
}

/** Inverse of `frontCode`. */
export function frontDecode(prefixLens: number[], suffixes: string[]): string[] {
  const keys: string[] = new Array(suffixes.length);
  let previous = '';
  for (let i = 0; i < suffixes.length; i++) {
    const key = prefixLens[i] === 0 ? suffixes[i] : previous.slice(0, prefixLens[i]) + suffixes[i];
    keys[i] = key;
    previous = key;
  }
  return keys;
}

// ─── Tree nodes ───────────────────────────────────────────────────────────────

/**
 * Encode a LeafNode or InternalNode to raw msgpack bytes.
 * entryHash is included in the encoded bytes so it can be recovered on decode.
 * chunkHash is NOT included (it is the BLAKE3 of these very bytes).
 */
export function encodeNode(node: LeafNode | InternalNode): Uint8Array {
  if (node.type === NODE_TYPE_LEAF) {
    const { prefixLens, suffixes } = frontCode(node.entries.map(e => e.key));
    return encode({
      t: NODE_TYPE_LEAF,
      h: node.entryHash,
      // Parallel arrays rather than a map per entry: the field names would
      // otherwise be repeated once per entry, which is most of a short entry.
      p: prefixLens,
      s: suffixes,
      v: node.entries.map(e => e.valueMsgpack),
    });
  } else {
    const { prefixLens, suffixes } = frontCode(node.keys);
    return encode({
      t: NODE_TYPE_INTERNAL,
      h: node.entryHash,
      l: node.level,
      p: prefixLens,
      s: suffixes,
      c: node.children,
      e: node.childEntryHashes,
    });
  }
}

/**
 * Decode a node from its raw bytes.
 * entryHash is read from the encoded bytes.
 * chunkHash must be supplied by the caller (it was used to look up the blob).
 */
export function decodeNode(bytes: Uint8Array, chunkHash: Uint8Array): TreeNode {
  const raw = decode(bytes) as any;
  const entryHash = raw.h as Uint8Array;
  if (raw.t === NODE_TYPE_LEAF) {
    const keys = frontDecode(raw.p as number[], raw.s as string[]);
    const values = raw.v as Uint8Array[];
    const entries: LeafEntry[] = keys.map((key, i) => ({
      key,
      valueMsgpack: values[i],
    }));
    return {
      type: NODE_TYPE_LEAF,
      chunkHash,
      entryHash,
      entries,
    } satisfies LeafNode;
  } else {
    return {
      type: NODE_TYPE_INTERNAL,
      chunkHash,
      entryHash,
      level: raw.l as number,
      keys: frontDecode(raw.p as number[], raw.s as string[]),
      children: raw.c as Uint8Array[],
      childEntryHashes: raw.e as Uint8Array[],
    } satisfies InternalNode;
  }
}

// ─── RootPointer ─────────────────────────────────────────────────────────────

export function encodeRootPointer(root: RootPointer): JSONBlob {
  return toBlob(JSON.stringify({
    format: root.format,
    chunkHash: toHex(root.chunkHash),
    entryHash: toHex(root.entryHash),
    chunkSize: root.chunkSize,
    calibratedAt: root.calibratedAt,
    shared: root.shared,
  }));
}

/** Textual blobs may come back from an adapter as a string or as UTF-8 bytes. */
export function blobToText(blob: StoredBlob): string {
  return typeof blob === 'string' ? blob : new TextDecoder().decode(blob);
}

export function decodeRootPointer(blob: StoredBlob): RootPointer {
  const raw = JSON.parse(blobToText(blob));
  if (raw.format !== FORMAT_VERSION) {
    throw new UnsupportedFormatError(raw.format, FORMAT_VERSION);
  }
  return {
    format: raw.format,
    chunkHash: hexToBytes(raw.chunkHash),
    entryHash: hexToBytes(raw.entryHash),
    chunkSize: raw.chunkSize,
    calibratedAt: raw.calibratedAt,
    shared: raw.shared,
  };
}

// ─── Node blob ↔ StoredBlob ───────────────────────────────────────────────────

/** Node bytes go to storage as bytes; see `StoredBlob`. */
export function nodeBytesToBlob(bytes: Uint8Array): StoredBlob {
  return bytes;
}

export function blobToNodeBytes(blob: StoredBlob): Uint8Array {
  if (typeof blob === 'string') {
    // Format 3 and earlier base64-encoded node bytes so every blob was a string.
    throw new UnsupportedFormatError('base64 string', FORMAT_VERSION);
  }
  return blob;
}
