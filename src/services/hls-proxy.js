const crypto = require('node:crypto');
const dns = require('node:dns/promises');
const net = require('node:net');
const http = require('node:http');
const https = require('node:https');
const ipaddr = require('ipaddr.js');
const logger = require('../utils/logger');

function isPrivateAddress(address) {
  if (!address || net.isIP(address) === 0) return true;
  try {
    return ipaddr.parse(address).range() !== 'unicast';
  } catch {
    return true;
  }
}

function resolveUri(baseUrl, uri) {
  return new URL(uri, baseUrl).toString();
}

function isHlsPlaylist(text) {
  return typeof text === 'string' && text.includes('#EXTM3U');
}

function rewritePlaylist(text, baseUrl, rewriter) {
  if (!isHlsPlaylist(text)) throw new Error('Conteúdo não é uma playlist HLS');
  const rewriteUri = (uri) => {
    if (/^\/api\/cameras\/[^/]+\/resource\/[a-zA-Z0-9_-]+$/.test(uri)) return uri;
    return rewriter(resolveUri(baseUrl, uri));
  };
  return text.split(/\r?\n/).map((line) => {
    if (!line || line.startsWith('#')) {
      if (/#(EXT-X-KEY|EXT-X-MAP):.*URI="([^"]+)"/.test(line) ||
          /^#EXT-X-(MEDIA|I-FRAME-STREAM-INF):.*URI="([^"]+)"/.test(line)) {
        return line.replace(/URI="([^"]+)"/, (_match, uri) => `URI="${rewriteUri(uri)}"`);
      }
      return line;
    }
    return rewriteUri(line);
  }).join('\n');
}

class HlsProxy {
  constructor({
    timeoutMs = 15000,
    maxBytes = 32 * 1024 * 1024,
    resourceTtlMs = 5 * 60 * 1000,
    fetchUpstream
  } = {}) {
    this.timeoutMs = timeoutMs;
    this.maxBytes = maxBytes;
    this.resourceTtlMs = resourceTtlMs;
    this.mappings = new Map();
    this.fetchUpstream = fetchUpstream || ((url, context, headers) =>
      this.requestWithPinnedDns(url, context, headers));
  }

  validateUrl(value, allowedHosts) {
    let url;
    try { url = new URL(value); } catch { throw new Error('URL upstream inválida'); }
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Protocolo upstream não permitido');
    if (net.isIP(url.hostname) && isPrivateAddress(url.hostname)) throw new Error('Endereço upstream privado bloqueado');
    if (!allowedHosts?.has(url.hostname)) throw new Error('Host upstream não aprovado para esta câmera');
    return url;
  }

  async resolvePublicAddress(hostname) {
    const addresses = net.isIP(hostname)
      ? [{ address: hostname }]
      : await dns.lookup(hostname, { all: true, verbatim: true });
    if (!addresses.length || addresses.some(({ address }) => isPrivateAddress(address))) {
      throw new Error('Host upstream resolve para endereço privado');
    }
    return addresses[0];
  }

  async requestWithPinnedDns(url, context, headers) {
    const address = await this.resolvePublicAddress(url.hostname);
    const cookies = typeof context?.cookies === 'function' ? await context.cookies(url.toString()) : [];
    const requestHeaders = { ...headers };
    if (cookies.length) requestHeaders.Cookie = cookies.map(({ name, value }) => `${name}=${value}`).join('; ');
    const transport = url.protocol === 'https:' ? https : http;

    return new Promise((resolve, reject) => {
      let settled = false;
      const request = transport.request(url, {
        method: 'GET',
        headers: requestHeaders,
        timeout: this.timeoutMs,
        lookup: (_hostname, options, callback) => {
          if (options?.all) callback(null, [{ address: address.address, family: net.isIP(address.address) }]);
          else callback(null, address.address, net.isIP(address.address));
        }
      }, (response) => {
        const chunks = [];
        let size = 0;
        const contentLength = Number(response.headers['content-length']);
        if (Number.isFinite(contentLength) && contentLength > this.maxBytes) {
          settled = true;
          response.destroy();
          resolve({ status: 413, body: Buffer.alloc(0), headers: response.headers, url: url.toString() });
          return;
        }
        response.on('data', (chunk) => {
          size += chunk.length;
          if (size > this.maxBytes && !settled) {
            settled = true;
            response.destroy();
            resolve({ status: 413, body: Buffer.alloc(0), headers: response.headers, url: url.toString() });
            return;
          }
          if (!settled) chunks.push(chunk);
        });
        response.on('end', () => {
          if (settled) return;
          settled = true;
          resolve({
            status: response.statusCode || 502,
            body: Buffer.concat(chunks),
            headers: response.headers,
            url: url.toString()
          });
        });
        response.on('error', (error) => {
          if (settled) return;
          settled = true;
          reject(error);
        });
      });
      request.on('timeout', () => request.destroy(new Error('Timeout ao buscar recurso upstream')));
      request.on('error', (error) => {
        if (settled) return;
        settled = true;
        reject(error);
      });
      request.end();
    });
  }

