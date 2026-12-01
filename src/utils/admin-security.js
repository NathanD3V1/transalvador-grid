function isLoopbackAddress(address = '') {
  const normalized = address.toLowerCase().replace(/^::ffff:/, '');
  return normalized === '::1' || normalized.startsWith('127.');
}

function isSameOriginRequest({ origin, protocol, host, fetchSite }) {
  if (!origin || (fetchSite && fetchSite !== 'same-origin')) return false;
  try {
    return new URL(origin).origin === new URL(`${protocol}://${host}`).origin;
  } catch {
    return false;
  }
}

module.exports = { isLoopbackAddress, isSameOriginRequest };
