// Credential-free Settings regression checks. Uses the built page and a mocked Android bridge.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { root } from './config.ts';

const assets = join(root, 'build/assets/mushi');
const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
  const { pathname, searchParams } = new URL(request.url);
  if (pathname === '/favicon.ico') return new Response(null, { status: 204 });
  if (pathname === '/') {
    const html = await Bun.file(join(assets, 'index.html')).text();
    return new Response(searchParams.has('preview') ? html.replace('<html ', '<html data-preview ') : html,
      { headers: { 'Content-Type': 'text/html' } });
  }
  if (['/app.js', '/style.css', '/mushi.svg'].includes(pathname)) return new Response(Bun.file(join(assets, pathname.slice(1))));
  return new Response('Not found', { status: 404 });
} });
const { chromium } = await import(process.env.MUSHI_PLAYWRIGHT_MODULE || 'playwright');
const browser = await chromium.launch({ executablePath: process.env.MUSHI_CHROMIUM || '/opt/kintsugi/bin/chromium' });
const providers = ['openai', 'anthropic', 'openai-codex', 'github-copilot'];
const deviceProviders = providers.slice(2);

async function open({ olderWebView = false, failModels = false, delayAuth = false, preview = false, stopped = false } = {}) {
  const page = await browser.newPage({ viewport: { width: 360, height: 740 }, isMobile: true, hasTouch: true });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(({ olderWebView, failModels, delayAuth, providers, deviceProviders, stopped }) => {
    if (olderWebView) Object.defineProperty(Crypto.prototype, 'randomUUID', { value: undefined });
    const model = provider => ({ provider, modelId: `${provider}-fixture`, name: 'Fixture model' });
    const accounts = providers.map(id => ({ id, connected: false, method: null }));
    const calls = [];
    const fixture = window.authFixture = { calls, failModels, delayAuth, failSignIn: false };
    let login = null, selected = model('anthropic'), attempt = 0, running = !stopped;
    const newLogin = provider => ({ id: `attempt-${++attempt}`, provider, phase: 'waiting', message: 'Waiting for approval…',
      device: { userCode: 'TEST-CODE', expiresAt: Date.now() + 120000, verificationUri: provider === 'openai-codex'
        ? 'https://auth.openai.com/codex/device' : 'https://github.com/login/device' } });
    fixture.resume = provider => { login = newLogin(provider); };
    const auth = () => ({ providers: accounts, login });
    window.MushiNative = { postMessage(raw) {
      const { id, path, body } = JSON.parse(raw);
      calls.push({ id, path, body });
      let value = {}, error, delay = 0;
      switch (path.split('?')[0]) {
        case '/api/state':
          if (!running) { error = 'Fixture agent stopped'; break; }
          value = { epoch: 'fixture', revision: 1, transcriptRevision: 1, transcript: { total: 0, pageLimit: 12, boundary: '[]' },
            view: { conversation: { id: 1 }, docs: {} }, model: selected, configured: true, authBusy: login?.phase === 'waiting' };
          break;
        case '/api/auth': value = auth(); if (fixture.delayAuth) { delay = 1000; fixture.delayAuth = false; } break;
        case '/api/models': if (fixture.failModels || !running) error = 'Fixture catalog failure'; else value = providers.map(model); break;
        case '/api/config':
          if (fixture.holdSave) {
            fixture.finishSave = () => { selected = model(body.provider); window.mushiReply(id, { value: {} }); };
            return;
          }
          selected = model(body.provider); break;
        case '/native/status': value = { enabled: running, starting: false }; break;
        case '/native/start': running = true; break;
        case '/api/auth/start':
          if (fixture.failSignIn) { fixture.failSignIn = false; error = 'Fixture sign-in failure'; break; }
          assertDevice(body.provider);
          login = newLogin(body.provider);
          value = auth(); break;
        case '/native/auth-copy':
        case '/native/auth-browser':
          if (login?.id !== body.attemptId || login.provider !== body.provider) { error = 'Stale device login'; break; }
          if (path === '/native/auth-copy') break;
          const account = accounts.find(entry => entry.id === body.provider);
          account.connected = true; account.method = 'oauth';
          login = { ...login, device: undefined, phase: 'connected', message: 'Signed in.' }; break;
        default: break;
      }
      const reply = structuredClone(error ? { error } : { value });
      setTimeout(() => {
        window.mushiReply(id, reply);
        if (delay) fixture.delayedAuthDelivered = true;
      }, delay);
    } };
    function assertDevice(provider) { if (!deviceProviders.includes(provider)) throw new Error('Expected device provider'); }
  }, { olderWebView, failModels, delayAuth, providers, deviceProviders, stopped });
  await page.goto(new URL(preview ? '/?preview=1' : '/', server.url).href);
  await page.waitForFunction(status => document.getElementById('status').textContent === status, stopped ? 'Stopped' : 'Ready');
  return { page, errors, $: selector => page.locator(selector) };
}

