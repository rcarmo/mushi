import type { ConversationView } from '@earendil-works/pi-durable';

type Entry = ConversationView['entries'][number];
export type TranscriptPageToken = Readonly<{ epoch: string; revision: number; boundary: string }>;
export function statePath(epoch: string, revision: number) {
  if (!epoch || !Number.isSafeInteger(revision) || revision < 0) return '/api/state';
  return `/api/state?${new URLSearchParams({ epoch, revision: String(revision) })}`;
}
export type TranscriptState = Readonly<{
  epoch: string;
  transcriptRevision: number;
  transcript: { total: number; pageLimit: number; boundary: string };
}>;
export type TranscriptPage = Readonly<{
  epoch: string; revision: number; start: number; end: number; total: number; hasMore: boolean;
  entries: readonly { entry: unknown; truncated?: boolean }[];
}>;

/** Keeps loaded entry positions, not durable IDs, in exact SDK active-view order. */
export class TranscriptPages {
  private epoch = '';
  private revision = -1;
  private syncedRevision = -1;
  private boundary = '';
  private total = 0;
  private loaded = new Map<number, Entry>();
  private truncated = new Set<number>();
  private detached = false;
  constructor(private limit = 96) {}

  observe(state: TranscriptState): TranscriptPageToken {
    const boundary = state.transcript.boundary;
    if (state.epoch !== this.epoch || boundary !== this.boundary) { this.loaded.clear(); this.truncated.clear(); this.syncedRevision = -1; this.detached = false; }
    this.epoch = state.epoch;
    this.revision = state.transcriptRevision;
    this.boundary = boundary;
    this.total = state.transcript.total;
    for (const position of this.loaded.keys()) if (position >= this.total) { this.loaded.delete(position); this.truncated.delete(position); }
    return this.token();
  }

  token(): TranscriptPageToken {
    return Object.freeze({ epoch: this.epoch, revision: this.revision, boundary: this.boundary });
  }

  needsLatest() { return !this.detached && (this.syncedRevision !== this.revision || !this.epoch); }

  accept(page: TranscriptPage, token: TranscriptPageToken) {
    const current = this.token();
    if (page.epoch !== token.epoch || page.revision !== token.revision ||
      page.total !== this.total || token.epoch !== current.epoch ||
      token.revision !== current.revision || token.boundary !== current.boundary) return false;
    if (page.start < 0 || page.end < page.start || page.end > page.total || page.entries.length !== page.end - page.start) return false;
    // An automatic latest request may still be in flight when earlier paging detaches the window.
    if (this.detached && page.end === page.total) return false;
    const next = new Map(this.loaded), nextTruncated = new Set(this.truncated);
    for (const [offset, item] of page.entries.entries()) {
      if (!item || typeof item.entry !== 'object' || item.entry === null || Array.isArray(item.entry)) return false;
      const position = page.start + offset;
      next.set(position, item.entry as Entry);
      if (item.truncated) nextTruncated.add(position); else nextTruncated.delete(position);
    }
    this.loaded = next; this.truncated = nextTruncated;
    const positions = [...this.loaded.keys()].sort((a, b) => a - b);
    const excess = Math.max(0, positions.length - this.limit);
    const evict = excess ? (page.end === page.total ? positions.slice(0, excess) : positions.slice(-excess)) : [];
    for (const position of evict) { this.loaded.delete(position); this.truncated.delete(position); }
    if (page.end === page.total) this.syncedRevision = page.revision;
    // A concurrent append alone does not detach us; an earlier page must evict the tail.
    if (page.end < page.total && excess > 0) this.detached = true;
    return true;
  }

  replaceLatest(page: TranscriptPage, token: TranscriptPageToken) {
    const current = this.token();
    if (token.epoch !== current.epoch || token.revision !== current.revision || token.boundary !== current.boundary ||
      page.epoch !== token.epoch || page.revision !== token.revision || page.total !== this.total || page.end !== page.total ||
      page.entries.length !== page.end - page.start) return false;
    const nextLoaded = new Map<number, Entry>(), nextTruncated = new Set<number>();
    for (const [offset, item] of page.entries.entries()) {
      if (!item || typeof item.entry !== 'object' || item.entry === null || Array.isArray(item.entry)) return false;
      const position = page.start + offset;
      nextLoaded.set(position, item.entry as Entry);
      if (item.truncated) nextTruncated.add(position);
    }
    this.loaded = nextLoaded; this.truncated = nextTruncated; this.syncedRevision = page.revision; this.detached = false;
    return true;
  }
  get oldest() {
    let position = Math.max(...this.loaded.keys());
    if (!Number.isFinite(position)) return this.total;
    while (this.loaded.has(position - 1)) position--;
    return position;
  }
  get hasEarlier() { return this.oldest > 0; }
  get hasLatest() { return this.total === 0 || this.loaded.has(this.total - 1); }
  get hasTruncated() { return this.truncated.size > 0; }
  get entries() {
    const start = this.oldest;
    return [...this.loaded].filter(([position]) => position >= start).sort(([left], [right]) => left - right).map(([, entry]) => entry);
  }
}
