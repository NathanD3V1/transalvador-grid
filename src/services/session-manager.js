const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');
const { CameraContext } = require('./camera-context');
const { AssistedSessionService } = require('./assisted-session-service');
const { sanitizeError } = require('../utils/sanitize');

const ACTIVE_STATES = new Set(['connecting', 'live', 'reconnecting', 'waiting_for_user']);
const CAMERA_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

class SessionManager {
  constructor({
    targetUrl,
    headless = true,
    maxActiveCameras = 3,
    retryLimit = 3,
    timeoutMs = 15000,
    discoveryDelayMs = 1800,
    sessionDirectory = path.resolve(__dirname, '../../data/sessions'),
    browserLauncher = chromium,
    cameraContextFactory = (options) => new CameraContext(options),
    assistedSessionFactory = (options) => new AssistedSessionService(options),
    memoryUsage = process.memoryUsage,
    maxRssBytes = 1536 * 1024 * 1024
  }) {
    if (!targetUrl) throw new Error('TARGET_URL é obrigatório.');
    this.targetUrl = new URL(targetUrl).toString();
    this.headless = headless;
    this.maxActiveCameras = maxActiveCameras;
    this.retryLimit = Math.min(retryLimit, 3);
    this.timeoutMs = timeoutMs;
    this.discoveryDelayMs = Math.max(1500, discoveryDelayMs);
    this.sessionDirectory = sessionDirectory;
    this.catalogStatePath = path.join(sessionDirectory, 'catalog.json');
    this.browserLauncher = browserLauncher;
    this.cameraContextFactory = cameraContextFactory;
    this.assistedSessionFactory = assistedSessionFactory;
    this.memoryUsage = memoryUsage;
    this.maxRssBytes = maxRssBytes;
    this.browser = null;
    this.browserPromise = null;
    this.cameras = new Map();
    this.assistedCameraId = null;
    this.assistedSession = null;
    this.catalogSession = null;
    this.healthTimer = null;
    this.queuePumpPromise = null;
    this.cpuSnapshot = null;
    this.sourceStatus = 'unknown';
  }

  async initialize() {
    if (this.browser) return this.browser;
    if (!this.browserPromise) {
      this.browserPromise = this.browserLauncher.launch({ headless: this.headless })
        .then((browser) => {
          this.browser = browser;
          return browser;
        })
        .catch((error) => {
          this.browserPromise = null;
          throw error;
        });
    }
    return this.browserPromise;
  }

  statePathFor(cameraId) {
    if (!CAMERA_ID_PATTERN.test(cameraId)) throw new Error('Identificador de câmera inválido.');
    return path.join(this.sessionDirectory, `${cameraId}.json`);
  }

  registerCameras(descriptors) {
    for (const descriptor of descriptors) {
      if (!descriptor || !CAMERA_ID_PATTERN.test(descriptor.id) || typeof descriptor.name !== 'string') continue;
      const current = this.cameras.get(descriptor.id);
      if (current) {
        current.descriptor = descriptor;
        current.name = descriptor.name;
        current.lastUpdatedAt = new Date().toISOString();
      } else {
        this.cameras.set(descriptor.id, {
          id: descriptor.id,
          name: descriptor.name,
          descriptor,
          status: 'discovered',
          cameraContext: null,
          slotReserved: false,
          lastUpdatedAt: new Date().toISOString(),
          sanitizedError: null
        });
      }
    }
    this.sourceStatus = 'accessible';
    return [...this.cameras.values()].map((record) => this.publicCamera(record));
  }

  getRecord(cameraId) {
    return this.cameras.get(cameraId) || null;
  }

  contextCount() {
    return [...this.cameras.values()].filter((record) =>
      record.slotReserved && ACTIVE_STATES.has(record.status)).length;
  }

  queueCount() {
    return [...this.cameras.values()].filter((record) => record.status === 'queued').length;
  }

  async connect(cameraId) {
    const record = this.getRecord(cameraId);
    if (!record) return null;
    if (record.status === 'live' || record.status === 'connecting' || record.status === 'waiting_for_user') {
      return this.publicCamera(record);
    }
    const memoryLimitReached = this.memoryUsage().rss >= this.maxRssBytes;
    if (memoryLimitReached || (!record.slotReserved && this.contextCount() >= this.maxActiveCameras)) {
      record.status = 'queued';
      record.slotReserved = false;
      record.sanitizedError = memoryLimitReached
        ? 'Limite de memória do backend atingido; câmera adicionada à fila.'
        : 'Limite de contextos simultâneos atingido; câmera adicionada à fila.';
      record.lastUpdatedAt = new Date().toISOString();
      return this.publicCamera(record);
    }
    record.slotReserved = true;
    record.status = 'connecting';
    try {
      await this.initialize();
      return await this.connectRecord(record);
    } catch (error) {
      record.status = 'unavailable';
      record.slotReserved = false;
      record.sanitizedError = sanitizeError(error);
      record.lastUpdatedAt = new Date().toISOString();
      this.pumpQueue();
      return this.publicCamera(record);
    }
  }

