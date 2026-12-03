#!/usr/bin/env bun
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const args = new Map(process.argv.slice(2).map(value => {
  const [key, raw = ''] = value.replace(/^--/, '').split('=', 2);
  return [key, raw];
}));
const numberArg = (name, fallback) => {
  const value = Number(args.get(name));
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
};
const turns = numberArg('turns', 240);
const bodyChars = numberArg('body-chars', 1200);
const durationMs = numberArg('duration-ms', 6000);
const output = args.get('output') || '';
const screenshotPath = args.get('screenshot') || '';
const forceFullHistory = process.env.MUSHI_PROFILE_FULL_HISTORY === '1';
const profileApp = process.env.MUSHI_PROFILE_APP || '';
const playwrightModule = process.env.MUSHI_PLAYWRIGHT_MODULE || 'playwright';
const chromiumPath = process.env.MUSHI_CHROMIUM || '/opt/kintsugi/bin/chromium';
const english = [
  'Review this worker carefully and summarize the exact lifecycle changes.',
  'The implementation should preserve pending work when the screen closes, then resume only the interrupted durable task.',
  'Please keep the explanation concrete: list the changed files, the verification command, and any remaining limitation.',
].join(' ');
const japanese = [
  'この作業では、画面を閉じても進行中の処理を保持し、再開時に同じ処理を二重実行しないようにします。',
  '変更範囲は小さく保ち、テスト結果と未確認の部分を日本語で明確に報告してください。',
  '設定ファイル、認証情報、会話履歴は既存のものを上書きせず、そのまま維持します。',
].join(' ');
function messageBody(index) {
  const prefix = index % 2 ? `Japanese follow-up ${index}\n\n${japanese}` : `Implementation note ${index}\n\n${english}`;
  const markdown = index % 7 === 0 ? '\n\n- Keep the request ID stable.\n- **Do not replay** external side effects.\n- 再試行前に結果を確認します。\n\n```ts\nawait session.submit({ requestId, text });\n```' : '\n\nNext, verify the narrow layout, {日本語|にほんご} ruby rendering, and long output cards.';
  return (prefix + markdown + '\n').repeat(Math.ceil(bodyChars / (prefix.length + markdown.length))).slice(0, bodyChars);
}
function fixtureView() {
  const entries = [];
  for (let index = 1; index <= turns; index++) {
    entries.push({ id: index * 2 - 1, kind: 'pi.user', model: [{ role: 'user', content: messageBody(index) }] });
    entries.push({ id: index * 2, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'text', text: messageBody(index + 1000) }] }] });
  }
  return { conversation: { id: 9001 }, entries, docs: { 'pi.live': {}, 'pi.inbox': { items: [] } } };
}
const viewTemplate = fixtureView();
const epoch = crypto.randomUUID();
const sourceBytes = new TextEncoder().encode(JSON.stringify(viewTemplate)).byteLength;
const fixtureSource = `
const profileFixture=${JSON.stringify(viewTemplate)};
let profileEpoch=${JSON.stringify(epoch)}, profileTranscriptRevision=1, profileStateRevision=1, profileCompaction=null, disconnectNextState=false, runtimeEnabled=true;
const uuidPattern=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
window.__profile = { stateCalls: 0, transcriptCalls: 0, replyBytes: 0, streamTokens: 0, phase: 'loading', mutations: 0, stateTimes: [], statePaths: [], transcriptPaths: [], disconnectCalls: 0, protocolErrors: [] };
window.__profile.disconnect = () => { disconnectNextState=true; };
window.__profile.stop = () => { runtimeEnabled=false; };
window.__profile.append = () => {
  const id=profileFixture.entries.length+1;
  profileFixture.entries.push({id,kind:'pi.user',model:[{role:'user',content:'Append marker: localized history continues without duplicating earlier pages.'}]});
  profileTranscriptRevision++; profileStateRevision++;
};
window.__profile.compaction = () => {
  profileCompaction=[{status:'running'}];
  profileStateRevision++;
};
const observer = new MutationObserver(records => { window.__profile.mutations += records.length; });
observer.observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
window.__profileLongTasks = [];
try { new PerformanceObserver(list => window.__profileLongTasks.push(...list.getEntries().map(entry => entry.duration))).observe({ type: 'longtask', buffered: true }); } catch {}
window.MushiNative={postMessage(raw){
  const req=JSON.parse(raw); const url=new URL(req.path,'https://mushi.invalid'); let value={};
  const paged=${String(!forceFullHistory)}, queryKeys=[...url.searchParams.keys()];
  if(url.pathname==='/api/state') {
    window.__profile.stateCalls++;
    window.__profile.statePaths.push(req.path);
    window.__profile.stateTimes.push(performance.now());
    if(queryKeys.length && (queryKeys.length!==2 || queryKeys.some(key=>!['epoch','revision'].includes(key)) || !uuidPattern.test(url.searchParams.get('epoch')||'') || !/^\\d+$/.test(url.searchParams.get('revision')||''))) {
      window.__profile.protocolErrors.push('invalid state request grammar: '+req.path);
    }
    const mode=${JSON.stringify(args.get('mode') || 'idle')};
    const base=profileFixture;
    if(mode==='stream') {
      window.__profile.streamTokens += 96;
      const streamText='Working through the localized fixture. 日本語の逐次出力を確認します。 ' + ('The visible state remains ordinary transcript content. 会話を安全に更新します。 ').repeat(Math.floor(window.__profile.streamTokens / 48)).slice(0, window.__profile.streamTokens);
      base.docs['pi.live']={
        run:{taskId:7},
        generation:{message:{role:'assistant',content:[{type:'text',text:streamText}]}}
      };
    }
    if(!runtimeEnabled || disconnectNextState) {
      disconnectNextState=false; window.__profile.disconnectCalls++;
      queueMicrotask(()=>window.mushiReply(req.id,{error:'Offline fixture disconnect'}));
      return;
    }
    if(mode==='stream') profileStateRevision++;
    if(profileCompaction) base.docs['pi.live']={...(base.docs['pi.live']||{}),compactions:profileCompaction};
    const revision=profileStateRevision;
    const unchanged=paged && url.searchParams.get('epoch')===profileEpoch && Number(url.searchParams.get('revision'))===revision;
    const bounded={conversation:base.conversation,docs:base.docs,docsTruncated:false};
    const first=base.entries[0];
    const boundary=first ? JSON.stringify([first.id,first.head??null]) : 'empty';
    value={epoch:profileEpoch,revision,transcriptRevision:profileTranscriptRevision,transcript:{total:base.entries.length,pageLimit:12,boundary},
      ...(unchanged ? {unchanged:true} : {view:paged ? bounded : base}),
      configured:false,authBusy:false,runtime:{engine:'bun',version:'offline-profile'},model:{provider:'fixture',modelId:'localized'}};
  } else if(url.pathname==='/native/status') {
    value={enabled:runtimeEnabled,starting:false};
  } else if(url.pathname==='/api/transcript') {
    window.__profile.transcriptCalls++;
    window.__profile.transcriptPaths.push(req.path);
    if(queryKeys.some(key=>!['epoch','revision','before'].includes(key)) || !uuidPattern.test(url.searchParams.get('epoch')||'') || !/^\\d+$/.test(url.searchParams.get('revision')||'')) {
      window.__profile.protocolErrors.push('invalid transcript request grammar: '+req.path);
    }
    const base=profileFixture;
    const before=url.searchParams.has('before') ? Number(url.searchParams.get('before')) : base.entries.length;
    const end=Math.min(before,base.entries.length),start=Math.max(0,end-12);
    value={epoch:profileEpoch,revision:profileTranscriptRevision,start,end,total:base.entries.length,hasMore:start>0,entries:base.entries.slice(start,end).map(entry=>({entry,truncated:false}))};
  } else if(url.pathname==='/api/auth') value={providers:[],login:null};
  else if(url.pathname==='/api/models') value=[];
  const serialized=JSON.stringify(value); window.__profile.replyBytes += new TextEncoder().encode(serialized).byteLength;
  queueMicrotask(()=>window.mushiReply(req.id,{value:JSON.parse(serialized)}));
}};`;
try { new Function(fixtureSource); }
catch (error) { throw new Error(`Invalid generated fixture: ${error.message}`); }

