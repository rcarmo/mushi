import type { ConversationView } from '@earendil-works/pi-durable';

export const TRANSCRIPT_PAGE_LIMIT = 12;
export const TRANSCRIPT_ENTRY_LIMIT = 128 * 1024;
export const TRANSCRIPT_DOCS_LIMIT = 256 * 1024;
const MAX_DEPTH = 12;
const MAX_STRING = 64 * 1024;
const MAX_KEYS = 128;
const MAX_ITEMS = 64;

type BoundedValue = { value: unknown; truncated: boolean };

function utf8Slice(value: string, limit: number) {
  const encoded = (text: string) => Buffer.byteLength(JSON.stringify(text));
  if (encoded(value) <= limit) return { text: value, cut: false };
  const suffix = '… [truncated]';
  const markerFits = encoded(suffix) <= limit;
  let low = 0, high = value.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    const candidate = value.slice(0, middle) + (markerFits ? suffix : '');
    if (encoded(candidate) <= limit) low = middle;
    else high = middle - 1;
  }
  if (low && /[\uD800-\uDBFF]/.test(value[low - 1]!)) low--;
  return { text: value.slice(0, low) + (markerFits ? suffix : ''), cut: true };
}

function fieldPriority(key: string, value: unknown) {
  if (['run', 'generation', 'compactionFailure', 'compactions', 'attempt', 'deferred', 'retry', 'at', 'pollAt', 'inputs', 'blocking', 'reason'].includes(key)) return -1;
  if (['tools', 'nestedTools'].includes(key)) return 3;
  if (['id', 'kind', 'conversationId', 'head', 'role', 'type', 'toolCallId', 'toolName', 'name', 'isError', 'durationMs', 'status', 'code', 'mimeType'].includes(key)) return 0;
  return value === null || typeof value !== 'object' ? 1 : 2;
}

/** Clone only a bounded projection; image bytes are display-only and never cross this protocol. */
function cloneBounded(input: unknown, budget: number, depth: number, seen: Set<object>): BoundedValue {
  if (input === null || typeof input === 'boolean' || typeof input === 'number') return { value: input, truncated: false };
  if (typeof input === 'string') {
    const bounded = utf8Slice(input, Math.min(MAX_STRING, budget - 16));
    return { value: bounded.text, truncated: bounded.cut };
  }
  if (typeof input !== 'object' || depth >= MAX_DEPTH || seen.has(input)) return { value: '[bounded]', truncated: true };
  seen.add(input);
  if (Array.isArray(input)) {
    const values: unknown[] = [];
    let used = 2, truncated = input.length > MAX_ITEMS;
    for (const item of input.slice(0, MAX_ITEMS)) {
      const next = cloneBounded(item, Math.max(8, budget - used - 1), depth + 1, seen);
      const bytes = Buffer.byteLength(JSON.stringify(next.value));
      if (used + bytes > budget) { truncated = true; break; }
      values.push(next.value); used += bytes + (values.length > 1 ? 1 : 0); truncated ||= next.truncated;
    }
    seen.delete(input);
    return { value: values, truncated };
  }
  const output: Record<string, unknown> = {};
  let used = 2, count = 0, truncated = false;
  const source = input as Record<string, unknown>;
  const fields = Object.entries(source).sort(([left, leftValue], [right, rightValue]) => fieldPriority(left, leftValue) - fieldPriority(right, rightValue));
  for (const [key, raw] of fields) {
    if (key === 'data' && source.type === 'image' && typeof raw === 'string') { truncated = true; continue; }
    if (count >= MAX_KEYS) { truncated = true; break; }
    const keyBytes = Buffer.byteLength(JSON.stringify(key));
    if (used + keyBytes + 2 > budget) { truncated = true; break; }
    const next = cloneBounded(raw, Math.max(8, budget - used - keyBytes - 2), depth + 1, seen);
    const bytes = Buffer.byteLength(JSON.stringify(next.value));
    if (used + keyBytes + bytes + 2 > budget) { truncated = true; break; }
    output[key] = next.value;
    used += keyBytes + bytes + 2 + (count ? 1 : 0); count++; truncated ||= next.truncated;
  }
  seen.delete(input);
  return { value: output, truncated };
}

