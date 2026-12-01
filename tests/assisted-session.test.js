const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { AssistedSessionService } = require('../src/services/assisted-session-service');
const { assessPage, iframeFallbackMessage } = require('../src/services/page-assessment');

const targetUrl = 'https://cameras.example.test/';

class FixturePage {
  constructor(fixture) {
    this.fixture = fixture;
    this.handlers = new Map();
  }
  on(event, handler) { this.handlers.set(event, handler); }
  async goto(url) {
    this.fixture.url ||= url;
    return { status: () => this.fixture.status || 200 };
  }
  url() { return this.fixture.url; }
  async title() { return this.fixture.title || ''; }
  mainFrame() { return this; }
  locator() {
    return {
      innerText: async () => this.fixture.body || '',
      count: async () => this.fixture.cameraElements || 0
    };
  }
}

class FixtureBrowser {
  constructor(fixture) {
    this.fixture = fixture;
    this.closeCount = 0;
  }
  async newContext() {
    return {
      newPage: async () => { this.page = new FixturePage(this.fixture); return this.page; },
      storageState: async () => ({
        cookies: [{ name: 'session', value: 'fixture-only-secret' }],
        origins: [{ origin: targetUrl, localStorage: [{ name: 'auth', value: 'fixture-only-token' }] }]
      }),
      close: async () => {}
    };
  }
  async close() { this.closeCount++; }
}

async function fixtureService(t, pageFixture = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'transalvador-assist-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const statePath = path.join(directory, 'auth-state.json');
  const browser = new FixtureBrowser(pageFixture);
  const launchCalls = [];
  const service = new AssistedSessionService({
    targetUrl,
    statePath,
    ttlMs: 60000,
    browserLauncher: {
      launch: async (options) => {
        launchCalls.push(options);
        await new Promise((resolve) => setTimeout(resolve, 5));
        return browser;
      }
    }
  });
  return { service, browser, launchCalls, statePath, pageFixture };
}

test('reconhece CAPTCHA e a página normal das câmeras', () => {
  assert.equal(assessPage({
    url: targetUrl,
    targetUrl,
    title: 'Verify you are human',
    body: 'CAPTCHA',
    httpStatus: 200
  }).kind, 'challenge');

  assert.equal(assessPage({
    url: targetUrl,
    targetUrl,
    title: 'Câmeras ao vivo',
    body: 'Transmissão pública',
    cameraElements: 2,
    httpStatus: 200
  }).kind, 'normal');

  assert.equal(assessPage({
    url: targetUrl,
    targetUrl,
    title: 'Forbidden',
    httpStatus: 403
  }).kind, 'blocked');
});

test('transita de aguardando usuário para pronta e mantém storageState privado', async (t) => {
  const state = { title: 'Security check', body: 'CAPTCHA', status: 403 };
  const { service, browser, launchCalls, statePath } = await fixtureService(t, state);
  const opened = await service.open();
  assert.equal(opened.state, 'waiting_for_user');
  assert.deepEqual(launchCalls, [{ headless: false }]);

  Object.assign(state, {
    title: 'Câmeras ao vivo',
    body: 'Transmissão pública',
    cameraElements: 3
  });
  const ready = await service.continue();
  assert.equal(ready.state, 'ready');
  assert.equal(browser.closeCount, 1);
  const saved = JSON.parse(await fs.readFile(statePath, 'utf8'));
  assert.equal(saved.cookies[0].value, 'fixture-only-secret');
  assert.doesNotMatch(JSON.stringify(ready), /fixture-only-secret|fixture-only-token|storageState|auth-state\.json/i);
  if (process.platform !== 'win32') {
    const stat = await fs.stat(statePath);
    assert.equal(stat.mode & 0o777, 0o600);
  }
});

test('recusa navegação fora da origem configurada sem salvar estado', async (t) => {
  const { service, statePath } = await fixtureService(t, {
    url: 'https://other.example.test/',
    title: 'Câmeras ao vivo',
    cameraElements: 1
  });
  await service.open();
  const status = await service.continue();
  assert.equal(status.state, 'blocked');
  await assert.rejects(fs.access(statePath), { code: 'ENOENT' });
});

