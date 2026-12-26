/**
 * `diff`, a piece at a time.
 *
 * JSON is lumpy: one member of an object can hold most of the document. So pages
 * are not cut between members but between single values, wherever the size limit
 * falls. A new container that does not fit is added empty and then filled, over
 * as many pages as it takes.
 *
 * Pages follow tree key order, and nothing is remembered between them. Where the
 * previous page stopped (`Position`) and the two documents determine exactly what
 * the receiver has: the target's entries up to there, and the base's after it.
 */
import type { ContentHash, InternalNode, JSONPatchDocument, JSONPointer, JSONValue, KeyString, LeafEntry, LeafNode, StorageAdapter, StoredValue } from './types.js';
import { toPatch } from './types.js';
import * as jsonpatch from 'fast-json-patch';
import { ConcurrentModificationError } from './errors.js';
import { decodeValue, isArrayMarkerBytes } from './serialization.js';
import { entryHashToContentHash } from './hashing.js';
import { ancestorPrefixes, isUnderPrefix, joinKey, padIndex, pointerSegments, prefixUpperBound, relativeKey, treeKeyToPointer, unflattenEntries } from './encoding.js';
import { existsPrefix, getEntry } from './prefix-scan.js';
import { decodeRoot, fetchNode, newNodeCache, rootKey, toHex } from './tree-utils.js';
import type { NodeCache } from './tree-utils.js';

export interface DiffPageOptions {
  /**
   * Roughly how large a page's patch may get, in bytes. Only a single string
   * larger than this makes a page much bigger. Defaults to 256 KB.
   */
  maxBytes?: number;
  /**
   * Parts of the document to send before the rest, in this order. Pointers to
   * something inside an array are ignored: elements only make sense in order.
   */
  first?: JSONPointer[];
  /** `next` from the previous page. Leave out to start from the beginning. */
  after?: string;
}

export interface DiffPage {
  patch: JSONPatchDocument;
  /** Pass this as `after` to get the next page. Null on the last page. */
  next: string | null;
}

const DEFAULT_MAX_BYTES = 256 * 1024;
const MAX_PARALLEL_READS = 32;
/** Rough JSON size of an op without its path and value. */
const OP_OVERHEAD = 32;

// ─── Position ─────────────────────────────────────────────────────────────────

/** Every key up to `key` has been dealt with and, if `beneath`, those under it. */
interface Position {
  key: string;
  beneath: boolean;
}

const isPast = (key: string, position: Position | null): boolean =>
  position !== null &&
  (key <= position.key || (position.beneath && isUnderPrefix(key, position.key)));

interface Resume {
  base: ContentHash | null;
  target: ContentHash;
  /** Tree keys of the sections, in the order they are sent. The last is `''`. */
  sections: string[];
  section: number;
  position: Position | null;
}

const encodeResume = (r: Resume): string =>
  JSON.stringify([r.base, r.target, r.sections, r.section, r.position?.key ?? null, r.position?.beneath ?? false]);

function decodeResume(token: string): Resume {
  // This has usually been to another machine and back.
  let fields: unknown;
  try { fields = JSON.parse(token); } catch { /* reported below */ }
  if (Array.isArray(fields) && fields.length === 6) {
    const [base, target, sections, section, key, beneath] = fields;
    if (
      (base === null || typeof base === 'string') && typeof target === 'string' &&
      Array.isArray(sections) && sections.every(s => typeof s === 'string') && sections[sections.length - 1] === '' &&
      Number.isInteger(section) && section >= 0 && section < sections.length &&
      (key === null || typeof key === 'string') && typeof beneath === 'boolean'
    ) {
      return {
        base: base as ContentHash | null, target: target as ContentHash, sections, section,
        position: key === null ? null : { key, beneath },
      };
    }
  }
  throw new Error('`after` must be the `next` of an earlier page');
}

// ─── Reading entries in order ─────────────────────────────────────────────────

/** A subtree and the last key it holds. Leaves are level 0. */
interface Subtree {
  hash: Uint8Array;
  hex: string;
  level: number;
  last: string;
}

/** One document's tree. Without a root it is the empty object, stored nowhere. */
class Tree {
  private readonly cache: NodeCache = newNodeCache();
  private readonly kinds = new Map<string, Promise<Kind>>();

  constructor(
    private readonly root: Uint8Array | null,
    private readonly key: KeyString,
    private readonly adapter: StorageAdapter
  ) {}

