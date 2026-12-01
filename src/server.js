const express = require('express');
const path = require('node:path');
const config = require('./config');
const logger = require('./utils/logger');
const { sanitizeError } = require('./utils/sanitize');
const { DiscoveryService, DiscoveryBlockedError } = require('./services/discovery-service');
const { SessionManager } = require('./services/session-manager');
const { HlsProxy, isHlsPlaylist } = require('./services/hls-proxy');
const { isLoopbackAddress, isSameOriginRequest } = require('./utils/admin-security');

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '16kb' }));
app.use(express.static(path.join(__dirname, '..', 'public')));

const sessions = new SessionManager({
  targetUrl: config.targetUrl,
  headless: true,
  retryLimit: config.sessionRetryLimit,
  timeoutMs: config.requestTimeoutMs,
  discoveryDelayMs: config.discoveryDelayMs,
  maxActiveCameras: config.maxActiveCameras,
  sessionDirectory: config.sessionDirectory
});
const proxy = new HlsProxy({ timeoutMs: config.requestTimeoutMs });
let discoveryInProgress = false;
const writeWindows = new Map();
const WRITE_WINDOW_MS = 60 * 1000;
const WRITE_LIMIT = 30;

function requireLoopback(req, res, next) {
  if (!isLoopbackAddress(req.socket.remoteAddress)) {
    return res.status(403).json({ error: 'Endpoint administrativo disponível somente em localhost.' });
  }
  return next();
}

function requireLocalSameOrigin(req, res, next) {
  if (!isLoopbackAddress(req.socket.remoteAddress)) {
    return res.status(403).json({ error: 'Endpoint administrativo disponível somente em localhost.' });
  }
  if (!isSameOriginRequest({
    origin: req.get('origin'),
    protocol: req.protocol,
    host: req.get('host'),
    fetchSite: req.get('sec-fetch-site')
  })) {
    return res.status(403).json({ error: 'Origem da solicitação não autorizada.' });
  }

  const key = req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  const recent = (writeWindows.get(key) || []).filter((timestamp) => now - timestamp < WRITE_WINDOW_MS);
  if (recent.length >= WRITE_LIMIT) {
    writeWindows.set(key, recent);
    return res.status(429).json({ error: 'Muitas ações administrativas; aguarde antes de tentar novamente.' });
  }
  recent.push(now);
  writeWindows.set(key, recent);
  return next();
}

async function runDiscovery() {
  await sessions.initialize();
  const discovery = new DiscoveryService({
    targetUrl: config.targetUrl,
    headless: true,
    delayMs: config.discoveryDelayMs,
    timeoutMs: config.requestTimeoutMs,
    browser: sessions.browser,
    storageStatePath: sessions.catalogStatePath
  });
  try {
    const descriptors = await discovery.discover();
    const cameras = sessions.registerCameras(descriptors);
    return {
      cameras,
      active: sessions.systemResources().active,
      attempted: 0,
      maxActiveCameras: sessions.systemResources().maxActive,
      systemResources: sessions.systemResources()
    };
  } finally {
    await discovery.close();
  }
}

function cameraContextFor(req, res) {
  const camera = sessions.getRecord(req.params.id);
  const cameraContext = sessions.getCameraContext(req.params.id);
  if (!camera || !cameraContext) {
    res.status(404).send('Câmera não encontrada');
    return null;
  }
  if (camera.status !== 'live' || !cameraContext.streamUrl || !cameraContext.browserContext) {
    res.status(409).send('Câmera não está ao vivo');
    return null;
  }
  return { camera, cameraContext };
}

function proxyHeaders(req, cameraContext) {
  const headers = {
    Referer: config.targetUrl,
    'User-Agent': cameraContext.userAgent || 'Mozilla/5.0'
  };
  if (req.headers.range && /^bytes=\d*-\d*$/.test(req.headers.range)) {
    headers.Range = req.headers.range;
  }
  return headers;
}

app.get('/api/health', (_req, res) => {
  const resources = sessions.systemResources();
  res.json({ ok: true, cameras: sessions.cameras.size, ...resources });
});

app.get('/api/cameras', (_req, res) => {
  const systemResources = sessions.systemResources();
  res.json({
    cameras: sessions.listCameras(),
    maxActiveCameras: systemResources.maxActive,
    systemResources
  });
});

app.get('/api/system/resources', requireLoopback, (_req, res) => {
  res.json(sessions.systemResources());
});

app.post('/api/system/increase-limit', requireLocalSameOrigin, (_req, res) => {
  try {
    return res.json(sessions.increaseCapacity());
  } catch (error) {
    return res.status(409).json({ error: sanitizeError(error) });
  }
});

app.get('/api/cameras/:id/status', requireLoopback, (req, res) => {
  const record = sessions.getRecord(req.params.id);
  if (!record) return res.status(404).json({ error: 'Câmera não encontrada.' });
  return res.json(sessions.publicCamera(record));
});