test('recusa um caminho diferente de TARGET_URL mesmo na mesma origem', () => {
  assert.equal(assessPage({
    url: 'https://cameras.example.test/other',
    targetUrl,
    title: 'Câmeras ao vivo',
    cameraElements: 2
  }).kind, 'unexpected');
});

test('não devolve cookies nem tokens no status público', async (t) => {
  const { service } = await fixtureService(t, { title: 'Câmeras', cameraElements: 1 });
  await service.open();
  const status = await service.getStatus();
  assert.deepEqual(Object.keys(status).sort(), [
    'createdAt',
    'expiresAt',
    'maxVerificationAttempts',
    'message',
    'state',
    'verificationAttempts',
    'windowOpen'
  ]);
  assert.doesNotMatch(JSON.stringify(status), /cookie|token|storageState|auth-state/i);
});

test('recupera somente metadados de validade após reiniciar com storageState salvo', async (t) => {
  const { service, statePath } = await fixtureService(t);
  await fs.writeFile(statePath, JSON.stringify({
    cookies: [{ name: 'session', value: 'fixture-only-secret' }],
    origins: []
  }), { mode: 0o600 });
  const status = await service.getStatus();
  assert.equal(status.state, 'ready');
  assert.equal(status.windowOpen, false);
  assert.doesNotMatch(JSON.stringify(status), /fixture-only-secret|cookie|token/i);
});

test('limpa o arquivo local de autenticação', async (t) => {
  const { service, statePath } = await fixtureService(t);
  await fs.writeFile(statePath, '{"cookies":[],"origins":[]}', { mode: 0o600 });
  const status = await service.clear();
  assert.equal(status.state, 'closed');
  await assert.rejects(fs.access(statePath), { code: 'ENOENT' });
});

test('reutiliza uma única janela em chamadas concorrentes', async (t) => {
  const { service, launchCalls } = await fixtureService(t, { title: 'Câmeras', cameraElements: 1 });
  await Promise.all([service.open(), service.open()]);
  assert.equal(launchCalls.length, 1);
  await service.close();
});

test('encerra Chromium com segurança', async (t) => {
  const { service, browser } = await fixtureService(t, { title: 'Câmeras', cameraElements: 1 });
  await service.open();
  const status = await service.close();
  assert.equal(status.state, 'closed');
  assert.equal(browser.closeCount, 1);
});

test('aplica limite de verificações manuais por sessão', async (t) => {
  const fixture = { title: 'CAPTCHA', body: 'Verify you are human', status: 200 };
  const { service, statePath } = await fixtureService(t, fixture);
  await service.open();
  await service.continue();
  await service.continue();
  const third = await service.continue();
  assert.equal(third.state, 'blocked');
  assert.equal(third.verificationAttempts, 3);

  Object.assign(fixture, { title: 'Câmeras', body: 'Ao vivo', cameraElements: 1 });
  const fourth = await service.continue();
  assert.equal(fourth.state, 'blocked');
  assert.equal(fourth.verificationAttempts, 3);
  await assert.rejects(fs.access(statePath), { code: 'ENOENT' });
  await service.close();
});

test('expira e encerra a janela após o tempo configurado', async (t) => {
  const { service, browser } = await fixtureService(t, { title: 'Câmeras', cameraElements: 1 });
  service.ttlMs = 5;
  await service.open();
  await new Promise((resolve) => setTimeout(resolve, 10));
  const status = await service.getStatus();
  assert.equal(status.state, 'expired');
  assert.equal(browser.closeCount, 1);
});

test('informa fallback quando a fonte bloqueia iframe', () => {
  assert.equal(
    iframeFallbackMessage(true),
    'A fonte não permite incorporação. Use a sessão assistida.'
  );
  assert.equal(iframeFallbackMessage(false), '');
});
