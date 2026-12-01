const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { SessionManager } = require('../src/services/session-manager');

function descriptor(id, name) {
  return {
    id,
    name,
    accessibleName: name,
    position: 0,
    selector: '[data-camera="fixture"]',
    attribute: 'data-camera',
    attributeValue: 'fixture',
    thumbnailUrl: null
  };
}

function createManager(t, { statuses = {}, maxActiveCameras = 3, memoryBytes = 32 * 1024 * 1024 } = {}) {
  const sessionDirectory = path.join(os.tmpdir(), `transalvador-data-${crypto.randomUUID()}`);
  const contextInstances = [];
  const openedBrowsers = [];
  const assistedInstances = [];
  let browser;
  const manager = new SessionManager({
    targetUrl: 'https://cameras.example.test/',
    maxActiveCameras,
    sessionDirectory,
    browserLauncher: {
      launch: async ({ headless }) => {
        assert.equal(headless, true);
        browser = { close: async () => { browser.closed = true; }, newContext: async () => ({}) };
        openedBrowsers.push(browser);
        return browser;
      }
    },
    memoryUsage: () => ({ rss: memoryBytes }),
    cameraContextFactory: (options) => {
      const fixtureStatus = statuses[options.cameraId] || 'live';
      const context = {
        ...options,
        status: 'discovered',
        mediaType: 'hls',
        streamUrl: `https://media-${options.cameraId}.example.test/live.m3u8?session=fixture-secret`,
        allowedMediaHosts: new Set([`media-${options.cameraId}.example.test`]),
        browserContext: null,
        retryCount: 0,
        lastHealthyAt: null,
        sanitizedError: null,
        async connect() {
          this.status = fixtureStatus;
          if (this.status === 'live' || this.status === 'waiting_for_user') {
            this.browserContext = {
              request: { get: async () => ({ status: () => 200 }) },
              close: async () => { this.browserContext = null; }
            };
            this.lastHealthyAt = new Date().toISOString();
          } else {
            this.sanitizedError = 'Fixture indisponível';
          }
          return this.status;
        },
        async healthCheck() { return this.status; },
        async closePageContext() {
          this.browserContext = null;
        },
        async disconnect() {
          this.browserContext = null;
          this.status = 'disconnected';
          this.streamUrl = null;
          return this.status;
        }
      };
      contextInstances.push(context);
      return context;
    },
    assistedSessionFactory: (options) => {
      const session = {
        options,
        openCount: 0,
        state: 'closed',
        async open() {
          this.openCount++;
          this.state = 'waiting_for_user';
          return this.getStatus();
        },
        async continue() {
          this.state = 'ready';
          return this.getStatus();
        },
        async close() {
          this.state = 'closed';
          return this.getStatus();
        },
        async clear() {
          this.state = 'closed';
          return this.getStatus();
        },
        async getStatus() {
          return { state: this.state, windowOpen: this.state === 'waiting_for_user', createdAt: null, expiresAt: null };
        }
      };
      assistedInstances.push(session);
      return session;
    }
  });
  t.after(async () => {
    await manager.close();
    await fs.rm(sessionDirectory, { recursive: true, force: true });
  });
  manager.fixtureStateDirectory = manager.sessionDirectory;
  return { manager, contextInstances, openedBrowsers, assistedInstances };
}

test('mantém um Browser compartilhado e um contexto/storage state exclusivo por câmera', async (t) => {
  const { manager, contextInstances } = createManager(t);
  manager.registerCameras([descriptor('camera-a', 'Câmera A'), descriptor('camera-b', 'Câmera B')]);

  const first = await manager.connect('camera-a');
  const second = await manager.connect('camera-b');
  assert.equal(first.status, 'live');
  assert.equal(second.status, 'live');
  assert.notEqual(contextInstances[0], contextInstances[1]);
  assert.equal(contextInstances[0].browser, contextInstances[1].browser);
  assert.notEqual(contextInstances[0].storageStatePath, contextInstances[1].storageStatePath);
  assert.equal(contextInstances[0].storageStatePath.endsWith('/camera-a.json'), true);
  assert.equal(contextInstances[1].storageStatePath.endsWith('/camera-b.json'), true);
  assert.doesNotMatch(JSON.stringify(manager.listCameras()), /fixture-secret|session=/);
});

test('cria apenas um Browser compartilhado em conexões concorrentes', async (t) => {
  const { manager, openedBrowsers } = createManager(t);
  manager.registerCameras([descriptor('camera-a', 'Câmera A'), descriptor('camera-b', 'Câmera B')]);
  await Promise.all([manager.connect('camera-a'), manager.connect('camera-b')]);
  assert.equal(openedBrowsers.length, 1);
});