  purgeExpired() {
    const now = Date.now();
    for (const [id, item] of this.mappings) {
      if (item.expiresAt <= now) this.mappings.delete(id);
    }
  }

  register(cameraId, upstreamUrl, allowedHosts, owner) {
    if (!cameraId || typeof cameraId !== 'string' || !owner) throw new Error('Câmera ou contexto inválido para recurso proxy');
    this.validateUrl(upstreamUrl, allowedHosts);
    this.purgeExpired();
    if (this.mappings.size >= 10000) throw new Error('Limite de recursos proxy atingido');
    const resourceId = crypto.randomBytes(18).toString('base64url');
    this.mappings.set(resourceId, {
      cameraId,
      owner,
      url: upstreamUrl,
      allowedHosts: new Set(allowedHosts),
      expiresAt: Date.now() + this.resourceTtlMs
    });
    return resourceId;
  }

  registerBlocked(cameraId, owner) {
    if (!cameraId || !owner) throw new Error('Câmera ou contexto inválido para recurso proxy');
    this.purgeExpired();
    if (this.mappings.size >= 10000) throw new Error('Limite de recursos proxy atingido');
    const resourceId = crypto.randomBytes(18).toString('base64url');
    this.mappings.set(resourceId, {
      cameraId,
      owner,
      url: null,
      allowedHosts: new Set(),
      expiresAt: Date.now() + this.resourceTtlMs
    });
    return resourceId;
  }

  resolve(cameraId, resourceId, owner) {
    const item = this.mappings.get(resourceId);
    if (!item || item.expiresAt <= Date.now()) {
      this.mappings.delete(resourceId);
      return null;
    }
    if (item.cameraId !== cameraId || item.owner !== owner || !item.url) return null;
    return item.url;
  }

  async fetchValidated(cameraId, resourceId, owner, headers = {}) {
    const item = this.mappings.get(resourceId);
    if (!item || item.expiresAt <= Date.now()) {
      this.mappings.delete(resourceId);
      return { status: 404, body: 'Recurso expirado' };
    }
    if (item.cameraId !== cameraId || item.owner !== owner) return { status: 404, body: 'Recurso não encontrado' };
    if (!item.url || !owner) return { status: 403, body: 'Recurso não autorizado' };
    let currentUrl = this.validateUrl(item.url, item.allowedHosts);
    let response;
    for (let redirects = 0; redirects <= 3; redirects++) {
      response = await this.fetchUpstream(currentUrl, owner.browserContext || owner, headers);
      if (response.status < 300 || response.status >= 400) break;
      const location = response.headers.location;
      if (!location || redirects === 3) throw new Error('Redirecionamento upstream inválido');
      currentUrl = this.validateUrl(new URL(location, currentUrl).toString(), item.allowedHosts);
    }
    const status = response.status;
    if (status === 413) return { status: 413, body: 'Resposta excede o limite' };
    if (status >= 400) {
      logger.warn('proxy_upstream_error', { cameraId, status });
      return { status, body: 'Erro ao obter recurso upstream' };
    }
    const result = {
      status,
      body: response.body,
      contentType: response.headers['content-type'] || 'application/octet-stream',
      contentRange: response.headers['content-range'],
      acceptRanges: response.headers['accept-ranges'],
      url: response.url
    };
    return result;
  }

  registerPlaylistMappings(cameraId, playlistText, baseUrl, allowedHosts, owner) {
    return rewritePlaylist(playlistText, baseUrl, (upstreamUrl) => {
      try {
        const resourceId = this.register(cameraId, upstreamUrl, allowedHosts, owner);
        return `/api/cameras/${encodeURIComponent(cameraId)}/resource/${resourceId}`;
      } catch {
        const resourceId = this.registerBlocked(cameraId, owner);
        return `/api/cameras/${encodeURIComponent(cameraId)}/resource/${resourceId}`;
      }
    });
  }
}

module.exports = {
  HlsProxy,
  isHlsPlaylist,
  resolveUri,
  rewritePlaylist,
  isPrivateAddress
};