export function boundProtocolValue(value: unknown, limit: number): BoundedValue {
  const bounded = cloneBounded(value, limit, 0, new Set());
  const encoded = JSON.stringify(bounded.value);
  if (Buffer.byteLength(encoded) <= limit) return bounded;
  return { value: null, truncated: true };
}

export function transcriptBoundary(view: ConversationView) {
  const first = view.entries[0];
  return first === undefined ? 'empty' : JSON.stringify([first.id, first.head ?? null]);
}

function boundedLive(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { value, truncated: false };
  const source = value as Record<string, unknown>, result: Record<string, unknown> = {};
  let truncated = false;
  for (const [key, raw] of Object.entries(source)) {
    if ((key === 'tools' || key === 'nestedTools') && Array.isArray(raw)) {
      const slots = raw.slice(0, 64).map(slot => {
        const bounded = boundProtocolValue(slot, 8 * 1024);
        truncated ||= bounded.truncated;
        return bounded.value;
      });
      result[key] = slots;
      truncated ||= raw.length > slots.length;
      continue;
    }
    const bounded = boundProtocolValue(raw, key === 'generation' ? 48 * 1024 : 16 * 1024);
    result[key] = bounded.value;
    truncated ||= bounded.truncated;
  }
  return { value: result, truncated };
}

export function boundedView(view: ConversationView) {
  const source = view.docs as Record<string, unknown>;
  const docs: Record<string, unknown> = {};
  let truncated = false, remaining = TRANSCRIPT_DOCS_LIMIT;
  const put = (key: string, value: unknown, reserve: number) => {
    const bounded = boundProtocolValue(value, Math.min(reserve, remaining));
    const encoded = Buffer.byteLength(JSON.stringify({ [key]: bounded.value }));
    if (bounded.value !== null && encoded <= remaining) {
      docs[key] = bounded.value;
      remaining -= encoded;
    } else truncated = true;
    truncated ||= bounded.truncated;
  };
  const inbox = source['pi.inbox'];
  if (inbox && typeof inbox === 'object' && Array.isArray((inbox as Record<string, unknown>).items)) {
    const count = (inbox as { items: unknown[] }).items.length;
    docs['pi.inbox'] = { count, items: [] };
    remaining -= Buffer.byteLength(JSON.stringify({ 'pi.inbox': docs['pi.inbox'] }));
  }
  if (Object.hasOwn(source, 'pi.live')) {
    const live = boundedLive(source['pi.live']);
    put('pi.live', live.value, 220 * 1024);
    truncated ||= live.truncated;
  }
  for (const [key, value] of Object.entries(source)) {
    if (key === 'pi.live' || key === 'pi.inbox') continue;
    put(key, value, 16 * 1024);
  }
  return { conversation: view.conversation, docs, docsTruncated: truncated };
}

export function transcriptPage(view: ConversationView, before: number | undefined, limit: number) {
  const total = view.entries.length;
  const end = before === undefined ? total : Math.min(Math.max(0, Math.trunc(before)), total);
  const start = Math.max(0, end - Math.min(TRANSCRIPT_PAGE_LIMIT, Math.max(1, Math.trunc(limit))));
  const entries = view.entries.slice(start, end).map(entry => {
    const bounded = boundProtocolValue(entry, TRANSCRIPT_ENTRY_LIMIT);
    const fallback = { id: entry.id, kind: entry.kind, ...(entry.head === undefined ? {} : { head: entry.head }), model: [] };
    const value = bounded.value && typeof bounded.value === 'object' && !Array.isArray(bounded.value) ? bounded.value as Record<string, unknown> : fallback;
    if (!Array.isArray(value.model)) value.model = [];
    value.id ??= entry.id;
    value.kind ??= entry.kind;
    if (entry.head !== undefined) value.head ??= entry.head;
    return { entry: value, truncated: bounded.truncated };
  });
  return { start, end, total, hasMore: start > 0, entries };
}
