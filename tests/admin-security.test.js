const test = require('node:test');
const assert = require('node:assert/strict');
const { isLoopbackAddress, isSameOriginRequest } = require('../src/utils/admin-security');

test('restringe endpoints administrativos a loopback', () => {
  assert.equal(isLoopbackAddress('127.0.0.1'), true);
  assert.equal(isLoopbackAddress('::ffff:127.0.0.1'), true);
  assert.equal(isLoopbackAddress('::1'), true);
  assert.equal(isLoopbackAddress('10.0.0.2'), false);
});

test('bloqueia POST sem origem same-origin', () => {
  const request = { protocol: 'http', host: 'localhost:3000' };
  assert.equal(isSameOriginRequest({ ...request, origin: 'http://localhost:3000', fetchSite: 'same-origin' }), true);
  assert.equal(isSameOriginRequest({ ...request, origin: 'https://attacker.example', fetchSite: 'cross-site' }), false);
  assert.equal(isSameOriginRequest({ ...request, fetchSite: 'same-origin' }), false);
});