try {
  const { page, $, errors } = await open({ olderWebView: true, delayAuth: true });
  await $('#settingsButton').tap();
  await $('#provider').selectOption('openai');
  await $('#key').fill('fixture-only-key');
  await page.waitForFunction(() => document.getElementById('model').value === 'openai-fixture');
  await page.waitForFunction(() => document.getElementById('providerHint').textContent === 'Uses API billing.');
  await page.waitForFunction(() => window.authFixture.delayedAuthDelivered);
  assert.equal(await $('#provider').inputValue(), 'openai');
  assert.equal(await $('#key').inputValue(), 'fixture-only-key');
  await page.setViewportSize({ width: 320, height: 400 });
  await $('#key').tap();
  assert.equal(await page.evaluate(() => document.activeElement.id), 'key');
  await $('#saveConfig').tap();
  await $('#settings').waitFor({ state: 'hidden' });
  assert.deepEqual(await page.evaluate(() => window.authFixture.calls.find(call => call.path === '/api/config').body),
    { provider: 'openai', modelId: 'openai-fixture', apiKey: 'fixture-only-key' });
  assert(await page.evaluate(() => window.authFixture.calls.every(call => /^[a-f0-9]{32}$/.test(call.id))));
  await $('#settingsButton').tap();
  await $('#key').fill('discard-this-draft');
  await $('#provider').selectOption('anthropic');
  assert.equal(await $('#key').inputValue(), '');
  assert(await $('#saveConfig').isDisabled());
  await $('#key').fill('fixture-anthropic-key');
  await $('#saveConfig').tap();
  await $('#settings').waitFor({ state: 'hidden' });
  for (const provider of deviceProviders) {
    await $('#settingsButton').tap();
    await $('#provider').selectOption(provider);
    assert(!(await $('#key').isVisible()));
    await $('#signIn').tap();
    await $('#userCode').waitFor();
    await $('#authCopy').tap();
    await $('#authBrowser').tap();
    await page.waitForFunction(() => document.getElementById('authStatus').textContent === 'Signed in.');
    await $('#saveConfig').tap();
    await $('#settings').waitFor({ state: 'hidden' });
  }
  assert.deepEqual(await page.evaluate(() => window.authFixture.calls.filter(call => call.path.startsWith('/native/auth-')).map(call => call.body)),
    deviceProviders.flatMap((provider, i) => Array.from({ length: 2 }, () => ({ provider, attemptId: `attempt-${i + 1}` }))));
  assert.deepEqual(errors, []);
  await page.close();

  const resumed = await open({ delayAuth: true });
  await resumed.page.evaluate(() => window.authFixture.resume('github-copilot'));
  await resumed.$('#settingsButton').tap();
  await resumed.$('#userCode').waitFor();
  assert.equal(await resumed.$('#provider').inputValue(), 'github-copilot');
  await resumed.$('#authBrowser').tap();
  await resumed.page.waitForFunction(() => document.getElementById('authStatus').textContent === 'Signed in.');
  assert.match(await resumed.$('#modelStatus').textContent(), /Save model/);
  assert.deepEqual(resumed.errors, []);
  await resumed.page.close();

  const recovery = await open({ failModels: true });
  await recovery.$('#settingsButton').tap();
  await recovery.$('#retryModels').waitFor();
  await recovery.$('#provider').selectOption('openai-codex');
  assert(await recovery.$('#signIn').isEnabled());
  await recovery.page.evaluate(() => { window.authFixture.failSignIn = true; });
  await recovery.$('#signIn').tap();
  await recovery.page.getByRole('alert').filter({ hasText: 'Fixture sign-in failure' }).waitFor();
  assert(await recovery.$('#signIn').isEnabled());
  const authCalls = await recovery.page.evaluate(() => window.authFixture.calls.filter(call => call.path === '/api/auth').length);
  await recovery.page.waitForFunction(before => window.authFixture.calls.filter(call => call.path === '/api/auth').length > before, authCalls);
  assert(await recovery.page.getByRole('alert').filter({ hasText: 'Fixture sign-in failure' }).isVisible());
  await recovery.page.evaluate(() => { window.authFixture.failModels = false; });
  await recovery.$('#retryModels').tap();
  await recovery.page.waitForFunction(() => document.getElementById('model').value === 'openai-codex-fixture');
  assert.deepEqual(recovery.errors, []);
  await recovery.page.close();

  const stopped = await open({ stopped: true });
  await stopped.$('#settingsButton').tap();
  await stopped.$('#settingsStart').tap();
  await stopped.page.waitForFunction(() => document.getElementById('status').textContent === 'Ready');
  assert(!(await stopped.$('#settingsStart').isVisible()));
  await stopped.$('#settings .advanced > summary').tap();
  await stopped.$('#stop').tap();
  await stopped.$('#confirmationDialog').waitFor();
  assert(await stopped.page.evaluate(() => window.mushiDismissModal()));
  assert(await stopped.$('#settings').isVisible());
  assert(await stopped.page.evaluate(() => window.mushiDismissModal()));
  await stopped.page.waitForFunction(() => document.activeElement.id === 'settingsButton');
  assert(!(await stopped.page.evaluate(() => window.mushiDismissModal())));
  assert(!await stopped.page.evaluate(() => window.authFixture.calls.some(call => call.path === '/native/stop')));
  assert.deepEqual(stopped.errors, []);
  await stopped.page.close();

  const save = await open();
  await save.$('#settingsButton').tap();
  await save.$('#provider').selectOption('openai');
  await save.$('#key').fill('fixture-only-key');
  await save.page.evaluate(() => { window.authFixture.holdSave = true; });
  await save.$('#saveConfig').tap();
  await save.page.waitForFunction(() => typeof window.authFixture.finishSave === 'function');
  await save.$('#closeSettings').tap();
  await save.$('#settingsButton').tap();
  await save.page.evaluate(() => window.authFixture.finishSave());
  await save.page.waitForFunction(() => document.getElementById('provider').value === 'openai');
  assert(await save.$('#settings').isVisible());
  assert.equal(await save.$('#key').inputValue(), '');
  assert.deepEqual(save.errors, []);
  await save.page.close();

  const preview = await open({ preview: true });
  await preview.$('#settingsButton').tap();
  await preview.$('#settingsPreview').waitFor();
  assert(!(await preview.$('#key').isVisible()));
  await preview.$('#provider').selectOption('openai-codex');
  assert(await preview.$('#signIn').isDisabled());
  assert.deepEqual(preview.errors, []);
  console.log('Auth UI checks passed: all four providers, OAuth code copy and return, resumed attempt, older WebView IDs, delayed fields, model retry, and preview guard.');
} finally { await browser.close(); server.stop(true); }
