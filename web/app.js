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
let authState, authBusy = false, authFingerprint = '', authChange = 0, authChanging = false, authRefreshFailed = false;
let catalogRequest = 0, loadingModels = false, modelLoadFailed = false, savingConfig = false, configRevision = 0;
let serviceStopped = false, startPending = false;
const previewMode = document.documentElement.hasAttribute('data-preview');
let stateEpoch = '', stateRevision = -1;
let conversation = { id: 1 }, docs = {}, docsTruncated = false;
let transcriptLoading = false;
const transcriptPages = new TranscriptPages();
const deviceProvider = provider => provider === 'openai-codex' || provider === 'github-copilot';
const pendingLogin = login => login && ['starting', 'waiting', 'authorizing'].includes(login.phase);
function showNotice(notice, text) {
  notice.textContent = text;
  notice.hidden = false;
}
window.mushiError = text => showNotice($($('settings').open ? 'settingsNotice' : 'notice'), text);
window.mushiReply = (id, response) => {
  const call = pending.get(id);
  if (!call) return;
  pending.delete(id); clearTimeout(call.timer);
  response.error ? call.reject(new Error(response.error)) : call.resolve(response.value);
};
function newRequestId() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  // Older Android WebViews still expose the secure random byte API.
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => (byte + 256).toString(16).slice(1)).join('');
}
function request(path, method = 'GET', body = {}) {
  return new Promise((resolve, reject) => {
    if (!window.MushiNative) return reject(new Error('Open this UI inside the Mushi Android app.'));
    const id = newRequestId();
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('Agent request timed out')); }, 30000);
    pending.set(id, { resolve, reject, timer });
    window.MushiNative.postMessage(JSON.stringify({ id, path, method, body }));
  });
}
async function action(fn) {
  const fromSettings = $('settings').open;
  const opening = settingsOpening;
  const notice = $(fromSettings ? 'settingsNotice' : 'notice');
  const stillHere = () => !fromSettings || sameSettings(opening);
  try {
    await fn();
    if (stillHere()) notice.hidden = true;
  } catch (error) { if (stillHere()) showNotice(notice, error.message); }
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
let settingsTrigger, settingsEdited = false, settingsOpening = 0;
const sameSettings = opening => $('settings').open && settingsOpening === opening;
function closeSettings() { $('settings').close(); }
window.mushiDismissModal = () => {
  if ($('confirmationDialog').open) { $('confirmationDialog').close('cancel'); return true; }
  if ($('settings').open) { closeSettings(); return true; }
  return false;
};
function renderStart() {
  $('start').hidden = !serviceStopped;
  $('settingsStart').hidden = previewMode || !serviceStopped;
  $('start').disabled = $('settingsStart').disabled = startPending;
}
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
function fillModels(selected = $('model').value) {
  const select = $('model');
  const options = catalog.filter(m => m.provider === $('provider').value);
  // Do not rebuild a picker under the user's finger on an unchanged refresh.
  if (options.length !== select.options.length || options.some((m, i) =>
    m.modelId !== select.options[i].value || (m.name || m.modelId) !== select.options[i].text)) {
    select.options.length = 0;
    for (const item of options) select.add(new Option(item.name || item.modelId, item.modelId));
  }
  if (options.some(item => item.modelId === selected)) select.value = selected;
}
function renderAuth() {
  const provider = $('provider').value;
  const account = authState?.providers.find(item => item.id === provider);
  const login = authState?.login;
  const active = pendingLogin(login), own = login?.provider === provider;
  const device = deviceProvider(provider), hasKey = $('key').value.trim().length > 0;
  const modelsAvailable = $('model').options.length > 0;
  const blocked = previewMode || !connected || authChanging || savingConfig;
  $('settingsPreview').hidden = !previewMode;
  $('provider').disabled = savingConfig;
  $('key').disabled = savingConfig;
  $('key').placeholder = account?.method === 'api_key' ? 'Leave blank to keep saved key' : 'Enter API key';
  $('apiKeyRow').hidden = previewMode || device;
  $('signIn').hidden = !device;
  $('signIn').disabled = blocked || !!active;
  $('signIn').textContent = account?.connected ? 'Sign in again' : 'Sign in';
  $('cancelLogin').hidden = !active;
  $('cancelLogin').disabled = blocked;
  $('logout').hidden = !account?.connected;
  $('logout').disabled = blocked || !!active;
  $('logout').textContent = account?.method === 'api_key' ? 'Remove API key' : 'Sign out';
  $('authControls').hidden = $('signIn').hidden && $('cancelLogin').hidden && $('logout').hidden;
  renderStart();
  let authMessage = previewMode ? 'Sign-in is unavailable in this preview.' :
    !connected ? 'The agent is not connected. Start it or wait for it to reconnect.' :
    authChanging ? 'Updating sign-in…' : authRefreshFailed ? 'Could not refresh sign-in status. Retrying…' :
    active && !own ? 'Finish or cancel the pending sign-in.' :
    own ? login.message : account?.connected ? (account.method === 'oauth' ? 'Signed in.' : 'API key saved.') :
    device ? 'Not signed in.' : 'Enter an API key to connect this provider.';
  if (own && account?.connected && ['cancelled', 'expired', 'error'].includes(login.phase)) authMessage += ' Your previous sign-in is unchanged.';
  if ($('authStatus').textContent !== authMessage) $('authStatus').textContent = authMessage;
  $('deviceInfo').hidden = !active || !own || !login.device;
  if (active && own && login.device) {
    $('userCode').textContent = login.device.userCode;
    $('verificationSite').textContent = login.device.verificationUri;
    const remaining = Math.max(0, Math.ceil((login.device.expiresAt - Date.now()) / 1000));
    $('codeExpiry').textContent = remaining ? `Expires in ${Math.floor(remaining / 60)}m ${remaining % 60}s` : 'Code expired; start a new sign-in.';
    $('authBrowser').disabled = $('authCopy').disabled = blocked || !remaining;
  } else { $('userCode').textContent = ''; $('verificationSite').textContent = ''; }
  $('providerHint').textContent = provider === 'github-copilot' ? 'Requires Copilot access. Git repository sign-in is separate.' :
    provider === 'openai-codex' ? 'Uses your ChatGPT subscription.' : provider === 'openai' ? 'Uses API billing.' : '';
  $('providerHint').hidden = !$('providerHint').textContent;
  $('model').disabled = savingConfig || !modelsAvailable;
  const modelMessage = previewMode ? '' :
    modelLoadFailed ? (modelsAvailable ? 'Could not refresh models. Showing the last loaded options.' : 'Could not load models.') :
    !modelsAvailable ? (loadingModels ? 'Loading models…' : 'No models available for this provider.') :
    device && account?.connected && (!configured || currentModel?.provider !== provider) ? 'Choose a model, then tap Save model to use it.' : '';
  if ($('modelStatus').textContent !== modelMessage) $('modelStatus').textContent = modelMessage;
  $('modelStatus').hidden = !modelMessage;
  $('retryModels').hidden = previewMode || !modelLoadFailed;
  $('retryModels').disabled = !connected || loadingModels;
  $('saveConfig').textContent = savingConfig ? 'Saving…' : !device && hasKey ? 'Save key and model' : 'Save model';
  $('saveConfig').disabled = blocked || !!active || !modelsAvailable || (!account?.connected && (device || !hasKey));
}
async function reloadModels() {
  const sequence = ++catalogRequest;
  modelLoadFailed = false; loadingModels = true;
  renderAuth();
  try {
    const models = await request('/api/models');
    if (sequence !== catalogRequest) return;
    catalog = models;
    const provider = $('provider').value;
    fillModels($('model').value || (currentModel?.provider === provider ? currentModel.modelId : undefined));
  } catch {
    if (sequence === catalogRequest) modelLoadFailed = true;
  } finally {
    if (sequence === catalogRequest) { loadingModels = false; renderAuth(); }
  }
}
function applyAuth(next) {
  authRefreshFailed = false;
  authState = next;
  const login = next.login;
  authBusy = !!pendingLogin(login);
  // Android may recreate the WebView while the verification browser is open.
  // Recover the attempt only if the re-opened form has not been interacted with.
  if ($('settings').open && !settingsEdited && (authBusy || (!configured && login?.phase === 'connected')) &&
      $('provider').value !== login.provider) {
    $('provider').value = login.provider;
    $('key').value = '';
    fillModels();
  }
  const fingerprint = JSON.stringify([next.providers, login?.phase === 'connected' ? login.id : null]);
  const changed = !!authFingerprint && fingerprint !== authFingerprint;
  authFingerprint = fingerprint;
  renderAuth();
  if (changed && $('settings').open) void reloadModels();
}
async function refreshAuth() {
  if (authChanging) return;
  const sequence = ++authChange;
  try {
    const next = await request('/api/auth');
    if (sequence === authChange && !authChanging) applyAuth(next);
  } catch {
    if (sequence === authChange && !authChanging) { authRefreshFailed = true; renderAuth(); }
  }
}
async function changeAuth(path, body) {
  if (authChanging || previewMode) return;
  authChanging = true; authChange++;
  renderAuth();
  try { applyAuth(await request(path, 'POST', body)); }
  finally { authChanging = false; renderAuth(); }
}
async function settings(trigger) {
  if ($('settings').open) return;
  settingsTrigger?.setAttribute('aria-expanded', 'false');
  settingsTrigger = trigger;
  settingsOpening++;
  settingsEdited = false;
  $('settingsNotice').hidden = true;
  // Apply known defaults before the sheet is interactive.
  const login = authState?.login;
  const provider = pendingLogin(login) || (!configured && login?.phase === 'connected') ? login.provider : currentModel?.provider;
  if (provider && Array.from($('provider').options).some(option => option.value === provider)) $('provider').value = provider;
  $('key').value = '';
  fillModels(currentModel?.provider === $('provider').value ? currentModel.modelId : undefined);
  $('settings').showModal();
  settingsTrigger.setAttribute('aria-expanded', 'true');
  document.body.classList.add('sheet-open');
  renderAuth();
  if (!previewMode) await Promise.all([refreshAuth(), reloadModels()]);
}
async function flushOutbox() {
  if (sending || !connected || !configured || authBusy || authChanging) return;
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
  const configAtRequest = configRevision;
  let state;
  try {
    state = await request(statePath(stateEpoch, stateRevision));
  } catch {
    connected = false; stateEpoch = ''; stateRevision = -1;
    if ($('settings').open) renderAuth();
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
      serviceStopped = stopped;
      renderStart();
      $('stop').hidden = runtime?.enabled !== true || runtime.starting;
    } finally { setTimeout(poll, 2500); }
    return;
  }
  missedPolls = 0;
  const reconnected = !connected;
  connected = true; authBusy = state.authBusy; serviceStopped = false;
  if (configAtRequest === configRevision) { configured = state.configured; currentModel = state.model; }
  if (reconnected && $('settings').open && !previewMode) void reloadModels();
  renderStart(); $('stop').hidden = false;
  $('send').disabled = sending || !!localStorage.getItem('mushi.outbox') || !configured || authBusy || authChanging;
  $('modelLabel').textContent = configAtRequest === configRevision && state.configurationError ? 'Could not check the model · see Settings' : currentModel ?
    (catalog.find(model => model.provider === currentModel.provider && model.modelId === currentModel.modelId)?.name || currentModel.modelId) : 'Choose a model in Settings';
  try {
    const authUpdate = !previewMode && ($('settings').open || authBusy || pendingLogin(authState?.login)) ? refreshAuth() : undefined;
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
const startAgent = () => action(async () => {
  if (startPending) return;
  startPending = true; renderStart();
  try {
    await request('/native/start', 'POST');
    serviceStopped = false; renderStart();
    $('status').textContent = 'Starting…';
  } finally { setTimeout(() => { startPending = false; renderStart(); }, 4000); }
});
$('start').onclick = startAgent;
$('settingsStart').onclick = startAgent;
$('stop').onclick = () => action(async () => {
  const opening = settingsOpening;
  if (!await confirmAction('Stop the background agent?', 'Pending work is preserved. Use Start to resume.', 'Stop background agent')) return;
  await request('/native/stop', 'POST');
  if (sameSettings(opening)) closeSettings();
});
$('terminal').onclick = () => action(() => request('/native/terminal', 'POST'));
function openDiagnostics(path) {
  return action(async () => {
    const opening = settingsOpening;
    const log = await request(path);
    if (!sameSettings(opening)) return;
    $('logPanel').hidden = false; $('logPanel').open = true; $('logText').textContent = log.text;
    closeSettings(); $('logPanel').scrollIntoView({ block: 'start' });
  });
}
$('logs').onclick = () => openDiagnostics('/native/log');
const openSettings = e => { void settings(e.currentTarget).catch(error => window.mushiError(error.message)); };
$('settingsButton').onclick = openSettings;
$('modelChip').onclick = openSettings;
$('closeSettings').onclick = closeSettings;
$('settings').addEventListener('close', () => {
  if ($('settings').open) return;
  $('settingsNotice').hidden = true;
  $('key').value = '';
  document.body.classList.remove('sheet-open');
  settingsTrigger.setAttribute('aria-expanded', 'false');
  settingsTrigger.focus({ preventScroll: true });
});
$('settings').addEventListener('click', e => {
  if (e.target !== e.currentTarget) return;
  const { left, right, top, bottom } = e.currentTarget.getBoundingClientRect();
  if (e.clientX < left || e.clientX > right || e.clientY < top || e.clientY > bottom) closeSettings();
});
$('licenses').onclick = () => openDiagnostics('/native/licenses');
$('config').addEventListener('focusin', e => {
  if (['provider', 'model', 'key'].includes(e.target.id)) settingsEdited = true;
});
$('provider').onchange = () => { settingsEdited = true; $('key').value = ''; fillModels(); renderAuth(); };
$('key').addEventListener('input', () => { settingsEdited = true; renderAuth(); });
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && !previewMode && $('settings').open) {
    void refreshAuth();
  }
});
$('retryModels').onclick = reloadModels;
$('signIn').onclick = () => action(() => changeAuth('/api/auth/start', { provider: $('provider').value }));
$('cancelLogin').onclick = () => action(async () => {
  if (authState?.login) await changeAuth('/api/auth/cancel', { id: authState.login.id });
});
$('logout').onclick = () => action(async () => {
  const opening = settingsOpening;
  const provider = $('provider').value;
  const deviceLogin = deviceProvider(provider);
  if (!await confirmAction(
    deviceLogin ? 'Sign out of this provider?' : 'Remove this API key?',
    deviceLogin ? 'You can sign in again when you need this provider.' : 'You will need to enter the key again to use this provider.',
    deviceLogin ? 'Sign out' : 'Remove API key'
  )) return;
  await changeAuth('/api/auth/logout', { provider });
  if (sameSettings(opening) && $('provider').value === provider) $('key').value = '';
  renderAuth();
});
async function useDeviceCode(path) {
  const login = authState?.login;
  if (!pendingLogin(login) || login.provider !== $('provider').value || !login.device) return;
  try { await request(path, 'POST', { provider: login.provider, attemptId: login.id }); }
  catch (error) {
    // Approval may finish just before Android reads the live attempt.
    await refreshAuth().catch(() => {});
    if (authState?.login?.id !== login.id || authState.login.phase !== 'connected') throw error;
  }
}
$('authBrowser').onclick = () => action(() => useDeviceCode('/native/auth-browser'));
$('authCopy').onclick = () => action(() => useDeviceCode('/native/auth-copy'));
$('config').onsubmit = e => { e.preventDefault(); void action(async () => {
  if ($('saveConfig').disabled) return;
  const opening = settingsOpening;
  const provider = $('provider').value, modelId = $('model').value;
  const body = { provider, modelId, ...(deviceProvider(provider) ? {} : { apiKey: $('key').value }) };
  savingConfig = true; renderAuth();
  try {
    await request('/api/config', 'POST', body);
    configRevision++;
    currentModel = { provider, modelId };
    if (sameSettings(opening)) closeSettings();
    else if ($('settings').open && !settingsEdited) { $('provider').value = provider; fillModels(modelId); }
  } finally { savingConfig = false; renderAuth(); }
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
  localStorage.setItem('mushi.outbox', JSON.stringify({ requestId: newRequestId(), text, whenBusy: $('mode').value }));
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
