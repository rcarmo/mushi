import { expect, test } from 'bun:test';
import type { ConversationView } from '@earendil-works/pi-durable';
import { projectTranscript, toolOutput, duration, editsOf, type ToolItem } from '../web/transcript-model.ts';
import { safeHttpsLink, stableMarkdownBoundary } from '../web/markdown.ts';
import { plainTerminal, terminalSegments } from '../web/terminal.ts';
import { languageFor } from '../web/code.ts';
import { boundProtocolValue, boundedView, transcriptPage, TRANSCRIPT_DOCS_LIMIT, TRANSCRIPT_ENTRY_LIMIT } from '../agent/transcript-page.ts';
import { TranscriptPages, statePath, type TranscriptPage, type TranscriptState } from '../web/transcript-pages.ts';

// Wire-format fixtures; numeric IDs are branded only by the real harness.
function view(entries: object[], live: object = {}): ConversationView {
  return JSON.parse(JSON.stringify({ conversation: { id: 1 }, entries, docs: { 'pi.live': live } }));
}
function call(id: number, callId: string, name: string, args: object) {
  return { id, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'toolCall', id: callId, name, arguments: args }], stopReason: 'toolUse' }] };
}
function result(id: number, callId: string, text: string, isError = false, data: object = {}) {
  return { id, kind: 'pi.tool-result', data, model: [{ role: 'toolResult', toolCallId: callId, toolName: 'bash', content: [{ type: 'text', text }], isError, durationMs: 720 }] };
}
function tools(value: ConversationView) { return projectTranscript(value).filter((item): item is ToolItem => item.kind === 'tool'); }

test('bounded transcript pages keep newest entries and reusable call/result seams without whole-view payloads', () => {
  const entries = Array.from({ length: 30 }, (_, index) => index === 17
    ? call(index + 1, 'cross-page', 'read', { path: 'localized-日本語.txt' })
    : index === 18 ? result(index + 1, 'cross-page', '準備ができました')
      : { id: index + 1, kind: 'pi.user', model: [{ role: 'user', content: `message ${index + 1}` }] });
  const value = view(entries);
  const newest = transcriptPage(value, undefined, 12);
  const prior = transcriptPage(value, newest.start, 12);
  const merged = [...prior.entries, ...newest.entries].map(item => item.entry) as unknown as ConversationView['entries'];
  const projected = tools(view([...merged] as object[]));
  expect(newest.entries).toHaveLength(12);
  expect(newest.total).toBe(30);
  expect(projected.find(item => item.callId === 'cross-page' && item.output === '準備ができました')).toBeDefined();
  expect(JSON.stringify(newest).includes('message 1')).toBe(false);
});

test('page window stays ordered across appends, compaction and stale in-flight pages', () => {
  const state = (revision: number, total: number, boundary = 'initial'): TranscriptState => ({ epoch: 'daemon-a', transcriptRevision: revision, transcript: { total, pageLimit: 12, boundary } });
  const page = (start: number, end: number, total: number, revision: number, entries?: unknown[]): TranscriptPage => ({
    epoch: 'daemon-a', revision, start, end, total, hasMore: start > 0,
    entries: Array.from({ length: end - start }, (_, offset) => ({ entry: entries?.[offset] ?? { id: start + offset + 1, kind: 'pi.user', model: [] } })),
  });
  const pages = new TranscriptPages(36);
  let token = pages.observe(state(1, 30));
  expect(pages.accept(page(18, 30, 30, 1), token)).toBe(true);
  expect(pages.accept(page(6, 18, 30, 1), token)).toBe(true);
  expect(pages.oldest).toBe(6);
  token = pages.observe(state(2, 31));
  expect(pages.accept(page(19, 31, 31, 2), token)).toBe(true);
  expect(pages.oldest).toBe(6);
  const stale = token;
  token = pages.observe(state(3, 20, '[500,12]'));
  expect(pages.accept(page(8, 20, 20, 2), stale)).toBe(false);
  const compacted = [{ id: 500, head: 12, kind: 'pi.compaction', model: [] }, ...Array.from({ length: 7 }, (_, i) => ({ id: 493 - i, kind: 'pi.user', model: [] }))];
  expect(pages.accept(page(8, 20, 20, 3), token)).toBe(true);
  expect(pages.accept(page(0, 12, 20, 3, compacted), token)).toBe(true);
  expect(Number(pages.entries[0]?.id)).toBe(500);
  expect(pages.entries.map(entry => Number(entry.id))).not.toContain(1);
  expect(pages.entries.every((entry, index, all) => index === 0 || all[index - 1] !== entry)).toBe(true);
});