app.get('/api/assisted-session/status', requireLoopback, async (_req, res) => {
  res.json(await sessions.assistedStatus());
});

app.post('/api/discover', requireLocalSameOrigin, async (_req, res) => {
  if (discoveryInProgress) return res.status(409).json({ error: 'Descoberta já está em andamento.' });
  discoveryInProgress = true;
  try {
    res.json(await runDiscovery());
  } catch (error) {
    const message = sanitizeError(error);
    logger.warn('discovery_failed', { message, blockedKind: error.kind || 'error' });
    if (error instanceof DiscoveryBlockedError) {
      sessions.sourceStatus = 'blocked';
      return res.status(409).json({
        error: 'A fonte está bloqueada ou não apresentou a interface esperada. Nenhuma tentativa automática será repetida.',
        blockedKind: error.kind
      });

      app.post('/api/assisted-session/open', requireLocalSameOrigin, async (_req, res) => {
        if (discoveryInProgress) return res.status(409).json({ error: 'Descoberta já está em andamento.' });
        const status = await sessions.openCatalogAssisted();
        return res.status(status.state === 'error' ? 409 : 200).json(status);
      });

      app.post('/api/assisted-session/continue', requireLocalSameOrigin, async (_req, res) => {
        if (discoveryInProgress) return res.status(409).json({ error: 'Descoberta já está em andamento.' });
        discoveryInProgress = true;
        try {
          const assistedSession = await sessions.completeCatalogAssisted();
          if (assistedSession.state !== 'ready') {
            return res.status(assistedSession.state === 'error' ? 503 : 409).json({ assistedSession });
          }
          try {
            return res.json({ assistedSession: await sessions.assistedStatus(), ...(await runDiscovery()) });
          } catch (error) {
            if (error instanceof DiscoveryBlockedError) {
              sessions.sourceStatus = 'blocked';
              const blocked = await sessions.catalogSession.markBlocked(error.message);
              return res.status(409).json({
                error: 'A fonte continua bloqueada; nenhuma solução automática será tentada.',
                assistedSession: { ...blocked, cameraId: 'catalog' }
              });
            }
            throw error;
          }
        } catch (error) {
          logger.error('assisted_catalog_discovery_failed', { message: sanitizeError(error) });
          return res.status(502).json({ error: 'Falha ao continuar a descoberta assistida.' });
        } finally {
          discoveryInProgress = false;
        }
      });

      app.post('/api/assisted-session/close', requireLocalSameOrigin, async (_req, res) => {
        if (discoveryInProgress) return res.status(409).json({ error: 'Descoberta já está em andamento.' });
        return res.json(await sessions.closeAssisted('catalog'));
      });

      app.post('/api/assisted-session/clear', requireLocalSameOrigin, async (_req, res) => {
        if (discoveryInProgress) return res.status(409).json({ error: 'Descoberta já está em andamento.' });
        try {
          return res.json(await sessions.clearCatalogSession());
        } catch (error) {
          return res.status(409).json({ error: sanitizeError(error) });
        }
      });
    }
    return res.status(502).json({ error: 'Falha ao descobrir o catálogo.', detail: message });
  } finally {
    discoveryInProgress = false;
  }
});

app.post('/api/cameras/:id/connect', requireLocalSameOrigin, async (req, res) => {
  const camera = await sessions.connect(req.params.id);
  if (!camera) return res.status(404).json({ error: 'Câmera não encontrada.' });
  const status = camera.status === 'queued' ? 202 : camera.status === 'unavailable' ? 503 : 200;
  return res.status(status).json(camera);
});

app.post('/api/cameras/:id/disconnect', requireLocalSameOrigin, async (req, res) => {
  const camera = await sessions.disconnect(req.params.id);
  if (!camera) return res.status(404).json({ error: 'Câmera não encontrada.' });
  return res.json(camera);
});

app.post('/api/cameras/:id/reconnect', requireLocalSameOrigin, async (req, res) => {
  const camera = await sessions.reconnect(req.params.id);
  if (!camera) return res.status(404).json({ error: 'Câmera não encontrada.' });
  const status = camera.status === 'queued' ? 202 : camera.status === 'unavailable' ? 503 : 200;
  return res.status(status).json(camera);
});

app.post('/api/cameras/:id/assisted/open', requireLocalSameOrigin, async (req, res) => {
  const status = await sessions.openAssisted(req.params.id);
  return res.status(status.state === 'error' ? 409 : 200).json(status);
});

app.post('/api/cameras/:id/assisted/complete', requireLocalSameOrigin, async (req, res) => {
  const result = await sessions.completeAssisted(req.params.id);
  const status = result.assistedSession?.state === 'error' ? 503
    : result.assistedSession?.state !== 'ready' ? 409
      : result.camera?.status === 'unavailable' ? 503 : 200;
  return res.status(status).json({
    assistedSession: result.assistedSession,
    camera: result.camera || null
  });
});

