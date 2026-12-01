const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { HlsProxy, isPrivateAddress } = require('../src/services/hls-proxy');

test('bloqueia IPs privados e locais', () => {
  for (const address of ['127.0.0.1', '10.0.0.1', '172.20.1.1', '192.168.1.1', '::1', 'fe80::1']) {
    assert.equal(isPrivateAddress(address), true, `${address} deve ser bloqueado`);
  }
});

test('so aceita hosts HTTP(S) observados e aprovados para a câmera', () => {
  const proxy = new HlsProxy();
  const allowedHosts = new Set(['video.example']);
  const owner = {};
  assert.equal(proxy.register('camera-a', 'https://video.example/live.m3u8', allowedHosts, owner).length > 0, true);
  assert.throws(() => proxy.register('camera-a', 'https://other.example/live.m3u8', allowedHosts, owner), /não aprovado/);
  assert.throws(() => proxy.register('camera-a', 'file:///etc/passwd', allowedHosts, owner), /inválida|Protocolo/);
  assert.throws(() => proxy.register('camera-a', 'http://127.0.0.1/', allowedHosts, owner), /privado/);
});

test('resourceId da câmera A não pode ser usado por outra câmera ou contexto', async () => {
  const proxy = new HlsProxy();
  const ownerA = {};
  const id = proxy.register('camera-a', 'https://video.example/live.m3u8', new Set(['video.example']), ownerA);
  const result = await proxy.fetchValidated('camera-b', id, ownerA);

  assert.equal(result.status, 404);
  assert.equal(proxy.resolve('camera-b', id, ownerA), null);
  assert.equal(proxy.resolve('camera-a', id, {}), null);
});

test('usa somente os cookies do BrowserContext proprietário do recurso', async (t) => {
  const cookiesSeen = [];
  const server = http.createServer((request, response) => {
    cookiesSeen.push(request.headers.cookie || '');
    response.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
    response.end('#EXTM3U');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const host = `video.example.test:${server.address().port}`;
  const proxy = new HlsProxy();
  proxy.resolvePublicAddress = async () => ({ address: '127.0.0.1' });
  const contextA = { cookies: async () => [{ name: 'session', value: 'camera-a-only' }] };
  const contextB = { cookies: async () => [{ name: 'session', value: 'camera-b-only' }] };
  const idA = proxy.register('camera-a', `http://${host}/a.m3u8`, new Set(['video.example.test']), contextA);
  const idB = proxy.register('camera-b', `http://${host}/b.m3u8`, new Set(['video.example.test']), contextB);

  await proxy.fetchValidated('camera-a', idA, contextA);
  await proxy.fetchValidated('camera-b', idB, contextB);

  assert.deepEqual(cookiesSeen, ['session=camera-a-only', 'session=camera-b-only']);
});

test('expira mapeamentos opacos', async () => {
  const proxy = new HlsProxy({ resourceTtlMs: 1 });
  const owner = {};
  const id = proxy.register('camera-a', 'https://video.example/live.m3u8', new Set(['video.example']), owner);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(proxy.resolve('camera-a', id, owner), null);
});

test('bloqueia redirecionamento não aprovado e encaminha Range MP4', async () => {
  let forwardedHeaders;
  const owner = {};
  const proxy = new HlsProxy({
    fetchUpstream: async (_url, _context, headers) => {
      forwardedHeaders = headers;
      return {
        status: 206,
        headers: {
          'content-type': 'video/mp4',
          'content-range': 'bytes 0-3/4',
          'accept-ranges': 'bytes',
          'content-length': '4'
        },
        body: Buffer.from('data'),
        url: 'https://8.8.8.8/live.mp4'
      };
    }
  });
  const resourceId = proxy.register('camera-a', 'https://8.8.8.8/live.mp4', new Set(['8.8.8.8']), owner);
  const result = await proxy.fetchValidated('camera-a', resourceId, owner, { Range: 'bytes=0-3' });

  assert.equal(forwardedHeaders.Range, 'bytes=0-3');
  assert.equal(result.status, 206);
  assert.equal(result.contentRange, 'bytes 0-3/4');
  assert.throws(() => proxy.validateUrl('https://other.example/resource', new Set(['8.8.8.8'])), /não aprovado/);

  const redirectOwner = {};
  const redirectProxy = new HlsProxy({
    fetchUpstream: async () => ({ status: 302, headers: { location: 'https://other.example/redirect' } })
  });
  const redirectId = redirectProxy.register('camera-a', 'https://8.8.8.8/live.m3u8', new Set(['8.8.8.8']), redirectOwner);
  await assert.rejects(redirectProxy.fetchValidated('camera-a', redirectId, redirectOwner), /não aprovado/);
});
