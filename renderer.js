// renderer.js — вся логіка інтерфейсу

// ─── Стан ─────────────────────────────────────────────────────
let state = {
  auth: null,
  profile: null,
  settings: loadSettings(),
  modsInstalled: false
};

// ─── Навігація ────────────────────────────────────────────────
document.querySelectorAll('.nav-item').forEach(item => {
  item.addEventListener('click', () => {
    document.querySelectorAll('.nav-item').forEach(n => n.classList.remove('active'));
    document.querySelectorAll('.page').forEach(p => p.classList.remove('active'));
    item.classList.add('active');
    document.getElementById('page-' + item.dataset.page).classList.add('active');
  });
});

// ─── Авторизація Microsoft ────────────────────────────────────
async function authMicrosoft() {
  const btn = document.getElementById('btn-ms-login');
  btn.disabled = true;
  btn.textContent = 'Вхід...';

  try {
    const result = await window.launcher.authMicrosoft();
    if (result.success) {
      applyProfile(result.profile, result.auth, 'Microsoft');
    } else {
      alert('Помилка авторизації: ' + result.error);
    }
  } catch(e) {
    alert('Не вдалось відкрити вікно авторизації.');
  }

  btn.disabled = false;
  btn.innerHTML = `
    <svg width="14" height="14" viewBox="0 0 21 21" fill="currentColor">
      <rect x="1" y="1" width="9" height="9" fill="#f25022"/>
      <rect x="11" y="1" width="9" height="9" fill="#7fba00"/>
      <rect x="1" y="11" width="9" height="9" fill="#00a4ef"/>
      <rect x="11" y="11" width="9" height="9" fill="#ffb900"/>
    </svg>
    Microsoft
  `;
}

// ─── Офлайн авторизація ───────────────────────────────────────
function showOfflineLogin() {
  const modal = document.getElementById('modal-overlay');
  modal.style.display = 'flex';
}

function hideModal() {
  document.getElementById('modal-overlay').style.display = 'none';
}

async function authOffline() {
  const name = document.getElementById('offline-name').value.trim();
  if (!name || name.length < 3) {
    alert('Нікнейм повинен бути мінімум 3 символи!');
    return;
  }
  if (!/^[a-zA-Z0-9_]+$/.test(name)) {
    alert('Лише англійські літери, цифри та підкреслення!');
    return;
  }

  // Якщо msmc недоступне — просто симулюємо офлайн
  try {
    const result = await window.launcher.authOffline(name);
    if (result.success) {
      applyProfile(result.profile, result.auth, 'Офлайн');
    }
  } catch(e) {
    // Fallback без msmc
    applyProfile({
      name,
      uuid: 'offline-' + name,
      avatar: `https://crafatar.com/avatars/Steve?size=48&overlay`
    }, { offline: true, name }, 'Офлайн');
  }

  hideModal();
}

function applyProfile(profile, auth, type) {
  state.auth    = auth;
  state.profile = profile;

  document.getElementById('player-name').textContent = profile.name;
  document.getElementById('player-type').textContent = type + ' акаунт';
  document.getElementById('avatar').src = profile.avatar;
  document.getElementById('online-dot').classList.add('show');
  document.getElementById('btn-play').disabled = !state.modsInstalled;

  addLog(`✅ Вхід виконано: ${profile.name} (${type})`);
}

// ─── Встановлення модів ────────────────────────────────────────
async function installMods() {
  const packUrl = state.settings.packUrl;
  if (!packUrl) {
    alert('Спочатку вкажи URL modpack.json у Налаштуваннях!');
    return;
  }

  const btn = document.getElementById('btn-install');
  btn.disabled = true;

  showProgress(true);

  window.launcher.onInstallStatus(({ text, progress }) => {
    document.getElementById('progress-text').textContent = text;
    document.getElementById('progress-pct').textContent  = progress + '%';
    document.getElementById('progress-fill').style.width = progress + '%';
    addLog(text);

    if (progress >= 100) {
      state.modsInstalled = true;
      btn.disabled        = false;
      document.getElementById('btn-play').disabled = !state.auth;

      setTimeout(() => showProgress(false), 3000);
    }
  });

  await window.launcher.installMods({
    packUrl,
    installPath: state.settings.installPath || null
  });
}