app.post('/api/cameras/:id/assisted/close', requireLocalSameOrigin, async (req, res) => {
  const status = await sessions.closeAssisted(req.params.id);
  return res.json(status);
});

app.delete('/api/cameras/:id/session', requireLocalSameOrigin, async (req, res) => {
  try {
    const camera = await sessions.clearSession(req.params.id);
    if (!camera) return res.status(404).json({ error: 'Câmera não encontrada.' });
    return res.json(camera);
  } catch (error) {
    logger.error('camera_session_clear_failed', { cameraId: req.params.id, message: sanitizeError(error) });
    return res.status(500).json({ error: 'Não foi possível limpar a sessão local.' });
  }
});

app.get('/api/cameras/:id/playlist.m3u8', async (req, res) => {
  const selected = cameraContextFor(req, res);
  if (!selected) return;
  const { cameraContext } = selected;
  if (cameraContext.mediaType !== 'hls') return res.status(415).send('Formato de mídia incompatível');
  try {
    const resourceId = proxy.register(req.params.id, cameraContext.streamUrl, cameraContext.allowedMediaHosts, cameraContext);
    const result = await proxy.fetchValidated(
      req.params.id,
      resourceId,
      cameraContext,
      proxyHeaders(req, cameraContext)
    );
    if (typeof result.body === 'string') return res.status(result.status).send(result.body);
    const text = result.body.toString('utf8');
    if (!isHlsPlaylist(text)) return res.status(502).send('Conteúdo upstream incompatível');
    const rewritten = proxy.registerPlaylistMappings(
      req.params.id,
      text,
      result.url,
      cameraContext.allowedMediaHosts,
      cameraContext
    );
    res.status(result.status);
    res.type('application/vnd.apple.mpegurl');
    res.set('Cache-Control', 'no-store');
    return res.send(rewritten);
  } catch (error) {
    logger.warn('playlist_proxy_failed', {
      cameraId: req.params.id,
      message: sanitizeError(error)
    });
    return res.status(502).send('Falha ao obter playlist');
  }
});

app.get('/api/cameras/:id/mp4', async (req, res) => {
  const selected = cameraContextFor(req, res);
  if (!selected) return;
  const { cameraContext } = selected;
  if (cameraContext.mediaType !== 'mp4') return res.status(415).send('Formato de mídia incompatível');
  try {
    const resourceId = proxy.register(req.params.id, cameraContext.streamUrl, cameraContext.allowedMediaHosts, cameraContext);
    const result = await proxy.fetchValidated(
      req.params.id,
      resourceId,
      cameraContext,
      proxyHeaders(req, cameraContext)
    );
    if (typeof result.body === 'string') return res.status(result.status).send(result.body);
    res.status(result.status);
    res.type(result.contentType);
    res.set('Cache-Control', 'no-store');
    if (result.contentRange) res.set('Content-Range', result.contentRange);
    if (result.acceptRanges) res.set('Accept-Ranges', result.acceptRanges);
    return res.send(result.body);
  } catch (error) {
    logger.warn('mp4_proxy_failed', { cameraId: req.params.id, message: sanitizeError(error) });
    return res.status(502).send('Falha ao obter mídia');
  }
});

app.get('/api/cameras/:id/resource/:resourceId', async (req, res) => {
  const camera = sessions.getRecord(req.params.id);
  const cameraContext = sessions.getCameraContext(req.params.id);
  if (!camera || !cameraContext || !cameraContext.browserContext) {
    return res.status(404).send('Câmera não encontrada');
  }
  try {
    const result = await proxy.fetchValidated(
      req.params.id,
      req.params.resourceId,
      cameraContext,
      proxyHeaders(req, cameraContext)
    );
    res.status(result.status);
    if (typeof result.body === 'string') return res.type('text/plain').send(result.body);
    res.type(result.contentType);
    res.set('Cache-Control', 'no-store');
    if (result.contentRange) res.set('Content-Range', result.contentRange);
    if (result.acceptRanges) res.set('Accept-Ranges', result.acceptRanges);
    return res.send(result.body);
  } catch (error) {
    logger.warn('resource_proxy_failed', { cameraId: req.params.id, message: sanitizeError(error) });
    return res.status(502).send('Falha ao obter recurso');
  }
});

sessions.startHealthMonitor();
const server = app.listen(config.port, '127.0.0.1', () => {
  logger.info('server_started', { port: config.port, bindAddress: '127.0.0.1' });
});

async function shutdown() {
  try {
    await sessions.close();
  } catch (error) {
    logger.error('session_manager_shutdown_failed', { message: sanitizeError(error) });
  }
  server.close(() => process.exit(0));
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

module.exports = app;
