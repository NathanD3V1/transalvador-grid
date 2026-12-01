const CHALLENGE_PATTERNS = [
  /\bcaptcha\b/i,
  /cloudflare/i,
  /verify you are human/i,
  /checking your browser/i,
  /just a moment/i,
  /access denied/i,
  /url bloqueada/i,
  /\bblocked\b/i,
  /security check/i
];
const CAMERA_SELECTOR = '[data-camera], [class*="camera"], [id*="camera"], video';

function assessPage({
  url,
  targetUrl,
  title = '',
  body = '',
  httpStatus = 0,
  cameraElements = 0,
  allowRecoveredPage = false
}) {
  let actual;
  let target;
  try {
    actual = new URL(url);
    target = new URL(targetUrl);
  } catch {
    return { kind: 'unexpected', message: 'A página atual não pôde ser validada.' };
  }

  if (actual.origin !== target.origin || actual.pathname !== target.pathname) {
    return { kind: 'unexpected', message: 'A navegação saiu do endereço configurado.' };
  }
  const content = `${title}\n${body}`;
  if (CHALLENGE_PATTERNS.some((pattern) => pattern.test(content))) {
    return { kind: 'challenge', message: 'A fonte apresentou uma verificação ou bloqueio. Conclua-a manualmente na janela.' };
  }

  if (cameraElements > 0 && allowRecoveredPage) {
    return { kind: 'normal', message: 'A interface de câmeras foi identificada.' };
  }

  if (httpStatus === 403 || httpStatus === 429) {
    return { kind: 'blocked', message: `A fonte respondeu HTTP ${httpStatus}.` };
  }

  if (cameraElements > 0) return { kind: 'normal', message: 'A interface de câmeras foi identificada.' };

  return { kind: 'unexpected', message: 'A página não corresponde à interface esperada de câmeras.' };
}

function iframeFallbackMessage(frameBlocked) {
  return frameBlocked ? 'A fonte não permite incorporação. Use a sessão assistida.' : '';
}

module.exports = { assessPage, iframeFallbackMessage, CAMERA_SELECTOR };
