const fs = require('node:fs/promises');
const dns = require('node:dns/promises');
const net = require('node:net');
const { assessPage, CAMERA_SELECTOR } = require('./page-assessment');
const { isPrivateAddress } = require('./hls-proxy');
const { sanitizeError, sanitizeText } = require('../utils/sanitize');

const MEDIA_EXTENSIONS = new Set(['m3u8', 'mp4', 'm4s', 'ts']);
const BLOCKING_STATUSES = new Set([401, 403, 429]);

function mediaExtension(value) {
  try {
    const extension = new URL(value).pathname.split('.').pop().toLowerCase();
    return MEDIA_EXTENSIONS.has(extension) ? extension : '';
  } catch {
    return '';
  }
}

function normalizeText(value) {
  return String(value || '').normalize('NFD').replace(/\p{Diacritic}/gu, '').trim().toLowerCase();
}

function cssString(value) {
  return `"${String(value).replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

class CameraContext {
  constructor({
    cameraId,
    cameraName,
    descriptor,
    browser,
    targetUrl,
    storageStatePath,
    timeoutMs = 15000,
    discoveryDelayMs = 1800,
    mediaWaitMs = 12000,
    retryLimit = 3,
    onWaitingForUser = () => {}
  }) {
    this.cameraId = cameraId;
    this.cameraName = cameraName;
    this.descriptor = descriptor;
    this.browser = browser;
    this.targetUrl = targetUrl;
    this.storageStatePath = storageStatePath;
    this.timeoutMs = timeoutMs;
    this.discoveryDelayMs = Math.max(1500, discoveryDelayMs);
    this.mediaWaitMs = mediaWaitMs;
    this.retryLimit = Math.min(retryLimit, 3);
    this.onWaitingForUser = onWaitingForUser;
    this.browserContext = null;
    this.page = null;
    this.status = 'discovered';
    this.mediaType = null;
    this.allowedMediaHosts = new Set([new URL(targetUrl).hostname]);
    this.lastHealthyAt = null;
    this.retryCount = 0;
    this.sanitizedError = null;
    this.streamUrl = null;
    this.selectionStartedAt = 0;
    this.mediaCandidates = new Map();
    this.playlistResponseCount = 0;
    this.segmentResponseCount = 0;
    this.blockingStatus = 0;
    this.userAgent = 'Mozilla/5.0';
    this.lastMainDocumentStatus = 0;
  }

  async connect() {
    if (this.status === 'live') return this.status;
    if (this.retryCount >= this.retryLimit) {
      this.status = 'unavailable';
      this.sanitizedError = 'Limite de tentativas atingido; use Reconectar manualmente.';
      return this.status;
    }

    this.status = 'connecting';
    this.sanitizedError = null;
    this.retryCount++;
    try {
      await this.createPageContext();
      const response = await this.page.goto(this.targetUrl, {
        waitUntil: 'domcontentloaded',
        timeout: this.timeoutMs
      });
      this.lastMainDocumentStatus = response?.status() || 0;
      this.userAgent = await this.page.evaluate(() => navigator.userAgent).catch(() => this.userAgent);

      const initialPage = await this.assessCurrentPage();
      if (initialPage.kind !== 'normal') return this.handlePageAssessment(initialPage);

      const selected = await this.findCameraByInterface();
      if (!selected) {
        this.status = 'unavailable';
        this.sanitizedError = 'Não foi possível localizar a câmera pela interface pública.';
        await this.closePageContext();
        return this.status;
      }

      this.mediaCandidates.clear();
      this.playlistResponseCount = 0;
      this.segmentResponseCount = 0;
      this.blockingStatus = 0;
      this.selectionStartedAt = Date.now();
      await selected.click({ timeout: this.timeoutMs });

      if (!await this.confirmSelection(selected)) {
        this.status = 'unavailable';
        this.sanitizedError = 'Não foi possível confirmar a câmera selecionada.';
        await this.closePageContext();
        return this.status;
      }

      const stream = await this.waitForStream();
      if (!stream) {
        if (BLOCKING_STATUSES.has(this.blockingStatus)) {
          this.status = 'waiting_for_user';
          this.sanitizedError = `HTTP ${this.blockingStatus}; verificação manual necessária.`;
          await this.onWaitingForUser(this.cameraId);
          return this.status;
        }
        this.status = 'unavailable';
        this.sanitizedError = 'Nenhum stream de mídia válido foi observado após selecionar a câmera.';
        await this.closePageContext();
        return this.status;
      }

      this.streamUrl = stream.url;
      this.mediaType = stream.type;
      this.status = 'live';
      this.lastHealthyAt = new Date().toISOString();
      this.sanitizedError = null;
      return this.status;
    } catch (error) {
      if (BLOCKING_STATUSES.has(error.status)) {
        this.blockingStatus = error.status;
        this.status = 'waiting_for_user';
        this.sanitizedError = `HTTP ${error.status}; verificação manual necessária.`;
        await this.onWaitingForUser(this.cameraId);
      } else {
        this.status = 'unavailable';
        this.sanitizedError = sanitizeError(error);
        await this.closePageContext();
      }
      return this.status;
    }
  }

  async createPageContext() {
    const options = {};
    try {
      await fs.access(this.storageStatePath);
      options.storageState = this.storageStatePath;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    this.browserContext = await this.browser.newContext(options);
    this.page = await this.browserContext.newPage();
    this.page.on('request', (request) => this.recordRequest(request));
    this.page.on('response', (response) => this.recordResponse(response));
  }

  recordRequest(request) {
    if (!this.selectionStartedAt || Date.now() < this.selectionStartedAt) return;
    const url = request.url();
    const extension = mediaExtension(url);
    if (!extension) return;
    try {
      const host = new URL(url).hostname;
      this.allowedMediaHosts.add(host);
      const existing = this.mediaCandidates.get(url);
      this.mediaCandidates.set(url, {
        url,
        host,
        extension,
        requestAt: existing?.requestAt || Date.now(),
        status: existing?.status || 0,
        contentType: existing?.contentType || ''
      });
    } catch {}
  }

  recordResponse(response) {
    const request = response.request();
    const url = request.url();
    if (!this.mediaCandidates.has(url)) return;
    const candidate = this.mediaCandidates.get(url);
    candidate.status = response.status();
    candidate.contentType = response.headers()['content-type'] || '';
    candidate.responseAt = Date.now();
    if (candidate.status >= 200 && candidate.status < 300) {
      if (candidate.extension === 'm3u8') this.playlistResponseCount++;
      if (candidate.extension === 'ts' || candidate.extension === 'm4s') this.segmentResponseCount++;
    }
    if (BLOCKING_STATUSES.has(candidate.status)) this.blockingStatus = candidate.status;
  }

  async assessCurrentPage() {
    const title = await this.page.title();
    const body = await this.page.locator('body').innerText({ timeout: 5000 }).catch(() => '');
    const cameraElements = await this.page.locator(CAMERA_SELECTOR).count().catch(() => 0);
    return assessPage({
      url: this.page.url(),
      targetUrl: this.targetUrl,
      title,
      body,
      httpStatus: this.lastMainDocumentStatus,
      cameraElements
    });
  }

  async handlePageAssessment(assessment) {
    if (assessment.kind !== 'normal') {
      this.status = 'waiting_for_user';
      this.sanitizedError = sanitizeText(assessment.message);
      await this.onWaitingForUser(this.cameraId);
    }
    return this.status;
  }

  async findCameraByInterface() {
    const descriptor = this.descriptor;
    const initialNames = await this.visibleCameraNames();
    const initialSignature = initialNames.map(normalizeText).sort().join('|');

    for (let advance = 0; advance <= 50; advance++) {
      const selected = await this.findCameraLocator();
      if (selected) return selected;
      if (advance === 50) break;
      const next = this.page.getByRole('button', { name: /próxim|proxim|next|seguinte/i }).first();
      if (!await next.count().catch(() => 0) || !await next.isEnabled().catch(() => false)) break;
      await next.click({ timeout: 5000 });
      await this.page.waitForTimeout(this.discoveryDelayMs);
      const currentSignature = (await this.visibleCameraNames()).map(normalizeText).sort().join('|');
      if (currentSignature === initialSignature) break;
    }
    return null;
  }

  async findCameraLocator() {
    const name = this.descriptor.accessibleName || this.cameraName;
    const attempts = [
      () => this.page.getByRole('button', { name, exact: true }),
      () => this.page.getByRole('link', { name, exact: true }),
      () => this.page.getByText(this.cameraName, { exact: true }),
      () => this.descriptor.attribute && this.descriptor.attributeValue
        ? this.page.locator(`[${this.descriptor.attribute}=${cssString(this.descriptor.attributeValue)}]`)
        : null,
      () => this.descriptor.selector && this.isSafeSelector(this.descriptor.selector)
        ? this.page.locator(this.descriptor.selector)
        : null
    ];

    for (const createLocator of attempts) {
      let locator;
      try {
        locator = createLocator();
        if (!locator || !await locator.count()) continue;
        locator = locator.first();
        if (await locator.isVisible()) return locator;
      } catch {}
    }
    return null;
  }

  isSafeSelector(selector) {
    return /^\[data-(?:camera|camera-id|id|testid)="[^"]+"\]$/.test(selector) || /^\.[A-Za-z0-9_-]+$/.test(selector);
  }

  async visibleCameraNames() {
    return this.page.locator('[aria-label], [title], [data-camera], [class*="camera"]')
      .evaluateAll((elements) => elements
        .filter((element) => {
          const rect = element.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        })
        .map((element) => (element.getAttribute('aria-label') || element.getAttribute('title') || element.textContent || '').trim())
        .filter((name) => name && name.length < 120));
  }

  async confirmSelection(selected) {
    const expected = normalizeText(this.cameraName);
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const activeLabels = await this.page.locator(
        '[aria-pressed="true"], [aria-selected="true"], [aria-current="true"], [data-active="true"], [class*="active"], [class*="selected"]'
      ).allInnerTexts().catch(() => []);
      if (activeLabels.some((label) => normalizeText(label).includes(expected))) return true;

      const selectedState = await selected.evaluate((element) => ({
        name: element.getAttribute('aria-label') || element.getAttribute('title') || element.textContent || '',
        attributes: `${element.getAttribute('aria-pressed')} ${element.getAttribute('aria-selected')} ${element.getAttribute('aria-current')} ${element.getAttribute('data-active')}`,
        className: typeof element.className === 'string' ? element.className : ''
      })).catch(() => null);
      if (selectedState && normalizeText(selectedState.name).includes(expected) &&
          (/true/i.test(selectedState.attributes) || /active|selected/i.test(selectedState.className))) {
        return true;
      }
      await this.page.waitForTimeout(100);
    }
    return false;
  }

  async waitForStream() {
    const deadline = Date.now() + this.mediaWaitMs;
    while (Date.now() < deadline) {
      const valid = [...this.mediaCandidates.values()].filter((item) =>
        item.status >= 200 && item.status < 300 && this.allowedMediaHosts.has(item.host));
      const hls = valid.filter((item) =>
        item.extension === 'm3u8' && /mpegurl|m3u8/i.test(item.contentType || item.extension))
        .sort((left, right) =>
          Number(right.status === 200) - Number(left.status === 200) +
          Number(/mpegurl/i.test(right.contentType)) - Number(/mpegurl/i.test(left.contentType)))[0];
      if (hls && this.playlistResponseCount + this.segmentResponseCount >= 2) {
        return { url: hls.url, type: 'hls' };
      }
      const mp4 = valid.filter((item) =>
        item.extension === 'mp4' && /video\/mp4|mp4/i.test(item.contentType))
        .sort((left, right) => Number(right.status === 200) - Number(left.status === 200))[0];
      if (mp4) return { url: mp4.url, type: 'mp4' };
      await this.page.waitForTimeout(250);
    }
    return null;
  }

  async healthCheck() {
    if (this.status !== 'live' || !this.streamUrl || !this.browserContext) return this.status;
    try {
      const url = new URL(this.streamUrl);
      if (!this.allowedMediaHosts.has(url.hostname)) throw new Error('Host de mídia não autorizado.');
      const addresses = net.isIP(url.hostname)
        ? [{ address: url.hostname }]
        : await dns.lookup(url.hostname, { all: true, verbatim: true });
      if (!addresses.length || addresses.some(({ address }) => isPrivateAddress(address))) {
        throw new Error('Host de mídia resolve para endereço privado.');
      }
      const response = await this.browserContext.request.get(this.streamUrl, {
        timeout: this.timeoutMs,
        maxRedirects: 0,
        headers: { Referer: this.targetUrl, 'User-Agent': this.userAgent }
      });
      const status = response.status();
      if (status >= 200 && status < 300) {
        this.lastHealthyAt = new Date().toISOString();
        this.retryCount = 0;
        return this.status;
      }
      if (BLOCKING_STATUSES.has(status)) {
        this.status = 'waiting_for_user';
        this.sanitizedError = `HTTP ${status}; verificação manual necessária.`;
        await this.onWaitingForUser(this.cameraId);
      } else {
        this.retryCount++;
        this.status = this.retryCount >= this.retryLimit ? 'unavailable' : 'reconnecting';
        this.sanitizedError = `HTTP ${status} no health check.`;
      }
    } catch (error) {
      this.retryCount++;
      this.status = this.retryCount >= this.retryLimit ? 'unavailable' : 'reconnecting';
      this.sanitizedError = sanitizeError(error);
    }
    return this.status;
  }

  async refreshSession() {
    this.retryCount = 0;
    this.status = 'reconnecting';
    this.streamUrl = null;
    this.mediaType = null;
    await this.closePageContext();
    return this.connect();
  }

  async disconnect() {
    await this.closePageContext();
    this.streamUrl = null;
    this.mediaType = null;
    this.status = 'disconnected';
    this.lastHealthyAt = null;
    return this.status;
  }

  async closePageContext() {
    const page = this.page;
    const context = this.browserContext;
    this.page = null;
    this.browserContext = null;
    try {
      await page?.close();
    } finally {
      await context?.close();
    }
  }
}

module.exports = { CameraContext, mediaExtension, normalizeText };
