const test = require('node:test');
const assert = require('node:assert/strict');
const { sanitizeText, sanitizeUrl } = require('../src/utils/sanitize');

test('remove query strings sensiveis', () => {
  const result = sanitizeUrl('https://video.example/live.m3u8?token=abc&quality=hd');
  assert.equal(result, 'https://video.example/live.m3u8?token=%5Bremovido%5D&quality=hd');
});

test('remove cookie e autorizacao de mensagens', () => {
  const result = sanitizeText('Cookie: a=1; Authorization: Bearer abc');
  assert.doesNotMatch(result, /Bearer|a=1/);
});

test('sanitiza URLs com session', () => {
  const result = sanitizeUrl('https://video.example/seg.m4s?session=secret&id=1');
  assert.doesNotMatch(result, /secret/);
});

test('remove key e auth das queries sensiveis', () => {
  const result = sanitizeUrl('https://video.example/live?key=private&auth=secret&view=1');
  assert.doesNotMatch(result, /private|secret/);
  assert.match(result, /view=1/);
});
