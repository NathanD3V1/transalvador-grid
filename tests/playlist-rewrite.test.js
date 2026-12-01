const test = require('node:test');
const assert = require('node:assert/strict');
const { HlsProxy, isHlsPlaylist, resolveUri, rewritePlaylist } = require('../src/services/hls-proxy');

test('reconhece playlist ficticia', () => {
  assert.equal(isHlsPlaylist('#EXTM3U\n#EXT-X-ENDLIST'), true);
  assert.equal(isHlsPlaylist('conteudo comum'), false);
});

test('resolve URI relativa', () => {
  assert.equal(resolveUri('https://video.example/live/index.m3u8', 'segment.ts'), 'https://video.example/live/segment.ts');
});

test('reescreve segmentos, chave e mapa', () => {
  const playlist = [
    '#EXTM3U',
    '#EXT-X-KEY:METHOD=AES-128,URI="key.key"',
    '#EXT-X-MAP:URI="init.mp4"',
    'segment.ts',
    'nested/segment.m4s'
  ].join('\n');
  const rewritten = rewritePlaylist(playlist, 'https://video.example/live/index.m3u8', (uri) => `/proxy/${encodeURIComponent(uri)}`);
  assert.match(rewritten, /URI="\/proxy\/https%3A%2F%2Fvideo\.example%2Flive%2Fkey\.key"/);
  assert.match(rewritten, /\/proxy\/https%3A%2F%2Fvideo\.example%2Flive%2Finit\.mp4/);
  assert.match(rewritten, /\/proxy\/https%3A%2F%2Fvideo\.example%2Flive%2Fsegment\.ts/);
  assert.match(rewritten, /\/proxy\/https%3A%2F%2Fvideo\.example%2Flive%2Fnested%2Fsegment\.m4s/);
});

test('preserva recursos que ja estao roteados localmente', () => {
  const playlist = '#EXTM3U\n/api/cameras/camera-a/resource/opaque-id';
  const rewritten = rewritePlaylist(playlist, 'https://video.example/live/index.m3u8', () => {
    assert.fail('não deve reescrever uma rota local existente');
  });
  assert.equal(rewritten, playlist);
});

test('reescreve playlists para a rota local da câmera correta', () => {
  const proxy = new HlsProxy();
  const allowedHosts = new Set(['video.example']);
  const owner = {};
  const playlist = '#EXTM3U\nsegment.ts';
  const rewritten = proxy.registerPlaylistMappings(
    'camera-a',
    playlist,
    'https://video.example/live/index.m3u8',
    allowedHosts,
    owner
  );
  const resourceId = rewritten.match(/\/api\/cameras\/camera-a\/resource\/([a-zA-Z0-9_-]+)/)?.[1];
  assert.ok(resourceId);
  assert.equal(proxy.resolve('camera-a', resourceId, owner), 'https://video.example/live/segment.ts');
  assert.equal(proxy.resolve('camera-b', resourceId, owner), null);
});