test('bounded history windows retain a contiguous newest cursor and refetch after same revision boundary replacement', () => {
  const state = (epoch: string, boundary: string): TranscriptState => ({ epoch, transcriptRevision: 7, transcript: { total: 60, pageLimit: 12, boundary } });
  const pages = new TranscriptPages(24);
  let token = pages.observe(state('one', 'a'));
  pages.accept({ epoch: 'one', revision: 7, start: 48, end: 60, total: 60, hasMore: true, entries: Array.from({ length: 12 }, (_, i) => ({ entry: { id: 49 + i } })) }, token);
  pages.accept({ epoch: 'one', revision: 7, start: 0, end: 12, total: 60, hasMore: false, entries: Array.from({ length: 12 }, (_, i) => ({ entry: { id: 1000 + i } })) }, token);
  expect(pages.oldest).toBe(48);
  expect(pages.hasEarlier).toBe(true);
  token = pages.observe(state('one', 'b'));
  expect(pages.needsLatest()).toBe(true);
  expect(pages.entries).toHaveLength(0);
  pages.accept({ epoch: 'one', revision: 7, start: 48, end: 60, total: 60, hasMore: true, entries: Array.from({ length: 12 }, (_, i) => ({ entry: { id: 2000 + i } })) }, token);
  expect(pages.needsLatest()).toBe(false);
  token = pages.observe(state('two', 'b'));
  expect(pages.needsLatest()).toBe(true);
  expect(pages.accept({ epoch: 'one', revision: 7, start: 48, end: 60, total: 60, hasMore: true, entries: [] }, token)).toBe(false);
});

test('latest-window replacement is atomic and ignores a stale success after a newer sync', () => {
  const initial: TranscriptState = { epoch: 'daemon', transcriptRevision: 1, transcript: { total: 20, pageLimit: 12, boundary: 'a' } };
  const pages = new TranscriptPages(24);
  const stale = pages.observe(initial);
  pages.accept({ epoch: 'daemon', revision: 1, start: 8, end: 20, total: 20, hasMore: true,
    entries: Array.from({ length: 12 }, (_, i) => ({ entry: { id: 9 + i } })) }, stale);
  const current: TranscriptState = { epoch: 'daemon', transcriptRevision: 2, transcript: { total: 21, pageLimit: 12, boundary: 'a' } };
  const newest = pages.observe(current);
  const replacement = { epoch: 'daemon', revision: 2, start: 9, end: 21, total: 21, hasMore: true,
    entries: Array.from({ length: 12 }, (_, i) => ({ entry: { id: 100 + i } })) };
  expect(pages.replaceLatest(replacement, newest)).toBe(true);
  const before = pages.entries.map(entry => entry.id);
  expect(pages.replaceLatest({ ...replacement, revision: 1, epoch: 'old' }, stale)).toBe(false);
  expect(pages.entries.map(entry => entry.id)).toEqual(before);
});

test('detached older history remains stable across append until explicit latest return', () => {
  const pages = new TranscriptPages(4);
  const state = (revision: number, total: number): TranscriptState => ({ epoch: 'daemon', transcriptRevision: revision, transcript: { total, pageLimit: 2, boundary: 'same' } });
  const makePage = (revision: number, start: number, end: number, total: number): TranscriptPage => ({ epoch: 'daemon', revision, start, end, total, hasMore: start > 0,
    entries: Array.from({ length: end - start }, (_, i) => ({ entry: { id: start + i + 1 } })) });
  let token = pages.observe(state(1, 10));
  expect(pages.accept(makePage(1, 8, 10, 10), token)).toBe(true);
  expect(pages.accept(makePage(1, 6, 8, 10), token)).toBe(true);
  expect(pages.accept(makePage(1, 2, 6, 10), token)).toBe(true);
  expect(pages.hasLatest).toBe(false);
  const older = pages.entries.map(entry => Number(entry.id));
  token = pages.observe(state(2, 11));
  expect(pages.needsLatest()).toBe(false);
  // The automatic page might have been queued before the user loaded earlier history.
  expect(pages.accept(makePage(2, 9, 11, 11), token)).toBe(false);
  expect(pages.entries.map(entry => Number(entry.id))).toEqual(older);
  expect(pages.hasLatest).toBe(false);
  expect(pages.replaceLatest(makePage(2, 9, 11, 11), token)).toBe(true);
  expect(pages.hasLatest).toBe(true);
  expect(pages.entries.map(entry => Number(entry.id))).toEqual([10, 11]);
});

