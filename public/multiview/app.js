const toolbar = document.querySelector('#toolbar');
const grid = document.querySelector('#grid');
const countSelect = document.querySelector('#panel-count');
const applyButton = document.querySelector('#apply-grid');
const lockButton = document.querySelector('#lock-grid');
let activeCount = Number(countSelect.value);
let layoutMode = 'auto';
let locked = false;
let maximizedIndex = null;
const names = Array(8).fill('');

function createPanel(index) {
  const shell = document.createElement('section');
  shell.className = 'panel-shell';
  shell.dataset.index = index;
  shell.innerHTML = `
    <div class="panel-bar">
      <strong>Painel ${index + 1}</strong>
      <input class="panel-name" aria-label="Nome do painel ${index + 1}" placeholder="Nome" value="">
      <button class="reload" title="Recarregar" type="button">↻</button>
      <button class="back" title="Voltar" type="button">←</button>
      <button class="forward" title="Avançar" type="button">→</button>
      <button class="home" title="Início" type="button">Início</button>
      <button class="maximize" title="Maximizar painel" type="button">Max.</button>
      <button class="restore-button" type="button">Voltar à grade</button>
      <button class="clear" title="Limpar sessão deste painel" type="button">Limpar</button>
      <span class="panel-status">Carregando</span>
    </div>`;
  shell.querySelector('.reload').addEventListener('click', () => multiView.reload(index));
  shell.querySelector('.back').addEventListener('click', () => multiView.back(index));
  shell.querySelector('.forward').addEventListener('click', () => multiView.forward(index));
  shell.querySelector('.home').addEventListener('click', () => multiView.home(index));
  shell.querySelector('.maximize').addEventListener('click', () => maximizePanel(index));
  shell.querySelector('.restore-button').addEventListener('click', restoreGrid);
  shell.querySelector('.clear').addEventListener('click', () => multiView.clearSession(index));
  shell.querySelector('.panel-name').addEventListener('change', (event) => {
    names[index] = event.target.value;
    void multiView.setName(index, names[index]);
  });
  shell.addEventListener('dblclick', (event) => {
    if (!event.target.closest('button')) maximizePanel(index);
  });
  grid.appendChild(shell);
  return shell;
}

const shells = Array.from({ length: 8 }, (_, index) => createPanel(index));

function layoutGrid() {
  let columns;
  let rows;
  const width = grid.clientWidth;
  const height = grid.clientHeight;
  if (activeCount === 1) [columns, rows] = [1, 1];
  else if (activeCount === 2) [columns, rows] = [2, 1];
  else if (activeCount === 4) [columns, rows] = [2, 2];
  else if (activeCount === 6) [columns, rows] = [3, 2];
  else if (layoutMode === 'auto' && (width < 900 || height > width)) [columns, rows] = [2, 4];
  else [columns, rows] = [4, 2];
  grid.style.gridTemplateColumns = `repeat(${columns}, minmax(0, 1fr))`;
  grid.style.gridTemplateRows = `repeat(${rows}, minmax(0, 1fr))`;
  document.querySelector('#active-count').textContent = `${activeCount} ativos`;

  const rects = [];
  shells.forEach((shell, index) => {
    shell.hidden = index >= activeCount;
    if (index < activeCount) {
      const shellRect = shell.getBoundingClientRect();
      const barHeight = shell.querySelector('.panel-bar').offsetHeight;
      rects.push({
        x: Math.round(shellRect.left + 1),
        y: Math.round(shellRect.top + barHeight),
        width: Math.max(1, Math.round(shellRect.width - 2)),
        height: Math.max(1, Math.round(shellRect.height - barHeight - 1))
      });
    }
  });
  if (maximizedIndex !== null) {
    const maxRect = grid.getBoundingClientRect();
    rects[0] = {
      x: Math.round(maxRect.left),
      y: Math.round(maxRect.top),
      width: Math.round(maxRect.width),
      height: Math.round(maxRect.height)
    };
  }
  void multiView.setPanelRects(rects);
}

function maximizePanel(index) {
  maximizedIndex = index;
  shells.forEach((shell, shellIndex) => {
    shell.hidden = shellIndex !== index;
    shell.classList.toggle('maximized', shellIndex === index);
  });
  document.querySelectorAll('.maximize').forEach((button) => { button.hidden = true; });
  shells[index].querySelector('.restore-button').style.display = 'inline-block';
  const rect = grid.getBoundingClientRect();
  void multiView.maximize(index);
  void multiView.setPanelRects([{
    x: Math.round(rect.left),
    y: Math.round(rect.top),
    width: Math.round(rect.width),
    height: Math.round(rect.height)
  }]);
}

function restoreGrid() {
  maximizedIndex = null;
  shells.forEach((shell) => {
    shell.hidden = false;
    shell.classList.remove('maximized');
  });
  document.querySelectorAll('.maximize').forEach((button) => { button.hidden = false; });
  document.querySelectorAll('.restore-button').forEach((button) => { button.style.display = 'none'; });
  void multiView.restoreGrid();
  requestAnimationFrame(layoutGrid);
}

applyButton.addEventListener('click', async () => {
  if (locked) return;
  activeCount = Number(countSelect.value);
  const result = await multiView.applyGrid(activeCount);
  activeCount = result.activeCount;
  maximizedIndex = null;
  requestAnimationFrame(layoutGrid);
});

document.querySelector('#reload-all').addEventListener('click', () => multiView.reloadAll());
document.querySelector('#clear-all').addEventListener('click', () => multiView.clearAll());
document.querySelector('#fullscreen').addEventListener('click', () => multiView.toggleFullscreen());
document.querySelector('#layout-mode').addEventListener('change', (event) => {
  layoutMode = event.target.value;
  void multiView.setLayoutMode(layoutMode);
  requestAnimationFrame(layoutGrid);
});
lockButton.addEventListener('click', () => {
  locked = !locked;
  lockButton.setAttribute('aria-pressed', String(locked));
  lockButton.textContent = locked ? 'Desbloquear grade' : 'Bloquear grade';
  applyButton.disabled = locked;
  countSelect.disabled = locked;
  document.querySelector('#layout-mode').disabled = locked;
  void multiView.setLocked(locked);
});

window.addEventListener('resize', () => requestAnimationFrame(layoutGrid));
multiView.onStatus((status) => {
  if (typeof status.resize === 'boolean') return requestAnimationFrame(layoutGrid);
  if (typeof status.fullscreen === 'boolean') {
    document.body.classList.toggle('fullscreen', status.fullscreen);
    toolbar.classList.toggle('compact', status.fullscreen);
    document.querySelector('#fullscreen').textContent = status.fullscreen ? 'Sair da tela cheia' : 'Tela cheia';
    return requestAnimationFrame(layoutGrid);
  }
  if (status.index !== undefined) {
    if (status.state === 'name') {
      shells[status.index].querySelector('strong').textContent = status.detail;
      return;
    }
    const indicator = shells[status.index]?.querySelector('.panel-status');
    if (indicator) {
      const label = { loading: 'Carregando', ready: 'Pronto', error: 'Erro' }[status.state] || status.state;
      indicator.textContent = label;
      indicator.classList.toggle('error', status.state === 'error');
    }
  }
});

async function updateMemory() {
  const result = await multiView.memory();
  if (result) document.querySelector('#memory-count').textContent = `Memória: ${result}`;
}
setInterval(updateMemory, 5000);
requestAnimationFrame(layoutGrid);
