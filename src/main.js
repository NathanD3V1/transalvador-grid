const {
  app,
  BrowserWindow,
  WebContentsView,
  session,
  ipcMain,
  dialog,
  Menu
} = require('electron');
const path = require('node:path');
const { getGridLayout } = require('./layout');

const TARGET_URL = 'https://cameras-transalvador.salvador.ba.gov.br/';
const MAX_PANELS = 8;
const PANELS = [];
let mainWindow;
let activeCount = 4;
let panelRects = [];
let layoutMode = 'auto';
let gridLocked = false;
let maximizedIndex = null;

function panelSession(index) {
  return session.fromPartition(`persist:transalvador-panel-${index + 1}`);
}

function isAllowedUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    if (!['http:', 'https:'].includes(url.protocol)) return false;
    const host = url.hostname.toLowerCase();
    return host === 'cameras-transalvador.salvador.ba.gov.br'
      || host.endsWith('.salvador.ba.gov.br')
      || host.endsWith('.google.com')
      || host.endsWith('.googleapis.com')
      || host.endsWith('.gstatic.com')
      || host.endsWith('.hcaptcha.com')
      || host.endsWith('.cloudflare.com');
  } catch {
    return false;
  }
}

function createPanel(index) {
  const view = new WebContentsView({
    webPreferences: {
      partition: `persist:transalvador-panel-${index + 1}`,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  const wc = view.webContents;
  wc.on('did-start-loading', () => sendStatus(index, 'loading'));
  wc.on('did-stop-loading', () => sendStatus(index, 'ready'));
  wc.on('did-fail-load', (_event, code, description) => {
    if (code !== -3) sendStatus(index, 'error', description);
  });

  wc.setWindowOpenHandler(async ({ url }) => {
    if (!isAllowedUrl(url)) {
      const result = await dialog.showMessageBox(mainWindow, {
        type: 'warning',
        buttons: ['Cancelar', 'Abrir neste painel'],
        defaultId: 0,
        cancelId: 0,
        title: 'Destino externo',
        message: 'Este link solicita abrir um domínio externo.',
        detail: url
      });
      if (result.response !== 1) return { action: 'deny' };
    }
    void wc.loadURL(url);
    return { action: 'deny' };
  });

  wc.loadURL(TARGET_URL);
  PANELS[index] = view;
  mainWindow.contentView.addChildView(view);
  return view;
}

function sendStatus(index, state, detail = '') {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send('grid:status', { index, state, detail });
}

function applyVisibility() {
  PANELS.forEach((view, index) => {
    if (!view) return;
    const active = index < activeCount;
    const visible = active && (maximizedIndex === null || maximizedIndex === index);
    view.setVisible(visible);
  });
}

function applyRects(rects) {
  if (maximizedIndex !== null) {
    const area = rects[0];
    if (area) PANELS[maximizedIndex]?.setBounds(area);
  } else {
    rects.forEach((rect, index) => {
      if (index < activeCount) PANELS[index]?.setBounds(rect);
    });
  }
  panelRects = rects;
}

function getPanel(index) {
  return PANELS[index];
}

function setActiveCount(count) {
  activeCount = Math.min(MAX_PANELS, Math.max(1, Number(count)));
  while (PANELS.length < activeCount) createPanel(PANELS.length);
  maximizedIndex = null;
  applyVisibility();
  return activeCount;
}

async function clearPanelSession(index) {
  const partition = panelSession(index);
  await partition.clearStorageData();
  await partition.clearCache();
  await getPanel(index)?.webContents.loadURL(TARGET_URL);
}

function registerIpc() {
  ipcMain.handle('grid:memory', () => {
    const mb = Math.round(process.memoryUsage().rss / 1024 / 1024);
    return `Memória: ${mb} MB`;
  });
  ipcMain.handle('grid:apply', (_event, count) => {
    if (gridLocked) return { activeCount, locked: true };
    return { activeCount: setActiveCount(count), locked: false };
  });
  ipcMain.handle('grid:reload-all', () => {
    PANELS.slice(0, activeCount).forEach((panel) => panel?.webContents.reload());
  });
  ipcMain.handle('grid:clear-all', async () => {
    for (let index = 0; index < activeCount; index += 1) await clearPanelSession(index);
  });
  ipcMain.handle('grid:fullscreen', () => {
    mainWindow.setFullScreen(!mainWindow.isFullScreen());
    return mainWindow.isFullScreen();
  });
  ipcMain.handle('grid:set-rects', (_event, rects) => applyRects(rects));
  ipcMain.handle('grid:layout-mode', (_event, mode) => {
    layoutMode = ['auto', 'manual'].includes(mode) ? mode : 'auto';
  });
  ipcMain.handle('grid:locked', (_event, locked) => {
    gridLocked = Boolean(locked);
  });
  ipcMain.handle('panel:reload', (_event, index) => getPanel(index)?.webContents.reload());
  ipcMain.handle('panel:back', (_event, index) => getPanel(index)?.webContents.goBack());
  ipcMain.handle('panel:forward', (_event, index) => getPanel(index)?.webContents.goForward());
  ipcMain.handle('panel:home', (_event, index) => getPanel(index)?.webContents.loadURL(TARGET_URL));
  ipcMain.handle('panel:maximize', (_event, index) => {
    maximizedIndex = index;
    applyVisibility();
  });
  ipcMain.handle('panel:restore', () => {
    maximizedIndex = null;
    applyVisibility();
  });
  ipcMain.handle('panel:clear-session', (_event, index) => clearPanelSession(index));
  ipcMain.handle('panel:name', (_event, index, name) => {
    const currentTitle = `Painel ${index + 1}${name ? ` · ${name}` : ''}`;
    sendStatus(index, 'name', currentTitle);
  });
}

function createWindow() {
  Menu.setApplicationMenu(null);
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 720,
    backgroundColor: '#090d12',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  mainWindow.loadFile(path.join(__dirname, '..', 'public', 'multiview', 'index.html'));
  mainWindow.on('closed', () => app.quit());
  mainWindow.on('enter-full-screen', () => mainWindow.webContents.send('grid:status', { fullscreen: true }));
  mainWindow.on('leave-full-screen', () => mainWindow.webContents.send('grid:status', { fullscreen: false }));
  mainWindow.on('resize', () => mainWindow.webContents.send('grid:status', { resize: true }));
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.key === 'F11' || (input.key === 'Escape' && mainWindow.isFullScreen())) {
      event.preventDefault();
      mainWindow.setFullScreen(!mainWindow.isFullScreen());
    }
  });
  while (PANELS.length < activeCount) createPanel(PANELS.length);
  applyVisibility();
}

app.whenReady().then(() => {
  registerIpc();
  createWindow();
});

app.on('window-all-closed', () => app.quit());