test('under-cap earlier page does not detach while an append refresh is in flight', () => {
  const pages = new TranscriptPages(24);
  const state = (revision: number, total: number): TranscriptState => ({ epoch: 'daemon', transcriptRevision: revision, transcript: { total, pageLimit: 4, boundary: 'same' } });
  const page = (revision: number, start: number, end: number, total: number): TranscriptPage => ({ epoch: 'daemon', revision, start, end, total, hasMore: start > 0,
    entries: Array.from({ length: end - start }, (_, i) => ({ entry: { id: start + i + 1 } })) });
  const initial = pages.observe(state(1, 10));
  expect(pages.accept(page(1, 6, 10, 10), initial)).toBe(true);
  const append = pages.observe(state(2, 11));
  expect(pages.accept(page(2, 2, 6, 11), append)).toBe(true);
  expect(pages.needsLatest()).toBe(true);
  expect(pages.accept(page(2, 7, 11, 11), append)).toBe(true);
  expect(pages.hasLatest).toBe(true);
  expect(pages.entries.map(entry => Number(entry.id))).toEqual([3, 4, 5, 6, 7, 8, 9, 10, 11]);
});

test('state reconnect query is omitted after an unsynced stop and restored after a restart', () => {
  expect(statePath('daemon', 4)).toBe('/api/state?epoch=daemon&revision=4');
  expect(statePath('daemon', -1)).toBe('/api/state');
  expect(statePath('', 4)).toBe('/api/state');
  expect(/^\/api\/state(?:\?epoch=[A-Za-z0-9-]{1,80}&revision=[0-9]{1,12})?$/.test(statePath('daemon', -1))).toBe(true);
});

test('localized giant entries and live docs preserve semantic fields, bounds escaping and surfaces truncation', () => {
  const giant = '日本語の大きな出力\n'.repeat(250000);
  const entry = result(2, 'giant', giant);
  (entry.model[0]!.content as unknown[]).push({ type: 'image', mimeType: 'image/png', data: 'private-base64'.repeat(20000) });
  const page = transcriptPage(view([entry]), undefined, 1);
  const encoded = JSON.stringify(page);
  const boundedMessage = (page.entries[0]?.entry as any).model[0];
  expect(boundedMessage.isError).toBe(false);
  expect(boundedMessage.role).toBe('toolResult');
  expect(Buffer.byteLength(encoded)).toBeLessThan(TRANSCRIPT_ENTRY_LIMIT + 2048);
  expect(page.entries[0]?.truncated).toBe(true);
  expect(encoded).not.toContain('private-base64');
  expect(encoded).toContain('[truncated]');
  const state = boundedView(view([], { generation: { message: { role: 'assistant', content: [{ type: 'text', text: giant }] } } }));
  expect(Buffer.byteLength(JSON.stringify(state.docs))).toBeLessThanOrEqual(TRANSCRIPT_DOCS_LIMIT);
  expect(state.docsTruncated).toBe(true);
  const tenSlots = Array.from({ length: 10 }, (_, index) => ({
    callId: `localized-${index}`, name: 'read', status: 'running', taskId: index,
    output: '日本語\\\n"'.repeat(5000), details: { path: `場所-${index}.txt` },
  }));
  const control = boundedView(view([], { run: { taskId: 99, inputs: [1] }, tools: tenSlots,
    generation: { attempt: 2, deferred: { pollAt: 10 } }, compactionFailure: { taskId: 98, reason: 'limit', error: '失敗' } }));
  expect((control.docs as any)['pi.live'].run.taskId).toBe(99);
  expect((control.docs as any)['pi.live'].generation.deferred.pollAt).toBe(10);
  expect((control.docs as any)['pi.live'].compactionFailure.error).toBe('失敗');
  expect((control.docs as any)['pi.live'].tools).toHaveLength(10);
  const withQueue = boundedView({ ...view([], {}), docs: { 'pi.live': { tools: tenSlots }, 'pi.inbox': { items: Array.from({ length: 7 }, (_, i) => ({ input: `queued-${i}`.repeat(100000) })) } } });
  expect((withQueue.docs as any)['pi.inbox'].count).toBe(7);
  expect((withQueue.docs as any)['pi.inbox'].items).toEqual([]);
  expect(boundProtocolValue({ nested: giant }, 1024).truncated).toBe(true);
  const failed = result(3, 'failed', ('"\\\\\n日本語').repeat(30000), true);
  const failedPage = transcriptPage(view([failed]), undefined, 1);
  const failedItem = failedPage.entries[0]!;
  const failedEntry = failedItem.entry as any;
  expect(failedEntry.model[0].isError).toBe(true);
  expect(failedEntry.model[0].content[0].text).toContain('[truncated]');
  expect(failedItem.truncated).toBe(true);
  expect(tools(view([failedEntry]))[0]?.status).toBe('error');
  expect(Buffer.byteLength(JSON.stringify(failedPage))).toBeLessThan(TRANSCRIPT_ENTRY_LIMIT + 2048);
});

