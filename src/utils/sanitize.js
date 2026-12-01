const SECRET_KEYS = /(cookie|set-cookie|authorization|token|session|signature|sig|jwt|apikey|api_key|key|auth)/i;

function sanitizeUrl(value) {
  if (!value) return '';
  try {
    const url = new URL(value);
    for (const key of [...url.searchParams.keys()]) {
      if (SECRET_KEYS.test(key)) url.searchParams.set(key, '[removido]');
    }
    return `${url.origin}${url.pathname}${url.search}`;
  } catch {
    return '[url inválida]';
  }
}

function sanitizeText(value) {
  if (typeof value !== 'string') return value;
  return value
    .replace(/(https?:\/\/[^ \n"']+)/gi, (match) => sanitizeUrl(match))
    .replace(/(Cookie|Set-Cookie|Authorization)\s*[:=]\s*[^\n;,]+/gi, '$1=[removido]')
    .replace(/([?&](?:token|session|signature|sig|jwt|apikey|api_key|key|auth)=[^&#\s]+)/gi, '?[removido]')
    .replace(/\b(token|session|signature|sig|jwt|apikey|api_key|key|auth)\s*=\s*[^&#\s]+/gi, '$1=[removido]');
}

function sanitizeError(error) {
  if (!error) return '';
  const message = error instanceof Error ? error.message : String(error);
  return sanitizeText(message).slice(0, 240);
}

module.exports = { sanitizeUrl, sanitizeText, sanitizeError };
