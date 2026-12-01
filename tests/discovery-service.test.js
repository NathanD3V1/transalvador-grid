const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { DiscoveryService, DiscoveryBlockedError } = require('../src/services/discovery-service');

const targetUrl = 'https://cameras.example.test/';

function fixturePage({ status = 200, title = 'Câmeras ao vivo', body = 'Lista de câmeras', cameras = [] } = {}) {
  let navigationCount = 0;
  const page = {
    on() {},
    async goto() {
      navigationCount++;
      return { status: () => status };
    },
    async waitForLoadState() {},
    async title() { return title; },
    url() { return targetUrl; },
    get navigationCount() { return navigationCount; },
    locator(selector) {
      if (selector === 'body') return { innerText: async () => body };
      return {
        count: async () => selector.includes('data-camera') ? cameras.length : cameras.length,
        evaluateAll: async () => cameras,
        innerText: async () => body
      };
    },
    getByRole() {
      return {
        first() { return this; },
        count: async () => 0,
        isEnabled: async () => false,
        click: async () => {}
      };
    }
  };
  return page;
}

function fakeBrowser(page) {
  const calls = { newContext: 0, contextClose: 0, browserClose: 0, options: null };
  return {
    calls,
    browser: {
      async newContext(options) {
        calls.newContext++;
        calls.options = options;
        return {
          newPage: async () => page,
          close: async () => { calls.contextClose++; }
        };
      },
      async close() { calls.browserClose++; }
    }
  };
}

test('headless discovery stops after one blocked fixture navigation', async () => {
  const page = fixturePage({ status: 500, title: 'URL Bloqueada', body: 'A URL está bloqueada.' });
  const { browser } = fakeBrowser(page);
  const service = new DiscoveryService({
    targetUrl,
    delayMs: 1,
    browser,
    headless: true
  });
  try {
    await assert.rejects(service.discover(), (error) => {
      assert.equal(error instanceof DiscoveryBlockedError, true);
      assert.equal(error.kind, 'challenge');
      assert.equal(error.httpStatus, 500);
      return true;
    });
    assert.equal(page.navigationCount, 1);
  } finally {
    await service.close();
  }
});

test('retorna descritores do catálogo sem URLs de stream ou valores de sessão', async () => {
  const page = fixturePage({
    cameras: [{
      ariaLabel: 'Av. Castelo Branco x Viaduto Eng.',
      title: 'Av. Castelo Branco x Viaduto Eng.',
      text: 'Av. Castelo Branco x Viaduto Eng.',
      dataAttribute: 'data-camera',
      dataValue: 'castelo-branco',
      className: 'camera-card',
      position: 0
    }]
  });
  const { browser, calls } = fakeBrowser(page);
  const service = new DiscoveryService({ targetUrl, browser, delayMs: 1500 });
  const descriptors = await service.discover();
  await service.close();

  assert.equal(calls.newContext, 1);
  assert.deepEqual(calls.options, {});
  assert.equal(calls.contextClose, 1);
  assert.equal(calls.browserClose, 0);
  assert.equal(descriptors.length, 1);
  assert.equal(descriptors[0].name, 'Av. Castelo Branco x Viaduto Eng.');
  assert.equal(descriptors[0].selector, '[data-camera="castelo-branco"]');
  assert.equal(Object.hasOwn(descriptors[0], 'streamUrl'), false);
  assert.equal(Object.hasOwn(descriptors[0], 'sessionId'), false);
  assert.doesNotMatch(JSON.stringify(descriptors), /token|session|https?:\/\//i);
});

test('restaura storage state apenas no contexto exclusivo de catálogo', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'transalvador-catalog-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const statePath = path.join(directory, 'catalog.json');
  await fs.writeFile(statePath, '{"cookies":[],"origins":[]}', { mode: 0o600 });
  const page = fixturePage();
  const { browser, calls } = fakeBrowser(page);
  const service = new DiscoveryService({ targetUrl, browser, storageStatePath: statePath });

  await service.initialize();
  await service.close();
  assert.deepEqual(calls.options, { storageState: statePath });
  assert.equal(calls.browserClose, 0);
});
