const test = require('node:test');
const assert = require('node:assert/strict');
const { CameraContext } = require('../src/services/camera-context');

const targetUrl = 'https://cameras.example.test/';

function makeFixture({ title = 'Câmeras ao vivo', body = 'Lista de câmeras', selectable = true } = {}) {
  const listeners = new Map();
  const requestedUrls = [];
  let closed = false;
  let newContextCount = 0;
  const context = {
    async newPage() {
      return {
        on(event, handler) {
          listeners.set(event, handler);
        },
        async goto() {
          return { status: () => 200 };
        },
        async title() { return title; },
        url() { return targetUrl; },
        async evaluate() { return 'Fixture User Agent'; },
        locator(selector) {
          if (selector === 'body') {
            return { innerText: async () => body };
          }
          if (selector.includes('aria-pressed')) {
            return { allInnerTexts: async () => ['Estação Bonocô'] };
          }
          return {
            count: async () => 1,
            evaluateAll: async () => ['Estação Bonocô'],
            allInnerTexts: async () => []
          };
        },
        getByRole(_role, options) {
          return {
            count: async () => selectable && options.name === 'Estação Bonocô' ? 1 : 0,
            first() { return this; },
            isVisible: async () => true,
            async click() {
              emitMedia('https://media.example.test/live.m3u8?session=fixture-secret', 'application/vnd.apple.mpegurl');
              emitMedia('https://media.example.test/segment.ts?token=fixture-secret', 'video/mp2t');
            },
            evaluate: async () => ({ name: 'Estação Bonocô', attributes: 'true', className: 'active' })
          };
        },
        async waitForTimeout() {},
        async close() { closed = true; }
      };
    },
    request: { get: async () => ({ status: () => 200 }) },
    async close() { closed = true; }
  };
  function emitMedia(url, contentType) {
    requestedUrls.push(url);
    const request = { url: () => url };
    listeners.get('request')?.(request);
    listeners.get('response')?.({
      request: () => request,
      status: () => 200,
      headers: () => ({ 'content-type': contentType })
    });
  }
  const browser = {
    newContext: async () => {
      newContextCount++;
      return context;
    }
  };
  return { browser, requestedUrls, isClosed: () => closed, newContextCount: () => newContextCount };
}

function makeDescriptor() {
  return {
    id: 'camera-bonoco',
    name: 'Estação Bonocô',
    accessibleName: 'Estação Bonocô',
    selector: '[data-camera="bonoco"]',
    attribute: 'data-camera',
    attributeValue: 'bonoco'
  };
}

test('seleciona pela interface e só aceita mídia solicitada após o clique', async () => {
  const fixture = makeFixture();
  const camera = new CameraContext({
    cameraId: 'camera-bonoco',
    cameraName: 'Estação Bonocô',
    descriptor: makeDescriptor(),
    browser: fixture.browser,
    targetUrl,
    storageStatePath: '/tmp/nonexistent-camera-state.json',
    mediaWaitMs: 1000
  });
  const status = await camera.connect();

  assert.equal(status, 'live');
  assert.equal(camera.mediaType, 'hls');
  assert.match(camera.streamUrl, /live\.m3u8/);
  assert.equal(fixture.requestedUrls.some((url) => /fixture-secret/.test(url)), true);
  assert.doesNotMatch(camera.sanitizedError || '', /fixture-secret|token|session/);
  await camera.disconnect();
  assert.equal(fixture.isClosed(), true);
});

test('CAPTCHA entra em waiting_for_user sem abrir janela ou automatizar a verificação', async () => {
  const fixture = makeFixture({ title: 'CAPTCHA challenge', body: 'Verify you are human' });
  let waitingCalls = 0;
  const camera = new CameraContext({
    cameraId: 'camera-bonoco',
    cameraName: 'Estação Bonocô',
    descriptor: makeDescriptor(),
    browser: fixture.browser,
    targetUrl,
    storageStatePath: '/tmp/nonexistent-camera-state.json',
    onWaitingForUser: async () => { waitingCalls++; }
  });

  assert.equal(await camera.connect(), 'waiting_for_user');
  assert.equal(waitingCalls, 1);
  assert.equal(camera.retryCount, 1);
  assert.equal(fixture.isClosed(), false);
  await camera.disconnect();
});

test('limita tentativas de seleção a três', async () => {
  const fixture = makeFixture({ selectable: false });
  const camera = new CameraContext({
    cameraId: 'camera-bonoco',
    cameraName: 'Estação Bonocô',
    descriptor: makeDescriptor(),
    browser: fixture.browser,
    targetUrl,
    storageStatePath: '/tmp/nonexistent-camera-state.json',
    retryLimit: 3
  });

  await camera.connect();
  await camera.connect();
  await camera.connect();
  await camera.connect();
  assert.equal(fixture.newContextCount(), 3);
  assert.equal(camera.retryCount, 3);
});

test('um HTTP 401 entra em assistência e não repete o health check', async () => {
  let checks = 0;
  let waitingCalls = 0;
  const camera = new CameraContext({
    cameraId: 'camera-bonoco',
    cameraName: 'Estação Bonocô',
    descriptor: makeDescriptor(),
    browser: {},
    targetUrl,
    storageStatePath: '/tmp/nonexistent-camera-state.json',
    onWaitingForUser: async () => { waitingCalls++; }
  });
  camera.status = 'live';
  camera.streamUrl = 'https://8.8.8.8/live.m3u8';
  camera.allowedMediaHosts.add('8.8.8.8');
  camera.browserContext = {
    request: {
      get: async (_url, options) => {
        checks++;
        assert.equal(options.maxRedirects, 0);
        return { status: () => 401 };
      }
    }
  };

  assert.equal(await camera.healthCheck(), 'waiting_for_user');
  assert.equal(await camera.healthCheck(), 'waiting_for_user');
  assert.equal(checks, 1);
  assert.equal(waitingCalls, 1);
});
