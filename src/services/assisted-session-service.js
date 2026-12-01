const fs = require('node:fs/promises');
const path = require('node:path');
const { chromium } = require('playwright');
const { assessPage, CAMERA_SELECTOR } = require('./page-assessment');
const { sanitizeError } = require('../utils/sanitize');

const DEFAULT_TTL_MS = 30 * 60 * 1000;
const DEFAULT_MAX_ATTEMPTS = 3;

class AssistedSessionService {
  constructor({
    targetUrl,
    statePath,
    ttlMs = DEFAULT_TTL_MS,
    maxAttempts = DEFAULT_MAX_ATTEMPTS,
    browserLauncher = chromium
  }) {
    if (!statePath) throw new Error('O caminho isolado do estado da sessão é obrigatório.');
    this.targetUrl = new URL(targetUrl).toString();
    this.statePath = path.resolve(statePath);
    this.ttlMs = ttlMs;
    this.maxAttempts = maxAttempts;
    this.browserLauncher = browserLauncher;
    this.state = 'closed';
    this.createdAt = null;
    this.expiresAt = null;
    this.message = 'Nenhuma sessão assistida aberta.';
    this.attempts = 0;
    this.browser = null;
    this.context = null;
    this.page = null;
    this.lastMainDocumentStatus = 0;
    this.openPromise = null;
  }

  async open() {
    if (this.openPromise) return this.openPromise;
    if (this.browser) return this.getStatus();
    this.openPromise = this.openOnce();
    try {
      return await this.openPromise;
    } finally {
      this.openPromise = null;
    }
  }

  async openOnce() {
    this.state = 'opening';
    this.createdAt = new Date().toISOString();
    this.expiresAt = new Date(Date.now() + this.ttlMs).toISOString();
    this.message = 'Abrindo a janela segura do Chromium.';
    this.attempts = 0;
    this.lastMainDocumentStatus = 0;

    try {
      this.browser = await this.browserLauncher.launch({ headless: false });
      const contextOptions = {};
      if (await this.stateFileIsFresh()) contextOptions.storageState = this.statePath;
      this.context = await this.browser.newContext(contextOptions);
      this.page = await this.context.newPage();
      this.page.on('response', (response) => {
        try {
          if (response.request().isNavigationRequest() && response.frame() === this.page.mainFrame()) {
            this.lastMainDocumentStatus = response.status();
          }
        } catch {
          this.lastMainDocumentStatus = response.status();
        }
      });

      const response = await this.page.goto(this.targetUrl, {
        waitUntil: 'domcontentloaded',
        timeout: 30000
      });
      if (response) this.lastMainDocumentStatus = response.status();
      const assessment = await this.inspectPage();
      this.state = assessment.kind === 'unexpected' ? 'blocked' : 'waiting_for_user';
      this.message = assessment.message;
    } catch (error) {
      this.state = 'error';
      this.message = sanitizeError(error);
      try {
        await this.disposeBrowser();
      } catch (cleanupError) {
        this.message = `${this.message} Encerramento: ${sanitizeError(cleanupError)}`;
      }
    }
    return this.getStatus();
  }

  async continue() {
    await this.expireIfNeeded();
    if (!['waiting_for_user', 'blocked'].includes(this.state) || !this.page) {
      return this.getStatus();
    }
    if (this.attempts >= this.maxAttempts) {
      this.state = 'blocked';
      this.message = `Limite de ${this.maxAttempts} verificações atingido. Feche e abra uma nova sessão assistida se necessário.`;
      return this.getStatus();
    }

    this.attempts += 1;
    this.state = 'verifying';
    this.message = 'Verificando a página atual.';
    try {
      const assessment = await this.inspectPage({ allowRecoveredPage: true });
      if (assessment.kind !== 'normal') {
        this.state = assessment.kind === 'challenge' ? 'waiting_for_user' : 'blocked';
        this.message = assessment.message;
        if (this.attempts >= this.maxAttempts && this.state === 'waiting_for_user') {
          this.state = 'blocked';
          this.message = `Limite de ${this.maxAttempts} verificações atingido. Feche e abra uma nova sessão assistida se necessário.`;
        }
        return this.getStatus();
      }

      await this.saveStorageState();
      this.state = 'ready';
      this.message = 'Sessão autorizada salva localmente. A descoberta headless pode continuar.';
      await this.disposeBrowser();
      return this.getStatus();
    } catch (error) {
      this.state = 'error';
      this.message = sanitizeError(error);
      return this.getStatus();
    }
  }