  async connectRecord(record) {
    if (!record.cameraContext || ['disconnected', 'unavailable'].includes(record.cameraContext.status)) {
      record.cameraContext = this.createCameraContext(record);
    }
    const context = record.cameraContext;
    record.status = 'connecting';
    record.sanitizedError = null;
    record.lastUpdatedAt = new Date().toISOString();
    try {
      await context.connect();
    } catch (error) {
      context.status = 'unavailable';
      context.sanitizedError = sanitizeError(error);
      await context.closePageContext().catch((cleanupError) => {
        context.sanitizedError = `${context.sanitizedError} ${sanitizeError(cleanupError)}`.trim();
      });
    }
    record.status = context.status;
    if (!ACTIVE_STATES.has(record.status)) record.slotReserved = false;
    record.sanitizedError = context.sanitizedError;
    record.lastUpdatedAt = new Date().toISOString();
    if (record.status === 'live') this.sourceStatus = 'accessible';
    if (record.status === 'unavailable') await context.closePageContext();
    this.pumpQueue();
    return this.publicCamera(record);
  }

  createCameraContext(record) {
    return this.cameraContextFactory({
      cameraId: record.id,
      cameraName: record.name,
      descriptor: record.descriptor,
      browser: this.browser,
      targetUrl: this.targetUrl,
      storageStatePath: this.statePathFor(record.id),
      timeoutMs: this.timeoutMs,
      discoveryDelayMs: this.discoveryDelayMs,
      retryLimit: this.retryLimit,
      onWaitingForUser: async (cameraId) => {
        const waitingRecord = this.getRecord(cameraId);
        if (waitingRecord) {
          waitingRecord.status = 'waiting_for_user';
          waitingRecord.sanitizedError = waitingRecord.cameraContext?.sanitizedError || 'Verificação manual necessária.';
          waitingRecord.lastUpdatedAt = new Date().toISOString();
        }
      }
    });
  }

  async disconnect(cameraId) {
    const record = this.getRecord(cameraId);
    if (!record) return null;
    if (this.assistedCameraId === cameraId) await this.closeAssisted(cameraId);
    await record.cameraContext?.disconnect();
    record.status = 'disconnected';
    record.slotReserved = false;
    record.sanitizedError = null;
    record.lastUpdatedAt = new Date().toISOString();
    this.pumpQueue();
    return this.publicCamera(record);
  }

  async reconnect(cameraId) {
    const record = this.getRecord(cameraId);
    if (!record) return null;
    record.status = 'reconnecting';
    record.sanitizedError = null;
    if (record.cameraContext) {
      record.cameraContext.retryCount = 0;
      record.cameraContext.status = 'reconnecting';
      await record.cameraContext.closePageContext();
      record.cameraContext = this.createCameraContext(record);
    }
    return this.connect(cameraId);
  }

  async openAssisted(cameraId) {
    const record = this.getRecord(cameraId);
    if (!record) return { state: 'error', message: 'Câmera não encontrada.' };
    if (this.assistedCameraId && this.assistedCameraId !== cameraId) {
      return { state: 'error', message: 'Outra câmera já está usando a janela de verificação manual.' };
    }
    if (record.status !== 'waiting_for_user') {
      return { state: 'error', message: 'A câmera não está aguardando verificação manual.' };
    }
    if (!this.assistedSession) {
      this.assistedCameraId = cameraId;
      await record.cameraContext?.closePageContext();
      this.assistedSession = this.assistedSessionFactory({
        targetUrl: this.targetUrl,
        statePath: this.statePathFor(cameraId),
        timeoutMs: this.timeoutMs
      });
    }
    const status = await this.assistedSession.open();
    if (status.state === 'error') {
      this.assistedCameraId = null;
      this.assistedSession = null;
    }
    return status;
  }

