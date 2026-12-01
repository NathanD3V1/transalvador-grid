const grid = document.querySelector('#grid');
const count = document.querySelector('#camera-count');
const banner = document.querySelector('#status-banner');
const assistedPanel = document.querySelector('#assisted-panel');
const assistedMessage = document.querySelector('#assisted-message');
const cards = new Map();
let cameras = [];
let assistedSession = null;
let resources = null;

async function api(url, options = {}) {
  const response = await fetch(url, options);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error || `Falha HTTP ${response.status}`);
    error.payload = data;
    throw error;
  }
  return data;
}

function statusText(status) {
  return ({
    discovered: 'descoberta',
    queued: 'na fila',
    connecting: 'conectando',
    waiting_for_user: 'verificação manual necessária',
    live: 'ao vivo',
    reconnecting: 'reconectando',
    unavailable: 'indisponível',
    disconnected: 'desconectada'
  })[status] || status;
}

function statusLabel(state) {
  return ({
    closed: 'fechada',
    opening: 'abrindo',
    waiting_for_user: 'aguardando você',
    verifying: 'verificando',
    ready: 'pronta',
    blocked: 'bloqueada',
    expired: 'expirada',
    error: 'erro'
  })[state] || 'desconhecida';
}

function displayTime(value) {
  return value ? new Date(value).toLocaleString() : '—';
}

function createCard(camera) {
  const card = document.createElement('article');
  card.className = 'camera-card';
  card.dataset.cameraId = camera.id;
  card.innerHTML = `
    <div class="camera-head">
      <span class="camera-name"></span>
      <span class="status"></span>
      <button class="close-expanded" type="button">Voltar à grade</button>
    </div>
    <div class="camera-meta">
      <span class="context-indicator"></span>
      <span class="health-time"></span>
    </div>
    <p class="camera-error" hidden></p>
    <div class="camera-actions">
      <button class="connect" type="button">Conectar</button>
      <button class="disconnect" type="button">Desconectar</button>
      <button class="reconnect" type="button">Reconectar</button>
      <button class="assist-open" type="button">Resolver verificação</button>
      <button class="assist-complete" type="button">Concluí</button>
      <button class="clear-session" type="button">Limpar sessão</button>
    </div>
    <div class="media"><span>Não reproduzindo</span></div>`;

  card.addEventListener('click', (event) => {
    if (event.target.closest('button')) {
      if (event.target.closest('.close-expanded')) card.classList.remove('expanded');
      return;
    }
    card.classList.add('expanded');
  });
  for (const action of ['connect', 'disconnect', 'reconnect', 'assist-open', 'assist-complete', 'clear-session']) {
    card.querySelector(`.${action}`).addEventListener('click', (event) => {
      event.stopPropagation();
      performCameraAction(camera.id, action);
    });
  }
  observer.observe(card);
  return card;
}

function setButtonVisibility(card, camera) {
  const active = ['connecting', 'live', 'reconnecting', 'waiting_for_user'].includes(camera.status);
  card.querySelector('.connect').hidden = !['discovered', 'queued', 'disconnected', 'unavailable'].includes(camera.status);
  card.querySelector('.disconnect').hidden = !active;
  card.querySelector('.reconnect').hidden = camera.status !== 'unavailable';
  card.querySelector('.assist-open').hidden = camera.status !== 'waiting_for_user';
  card.querySelector('.assist-complete').hidden = !assistedSession?.windowOpen || assistedSession.cameraId !== camera.id;
}

function updateMedia(card, camera) {
  if (card.dataset.playbackUrl === (camera.localPlaybackUrl || '')) return;
  card.dataset.playbackUrl = camera.localPlaybackUrl || '';
  card._hls?.destroy();
  card._hls = null;
  const media = card.querySelector('.media');
  media.replaceChildren();
  if (camera.status !== 'live' || !camera.localPlaybackUrl) {
    const message = document.createElement('span');
    message.textContent = camera.status === 'waiting_for_user' ? 'Verificação manual necessária' : 'Não reproduzindo';
    media.appendChild(message);
    return;
  }

  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.autoplay = true;
  media.appendChild(video);
  if (camera.mediaType === 'hls' && window.Hls?.isSupported()) {
    const hls = new window.Hls({ enableWorker: true });
    hls.loadSource(camera.localPlaybackUrl);
    hls.attachMedia(video);
    hls.on(window.Hls.Events.ERROR, (_event, data) => {
      if (data.fatal) hls.stopLoad();
    });
    card._hls = hls;
  } else {
    video.src = camera.localPlaybackUrl;
  }
}

