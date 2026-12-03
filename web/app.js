'use strict';
import { TranscriptRenderer } from './transcript.ts';
import { TranscriptPages, statePath } from './transcript-pages.ts';

// Android seeds the mode on the document and updates it on uiMode changes.
// A normal browser has no native override and follows the browser preference.
if (!document.documentElement.dataset.theme) {
  const preference = window.matchMedia('(prefers-color-scheme: dark)');
  const updateTheme = () => { document.documentElement.dataset.theme = preference.matches ? 'dark' : 'light'; };
  updateTheme();
  preference.addEventListener('change', updateTheme);
}
const $ = id => document.getElementById(id);
const transcript = new TranscriptRenderer($('transcript'), {
  copy: async text => {
    if (window.MushiNative) await request('/native/copy-text', 'POST', { text });
    else await navigator.clipboard.writeText(text);
  },
  openLink: url => action(() => request('/native/open-link', 'POST', { url })),
});
const pending = new Map();
let connected = false, configured = false, catalog = [], sending = false, currentModel;
let authState, authBusy = false, authFingerprint = '';
let stateEpoch = '', stateRevision = -1;
let conversation = { id: 1 }, docs = {}, docsTruncated = false;
let transcriptLoading = false;
const transcriptPages = new TranscriptPages();
const deviceProvider = provider => provider === 'openai-codex' || provider === 'github-copilot';
const pendingLogin = login => login && ['starting', 'waiting', 'authorizing'].includes(login.phase);
window.mushiError = text => {
  const notice = $($('settings').open ? 'settingsNotice' : 'notice');
  notice.textContent = text;
  notice.hidden = false;
};
window.mushiReply = (id, response) => {
  const call = pending.get(id);
  if (!call) return;
  pending.delete(id); clearTimeout(call.timer);
  response.error ? call.reject(new Error(response.error)) : call.resolve(response.value);
};
function request(path, method = 'GET', body = {}) {
  return new Promise((resolve, reject) => {
    if (!window.MushiNative) return reject(new Error('Open this UI inside the Mushi Android app.'));
    const id = crypto.randomUUID();
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('Agent request timed out')); }, 30000);
    pending.set(id, { resolve, reject, timer });
    window.MushiNative.postMessage(JSON.stringify({ id, path, method, body }));
  });
}
async function action(fn) {
  try {
    await fn();
    $($('settings').open ? 'settingsNotice' : 'notice').hidden = true;
  } catch (error) { window.mushiError(error.message); }
}
function currentView() { return { conversation, entries: transcriptPages.entries, docs }; }
function resizeComposer() {
  const input = $('message');
  input.style.height = 'auto';
  input.style.height = `${Math.min(180, Math.max(42, input.scrollHeight))}px`;
}
let resolveConfirmation;
function confirmAction(title, message, acceptLabel) {
  const dialog = $('confirmationDialog');
  if (resolveConfirmation) return Promise.resolve(false);
  $('confirmationTitle').textContent = title;
  $('confirmationMessage').textContent = message;
  $('confirmationAccept').textContent = acceptLabel;
  dialog.returnValue = '';
  return new Promise(resolve => {
    resolveConfirmation = resolve;
    dialog.showModal();
  });
}
let settingsTrigger;
function closeSettings() { $('settings').close(); }
function renderStatus() {
  const rawLive = docs['pi.live'], live = rawLive && typeof rawLive === 'object' && !Array.isArray(rawLive) ? rawLive : {};
  const rawInbox = docs['pi.inbox'], inbox = rawInbox && typeof rawInbox === 'object' && !Array.isArray(rawInbox) ? rawInbox : {};
  const tools = Array.isArray(live.tools) ? live.tools : [];
  const compactions = Array.isArray(live.compactions) ? live.compactions : [];
  const generation = live.generation && typeof live.generation === 'object' && !Array.isArray(live.generation) ? live.generation : {};
  const failure = live.compactionFailure && typeof live.compactionFailure === 'object' ? live.compactionFailure : {};
  const running = tools.filter(tool => tool && typeof tool === 'object' && tool.status === 'running');
  const busy = !!live.run;
  $('status').textContent = busy ? running.length ? `Running ${running.map(tool => typeof tool.name === 'string' ? tool.name : 'tool').join(', ')}` : 'Working…' : 'Ready';
  const queued = Number.isInteger(inbox?.count) ? inbox.count : Array.isArray(inbox?.items) ? inbox.items.length : 0;
  $('queue').hidden = !queued;
  $('queue').textContent = queued ? `${queued} queued` : '';
  const retry = generation.retry && typeof generation.retry === 'object' ? generation.retry : undefined;
  const activity = retry ? `Retrying after: ${retry.error}` : generation.deferred ? 'Waiting for a response…' :
    compactions.length ? 'Compacting the conversation…' : typeof failure.error === 'string' ? failure.error : '';
  $('tasks').hidden = !activity;
  $('activity').textContent = activity;
  $('busyControl').hidden = !busy && !queued;
  $('abort').hidden = !busy;
  $('abort').disabled = !busy;
}
function renderView() {
  const nearBottom = window.innerHeight + window.scrollY >= document.body.scrollHeight - 130;
  transcript.render(currentView());
  $('loadEarlier').hidden = !transcriptPages.hasEarlier;
  $('loadEarlier').disabled = transcriptLoading;
  $('loadLatest').hidden = transcriptPages.hasLatest;
  $('loadLatest').disabled = transcriptLoading;
  $('historyNotice').hidden = !docsTruncated && !transcriptPages.hasEarlier && !transcriptPages.hasTruncated && transcriptPages.hasLatest;
  $('historyNotice').textContent = docsTruncated ? 'Some live details are truncated for transport.' : transcriptPages.hasTruncated ? 'One or more displayed entries are truncated for transport.' : transcriptPages.hasEarlier ? 'Older active history remains on this device.' : !transcriptPages.hasLatest ? 'Showing an older bounded history window.' : '';
  renderStatus();
  if (nearBottom && !$('settings').open && !$('confirmationDialog').open) window.scrollTo(0, document.body.scrollHeight);
}
function transcriptQuery(token, before) {
  const query = new URLSearchParams({ epoch: token.epoch, revision: String(token.revision) });
  if (before !== undefined) query.set('before', String(before));
  return `/api/transcript?${query}`;
}
async function syncTranscript(state) {
  const token = transcriptPages.observe(state);
  if (!transcriptPages.needsLatest()) return true;
  const page = await request(transcriptQuery(token));
  return transcriptPages.accept(page, token);
}
async function loadLatest() {
  if (transcriptLoading) return;
  transcriptLoading = true; $('loadLatest').disabled = true;
  try {
    const token = transcriptPages.token();
    const page = await request(transcriptQuery(token));
    if (transcriptPages.replaceLatest(page, token)) renderView();
  } finally { transcriptLoading = false; $('loadLatest').disabled = transcriptPages.hasLatest; }
}
async function loadEarlier() {
  if (transcriptLoading || !transcriptPages.hasEarlier) return;
  transcriptLoading = true; $('loadEarlier').disabled = true;
  const height = document.body.scrollHeight;
  const token = transcriptPages.token(), cursor = transcriptPages.oldest;
  try {
    const page = await request(transcriptQuery(token, cursor));
    if (transcriptPages.accept(page, token)) renderView();
  } finally {
    transcriptLoading = false; $('loadEarlier').disabled = !transcriptPages.hasEarlier;
    window.scrollBy(0, document.body.scrollHeight - height);
  }
}
function fillModels(selected) {
  $('model').replaceChildren();
  for (const item of catalog.filter(m => m.provider === $('provider').value)) {
    const option = document.createElement('option'); option.value = item.modelId; option.textContent = item.name || item.modelId;
    option.selected = item.modelId === selected; $('model').append(option);
  }
}
function renderAuth() {
  const provider = $('provider').value;
  const account = authState?.providers.find(item => item.id === provider);
  const login = authState?.login;
  const active = pendingLogin(login), own = login?.provider === provider;
  authBusy = !!active;
  $('apiKeyRow').hidden = deviceProvider(provider);
  $('signIn').hidden = !deviceProvider(provider);
  $('signIn').disabled = !!active || !connected;
  $('signIn').textContent = account?.connected ? 'Sign in again' : 'Sign in';
  $('cancelLogin').hidden = !active;
  $('logout').hidden = !account?.connected;
  $('logout').textContent = account?.method === 'api_key' ? 'Remove API key' : 'Sign out';
  $('authStatus').textContent = active && !own ? 'Finish or cancel the pending sign-in.' :
    own ? login.message : account?.connected ? (account.method === 'oauth' ? 'Signed in.' : 'API key saved.') : 'Not signed in.';
  if (own && account?.connected && ['cancelled', 'expired', 'error'].includes(login.phase)) $('authStatus').textContent += ' Your previous sign-in is unchanged.';
  $('deviceInfo').hidden = !active || !own || !login.device;
  if (active && own && login.device) {
    $('userCode').textContent = login.device.userCode;
    $('verificationSite').textContent = login.device.verificationUri;
    const remaining = Math.max(0, Math.ceil((login.device.expiresAt - Date.now()) / 1000));
    $('codeExpiry').textContent = remaining ? `Expires in ${Math.floor(remaining / 60)}m ${remaining % 60}s` : 'Code expired; start a new sign-in.';
    $('authBrowser').disabled = $('authCopy').disabled = !remaining;
  } else { $('userCode').textContent = ''; $('verificationSite').textContent = ''; }
  $('providerHint').textContent = provider === 'github-copilot' ? 'Requires Copilot access. Git repository sign-in is separate.' :
    provider === 'openai-codex' ? 'Uses your ChatGPT subscription.' : provider === 'openai' ? 'Uses API billing.' : '';
  $('providerHint').hidden = !$('providerHint').textContent;
  $('saveConfig').disabled = !!active || (deviceProvider(provider) && !account?.connected) || !$('model').options.length;
}
async function reloadModels() {
  const provider = $('provider').value, selected = $('model').value;
  catalog = await request('/api/models');
  fillModels(provider === $('provider').value ? selected : $('model').value);
}
async function refreshAuth() {
  authState = await request('/api/auth');
  const fingerprint = JSON.stringify([authState.providers, authState.login?.id, authState.login?.phase]);
  if (fingerprint !== authFingerprint) {
    authFingerprint = fingerprint;
    await reloadModels();
  }
  renderAuth();
}
async function settings(trigger) {
  if ($('settings').open) return;
  settingsTrigger = trigger;
  $('settings').showModal();
  settingsTrigger.setAttribute('aria-expanded', 'true');
  document.body.classList.add('sheet-open');
  authState = await request('/api/auth');
  if (pendingLogin(authState.login)) $('provider').value = authState.login.provider;
  else if (currentModel) $('provider').value = currentModel.provider;
  catalog = await request('/api/models');
  fillModels(currentModel?.provider === $('provider').value ? currentModel.modelId : undefined);
  renderAuth();
}
async function flushOutbox() {
  if (sending || !connected || !configured || authBusy) return;
  const saved = localStorage.getItem('mushi.outbox');
  if (!saved) return;
  sending = true; $('send').disabled = true;
  try {
    // The same ID is retained until durable admission is acknowledged.
    await request('/api/submit', 'POST', JSON.parse(saved));
    localStorage.removeItem('mushi.outbox');
    $('message').value = '';
    resizeComposer();
    $('notice').hidden = true;
  } catch (error) { window.mushiError(`${error.message}. Message retained; reconnecting will retry the same request ID.`); }
  finally { sending = false; $('send').disabled = !connected || !configured || authBusy || !!localStorage.getItem('mushi.outbox'); }
}
let missedPolls = 0;
async function poll() {
  let state;
  try {
    state = await request(statePath(stateEpoch, stateRevision));
  } catch {
    connected = false; stateEpoch = ''; stateRevision = -1;
    $('send').disabled = true;
    $('busyControl').hidden = true;
    $('abort').hidden = true;
    $('abort').disabled = true;
    try {
      const runtime = await request('/native/status').catch(() => undefined);
      const stopped = runtime?.enabled === false && !runtime.starting;
      if (stopped) missedPolls = 0; else missedPolls++;
      const label = stopped ? 'Stopped' : runtime?.starting ? 'Starting…' :
        missedPolls >= 4 ? 'Agent unavailable · see Logs' : 'Reconnecting…';
      if ($('status').textContent !== label) $('status').textContent = label;
      $('start').hidden = !stopped;
      $('stop').hidden = runtime?.enabled !== true || runtime.starting;
    } finally { setTimeout(poll, 2500); }
    return;
  }
  missedPolls = 0;
  connected = true; configured = state.configured; currentModel = state.model; authBusy = state.authBusy;
  $('start').hidden = true; $('stop').hidden = false;
  $('send').disabled = sending || !!localStorage.getItem('mushi.outbox') || !configured || authBusy;
  $('modelLabel').textContent = state.configurationError ? 'Could not check the model · see Settings' : state.model ?
    (catalog.find(model => model.provider === state.model.provider && model.modelId === state.model.modelId)?.name || state.model.modelId) : 'Choose a model in Settings';
  try {
    const authUpdate = (async () => {
      try { if ($('settings').open || authBusy || pendingLogin(authState?.login)) await refreshAuth(); }
      catch (error) { window.mushiError(error.message); }
    })();
    const outboxUpdate = (async () => {
      try { await flushOutbox(); }
      catch (error) { window.mushiError(error.message); }
    })();
    let transcriptReady = state.unchanged;
    if (!state.unchanged) {
      conversation = state.view.conversation; docs = state.view.docs; docsTruncated = !!state.view.docsTruncated;
      try { renderStatus(); }
      catch (error) { $('status').textContent = 'Transcript status unavailable'; window.mushiError(error.message); }
      try {
        transcriptReady = await syncTranscript(state);
      } catch (error) { window.mushiError(`Transcript unavailable: ${error.message}`); }
      try { renderView(); }
      catch (error) { $('status').textContent = 'Transcript display unavailable'; window.mushiError(error.message); }
    }
    if (transcriptReady) { stateEpoch = state.epoch; stateRevision = state.revision; }
    await Promise.all([authUpdate, outboxUpdate]);
    // Docs-only commits and accepted transcript pages are rendered only once above.
  } finally { setTimeout(poll, 750); }
}
$('confirmationCancel').onclick = () => $('confirmationDialog').close('cancel');
$('confirmationAccept').onclick = () => $('confirmationDialog').close('confirm');
$('confirmationDialog').addEventListener('close', () => {
  const resolve = resolveConfirmation;
  resolveConfirmation = undefined;
  resolve?.($('confirmationDialog').returnValue === 'confirm');
});
$('start').onclick = () => action(async () => {
  $('start').disabled = true;
  try { await request('/native/start', 'POST'); $('status').textContent = 'Starting…'; }
  finally { setTimeout(() => { $('start').disabled = false; }, 4000); }
});
$('stop').onclick = () => action(async () => {
  if (!await confirmAction('Stop the background agent?', 'Pending work is preserved. Use Start to resume.', 'Stop background agent')) return;
  await request('/native/stop', 'POST');
  closeSettings();
});
$('terminal').onclick = () => action(() => request('/native/terminal', 'POST'));
$('logs').onclick = () => action(async () => {
  const log = await request('/native/log'); $('logPanel').hidden = false; $('logPanel').open = true; $('logText').textContent = log.text;
  closeSettings(); $('logPanel').scrollIntoView({ block: 'start' });
});
const openSettings = e => { const trigger = e.currentTarget; void action(() => settings(trigger)); };
$('settingsButton').onclick = openSettings;
$('modelChip').onclick = openSettings;
$('closeSettings').onclick = closeSettings;
$('settings').addEventListener('close', () => {
  $('settingsNotice').hidden = true;
  document.body.classList.remove('sheet-open');
  settingsTrigger.setAttribute('aria-expanded', 'false');
  settingsTrigger.focus({ preventScroll: true });
});
$('settings').addEventListener('click', e => {
  if (e.target !== e.currentTarget) return;
  const { left, right, top, bottom } = e.currentTarget.getBoundingClientRect();
  if (e.clientX < left || e.clientX > right || e.clientY < top || e.clientY > bottom) closeSettings();
});
$('licenses').onclick = () => action(async () => {
  const result = await request('/native/licenses'); $('logPanel').hidden = false; $('logPanel').open = true; $('logText').textContent = result.text;
  closeSettings(); $('logPanel').scrollIntoView({ block: 'start' });
});
$('provider').onchange = () => { $('key').value = ''; fillModels(); renderAuth(); };
$('signIn').onclick = () => action(async () => {
  $('signIn').disabled = true;
  authState = await request('/api/auth/start', 'POST', { provider: $('provider').value });
  renderAuth();
});
$('cancelLogin').onclick = () => action(async () => {
  if (authState?.login) authState = await request('/api/auth/cancel', 'POST', { id: authState.login.id });
  renderAuth();
});
$('logout').onclick = () => action(async () => {
  const provider = $('provider').value;
  const deviceLogin = deviceProvider(provider);
  if (!await confirmAction(
    deviceLogin ? 'Sign out of this provider?' : 'Remove this API key?',
    deviceLogin ? 'You can sign in again when you need this provider.' : 'You will need to enter the key again to use this provider.',
    deviceLogin ? 'Sign out' : 'Remove API key'
  )) return;
  authState = await request('/api/auth/logout', 'POST', { provider });
  $('key').value = ''; await reloadModels(); renderAuth();
});
$('authBrowser').onclick = () => action(() => request('/native/auth-browser', 'POST', { provider: $('provider').value }));
$('authCopy').onclick = () => action(() => request('/native/auth-copy', 'POST', { provider: $('provider').value }));
$('config').onsubmit = e => { e.preventDefault(); void action(async () => {
  const provider = $('provider').value;
  await request('/api/config', 'POST', { provider, modelId: $('model').value, ...(deviceProvider(provider) ? {} : { apiKey: $('key').value }) });
  $('key').value = ''; closeSettings();
}); };
$('message').addEventListener('input', resizeComposer);
$('message').addEventListener('keydown', e => {
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !$('send').disabled) {
    e.preventDefault();
    $('prompt').requestSubmit();
  }
});
$('prompt').onsubmit = e => { e.preventDefault(); void action(async () => {
  if (localStorage.getItem('mushi.outbox')) throw new Error('A message is awaiting acknowledgement. It will retry on reconnect.');
  const text = $('message').value.trim(); if (!text) return;
  localStorage.setItem('mushi.outbox', JSON.stringify({ requestId: crypto.randomUUID(), text, whenBusy: $('mode').value }));
  await flushOutbox();
}); };
$('abort').onclick = () => action(async () => {
  if (!await confirmAction('Abort this run?', 'The current turn will stop and any queued inputs will be discarded.', 'Abort run')) return;
  await request('/api/abort', 'POST');
});
$('reset').onclick = () => action(async () => {
  if (await confirmAction('Start a new model context?', 'Stored history is retained.', 'Start new context')) {
    await request('/api/reset', 'POST');
  }
});
$('loadEarlier').onclick = () => action(loadEarlier);
$('loadLatest').onclick = () => action(loadLatest);
$('send').disabled = true;
resizeComposer();
void poll();