test('clipped transcript model shapes are ignored without throwing valid surrounding messages', () => {
  const malformed = view([
    { id: 1, kind: 'pi.user', model: [{ role: 'user', content: 'before' }, { role: '' }, { role: 'assistant' }] },
    { id: 2, kind: 'pi.assistant', model: [{ role: 'toolResult', toolCallId: 7, content: [] }, { role: 'assistant', content: [{ type: 9 }, { type: 'text', text: 'after' }] }] },
  ]);
  const items = projectTranscript(malformed);
  expect(items.map(item => item.kind === 'message' && item.text).filter(Boolean)).toEqual(['before', 'after']);
  const malformedLive = view([], { tools: { length: 2 }, nestedTools: [null, {}, { callId: 'bad', name: 'read', status: 'unknown', parentTaskId: 1 }] });
  expect(() => projectTranscript(malformedLive)).not.toThrow();
  expect(projectTranscript(malformedLive)).toEqual([]);
});

test('transcript projection pairs actual calls and results without duplicate rows or mutation', () => {
  const value = view([call(1, 'a', 'bash', { command: 'git status' }), result(2, 'a', 'clean')]);
  const original = JSON.stringify(value), projected = tools(value);
  expect(projected).toHaveLength(1);
  expect(projected[0]?.args.command).toBe('git status');
  expect(projected[0]?.output).toBe('clean'); expect(projected[0]?.status).toBe('done');
  expect(projected[0]?.exitCode).toBe(0); expect(projected[0]?.durationMs).toBe(720);
  expect(JSON.stringify(value)).toBe(original);
});

test('reused provider call IDs match the latest unsettled call, not an earlier round', () => {
  const value = view([call(1, 'same', 'bash', { command: 'first' }), result(2, 'same', 'one'), call(3, 'same', 'bash', { command: 'second' }), result(4, 'same', 'two', true)]);
  const projected = tools(value);
  expect(projected.map(item => item.output)).toEqual(['one', 'two']);
  expect(projected.map(item => item.status)).toEqual(['done', 'error']);
  expect(projected[0]?.id).not.toBe(projected[1]?.id);
});

test('structured diagnostics are separate from file content; literal harness markup is preserved', () => {
  const notes = [{ severity: 'error', code: 'exit_code', message: 'Command exited with code 7' }];
  const annotation = '<harness>\n[error] Command exited with code 7\n</harness>';
  const entry = result(2, 'a', annotation, true, { diagnostics: notes });
  entry.model[0]!.content.push({ type: 'text', text: annotation });
  const projected = tools(view([call(1, 'a', 'bash', { command: 'exit 7' }), entry]));
  expect(projected[0]?.output).toBe(annotation); // only the SDK-appended copy removed
  expect(projected[0]?.diagnostics).toEqual(notes);
  expect(projected[0]?.exitCode).toBe(7); expect(projected[0]?.status).toBe('error');
  const literal = tools(view([result(3, 'orphan', '<harness>user file</harness>')]));
  expect(literal[0]?.output).toBe('<harness>user file</harness>');
});

