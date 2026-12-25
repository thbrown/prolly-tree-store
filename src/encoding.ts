import type { JSONValue, JSONPointer, StoredValue } from './types.js';
import { toPointer, ARRAY_MARKER } from './types.js';
import { InvalidDocumentError } from './errors.js';

const SEP = '\x00';
const INT_PAD = 10;

/**
 * Upper bound of the key range covered by a non-empty `prefix`.
 *
 * Every key under a prefix is either the prefix itself or starts with
 * `prefix + SEP`, so they all lie in `[prefix, prefixUpperBound(prefix))`.
 * The empty prefix covers the whole keyspace and has no such bound.
 */
export function prefixUpperBound(prefix: string): string {
  return prefix + '\x01';
}

/** True if `key` is `prefix` itself or lies beneath it. */
export function isUnderPrefix(key: string, prefix: string): boolean {
  return prefix === '' || key === prefix || key.startsWith(prefix + SEP);
}

/** Strip `prefix` from `key`, returning the remainder with no leading separator. */
export function relativeKey(key: string, prefix: string): string {
  if (prefix === '') return key;
  if (key === prefix) return '';
  return key.slice(prefix.length + 1);
}

/** Join a prefix and a relative key, either of which may be empty. */
export function joinKey(prefix: string, rest: string): string {
  if (prefix === '') return rest;
  if (rest === '') return prefix;
  return prefix + SEP + rest;
}

/**
 * Every proper ancestor container prefix of `key`, outermost first.
 *
 * The document root `''` is an ancestor of every non-root key and is included
 * first; the root key itself has no ancestors.
 */
export function ancestorPrefixes(key: string): string[] {
  if (key === '') return [];
  const out: string[] = [''];
  let idx = key.indexOf(SEP);
  while (idx !== -1) {
    out.push(key.slice(0, idx));
    idx = key.indexOf(SEP, idx + 1);
  }
  return out;
}

// ─── Array index segments ─────────────────────────────────────────────────────

/** Zero-pad an array index so lexicographic order matches numeric order. */
export function padIndex(n: number): string {
  return String(n).padStart(INT_PAD, '0');
}

/** True if a tree key segment is a padded array index. */
export function isPaddedIndex(segment: string): boolean {
  return segment.length === INT_PAD && /^\d{10}$/.test(segment);
}

/** True if a pointer segment could address an array index. */
export function isIndexSegment(segment: string): boolean {
  return /^(0|[1-9]\d*)$/.test(segment);
}

/** The RFC 6902 "append" token, valid as the last segment of an `add` path. */
export const APPEND_TOKEN = '-';

// ─── RFC 6901 pointers ────────────────────────────────────────────────────────

/**
 * Split an RFC 6901 JSON Pointer into its segments.
 *
 * Segments are returned in their stored form, which is the pointer's own escaped
 * form except that an empty segment becomes `EMPTY_SEGMENT`. That is the form
 * `flattenDocument` stores object keys in — so a segment can be compared to a
 * stored tree key segment directly. Padding of array indices is deliberately
 * NOT done here: whether a numeric segment is an array index or an object key
 * depends on the stored container's shape, which only the tree knows. See
 * `resolvePointer` in ./pointer.ts.
 */
export function pointerSegments(pointer: JSONPointer | string): string[] {
  const p = pointer as string;
  if (p === '') return [];
  const raw = p.startsWith('/') ? p.slice(1) : p;
  return raw.split('/').map(segment => segment || EMPTY_SEGMENT);
}

/**
 * Decode a NUL-delimited tree key back to an RFC 6901 JSON Pointer.
 *
 * "players\x000000000003\x00stats\x00era" → "/players/3/stats/era"
 *
 * Segments are already stored escaped, so they are emitted verbatim apart from
 * `EMPTY_SEGMENT` and padded array indices.
 */
export function treeKeyToPointer(treeKey: string): JSONPointer {
  if (treeKey === '') return toPointer('');

  const segments = treeKey
    .split(SEP)
    .map(segment => {
      if (segment === EMPTY_SEGMENT) return '';
      return isPaddedIndex(segment) ? String(parseInt(segment, 10)) : segment;
    });

  return toPointer('/' + segments.join('/'));
}

/**
 * How the object key `""` is stored.
 *
 * An empty segment would make a member's tree key equal to its container's, so
 * the two would overwrite each other. RFC 6901 escapes every `~` as `~0`, so no
 * other key can produce this.
 */
const EMPTY_SEGMENT = '~2';

