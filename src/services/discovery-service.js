const { chromium } = require('playwright');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const logger = require('../utils/logger');
const { assessPage, CAMERA_SELECTOR } = require('./page-assessment');
const { sanitizeText } = require('../utils/sanitize');

const CANDIDATE_SELECTOR = '[data-camera], [aria-label], [title], [role="button"], [class*="camera"]';
const SENSITIVE_IDENTIFIER = /(cookie|token|session|signature|sig|auth|key|secret|https?:\/\/)/i;
const CONTROL_NAME = /^(next|previous|próxim[oa]|anterior|seguinte|fechar|close|menu|buscar|search)$/i;

class DiscoveryBlockedError extends Error {
  constructor(kind, message, httpStatus = 0) {
    super(message);
    this.name = 'DiscoveryBlockedError';
    this.kind = kind;
    this.httpStatus = httpStatus;
  }
}

function safeDescriptorId(name, dataIdentifier) {
  return crypto.createHash('sha256')
    .update(`${name}|${dataIdentifier || ''}`)
    .digest('hex')
    .slice(0, 24);
}

function cssValue(value) {
  return `"${String(value).replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

function selectorFor(item) {
  if (item.dataAttribute && item.dataValue) return `[${item.dataAttribute}=${cssValue(item.dataValue)}]`;
  if (item.className) {
    const token = item.className.split(/\s+/).find((name) => /camera/i.test(name) && /^[A-Za-z_][\w-]*$/.test(name));
    if (token) return `.${token}`;
  }
  return '.camera';
}

class DiscoveryService {
  constructor({
    targetUrl,
    headless = true,
    delayMs = 1800,
    timeoutMs = 15000,
    browserLauncher = chromium,
    browser,
    storageStatePath
  }) {
    this.targetUrl = targetUrl;
    this.headless = headless;
    this.delayMs = Math.max(1500, delayMs);
    this.timeoutMs = timeoutMs;
    this.browserLauncher = browserLauncher;
    this.browser = browser || null;
    this.storageStatePath = storageStatePath;
    this.ownsBrowser = !browser;
    this.page = null;
    this.context = null;
    this.descriptors = new Map();
    this.observedHostnames = new Set([new URL(targetUrl).hostname]);
    this.mediaTypes = new Set();
    this.httpCategories = new Map();
  }

  async initialize() {
    this.browser ||= await this.browserLauncher.launch({ headless: this.headless });
    const contextOptions = {};
    if (this.storageStatePath) {
      try {
        await fs.access(this.storageStatePath);
        contextOptions.storageState = this.storageStatePath;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    this.context = await this.browser.newContext(contextOptions);
    this.page = await this.context.newPage();
    this.page.on('request', (request) => {
      try {
        const url = new URL(request.url());
        this.observedHostnames.add(url.hostname);
        const extension = url.pathname.match(/\.(m3u8|mp4|m4s|ts)$/i)?.[1]?.toLowerCase();
        if (extension) this.mediaTypes.add(extension);
      } catch {}
    });
    this.page.on('response', (response) => {
      const category = Math.floor(response.status() / 100) * 100;
      this.httpCategories.set(category, (this.httpCategories.get(category) || 0) + 1);
    });
  }

  async delay() {
    await new Promise((resolve) => setTimeout(resolve, this.delayMs));
  }

  async collectDescriptors() {
    const elements = await this.page.locator(CANDIDATE_SELECTOR).evaluateAll((nodes) => nodes
      .filter((element) => {
        const rect = element.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      })
      .map((element, index) => {
        const ariaLabel = element.getAttribute('aria-label')?.trim() || '';
        const title = element.getAttribute('title')?.trim() || '';
        const text = (element.innerText || element.textContent || '').trim().replace(/\s+/g, ' ');
        const dataAttribute = ['data-camera', 'data-camera-id', 'data-id', 'data-testid']
          .find((attribute) => element.hasAttribute(attribute));
        const dataValue = dataAttribute ? element.getAttribute(dataAttribute)?.trim() || '' : '';
        const className = typeof element.className === 'string' ? element.className : '';
        return { ariaLabel, title, text, dataAttribute, dataValue, className, position: index };
      }));

    const result = [];
    const seen = new Set();
    for (const element of elements) {
      const name = sanitizeText(element.ariaLabel || element.title || element.text).trim();
      const accessibleName = sanitizeText(element.ariaLabel || element.title || element.text).trim();
      if (!name || name.length > 100 || CONTROL_NAME.test(name) || SENSITIVE_IDENTIFIER.test(element.dataValue)) continue;
      const identity = `${name.toLowerCase()}|${element.dataValue}`;
      if (seen.has(identity)) continue;
      seen.add(identity);
      const dataIdentifier = element.dataValue && !SENSITIVE_IDENTIFIER.test(element.dataValue) ? element.dataValue : '';
      const id = safeDescriptorId(name, dataIdentifier);
      const selector = selectorFor(element);
      result.push({
        id,
        name,
        accessibleName,
        position: element.position,
        selector,
        attribute: element.dataAttribute && dataIdentifier ? element.dataAttribute : null,
        attributeValue: dataIdentifier || null,
        thumbnailUrl: null
      });
    }
    return result;
  }

  async discover() {
    if (!this.page) await this.initialize();
    const response = await this.page.goto(this.targetUrl, {
      waitUntil: 'domcontentloaded',
      timeout: this.timeoutMs
    });
    await this.page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});

    const title = sanitizeText(await this.page.title());
    const candidates = await this.page.locator(CANDIDATE_SELECTOR).count();
    const body = await this.page.locator('body').innerText().catch(() => '');
    const cameraElements = await this.page.locator(CAMERA_SELECTOR).count().catch(() => 0);
    const assessment = assessPage({
      url: this.page.url(),
      targetUrl: this.targetUrl,
      title,
      body,
      httpStatus: response?.status() || 0,
      cameraElements
    });

    if (assessment.kind !== 'normal') {
      this.printDiagnostic(title, candidates, [], response?.status() || 0);
      throw new DiscoveryBlockedError(assessment.kind, assessment.message, response?.status() || 0);
    }

    const initial = await this.collectDescriptors();
    initial.forEach((descriptor) => this.descriptors.set(descriptor.id, descriptor));
    const initialNames = initial.map((item) => item.name).sort().join('|');
    let previousNames = initialNames;
    let wrapped = false;

    for (let advance = 0; advance < 50; advance++) {
      const next = this.page.getByRole('button', { name: /próxim[oa]|proxim[oa]|next|seguinte/i }).first();
      if (!await next.count().catch(() => 0) || !await next.isEnabled().catch(() => false)) break;
      await next.click({ timeout: 5000 });
      await this.delay();
      const descriptors = await this.collectDescriptors();
      descriptors.forEach((descriptor) => this.descriptors.set(descriptor.id, descriptor));
      const currentNames = descriptors.map((item) => item.name).sort().join('|');
      if (currentNames === initialNames || currentNames === previousNames) {
        wrapped = currentNames === initialNames;
        if (wrapped || currentNames === previousNames) break;
      }
      previousNames = currentNames;
    }

    const safeDescriptors = [...this.descriptors.values()];
    this.printDiagnostic(title, candidates, safeDescriptors.map((item) => item.name), response?.status() || 0);
    logger.info('camera_catalog_discovered', {
      cameraCount: safeDescriptors.length,
      streamUrlsStored: false,
      mediaTypesObserved: [...this.mediaTypes],
      carouselWrapped: wrapped
    });
    return safeDescriptors;
  }

  printDiagnostic(title, candidates, names, topStatus) {
    console.log(JSON.stringify({
      event: 'discovery_diagnostic',
      title,
      candidates,
      visibleCandidateTexts: names.slice(0, 80).map(sanitizeText),
      nonSensitiveAttributes: ['aria-label', 'title', 'data-camera', 'data-camera-id', 'data-id', 'data-testid', 'class'],
      mediaTypes: [...this.mediaTypes],
      httpStatusCategories: Object.fromEntries(this.httpCategories),
      hostnames: [...this.observedHostnames].sort(),
      topStatus
    }));
  }

  async close() {
    await this.context?.close().catch(() => {});
    this.context = null;
    this.page = null;
    if (this.ownsBrowser) await this.browser?.close().catch(() => {});
    if (this.ownsBrowser) this.browser = null;
  }
}

module.exports = { DiscoveryService, DiscoveryBlockedError };