function updateCard(camera) {
  let card = cards.get(camera.id);
  if (!card) {
    card = createCard(camera);
    cards.set(camera.id, card);
    grid.appendChild(card);
  }
  card.querySelector('.camera-name').textContent = camera.name;
  card.querySelector('.status').textContent = statusText(camera.status);
  card.querySelector('.context-indicator').textContent = camera.isolatedContext ? 'Contexto isolado' : 'Sem contexto';
  card.querySelector('.health-time').textContent = `Último health check: ${displayTime(camera.lastHealthyAt)}`;
  const error = card.querySelector('.camera-error');
  error.textContent = camera.sanitizedError || '';
  error.hidden = !camera.sanitizedError;
  setButtonVisibility(card, camera);
  updateMedia(card, camera);
}

function render() {
  const search = document.querySelector('#search').value.trim().toLowerCase();
  const filter = document.querySelector('#filter').value;
  const visible = cameras.filter((camera) => {
    if (search && !camera.name.toLowerCase().includes(search)) return false;
    if (filter === 'live') return camera.status === 'live';
    if (filter === 'connecting') return ['connecting', 'reconnecting'].includes(camera.status);
    if (filter === 'unavailable') return camera.status === 'unavailable';
    return true;
  });
  count.textContent = `${cameras.length} câmera${cameras.length === 1 ? '' : 's'}`;
  cameras.forEach(updateCard);
  for (const camera of cameras) {
    const card = cards.get(camera.id);
    card.hidden = !visible.includes(camera);
  }
}

function renderAssisted(status) {
  assistedSession = status?.windowOpen ? status : null;
  assistedPanel.hidden = false;
  document.querySelector('#assisted-state').textContent = statusLabel(status?.state || 'closed');
  assistedMessage.textContent = status?.message || 'Se necessário, abra uma janela e resolva qualquer desafio manualmente.';
  document.querySelector('#session-created').textContent = displayTime(status?.createdAt);
  document.querySelector('#session-expiry').textContent = displayTime(status?.expiresAt);
  document.querySelector('#assisted-open').disabled = Boolean(status?.windowOpen) ||
    Boolean(status?.cameraId && status.cameraId !== 'catalog');
  document.querySelector('#assisted-continue').disabled =
    !status?.windowOpen || !['waiting_for_user', 'blocked'].includes(status.state);
  document.querySelector('#assisted-close').disabled = !status?.windowOpen;
  document.querySelector('#assisted-clear').disabled =
    Boolean(status?.cameraId && status.cameraId !== 'catalog');
  cameras.forEach(updateCard);
}

function renderResources(value) {
  resources = value;
  document.querySelector('#active-count').textContent = `${value.active}/${value.maxActive}`;
  document.querySelector('#queued-count').textContent = value.queued;
  document.querySelector('#manual-count').textContent = value.manualVerification;
  document.querySelector('#memory-usage').textContent = `${value.memoryMb} MB`;
  document.querySelector('#cpu-usage').textContent = value.cpuPercent === null ? 'medindo' : `${value.cpuPercent}%`;
  document.querySelector('#source-status').textContent = ({
    accessible: 'acessível',
    blocked: 'bloqueada',
    unknown: 'desconhecida'
  })[value.sourceStatus] || value.sourceStatus;
  document.querySelector('#increase-limit').disabled =
    value.maxActive >= value.maxCapacity || value.memoryBytes >= 1536 * 1024 * 1024;
}

async function refreshAssisted() {
  try {
    renderAssisted(await api('/api/assisted-session/status'));
  } catch (error) {
    assistedMessage.textContent = `Sessão assistida indisponível: ${error.message}`;
  }
}

async function refresh() {
  try {
    const data = await api('/api/cameras');
    cameras = data.cameras;
    renderResources(data.systemResources);
    render();
    banner.hidden = true;
  } catch {
    banner.hidden = false;
    banner.textContent = 'Sem conexão com o servidor local. Confirme se start-windows.bat está em execução.';
  }
}

async function performCameraAction(cameraId, action) {
  const routes = {
    connect: [`/api/cameras/${encodeURIComponent(cameraId)}/connect`, 'POST'],
    disconnect: [`/api/cameras/${encodeURIComponent(cameraId)}/disconnect`, 'POST'],
    reconnect: [`/api/cameras/${encodeURIComponent(cameraId)}/reconnect`, 'POST'],
    'assist-open': [`/api/cameras/${encodeURIComponent(cameraId)}/assisted/open`, 'POST'],
    'assist-complete': [`/api/cameras/${encodeURIComponent(cameraId)}/assisted/complete`, 'POST'],
    'clear-session': [`/api/cameras/${encodeURIComponent(cameraId)}/session`, 'DELETE']
  };
  if (action === 'clear-session' && !window.confirm('Excluir a sessão local salva para esta câmera?')) return;
  banner.hidden = false;
  banner.textContent = 'Processando solicitação...';
  try {
    const [url, method] = routes[action];
    const result = await api(url, { method });
    if (result.camera) cameras = cameras.map((camera) => camera.id === result.camera.id ? result.camera : camera);
    if (result.id) cameras = cameras.map((camera) => camera.id === result.id ? result : camera);
    if (action === 'assist-open') {
      renderAssisted({ ...result, cameraId });
      assistedMessage.textContent = 'Conclua manualmente qualquer verificação na janela aberta e retorne aqui.';
    }
    if (action === 'assist-complete' && result.assistedSession) {
      renderAssisted({ ...result.assistedSession, cameraId, windowOpen: false });
    }
    await refresh();
    banner.hidden = true;
  } catch (error) {
    banner.textContent = error.message;
    if (error.payload?.camera) {
      cameras = cameras.map((camera) => camera.id === error.payload.camera.id ? error.payload.camera : camera);
      render();
    }
    await refreshAssisted();
  }
}