// ─── Запуск гри ───────────────────────────────────────────────
async function playGame() {
  if (!state.auth) { alert('Спочатку авторизуйся!'); return; }

  const btn = document.getElementById('btn-play');
  btn.disabled = true;
  btn.innerHTML = `<span>⏳ Запуск...</span>`;

  addLog('🚀 Запуск Minecraft...');

  // Переходимо на консоль
  document.querySelectorAll('.nav-item').forEach(n => n.classList.remove('active'));
  document.querySelectorAll('.page').forEach(p => p.classList.remove('active'));
  document.querySelector('[data-page="console"]').classList.add('active');
  document.getElementById('page-console').classList.add('active');

  window.launcher.onGameLog(msg => addLog(msg));
  window.launcher.onGameProgress(({ task, current, total }) => {
    addLog(`[${task}] ${current}/${total}`);
  });
  window.launcher.onGameClosed(code => {
    addLog(`🔴 Гра закрита (код: ${code})`);
    btn.disabled = false;
    btn.innerHTML = `
      <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
      Грати
    `;
  });

  const result = await window.launcher.launchGame({
    auth:       state.auth,
    mcVersion:  state.settings.mcVersion  || '1.20.1',
    ramMax:     state.settings.ramMax     || 4,
    ramMin:     state.settings.ramMin     || 1,
    javaPath:   state.settings.javaPath   || undefined,
    customPath: state.settings.installPath || undefined
  });

  if (!result.success) {
    addLog('❌ Помилка запуску: ' + result.error, true);
    btn.disabled = false;
    btn.innerHTML = `
      <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
      Грати
    `;
  }
}

// ─── Налаштування ─────────────────────────────────────────────
function loadSettings() {
  try {
    return JSON.parse(localStorage.getItem('launcher-settings') || '{}');
  } catch { return {}; }
}

function saveSettings() {
  state.settings = {
    mcVersion:   document.getElementById('s-mc-version').value,
    javaPath:    document.getElementById('s-java-path').value,
    ramMin:      parseInt(document.getElementById('s-ram-min').value),
    ramMax:      parseInt(document.getElementById('s-ram-max').value),
    packUrl:     document.getElementById('s-pack-url').value,
    installPath: document.getElementById('s-install-path').value
  };
  localStorage.setItem('launcher-settings', JSON.stringify(state.settings));

  // Показуємо фідбек
  const btn = event.target;
  const orig = btn.textContent;
  btn.textContent = '✅ Збережено!';
  setTimeout(() => btn.textContent = orig, 1500);
}

function applySettingsToUI() {
  const s = state.settings;
  if (s.mcVersion)   document.getElementById('s-mc-version').value = s.mcVersion;
  if (s.javaPath)    document.getElementById('s-java-path').value   = s.javaPath;
  if (s.ramMin) {
    document.getElementById('s-ram-min').value = s.ramMin;
    document.getElementById('s-ram-min-val').textContent = s.ramMin + 'G';
  }
  if (s.ramMax) {
    document.getElementById('s-ram-max').value = s.ramMax;
    document.getElementById('s-ram-max-val').textContent = s.ramMax + 'G';
  }
  if (s.packUrl)     document.getElementById('s-pack-url').value     = s.packUrl;
  if (s.installPath) document.getElementById('s-install-path').value = s.installPath;
}

// ─── Консоль ──────────────────────────────────────────────────
function addLog(msg, isErr = false) {
  const log   = document.getElementById('console-log');
  const line  = document.createElement('div');
  line.className = 'log-line' + (isErr ? ' err' : '');
  const time  = new Date().toLocaleTimeString('uk-UA');
  line.textContent = `[${time}] ${msg}`;
  log.appendChild(line);
  log.scrollTop = log.scrollHeight;
}

function clearConsole() {
  document.getElementById('console-log').innerHTML = '';
}

// ─── Progress ─────────────────────────────────────────────────
function showProgress(show) {
  document.getElementById('install-progress').classList.toggle('show', show);
  if (!show) {
    document.getElementById('progress-fill').style.width = '0%';
  }
}

// ─── Статус сервера ───────────────────────────────────────────
async function checkServerStatus() {
  const r = await fetch('https://mcstatus.io/status/java/142.132.134.223:25676');
  const data = await r.json();
  const packUrl = state.settings.packUrl;
  if (!packUrl) return;

  try {
    // Перевіряємо чи є modpack.json (як мінімальна перевірка)
    const r = await fetch(packUrl, { method: 'HEAD' });
    const badge = document.getElementById('server-status');
    if (r.ok) {
      badge.className = 'badge badge-green';
      badge.innerHTML = '<span class="badge-dot"></span> Сервер онлайн';
    }
  } catch {}
}

// ─── Init ─────────────────────────────────────────────────────
applySettingsToUI();
checkServerStatus();
setInterval(checkServerStatus, 30000); // оновлюємо кожні 30с