test('live and nested progress attach to their durable calls, while missing results never become success', () => {
  const value = view([call(1, 'parent', 'bash', { command: 'run' })], {
    tools: [{ callId: 'parent', name: 'bash', status: 'running', taskId: 20, output: 'live' }],
    nestedTools: [{ callId: 'parent/child', name: 'read', status: 'done', taskId: 21, parentTaskId: 20, arguments: { path: 'src/a.ts' }, summary: { isError: true, error: 'missing file', durationMs: 2 } }],
  });
  const projected = tools(value);
  expect(projected).toHaveLength(1); expect(projected[0]?.status).toBe('running');
  expect(projected[0]?.children[0]?.status).toBe('error'); expect(projected[0]?.children[0]?.output).toBe('missing file');
  expect(tools(view([call(1, 'lost', 'write', { path: 'a', content: 'b' })]))[0]?.status).toBe('interrupted');
});

test('parked tool calls keep their waiting and sleeping statuses', () => {
  const value = view([call(1, 'parent', 'bash', { command: 'run' })], {
    tools: [{ callId: 'parent', name: 'bash', status: 'waiting', taskId: 20 }],
    nestedTools: [{ callId: 'parent/child', name: 'read', status: 'sleeping', taskId: 21, parentTaskId: 20 }],
  });
  const [parent] = tools(value);
  expect(parent?.status).toBe('waiting');
  expect(parent?.children[0]?.status).toBe('sleeping');
});

test('partial tool-call argument JSON is not assistant prose, and image payloads are not materialized into output', () => {
  const partial = view([], { run: { taskId: 10 }, generation: { message: { role: 'assistant', content: [{ type: 'text', text: 'Reading…' }, { type: 'toolCall', id: 'partial', name: 'read', arguments: { path: '<script>' } }] } } });
  const items = projectTranscript(partial);
  expect(items).toHaveLength(1); expect(items[0]?.kind).toBe('message');
  const image = result(2, 'image', '');
  image.model[0]!.content = JSON.parse('[{"type":"image","mimeType":"image/png","data":"private-base64"}]');
  const item = tools(view([image]))[0]!;
  expect(item.images).toEqual(['image/png']); expect(JSON.stringify(item)).not.toContain('private-base64');
});

test('display helpers retain SDK argument repairs and correct duration boundaries', () => {
  const item = tools(view([call(1, 'edit', 'edit', { edits: '{invalid', oldText: 'before', newText: 'after' })]))[0]!;
  expect(editsOf(item)).toEqual([{ oldText: 'before', newText: 'after' }]);
  expect(duration(720)).toBe('720ms'); expect(duration(119600)).toBe('2m 0s');
});

test('file language inference does not treat prototype properties as language aliases', () => {
  expect(languageFor('agent.ts')).toBe('typescript');
  expect(languageFor('file.constructor')).toBe('');
  expect(languageFor('file.__proto__')).toBe('');
});

test('reader links cannot invoke native schemes or smuggle credentials, whitespace or nonstandard ports', () => {
  expect(safeHttpsLink('https://example.com/docs?q=ok#section')).toBe('https://example.com/docs?q=ok#section');
  for (const url of ['javascript:alert(1)', 'data:text/html,<script>', 'file:///data/data/io.carmo.mushi/files/home/.mushi/auth.json', 'content://private', 'intent://attack', 'http://example.com', 'https://user:password@example.com', 'https://example.com:444/', 'https://example.com/\nattack']) expect(safeHttpsLink(url)).toBeNull();
});

test('streaming Markdown freezes complete independent blocks, not open fences, lists or reference links', () => {
  expect(stableMarkdownBoundary('Hello.\n\nStill writing')).toBe('Hello.\n\n'.length);
  expect(stableMarkdownBoundary('```js\n[1,2]\n\n')).toBe(0);
  expect(stableMarkdownBoundary('```js\n[1,2]\n```\n\nTail')).toBe('```js\n[1,2]\n```\n\n'.length);
  expect(stableMarkdownBoundary('- one\n\n- two\n\n')).toBe(0);
  expect(stableMarkdownBoundary('[ref]\n\nmore\n\n[ref]: https://example.com\n\n')).toBe(0);
});

test('terminal display handles SGR only and strips OSC clipboard/link commands and cursor controls', () => {
  const data = '\x1b[31mfailed\x1b[0m\n\x1b]52;c;YXR0YWNr\x07safe\x1b]8;;https://evil.test\x07link\x1b]8;;\x07\x1b[2J';
  expect(plainTerminal(data)).toBe('failed\nsafelink');
  expect(terminalSegments(data)[0]?.classes).toContain('term-fg-red');
  expect(JSON.stringify(terminalSegments(data))).not.toContain('evil.test');
  expect(plainTerminal('10%\r90%\rdone\r\nnext')).toBe('done\nnext');
});