test('registrar o catálogo não inicia transmissões automaticamente', (t) => {
  const { manager, contextInstances } = createManager(t);
  const cameras = manager.registerCameras([
    descriptor('camera-a', 'Câmera A'),
    descriptor('camera-b', 'Câmera B'),
    descriptor('camera-c', 'Câmera C')
  ]);
  assert.equal(contextInstances.length, 0);
  assert.equal(cameras.every((camera) => camera.status === 'discovered'), true);
});

test('não repete automaticamente uma conexão que aguarda verificação manual', async (t) => {
  const { manager, contextInstances } = createManager(t, {
    statuses: { 'camera-a': 'waiting_for_user' }
  });
  manager.registerCameras([descriptor('camera-a', 'Câmera A')]);

  await manager.connect('camera-a');
  await manager.connect('camera-a');
  assert.equal(contextInstances.length, 1);
  assert.equal(manager.getRecord('camera-a').status, 'waiting_for_user');
});

test('fila respeita o limite e inicia a próxima câmera ao liberar um contexto', async (t) => {
  const { manager, contextInstances } = createManager(t, { maxActiveCameras: 2 });
  manager.registerCameras([
    descriptor('camera-a', 'Câmera A'),
    descriptor('camera-b', 'Câmera B'),
    descriptor('camera-c', 'Câmera C')
  ]);
  await manager.connect('camera-a');
  await manager.connect('camera-b');
  assert.equal((await manager.connect('camera-c')).status, 'queued');
  assert.equal(manager.contextCount(), 2);
  assert.equal(manager.queueCount(), 1);

  await manager.disconnect('camera-a');
  await manager.queuePumpPromise;
  assert.equal(manager.getRecord('camera-c').status, 'live');
  assert.equal(contextInstances.length, 3);
  assert.equal(manager.contextCount(), 2);
});

test('permite somente uma janela assistida e usa o estado exclusivo da câmera', async (t) => {
  const { manager, assistedInstances } = createManager(t, {
    statuses: { 'camera-a': 'waiting_for_user', 'camera-b': 'waiting_for_user' }
  });
  manager.registerCameras([descriptor('camera-a', 'Câmera A'), descriptor('camera-b', 'Câmera B')]);
  await manager.connect('camera-a');
  await manager.connect('camera-b');

  const opened = await manager.openAssisted('camera-a');
  const rejected = await manager.openAssisted('camera-b');
  assert.equal(opened.state, 'waiting_for_user');
  assert.equal(rejected.state, 'error');
  assert.equal(assistedInstances.length, 1);
  assert.equal(assistedInstances[0].options.statePath.endsWith('/camera-a.json'), true);
});

test('sessão assistida do catálogo é isolada e impede outra janela simultânea', async (t) => {
  const { manager, assistedInstances } = createManager(t, {
    statuses: { 'camera-a': 'waiting_for_user' }
  });
  manager.registerCameras([descriptor('camera-a', 'Câmera A')]);
  await manager.connect('camera-a');

  const catalogStatus = await manager.openCatalogAssisted();
  const cameraStatus = await manager.openAssisted('camera-a');
  assert.equal(catalogStatus.cameraId, 'catalog');
  assert.equal(cameraStatus.state, 'error');
  assert.equal(assistedInstances.length, 1);
  assert.equal(assistedInstances[0].options.statePath.endsWith('/catalog.json'), true);
});

test('limpa o arquivo storage state local de uma câmera', async (t) => {
  const { manager } = createManager(t);
  manager.registerCameras([descriptor('camera-a', 'Câmera A')]);
  await fs.mkdir(manager.fixtureStateDirectory, { recursive: true });
  const statePath = manager.statePathFor('camera-a');
  await fs.writeFile(statePath, '{"cookies":[],"origins":[]}', { mode: 0o600 });

  const result = await manager.clearSession('camera-a');
  assert.equal(result.status, 'discovered');
  await assert.rejects(fs.access(statePath), { code: 'ENOENT' });
});

test('ignora arquivos de sessão local no Git', async () => {
  const ignorePath = path.resolve(__dirname, '../.gitignore');
  const ignore = await fs.readFile(ignorePath, 'utf8');
  assert.match(ignore, /^data\/sessions\/$/m);
});

test('bloqueia novas conexões quando RSS ultrapassa 1,5 GB', async (t) => {
  const { manager, contextInstances } = createManager(t, { memoryBytes: 1600 * 1024 * 1024 });
  manager.registerCameras([descriptor('camera-a', 'Câmera A')]);

  assert.equal((await manager.connect('camera-a')).status, 'queued');
  assert.equal(contextInstances.length, 0);
});

test('encerra todos os contextos e o Browser compartilhado', async (t) => {
  const { manager, openedBrowsers } = createManager(t);
  manager.registerCameras([descriptor('camera-a', 'Câmera A'), descriptor('camera-b', 'Câmera B')]);
  await manager.connect('camera-a');
  await manager.connect('camera-b');
  await manager.close();

  assert.equal(openedBrowsers.length, 1);
  assert.equal(openedBrowsers[0].closed, true);
});