const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
  const path = new URL(request.url).pathname;
  if (path === '/fixture.js') return new Response(fixtureSource, { headers: { 'Content-Type': 'text/javascript', 'Cache-Control': 'no-store' } });
  if (path === '/favicon.ico') return new Response(null, { status: 204 });
  if (path === '/') {
    const html = await Bun.file(join(root, 'build/assets/mushi/index.html')).text();
    return new Response(html.replace('<script src="/app.js" defer>', '<script src="/fixture.js" defer></script><script src="/app.js" defer>'), { headers: { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' } });
  }
  if (path === '/app.js' && profileApp) return new Response(Bun.file(profileApp), { headers: { 'Content-Type': 'text/javascript', 'Cache-Control': 'no-store' } });
  if (['/app.js', '/style.css', '/mushi.svg'].includes(path)) return new Response(Bun.file(join(root, 'build/assets/mushi', path.slice(1))), { headers: { 'Cache-Control': 'no-store' } });
  return new Response('Not found', { status: 404 });
} });

const { chromium } = await import(playwrightModule);
const browser = await chromium.launch({ executablePath: chromiumPath, headless: true, args: ['--disable-dev-shm-usage', '--disable-background-timer-throttling', '--renderer-process-limit=1'] });
const result = { fixture: { turns, entries: turns * 2, bodyChars, payloadBytes: sourceBytes, epoch, mode: args.get('mode') || 'idle', renderScope: forceFullHistory ? `full-history-${turns * 2}-rows` : 'first-visible-page-12-entries' }, browser: { version: browser.version(), executable: chromiumPath } };
try {
  const page = await browser.newPage({ viewport: { width: 412, height: 915 }, deviceScaleFactor: 1 });
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') pageErrors.push(`console: ${message.text()}`); });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  const metrics = async () => Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map(item => [item.name, item.value]));
  const started = performance.now();
  await page.goto(String(server.url), { waitUntil: 'domcontentloaded' });
  try {
    const expectedRows = forceFullHistory ? turns * 2 : 12;
    await page.waitForFunction(count => document.querySelectorAll('#transcript > .message').length >= count, expectedRows, { timeout: 60000 });
  } catch (error) {
    const debug = await page.evaluate(() => ({
      title: document.title,
      rows: document.querySelectorAll('#transcript > *').length,
      messages: document.querySelectorAll('#transcript > .message').length,
      status: document.querySelector('#status')?.textContent,
      calls: window.__profile?.stateCalls,
    }));
    throw new Error(`${error.message}; debug=${JSON.stringify(debug)}; pageErrors=${JSON.stringify(pageErrors)}`);
  }
  if (pageErrors.length) throw new Error(`Page errors before measurement: ${JSON.stringify(pageErrors)}`);
  const readyMs = performance.now() - started;
  const initialMetrics = await metrics();
  const initialProfile = await page.evaluate(() => ({
    rows: document.querySelector('#transcript')?.children.length ?? 0,
    nodes: document.querySelectorAll('*').length,
    longTasks: window.__profileLongTasks.slice(),
    stateCalls: window.__profile.stateCalls,
    transcriptCalls: window.__profile.transcriptCalls,
    replyBytes: window.__profile.replyBytes,
  }));
  await page.evaluate(() => { window.__profile.phase = 'idle'; window.__profile.mutations = 0; window.__profileLongTasks.length = 0; });
  const phaseBefore = await page.evaluate(() => ({ calls: window.__profile.stateCalls, bytes: window.__profile.replyBytes, times: window.__profile.stateTimes.slice() }));
  const metricBefore = await metrics();
  await Bun.sleep(durationMs);
  const metricAfter = await metrics();
  const phaseProfile = await page.evaluate(() => ({
    calls: window.__profile.stateCalls,
    bytes: window.__profile.replyBytes,
    mutations: window.__profile.mutations,
    longTasks: window.__profileLongTasks.slice(),
    times: window.__profile.stateTimes.slice(),
  }));
  const measuredProtocolErrors = await page.evaluate(() => window.__profile.protocolErrors.slice());
  if (measuredProtocolErrors.length) throw new Error(`Protocol errors during measured phase: ${JSON.stringify(measuredProtocolErrors)}`);
  if (pageErrors.length) throw new Error(`Page errors during measured phase: ${JSON.stringify(pageErrors)}`);
  const phaseTimes = phaseProfile.times.slice(Math.max(0, phaseBefore.calls - 1));
  const intervals = phaseTimes.slice(1).map((time, index) => time - phaseTimes[index]);
  const delta = {};
  for (const key of ['ScriptDuration', 'TaskDuration', 'LayoutCount', 'RecalcStyleCount', 'JSHeapUsedSize', 'Nodes']) delta[key] = (metricAfter[key] ?? 0) - (metricBefore[key] ?? 0);
  const sum = values => values.reduce((total, value) => total + value, 0);
  result.initial = { readyMs, ...initialProfile, metrics: { JSHeapUsedSize: initialMetrics.JSHeapUsedSize, Nodes: initialMetrics.Nodes, LayoutCount: initialMetrics.LayoutCount, RecalcStyleCount: initialMetrics.RecalcStyleCount } };
  result.phase = { durationMs, stateCalls: phaseProfile.calls - phaseBefore.calls, replyBytes: phaseProfile.bytes - phaseBefore.bytes, pollCadenceMs: { min: Math.min(...intervals), max: Math.max(...intervals), mean: intervals.length ? sum(intervals) / intervals.length : 0 }, mutations: phaseProfile.mutations, longTasksMs: phaseProfile.longTasks, maxLongTaskMs: Math.max(0, ...phaseProfile.longTasks), totalLongTaskMs: sum(phaseProfile.longTasks), deltas: delta, final: { JSHeapUsedSize: metricAfter.JSHeapUsedSize, Nodes: metricAfter.Nodes } };
  if (screenshotPath) await page.screenshot({ path: screenshotPath, fullPage: false });
  if (!forceFullHistory && turns > 6) {
    const before = await page.locator('#transcript > .message').count();
    const transcriptBefore = initialProfile.transcriptCalls;
    await page.locator('#loadEarlier').click();
    await page.waitForFunction(count => document.querySelectorAll('#transcript > .message').length >= count, before + 12, { timeout: 5000 });
    const afterPage = await page.locator('#transcript > .message').count();
    const callsAfterPage = await page.evaluate(() => window.__profile.transcriptCalls);
    await page.evaluate(() => window.__profile.append());
    await page.getByText('Append marker: localized history continues without duplicating earlier pages.', { exact: true }).waitFor({ timeout: 5000 });
    const afterAppend = await page.locator('#transcript > .message').count();
    const callsBeforeCompaction = await page.evaluate(() => window.__profile.transcriptCalls);
    await page.evaluate(() => window.__profile.compaction());
    await page.waitForFunction(() => document.getElementById('activity')?.textContent === 'Compacting the conversation…', undefined, { timeout: 5000 });
    const callsAfterCompaction = await page.evaluate(() => window.__profile.transcriptCalls);
    result.contract = { page: { beforeRows: before, afterRows: afterPage, transcriptCalls: callsAfterPage - transcriptBefore }, append: { markerVisible: true, rows: afterAppend, earlierRowsPreserved: afterAppend === afterPage + 1 }, compaction: { scope: 'live-status-only', transcriptCalls: callsAfterCompaction - callsBeforeCompaction, statusVisible: true } };
    if (afterPage - before !== 12) throw new Error(`Pagination expected 12 new rows, got ${afterPage - before}`);
    if (!result.contract.append.earlierRowsPreserved) throw new Error(`Append lost earlier rows: before=${afterPage}, after=${afterAppend}`);
    if (result.contract.compaction.transcriptCalls !== 0) throw new Error('Compaction status unexpectedly fetched transcript pages');

    const reconnect = await page.evaluate(() => ({
      calls: window.__profile.stateCalls,
      transcriptCalls: window.__profile.transcriptCalls,
      paths: window.__profile.statePaths.slice(),
    }));
    await page.evaluate(() => window.__profile.disconnect());
    await page.waitForFunction(() => document.getElementById('status')?.textContent === 'Reconnecting…' && document.getElementById('start')?.hidden && !document.getElementById('stop')?.hidden, undefined, { timeout: 5000 });
    await page.waitForFunction(previous => window.__profile.stateCalls > previous.calls + 2 && ['Ready', 'Working…'].includes(document.getElementById('status')?.textContent), reconnect, { timeout: 6000 });
    const afterReconnect = await page.evaluate(() => ({
      calls: window.__profile.stateCalls,
      transcriptCalls: window.__profile.transcriptCalls,
      paths: window.__profile.statePaths.slice(),
      errors: window.__profile.protocolErrors.slice(),
      disconnectCalls: window.__profile.disconnectCalls,
      status: document.getElementById('status')?.textContent,
      rows: document.querySelectorAll('#transcript > .message').length,
    }));
    const reconnectPaths = afterReconnect.paths.slice(reconnect.paths.length);
    const freshIndex = reconnectPaths.indexOf('/api/state');
    const revisionAfterFresh = reconnectPaths.slice(freshIndex + 1).find(path => path.startsWith('/api/state?'));
    const reconnectTranscriptDelta = afterReconnect.transcriptCalls - reconnect.transcriptCalls;
    result.contract.reconnect = {
      disconnected: true,
      displayedWhileOffline: 'Reconnecting…',
      reconnected: ['Ready', 'Working…'].includes(afterReconnect.status),
      freshSyncPath: freshIndex >= 0 ? reconnectPaths[freshIndex] : null,
      revisionedPath: revisionAfterFresh ?? null,
      disconnectCalls: afterReconnect.disconnectCalls,
      transcriptCalls: reconnectTranscriptDelta,
      rows: afterReconnect.rows,
    };
    if (freshIndex < 0) throw new Error(`Reconnect did not issue a fresh /api/state request: ${JSON.stringify(reconnectPaths)}`);
    if (!revisionAfterFresh) throw new Error(`Reconnect did not resume UUID/revision requests: ${JSON.stringify(reconnectPaths)}`);
    if (afterReconnect.rows < 12) throw new Error(`Reconnect lost the committed transcript rows: ${afterReconnect.rows}`);
    if (afterReconnect.errors.length) throw new Error(`Protocol errors during reconnect: ${JSON.stringify(afterReconnect.errors)}`);
    await page.evaluate(() => window.__profile.stop());
    await page.waitForFunction(() => document.getElementById('status')?.textContent === 'Stopped' && !document.getElementById('start')?.hidden && document.getElementById('stop')?.hidden, undefined, { timeout: 5000 });
    result.contract.intentionalStop = true;
  }
  if (!forceFullHistory) {
    const protocolErrors = await page.evaluate(() => window.__profile.protocolErrors.slice());
    if (protocolErrors.length) throw new Error(`Protocol errors during contract checks: ${JSON.stringify(protocolErrors)}`);
  }
  if (pageErrors.length) throw new Error(`Page errors during contract checks: ${JSON.stringify(pageErrors)}`);
  await page.close();
  const text = JSON.stringify(result, null, 2) + '\n';
  if (output) await Bun.write(output, text);
  console.log(text);
} finally {
  await browser.close();
  server.stop(true);
}