  async inspectPage({ allowRecoveredPage = false } = {}) {
    const url = this.page.url();
    const title = await this.page.title();
    const body = await this.page.locator('body').innerText({ timeout: 5000 }).catch(() => '');
    const cameraElements = await this.page.locator(CAMERA_SELECTOR).count().catch(() => 0);
    return assessPage({
      url,
      targetUrl: this.targetUrl,
      title,
      body,
      httpStatus: this.lastMainDocumentStatus,
      cameraElements,
      allowRecoveredPage
    });
  }

  async saveStorageState() {
    const storageState = await this.context.storageState();
    const directory = path.dirname(this.statePath);
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const temporaryPath = `${this.statePath}.${process.pid}.tmp`;
    let file;
    try {
      file = await fs.open(temporaryPath, 'w', 0o600);
      await file.writeFile(JSON.stringify(storageState), 'utf8');
      await file.close();
      file = null;
      await fs.chmod(temporaryPath, 0o600).catch(() => {});
      await fs.rename(temporaryPath, this.statePath);
      await fs.chmod(this.statePath, 0o600).catch(() => {});
    } catch (error) {
      await file?.close().catch(() => {});
      await fs.unlink(temporaryPath).catch(() => {});
      throw error;
    }
  }

  async clear() {
    await this.close();
    try {
      await fs.unlink(this.statePath);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }

    this.state = 'closed';
    this.createdAt = null;
    this.expiresAt = null;
    this.attempts = 0;
    this.message = 'Sessão salva localmente removida.';
    return this.getStatus();
  }

  async markBlocked(message) {
    this.state = 'blocked';
    this.message = sanitizeError(message) || 'A página da fonte permanece bloqueada.';
    return this.getStatus();
  }

  async close() {
    if (this.openPromise) await this.openPromise.catch(() => {});
    try {
      await this.disposeBrowser();
      if (this.state === 'ready') {
        this.message = 'Janela fechada. O estado autorizado continua salvo somente neste computador.';
      } else {
        this.state = 'closed';
        this.createdAt = null;
        this.expiresAt = null;
        this.message = 'Sessão assistida encerrada.';
      }
    } catch (error) {
      this.state = 'error';
      this.message = sanitizeError(error);
    }
    return this.getStatus();
  }

  async disposeBrowser() {
    const context = this.context;
    const browser = this.browser;
    this.context = null;
    this.page = null;
    this.browser = null;
    try {
      await context?.close();
    } finally {
      await browser?.close();
    }
  }

  async fileExists(filePath) {
    try {
      await fs.access(filePath);
      return true;
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
  }

  async stateFileIsFresh() {
    try {
      const { mtime } = await fs.stat(this.statePath);
      return Date.now() <= mtime.getTime() + this.ttlMs;
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
  }

  async expireIfNeeded() {
    if (!this.expiresAt || Date.now() <= Date.parse(this.expiresAt)) return;
    await this.disposeBrowser().catch(() => {});
    this.state = 'expired';
    this.message = 'A sessão assistida expirou. Abra uma nova sessão para continuar.';
  }

  async getStatus() {
    if (this.state === 'closed' && !this.createdAt && await this.fileExists(this.statePath)) {
      try {
        const { mtime } = await fs.stat(this.statePath);
        this.createdAt = mtime.toISOString();
        this.expiresAt = new Date(mtime.getTime() + this.ttlMs).toISOString();
        if (Date.now() > Date.parse(this.expiresAt)) {
          this.state = 'expired';
          this.message = 'O estado salvo expirou. Abra uma nova sessão assistida para renovar manualmente.';
        } else {
          this.state = 'ready';
          this.message = 'Estado autorizado local encontrado e disponível para descoberta headless.';
        }
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    await this.expireIfNeeded();
    return {
      state: this.state,
      createdAt: this.createdAt,
      expiresAt: this.expiresAt,
      message: this.message,
      verificationAttempts: this.attempts,
      maxVerificationAttempts: this.maxAttempts,
      windowOpen: Boolean(this.browser)
    };
  }
}

module.exports = { AssistedSessionService, DEFAULT_TTL_MS };