document.querySelector('#discover').addEventListener('click', async () => {
  banner.hidden = false;
  banner.textContent = 'Lendo o catálogo de câmeras; nenhuma transmissão será iniciada automaticamente...';
  try {
    const data = await api('/api/discover', { method: 'POST' });
    cameras = data.cameras;
    render();
    renderResources(data.systemResources);
    banner.textContent = `Catálogo atualizado: ${cameras.length} câmeras. Conecte cada câmera individualmente.`;
  } catch (error) {
    banner.textContent = error.message;
  }
});

document.querySelector('#assisted-continue').addEventListener('click', async () => {
  if (!assistedSession) return;
  if (assistedSession.cameraId !== 'catalog') {
    assistedMessage.textContent = 'Verificando a câmera e salvando o estado isolado, se liberado...';
    await performCameraAction(assistedSession.cameraId, 'assist-complete');
    return;
  }
  assistedMessage.textContent = 'Verificando a página e continuando a descoberta do catálogo...';
  try {
    const result = await api('/api/assisted-session/continue', { method: 'POST' });
    cameras = result.cameras || cameras;
    render();
    renderAssisted(result.assistedSession);
    banner.hidden = false;
    banner.textContent = `Catálogo atualizado: ${cameras.length} câmeras. Conecte cada câmera individualmente.`;
  } catch (error) {
    banner.hidden = false;
    banner.textContent = error.message;
    if (error.payload?.assistedSession) renderAssisted(error.payload.assistedSession);
  }
});

document.querySelector('#assisted-open').addEventListener('click', async () => {
  assistedMessage.textContent = 'Abrindo uma única janela visível do Chromium para o catálogo...';
  try {
    renderAssisted(await api('/api/assisted-session/open', { method: 'POST' }));
  } catch (error) {
    assistedMessage.textContent = error.message;
    await refreshAssisted();
  }
});

document.querySelector('#assisted-close').addEventListener('click', async () => {
  try {
    const result = assistedSession?.cameraId === 'catalog'
      ? await api('/api/assisted-session/close', { method: 'POST' })
      : await api(`/api/cameras/${encodeURIComponent(assistedSession.cameraId)}/assisted/close`, { method: 'POST' });
    renderAssisted(result);
    await refresh();
  } catch (error) {
    assistedMessage.textContent = error.message;
  }
});

document.querySelector('#assisted-clear').addEventListener('click', async () => {
  if (!window.confirm('Excluir a sessão local salva para o catálogo?')) return;
  try {
    renderAssisted(await api('/api/assisted-session/clear', { method: 'POST' }));
    await refresh();
  } catch (error) {
    assistedMessage.textContent = error.message;
  }
});

document.querySelector('#increase-limit').addEventListener('click', async () => {
  if (!window.confirm('Aumentar em uma câmera o limite simultâneo pode elevar uso de memória e rede. Continuar?')) return;
  try {
    const result = await api('/api/system/increase-limit', { method: 'POST' });
    renderResources(result);
  } catch (error) {
    banner.hidden = false;
    banner.textContent = error.message;
  }
});

document.querySelector('#fullscreen').addEventListener('click', () => {
  if (!document.fullscreenElement) document.documentElement.requestFullscreen?.();
  else document.exitFullscreen?.();
});
document.querySelector('#columns').addEventListener('change', (event) => grid.style.setProperty('--columns', event.target.value));
document.querySelector('#search').addEventListener('input', render);
document.querySelector('#filter').addEventListener('change', render);

const observer = new IntersectionObserver((entries) => {
  entries.forEach((entry) => {
    const video = entry.target.querySelector('video');
    if (!video) return;
    if (entry.isIntersecting) video.play().catch(() => {});
    else video.pause();
  });
}, { threshold: 0.25 });

window.addEventListener('online', refresh);
window.addEventListener('offline', () => {
  banner.hidden = false;
  banner.textContent = 'O navegador perdeu a conexão com o servidor local.';
});
setInterval(refresh, 3000);
setInterval(refreshAssisted, 2000);
refreshAssisted();
refresh();