  private node(hash: Uint8Array) {
    return fetchNode(hash, this.key, this.adapter, this.cache);
  }

  async leafEntries(leaf: Subtree): Promise<LeafEntry[]> {
    return (await this.node(leaf.hash) as LeafNode).entries;
  }

  async top(): Promise<Subtree[]> {
    if (!this.root) return [];
    const node = await this.node(this.root);
    const last = node.type === 0x01
      ? node.keys[node.keys.length - 1]
      : node.entries[node.entries.length - 1]?.key ?? '';
    return [{ hash: this.root, hex: toHex(this.root), level: node.type === 0x01 ? node.level : 0, last }];
  }

  /** Replace the subtrees at `level` by their children. */
  async open(subtrees: Subtree[], level: number): Promise<Subtree[]> {
    return (await Promise.all(subtrees.map(async subtree => {
      if (subtree.level < level) return [subtree];
      const node = await this.node(subtree.hash) as InternalNode;
      return node.children.map((hash, i) => ({ hash, hex: toHex(hash), level: level - 1, last: node.keys[i] }));
    }))).flat();
  }

  /** The leaves that can hold keys under `prefix` that are not past `position`. */
  async leaves(prefix: string, position: Position | null): Promise<Subtree[]> {
    let subtrees = await this.top();
    for (;;) {
      subtrees = inRange(subtrees, prefix, position);
      const level = subtrees[0]?.level ?? 0;
      if (level === 0) return subtrees;
      subtrees = await this.open(subtrees, level);
    }
  }

  kind(key: string): Promise<Kind> {
    let kind = this.kinds.get(key);
    if (!kind) this.kinds.set(key, (kind = this.readKind(key)));
    return kind;
  }

  private async readKind(key: string): Promise<Kind> {
    if (!this.root) return key === '' ? 'object' : 'absent';
    const entry = await getEntry(this.root, key, this.key, this.adapter, this.cache);
    if (entry) {
      if (isArrayMarkerBytes(entry.valueMsgpack)) return 'array';
      return isEmptyObject(entry) ? 'object' : 'scalar';
    }
    return await existsPrefix(this.root, key, this.key, this.adapter, undefined, this.cache) ? 'object' : 'absent';
  }

  /** The first key at or beneath `prefix`, if there is one. */
  async firstKey(prefix: string): Promise<string | undefined> {
    const leaves = await this.leaves(prefix, null);
    return (await new EntryStream(this, leaves, prefix, null, 1).at(0))?.key;
  }

  async arrayLength(key: string): Promise<number> {
    const leaves = await this.leaves(key, null);
    // Usually in the last leaf, but that one may only hold keys after the array.
    for (const leaf of leaves.reverse()) {
      const under = (await this.leafEntries(leaf)).filter(e => isUnderPrefix(e.key, key));
      if (under.length === 0) continue;
      const last = under[under.length - 1].key;
      return last === key ? 0 : Number(relativeKey(last, key).split('\x00')[0]) + 1;
    }
    return 0;
  }
}

/** Unlike when stored, an empty object is the same kind as any other object. */
type Kind = 'absent' | 'scalar' | 'array' | 'object';

const isEmptyObject = (entry: LeafEntry): boolean =>
  entry.valueMsgpack.length === 1 && entry.valueMsgpack[0] === 0x80;

function inRange(subtrees: Subtree[], prefix: string, position: Position | null): Subtree[] {
  return subtrees.filter((subtree, i) =>
    !isPast(subtree.last, position) &&
    (prefix === '' || (
      subtree.last >= prefix &&
      (i === 0 || subtrees[i - 1].last < prefixUpperBound(prefix))
    ))
  );
}

/** The entries under `prefix` in a list of leaves, reading ahead as needed. */
class EntryStream {
  private buffer: LeafEntry[] = [];
  private start = 0;

  constructor(
    private readonly tree: Tree,
    private leaves: Subtree[],
    private readonly prefix: string,
    private position: Position | null,
    private readonly parallelReads: number
  ) {}

  /** The entry `offset` places ahead, or undefined past the end. */
  async at(offset: number): Promise<LeafEntry | undefined> {
    while (this.start + offset >= this.buffer.length && this.leaves.length > 0) {
      const next = this.leaves.splice(0, this.parallelReads);
      const entries = (await Promise.all(next.map(leaf => this.tree.leafEntries(leaf)))).flat();
      this.buffer = this.buffer.slice(this.start).concat(entries.filter(
        e => isUnderPrefix(e.key, this.prefix) && !isPast(e.key, this.position)
      ));
      this.start = 0;
    }
    return this.buffer[this.start + offset];
  }