/** Escape an object key into its stored form (RFC 6901, plus `EMPTY_SEGMENT`). */
export function escapeSegment(key: string): string {
  if (key === '') return EMPTY_SEGMENT;
  return key.replace(/~/g, '~0').replace(/\//g, '~1');
}

/** Inverse of `escapeSegment`. */
export function unescapeSegment(segment: string): string {
  if (segment === EMPTY_SEGMENT) return '';
  return segment.replace(/~1/g, '/').replace(/~0/g, '~');
}

// ─── Document flattening ─────────────────────────────────────────────────────

/**
 * Walk a JSON document's `[tree key, stored value]` entries in tree key order.
 *
 * This defines the library's canonical stored form: for any document key `k`,
 * the stored leaf entries are exactly `flattenEntries(get(k))`.
 *
 * - Each scalar leaf gets one entry.
 * - Each array gets an `ARRAY_MARKER` entry at its own key, plus one subtree per
 *   element at a densely-numbered, zero-padded index. An empty array is the
 *   marker alone.
 * - Objects are the unmarked default; an empty object is stored as its own value.
 *
 * Entries are produced on demand, so a large document is never held twice.
 * Visiting each object's members in segment order yields full keys in order,
 * because the separator sorts below every character a segment can contain.
 */
export function* flattenEntries(
  doc: JSONValue,
  prefix: string = ''
): Generator<[string, StoredValue], void, undefined> {
  // An explicit stack: nested generators would pass every entry up through one
  // frame per level of the document.
  type Frame = { prefix: string; next: number } &
    ({ array: JSONValue[] } | { array: null; members: [segment: string, value: JSONValue][] });
  const stack: Frame[] = [];

  let key = prefix;
  let value = doc;
  for (;;) {
    if (Array.isArray(value)) {
      // The marker is written for empty and non-empty arrays alike, so container
      // shape is always recoverable (and always part of entryHash).
      yield [key, ARRAY_MARKER];
      stack.push({ prefix: key, next: 0, array: value });
    } else if (value !== null && typeof value === 'object' && Object.keys(value).length > 0) {
      stack.push({ prefix: key, next: 0, array: null, members: sortedMembers(value, key) });
    } else {
      yield [key, value];
    }

    // Move to the next unvisited child of the innermost container that has one.
    for (;;) {
      const frame = stack[stack.length - 1];
      if (!frame) return;
      const i = frame.next++;
      if (i < (frame.array ?? frame.members).length) {
        if (frame.array) {
          key = joinKey(frame.prefix, padIndex(i));
          value = frame.array[i];
        } else {
          key = joinKey(frame.prefix, frame.members[i][0]);
          value = frame.members[i][1];
        }
        break;
      }
      stack.pop();
    }
  }
}

/** An object's members as `[escaped segment, value]`, in segment order. */
function sortedMembers(
  object: Record<string, JSONValue>,
  prefix: string
): [string, JSONValue][] {
  return Object.keys(object)
    .map((k): [string, JSONValue] => {
      if (k.includes(SEP)) {
        throw new InvalidDocumentError(
          treeKeyToPointer(prefix) as string,
          'object keys must not contain a NUL byte'
        );
      }
      return [escapeSegment(k), object[k]];
    })
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/** `flattenEntries` collected into a map. */
export function flattenDocument(doc: JSONValue, prefix: string = ''): Map<string, StoredValue> {
  return new Map(flattenEntries(doc, prefix));
}

/**
 * Rebuilds a JSON document from its `[tree key, value]` entries, added one at a
 * time in key order. Keys are relative to the level being rebuilt.
 */
export class Unflattener {
  private root: JSONValue | undefined;
  /** Segments leading to the innermost open container. */
  private path: string[] = [];
  /** The containers along `path`, starting with the root. */
  private open: (JSONValue[] | Record<string, JSONValue>)[] = [];

  add(key: string, stored: StoredValue): void {
    const value = stored === ARRAY_MARKER ? [] : (stored as JSONValue);
    if (key === '') {
      this.root = value;
      this.path = [];
      this.open = isContainer(value) ? [value] : [];
      return;
    }
    if (this.open.length === 0) this.open.push((this.root = {}));

    const segments = key.split(SEP);
    const parents = segments.length - 1;
    let depth = 0;
    while (depth < parents && depth < this.path.length && this.path[depth] === segments[depth]) depth++;
    this.path.length = depth;
    this.open.length = depth + 1;

    // Only arrays have an entry of their own, so anything else is an object.
    for (; depth < parents; depth++) this.append(segments[depth], {});
    this.append(segments[parents], value);
  }

  finish(): JSONValue {
    return this.root === undefined ? {} : this.root;
  }

  private append(segment: string, value: JSONValue): void {
    const parent = this.open[this.open.length - 1];
    if (Array.isArray(parent)) {
      // Indices are dense and zero-padded, so key order is element order.
      parent.push(value);
    } else {
      const key = unescapeSegment(segment);
      if (key === '__proto__') {
        // Assignment would set the prototype and lose the member.
        Object.defineProperty(parent, key, { value, enumerable: true, configurable: true, writable: true });
      } else {
        parent[key] = value;
      }
    }
    if (isContainer(value)) {
      this.path.push(segment);
      this.open.push(value);
    }
  }
}

function isContainer(value: JSONValue): value is JSONValue[] | Record<string, JSONValue> {
  return value !== null && typeof value === 'object';
}

/** Reconstruct a JSON document from all of its entries, as `Unflattener` does. */
export function unflattenEntries(entries: [string, StoredValue][]): JSONValue {
  const inOrder = entries.every((entry, i) => i === 0 || entries[i - 1][0] < entry[0]);
  const sorted = inOrder ? entries : [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const unflattener = new Unflattener();
  for (const [key, value] of sorted) unflattener.add(key, value);
  return unflattener.finish();
}