  async openCatalogAssisted() {
    if (this.assistedCameraId && this.assistedCameraId !== 'catalog') {
      return { state: 'error', message: 'Outra câmera já está usando a janela de verificação manual.' };
    }
    if (!this.catalogSession) {
      this.catalogSession = this.assistedSessionFactory({
        targetUrl: this.targetUrl,
        statePath: this.catalogStatePath,
        timeoutMs: this.timeoutMs
      });
    }
    this.assistedCameraId = 'catalog';
    this.assistedSession = this.catalogSession;
    const status = await this.assistedSession.open();
    if (status.state === 'error') {
      this.assistedCameraId = null;
      this.assistedSession = null;
    }
    return { ...status, cameraId: 'catalog' };
  }

  async completeAssisted(cameraId) {
    if (cameraId !== this.assistedCameraId || !this.assistedSession) {
      return { assistedSession: { state: 'closed', message: 'Nenhuma verificação está aberta para esta câmera.' } };
    }
    const assistedStatus = await this.assistedSession.continue();
    if (assistedStatus.state !== 'ready') return { assistedSession: assistedStatus };

    const record = this.getRecord(cameraId);
    this.assistedSession = null;
    this.assistedCameraId = null;
    if (!record) return { assistedSession: assistedStatus };
    record.cameraContext = this.createCameraContext(record);
    record.cameraContext.retryCount = 0;
    const camera = await this.connectRecord(record);
    return { assistedSession: assistedStatus, camera };
  }

  async completeCatalogAssisted() {
    if (this.assistedCameraId !== 'catalog' || !this.assistedSession) {
      return { state: 'closed', message: 'Nenhuma sessão assistida do catálogo está aberta.' };
    }
    const status = await this.assistedSession.continue();
    if (status.state === 'ready') {
      this.assistedSession = null;
      this.assistedCameraId = null;
    }
    return { ...status, cameraId: 'catalog' };
  }

  async assistedStatus(cameraId) {
    if (this.assistedSession && (!cameraId || cameraId === this.assistedCameraId)) {
      return { ...(await this.assistedSession.getStatus()), cameraId: this.assistedCameraId };
    }
    if (cameraId && cameraId !== this.assistedCameraId) {
      return {
        state: 'closed',
        cameraId: null,
        createdAt: null,
        expiresAt: null,
        message: 'Nenhuma verificação manual aberta.',
        windowOpen: false
      };
    }
    if (this.catalogSession) {
      return { ...(await this.catalogSession.getStatus()), cameraId: 'catalog' };
    }
    return {
      state: 'closed',
      cameraId: null,
      createdAt: null,
      expiresAt: null,
      message: 'Nenhuma verificação manual aberta.',
      windowOpen: false
    };
  }

  async closeAssisted(cameraId) {
    if (!this.assistedSession || (cameraId && cameraId !== this.assistedCameraId)) {
      return this.assistedStatus(cameraId);
    }
    const session = this.assistedSession;
    const activeId = this.assistedCameraId;
    this.assistedSession = null;
    this.assistedCameraId = null;
    const status = await session.close();
    const record = this.getRecord(activeId);
    if (record?.status === 'waiting_for_user') {
      record.sanitizedError = 'Verificação manual encerrada antes de continuar.';
    }
    return status;
  }

  async clearCatalogSession() {
    if (this.assistedCameraId && this.assistedCameraId !== 'catalog') {
      throw new Error('Uma câmera está usando a janela de verificação manual.');
    }
    if (!this.catalogSession) {
      this.catalogSession = this.assistedSessionFactory({
        targetUrl: this.targetUrl,
        statePath: this.catalogStatePath,
        timeoutMs: this.timeoutMs
      });
    }
    const status = await this.catalogSession.clear();
    if (this.assistedCameraId === 'catalog') {
      this.assistedSession = null;
      this.assistedCameraId = null;
    }
    return { ...status, cameraId: 'catalog' };
  }