  skipPast(position: Position): void {
    this.position = position;
    while (this.start < this.buffer.length && isPast(this.buffer[this.start].key, position)) this.start++;
    if (this.start === this.buffer.length) this.leaves = this.leaves.filter(l => !isPast(l.last, position));
  }
}

/**
 * The leaves that the two documents do not share.
 *
 * Opens both trees a level at a time, dropping subtrees that turn up on both
 * sides: see `walkChanges` in ./tree-diff.ts.
 */
async function unsharedLeaves(
  base: Tree, target: Tree, prefix: string, position: Position | null
): Promise<[Subtree[], Subtree[]]> {
  let [a, b] = await Promise.all([base.top(), target.top()]);
  for (;;) {
    const inA = new Set(a.map(s => s.hex));
    const shared = new Set(b.map(s => s.hex).filter(hex => inA.has(hex)));
    // Before dropping any, since the ranges come from the neighbours.
    a = inRange(a, prefix, position).filter(s => !shared.has(s.hex));
    b = inRange(b, prefix, position).filter(s => !shared.has(s.hex));

    const level = [...a, ...b].reduce((max, s) => Math.max(max, s.level), 0);
    if (level === 0) return [a, b];
    [a, b] = await Promise.all([base.open(a, level), target.open(b, level)]);
  }
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

// ─── Building a page ──────────────────────────────────────────────────────────

class PageBuilder {
  readonly ops: jsonpatch.Operation[] = [];
  private size = 0;
  /**
   * An empty container was sent, but nothing in it yet. Stopping now would leave no
   * sign of it: `hasStarted` goes by the entries that were sent.
   */
  private owesValue = false;

  constructor(
    private readonly base: Tree,
    private readonly target: Tree,
    private readonly sections: string[],
    private section: number,
    private position: Position | null,
    private readonly maxBytes: number,
    private readonly parallelReads: number
  ) {}

  /** Fill the page. Returns where to go on, or null when everything was sent. */
  async build(): Promise<{ section: number; position: Position | null } | null> {
    for (; this.section < this.sections.length; this.section++, this.position = null) {
      if (!(await this.sendSection(this.sections[this.section]))) {
        return { section: this.section, position: this.position };
      }
    }
    return null;
  }

  private get isFull(): boolean {
    return this.size >= this.maxBytes && !this.owesValue;
  }

  private push(op: 'add' | 'replace' | 'remove', path: string, value: JSONValue | undefined, size: number): void {
    this.ops.push((op === 'remove' ? { op, path } : { op, path, value }) as jsonpatch.Operation);
    this.size += size + path.length + OP_OVERHEAD;
    this.owesValue = false;
  }

  /** Whether `key` belongs to a section that was sent before this one. */
  private sentSection(key: string): string | undefined {
    return this.sections.slice(0, this.section).find(section => isUnderPrefix(key, section));
  }

  /** Whether the receiver has any of the target's entries under `prefix` yet. */
  private async hasStarted(prefix: string): Promise<boolean> {
    for (let i = 0; i <= this.section; i++) {
      const section = this.sections[i];
      const overlap = isUnderPrefix(section, prefix) ? section : isUnderPrefix(prefix, section) ? prefix : null;
      if (overlap === null) continue;
      const first = await this.target.firstKey(overlap);
      if (first !== undefined && (i < this.section || isPast(first, this.position))) return true;
    }
    return false;
  }

  /** Each of these returns false if it stopped because the page is full. */
  private async sendSection(section: string): Promise<boolean> {
    if (this.sentSection(section) !== undefined) return true;

    // A container that is being sent whole has to be finished whether or not
    // anything further in it differs from what the base had at the same key.
    const resumeAt = this.position?.key ?? section;
    const replaced = await this.replacedAt(resumeAt);
    if (replaced !== undefined && !(await this.sendWhole(replaced, section))) return false;

    const [leavesA, leavesB] = await unsharedLeaves(this.base, this.target, section, this.position);
    const a = new EntryStream(this.base, leavesA, section, this.position, this.parallelReads);
    const b = new EntryStream(this.target, leavesB, section, this.position, this.parallelReads);

    for (;;) {
      if (this.position) {
        a.skipPast(this.position);
        b.skipPast(this.position);
      }
      const [entryA, entryB] = await Promise.all([a.at(0), b.at(0)]);
      if (!entryA && !entryB) return true;
      const key = !entryB || (entryA && entryA.key < entryB.key) ? entryA!.key : entryB.key;
      if (entryA && entryB && entryA.key === entryB.key && sameBytes(entryA.valueMsgpack, entryB.valueMsgpack)) {
        this.position = { key, beneath: false };
        continue;
      }
      const sent = this.sentSection(key);
      if (sent !== undefined && !(await this.isGoneAbove(sent))) {
        this.position = { key: sent, beneath: true };
        continue;
      }
      if (this.isFull) return false;
      if (!(await this.sendChange(key, section))) return false;
    }
  }

  /**
   * Whether something containing `section` was removed. That is not part of the
   * section, so it was not sent with it.
   */
  private async isGoneAbove(section: string): Promise<boolean> {
    const at = await this.replacedAt(section);
    return at !== undefined && at !== section && await this.target.kind(at) === 'absent';
  }

  /** The outermost container of `key`, or `key` itself, that differs in kind. */
  private async replacedAt(key: string): Promise<string | undefined> {
    for (const prefix of key === '' ? [''] : [...ancestorPrefixes(key), key]) {
      const [kindA, kindB] = await Promise.all([this.base.kind(prefix), this.target.kind(prefix)]);
      if (kindA !== kindB) return prefix;
    }
    return undefined;
  }

  private async sendChange(key: string, section: string): Promise<boolean> {
    const at = await this.replacedAt(key);

    if (at === undefined) {
      // The same kind all the way down: a changed scalar, or an object that
      // stopped or started being empty, which its members take care of.
      if (await this.target.kind(key) === 'scalar') {
        const entry = await this.target.leaves(key, null).then(
          leaves => new EntryStream(this.target, leaves, key, null, 1).at(0)
        );
        this.push('replace', treeKeyToPointer(key), decodeValue(entry!.valueMsgpack) as JSONValue, entry!.valueMsgpack.length);
      }
      this.position = { key, beneath: false };
      return true;
    }

    if (await this.target.kind(at) === 'absent') {
      // Something larger than this section is gone. That is for a later section.
      if (at === section || isUnderPrefix(at, section)) this.push('remove', await this.removalPath(at), undefined, 0);
      this.position = { key: isUnderPrefix(at, section) ? at : section, beneath: true };
      return true;
    }

    return this.sendWhole(at, section);
  }

  /**
   * The pointer that removes `key`. An array only ever loses elements off its
   * end, and each removal moves the next one into its place.
   */
  private async removalPath(key: string): Promise<string> {
    const parent = ancestorPrefixes(key).pop()!;
    if (await this.target.kind(parent) !== 'array') return treeKeyToPointer(key);
    return treeKeyToPointer(joinKey(parent, padIndex(await this.target.arrayLength(parent))));
  }

  /** Send what is at `root` in the target, as far as it falls in `section`. */
  private async sendWhole(root: string, section: string): Promise<boolean> {
    if (await this.target.kind(root) === 'absent') return true;

    // Make sure the containers leading to the section exist.
    if (root !== section && isUnderPrefix(section, root)) {
      if (await this.target.kind(section) === 'absent') {
        this.position = { key: section, beneath: true };
        return true;
      }
      for (const prefix of [...ancestorPrefixes(section)].filter(p => isUnderPrefix(p, root))) {
        if (await this.hasStarted(prefix)) continue;
        if (this.isFull) return false;
        await this.sendEmpty(prefix);
      }
      root = section;
    }

    const stream = new EntryStream(
      this.target, await this.target.leaves(root, this.position), root, this.position, this.parallelReads
    );
    if (!(await this.sendValue(root, stream))) return false;
    this.position = { key: root, beneath: true };
    return true;
  }

  private async opFor(key: string): Promise<'add' | 'replace'> {
    // Beneath a container that was itself replaced, whatever the base had is gone.
    const replaced = await this.replacedAt(key);
    return key === '' || (replaced === key && await this.base.kind(key) !== 'absent') ? 'replace' : 'add';
  }

  private async sendEmpty(key: string): Promise<void> {
    const value = await this.target.kind(key) === 'array' ? [] : {};
    this.push(await this.opFor(key), treeKeyToPointer(key), value, 2);
    this.owesValue = true;
  }

  private async sendValue(key: string, stream: EntryStream): Promise<boolean> {
    const first = await stream.at(0);
    if (!first) return true;
    if (this.sentSection(key) !== undefined) {
      stream.skipPast(this.position = { key, beneath: true });
      return true;
    }

    if (!(await this.hasStarted(key))) {
      if (this.isFull) return false;

      const whole = await this.gather(key, stream);
      if (whole) {
        this.push(await this.opFor(key), treeKeyToPointer(key), unflattenEntries(whole.entries), whole.size);
        stream.skipPast(this.position = { key, beneath: true });
        return true;
      }
      // Too big, so send it empty and then go through its members.
      await this.sendEmpty(key);
    }

    for (;;) {
      const entry = await stream.at(0);
      if (!entry || !isUnderPrefix(entry.key, key)) return true;
      if (entry.key === key) {
        // The array marker, which went with the empty array.
        stream.skipPast(this.position = { key, beneath: false });
        continue;
      }
      const child = joinKey(key, relativeKey(entry.key, key).split('\x00')[0]);
      if (!(await this.sendValue(child, stream))) return false;
    }
  }

  /** All entries under `key`, unless they do not fit in what is left of the page. */
  private async gather(
    key: string, stream: EntryStream
  ): Promise<{ entries: [string, StoredValue][]; size: number } | null> {
    const found: LeafEntry[] = [];
    let size = 0;
    let previous: string[] = [];
    for (let i = 0; ; i++) {
      const entry = await stream.at(i);
      if (!entry || !isUnderPrefix(entry.key, key)) break;
      // A section sent earlier has to be left out, which one value cannot do.
      if (this.section > 0 && this.sentSection(entry.key) !== undefined) return null;
      const segments = relativeKey(entry.key, key).split('\x00');
      let shared = 0;
      while (shared < segments.length && segments[shared] === previous[shared]) shared++;
      for (let s = shared; s < segments.length; s++) size += segments[s].length + 5;
      size += entry.valueMsgpack.length + 1;
      previous = segments;
      found.push(entry);
      if (found.length > 1 && this.size + size > this.maxBytes) return null;
    }
    return {
      entries: found.map(e => [relativeKey(e.key, key), decodeValue(e.valueMsgpack)]),
      size,
    };
  }
}

// ─── Public API ───────────────────────────────────────────────────────────────

/** Leave out sections that are, in either document, inside an array. */
async function usableSections(pointers: JSONPointer[], trees: Tree[]): Promise<string[]> {
  const sections: string[] = [];
  for (const pointer of pointers) {
    const key = pointerSegments(pointer).join('\x00');
    const kinds = await Promise.all(ancestorPrefixes(key).flatMap(p => trees.map(tree => tree.kind(p))));
    if (key !== '' && !kinds.includes('array')) sections.push(key);
  }
  return [...sections, ''];
}

export async function diffPage(
  keyA: KeyString | null,
  keyB: KeyString,
  adapter: StorageAdapter,
  options: DiffPageOptions = {}
): Promise<DiffPage> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  if (!(maxBytes > 0)) throw new Error('maxBytes must be greater than 0');
  const resume = options.after === undefined ? null : decodeResume(options.after);

  const [rootA, rootB] = await Promise.all([
    keyA === null ? null : adapter.readBlob(rootKey(keyA)).then(blob => decodeRoot(keyA, blob, adapter)),
    adapter.readBlob(rootKey(keyB)).then(blob => decodeRoot(keyB, blob, adapter)),
  ]);
  const base = rootA && entryHashToContentHash(rootA.entryHash);
  const target = entryHashToContentHash(rootB.entryHash);
  // Half of one version followed by half of another would be neither.
  if (resume && resume.base !== base) throw new ConcurrentModificationError(keyA ?? keyB);
  if (resume && resume.target !== target) throw new ConcurrentModificationError(keyB);
  if (base === target) return { patch: toPatch('[]'), next: null };

  const treeA = new Tree(rootA?.chunkHash ?? null, keyA ?? keyB, adapter);
  const treeB = new Tree(rootB.chunkHash, keyB, adapter);
  const sections = resume?.sections ?? await usableSections(options.first ?? [], [treeA, treeB]);

  const page = new PageBuilder(
    treeA, treeB, sections, resume?.section ?? 0, resume?.position ?? null, maxBytes,
    Math.min(MAX_PARALLEL_READS, Math.ceil(maxBytes / rootB.chunkSize) + 1)
  );
  const stopped = await page.build();

  return {
    patch: toPatch(JSON.stringify(page.ops)),
    next: stopped && encodeResume({ base, target, sections, ...stopped }),
  };
}