  async clearSession(cameraId) {
    const record = this.getRecord(cameraId);
    if (!record) return null;
    if (this.assistedCameraId === cameraId) {
      const session = this.assistedSession;
      this.assistedSession = null;
      this.assistedCameraId = null;
      await session?.clear();
    } else {
      await record.cameraContext?.disconnect();
      const filePath = this.statePathFor(cameraId);
      try {
        await fs.unlink(filePath);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    record.cameraContext = null;
    record.status = 'discovered';
    record.slotReserved = false;
    record.sanitizedError = null;
    record.lastUpdatedAt = new Date().toISOString();
    this.pumpQueue();
    return this.publicCamera(record);
  }

  getCameraContext(cameraId) {
    return this.getRecord(cameraId)?.cameraContext || null;
  }

  publicCamera(record) {
    const context = record.cameraContext;
    const isLive = record.status === 'live' && context?.streamUrl;
    return {
      id: record.id,
      name: record.name,
      status: record.status,
      mediaType: isLive ? context.mediaType : null,
      localPlaybackUrl: isLive
        ? `/api/cameras/${encodeURIComponent(record.id)}/${context.mediaType === 'mp4' ? 'mp4' : 'playlist.m3u8'}`
        : null,
      isolatedContext: Boolean(context?.browserContext),
      lastHealthyAt: context?.lastHealthyAt || null,
      lastUpdatedAt: record.lastUpdatedAt,
      retryCount: context?.retryCount || 0,
      sanitizedError: record.sanitizedError || context?.sanitizedError || null,
      position: record.descriptor.position
    };
  }

  listCameras() {
    return [...this.cameras.values()].map((record) => this.publicCamera(record));
  }

  cpuPercent() {
    const cpus = os.cpus();
    const totals = cpus.map((cpu) => Object.values(cpu.times).reduce((sum, value) => sum + value, 0));
    const idle = cpus.map((cpu) => cpu.times.idle);
    if (!this.cpuSnapshot) {
      this.cpuSnapshot = { totals, idle };
      return null;
    }
    const totalDiff = totals.reduce((sum, value, index) => sum + value - this.cpuSnapshot.totals[index], 0);
    const idleDiff = idle.reduce((sum, value, index) => sum + value - this.cpuSnapshot.idle[index], 0);
    this.cpuSnapshot = { totals, idle };
    if (totalDiff <= 0) return null;
    return Math.max(0, Math.min(100, Math.round((1 - idleDiff / totalDiff) * 100)));
  }

  systemResources() {
    const cpuPercent = this.cpuPercent();
    const memoryBytes = this.memoryUsage().rss;
    return {
      active: this.contextCount(),
      queued: this.queueCount(),
      manualVerification: [...this.cameras.values()].filter((record) => record.status === 'waiting_for_user').length,
      maxActive: this.maxActiveCameras,
      maxCapacity: 6,
      memoryBytes,
      memoryMb: Math.round(memoryBytes / 1024 / 1024),
      cpuPercent,
      healthCheckIntervalMs: cpuPercent !== null && cpuPercent >= 85 ? 30000 : 10000,
      sourceStatus: this.sourceStatus
    };
  }

  increaseCapacity() {
    if (this.maxActiveCameras >= 6) throw new Error('Limite máximo local já atingido.');
    if (this.memoryUsage().rss >= this.maxRssBytes) {
      throw new Error('Memória do backend excede 1,5 GB; não é seguro aumentar o limite.');
    }
    this.maxActiveCameras += 1;
    this.pumpQueue();
    return this.systemResources();
  }

  startHealthMonitor() {
    if (this.healthTimer) return;
    const tick = async () => {
      for (const record of this.cameras.values()) {
        if (record.status !== 'live' || !record.cameraContext) continue;
        const status = await record.cameraContext.healthCheck();
        record.status = status;
        if (!ACTIVE_STATES.has(status)) record.slotReserved = false;
        record.sanitizedError = record.cameraContext.sanitizedError;
        record.lastUpdatedAt = new Date().toISOString();
        if (status === 'unavailable') await record.cameraContext.closePageContext();
      }
      this.pumpQueue();
      const interval = this.systemResources().healthCheckIntervalMs;
      this.healthTimer = setTimeout(tick, interval);
      this.healthTimer.unref?.();
    };
    this.healthTimer = setTimeout(tick, 10000);
    this.healthTimer.unref?.();
  }

  pumpQueue() {
    if (this.queuePumpPromise) return this.queuePumpPromise;
    this.queuePumpPromise = (async () => {
      for (const record of this.cameras.values()) {
        if (this.contextCount() >= this.maxActiveCameras || this.memoryUsage().rss >= this.maxRssBytes) break;
        if (record.status !== 'queued') continue;
        record.status = 'discovered';
        await this.connect(record.id);
      }
    })().finally(() => { this.queuePumpPromise = null; });
    return this.queuePumpPromise;
  }

  async close() {
    if (this.healthTimer) clearTimeout(this.healthTimer);
    this.healthTimer = null;
    const sessions = [...this.cameras.values()].map((record) => record.cameraContext?.disconnect());
    for (const record of this.cameras.values()) record.slotReserved = false;
    await Promise.allSettled(sessions);
    await this.assistedSession?.close();
    if (this.catalogSession && this.catalogSession !== this.assistedSession) await this.catalogSession.close();
    this.assistedSession = null;
    this.assistedCameraId = null;
    await this.browserPromise?.catch(() => {});
    const browser = this.browser;
    this.browser = null;
    this.browserPromise = null;
    await browser?.close();
  }
}

module.exports = { SessionManager };
