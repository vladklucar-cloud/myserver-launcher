// ─────────────────────────────────────────────────────────────
//  main.js  —  ELauncher  (головний процес)
// ─────────────────────────────────────────────────────────────
const { app, BrowserWindow, ipcMain, shell } = require('electron');
const path   = require('path');
const fs     = require('fs-extra');
const fetch  = require('node-fetch');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');
const { generateArguments } = require('@xmcl/core');

// ═════════════════════════════════════════════════════════════
//  SERVERS.DAT  — додаємо сервер до списку Minecraft
// ═════════════════════════════════════════════════════════════
// Мінімальний NBT writer (тільки те що треба для servers.dat)
function nbtString(str) {
  const buf = Buffer.from(str, 'utf8');
  const out = Buffer.alloc(2 + buf.length);
  out.writeUInt16BE(buf.length, 0);
  buf.copy(out, 2);
  return out;
}

function buildServersDat(servers) {
  // servers.dat = TAG_Compound(10) "" → TAG_List(9) "servers" of TAG_Compound
  const entries = servers.map(s => {
    const name = nbtString(s.name);
    const ip   = nbtString(s.ip);
    // TAG_String(8) "name", TAG_String(8) "ip", TAG_End(0)
    return Buffer.concat([
      Buffer.from([8]), nbtString('name'), name,
      Buffer.from([8]), nbtString('ip'),   ip,
      Buffer.from([0]) // TAG_End
    ]);
  });

  const listPayload = Buffer.concat([
    Buffer.from([10]),          // element type: TAG_Compound
    Buffer.alloc(4),            // length (filled below)
    ...entries
  ]);
  listPayload.writeInt32BE(entries.length, 1);

  // TAG_List(9) key="servers"
  const serversList = Buffer.concat([
    Buffer.from([9]), nbtString('servers'), listPayload
  ]);

  // Root TAG_Compound(10) key=""
  return Buffer.concat([
    Buffer.from([10]), nbtString(''), serversList, Buffer.from([0])
  ]);
}

function parseServersDat(buf) {
  // Простий парсер — витягуємо всі рядки "ip" зі збереженням порядку
  const servers = [];
  try {
    let i = 0;
    const readString = () => {
      const len = buf.readUInt16BE(i); i += 2;
      const s = buf.toString('utf8', i, i + len); i += len;
      return s;
    };
    const skipTag = (type) => {
      if (type === 1)  { i += 1; }
      else if (type === 2)  { i += 2; }
      else if (type === 3)  { i += 4; }
      else if (type === 4)  { i += 8; }
      else if (type === 5)  { i += 4; }
      else if (type === 6)  { i += 8; }
      else if (type === 8)  { const l = buf.readUInt16BE(i); i += 2 + l; }
      else if (type === 9)  { i++; const cnt = buf.readInt32BE(i); i += 4; /* skip list */ i += cnt; }
      else if (type === 10) { readCompound(); }
    };
    const readCompound = () => {
      const obj = {};
      while (i < buf.length) {
        const type = buf[i++];
        if (type === 0) break;
        const key = readString();
        if (type === 8) { const l = buf.readUInt16BE(i); i += 2; obj[key] = buf.toString('utf8', i, i + l); i += l; }
        else skipTag(type);
      }
      return obj;
    };
    // Skip root compound header
    i = 0;
    i++; // type 10
    const rootKeyLen = buf.readUInt16BE(i); i += 2 + rootKeyLen;
    // Read inner tags
    while (i < buf.length) {
      const type = buf[i++];
      if (type === 0) break;
      const key = readString();
      if (type === 9 && key === 'servers') {
        i++; // element type
        const cnt = buf.readInt32BE(i); i += 4;
        for (let n = 0; n < cnt; n++) {
          servers.push(readCompound());
        }
      } else skipTag(type);
    }
  } catch {}
  return servers;
}

async function ensureServerInList(rootDir, serverName, serverIp) {
  const file = path.join(rootDir, 'servers.dat');
  let servers = [];

  if (await fs.pathExists(file)) {
    try {
      const buf = await fs.readFile(file);
      servers = parseServersDat(buf);
    } catch {}
  }

  // Перевіряємо чи вже є такий IP
  const exists = servers.some(s => s.ip === serverIp);
  if (!exists) {
    servers.unshift({ name: serverName, ip: serverIp }); // додаємо першим
    await fs.writeFile(file, buildServersDat(servers));
  }
}

// ══════════════════════════════════════════════════════════════
//  КОНФІГУРАЦІЯ
// ══════════════════════════════════════════════════════════════
const CONFIG = {
  // Завжди вказує на ОСТАННІЙ реліз через GitHub API — не треба міняти при кожному оновленні
  MODPACK_URL:      'https://github.com/vladklucar-cloud/myserver-modpack/releases/latest/download/modpack.json',
  NEWS_URL:         'https://raw.githubusercontent.com/vladklucar-cloud/myserver-modpack/refs/heads/main/news.json',
  CHECK_URL:        '',
  SERVER_IP:        '142.132.134.223:25676',
  LAUNCHER_NAME:    'ELauncher',
  MC_VERSION:       '1.21.1',
  NEOFORGE_VERSION: '21.1.227',
  // GitHub repo для автооновлення лаунчера (owner/repo)
  LAUNCHER_REPO:    'vladklucar-cloud/myserver-launcher',
};

let win;
let gameRunning = false;

// ── Шляхи ────────────────────────────────────────────────────
function getMCDir(customPath) {
  if (customPath && customPath.trim()) return customPath.trim();
  if (process.platform === 'win32')  return path.join(process.env.APPDATA, '.minecraft');
  if (process.platform === 'darwin') return path.join(process.env.HOME, 'Library', 'Application Support', 'minecraft');
  return path.join(process.env.HOME, '.minecraft');
}

// ── SHA1 ─────────────────────────────────────────────────────
async function fileSha1(filePath) {
  const data = await fs.readFile(filePath);
  return crypto.createHash('sha1').update(data).digest('hex');
}

// ── Завантажити файл (node-fetch + retry + sha1) ─────────────
async function downloadFile(url, dest, onProgress, sha1 = null, retries = 3) {
  if (sha1 && await fs.pathExists(dest)) {
    if ((await fileSha1(dest)) === sha1) return;
  }
  await fs.ensureDir(path.dirname(dest));
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const resp = await fetch(url);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${url}`);
      const total  = parseInt(resp.headers.get('content-length') || '0');
      let received = 0;
      const chunks = [];
      for await (const chunk of resp.body) {
        chunks.push(chunk);
        received += chunk.length;
        if (total && onProgress) onProgress(received, total);
      }
      const buf = Buffer.concat(chunks);
      if (sha1) {
        const got = crypto.createHash('sha1').update(buf).digest('hex');
        if (got !== sha1) throw new Error(`SHA1 mismatch`);
      }
      await fs.outputFile(dest, buf);
      return;
    } catch (err) {
      if (attempt === retries) throw err;
      await new Promise(r => setTimeout(r, 1000 * attempt));
    }
  }
}

function send(channel, data) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, data);
}

// ═════════════════════════════════════════════════════════════
//  АВТО-УСТАНОВКА JAVA (Adoptium Temurin 21)
// ═════════════════════════════════════════════════════════════
async function getJavaVersion(javaExe) {
  return new Promise(res => {
    require('child_process').execFile(javaExe, ['-version'], { timeout: 5000 }, (err, stdout, stderr) => {
      if (err) return res(null);
      const out = (stderr || stdout || '').toString();
      // "java version "1.8.0_461"" → 8
      // "openjdk version "21.0.7"" → 21
      const m = out.match(/version "(?:1\.)?(\d+)/);
      res(m ? parseInt(m[1]) : null);
    });
  });
}

async function findJava() {
  // 1. Перевіряємо збережений шлях (userData/java) — наш скачаний JRE
  const javaDir  = path.join(app.getPath('userData'), 'java');
  const javaExe  = process.platform === 'win32'
    ? path.join(javaDir, 'bin', 'java.exe')
    : path.join(javaDir, 'bin', 'java');
  if (await fs.pathExists(javaExe)) {
    const ver = await getJavaVersion(javaExe);
    if (ver && ver >= 17) return javaExe;
    // Якщо наш JRE якийсь кривий — видаляємо і перескачаємо
    await fs.remove(javaDir).catch(() => {});
  }

  // 2. Пробуємо системну java — але тільки якщо версія >= 17
  try {
    const ver = await getJavaVersion('java');
    if (ver && ver >= 17) return 'java';
    if (ver) send('java-wrong-version', { found: ver, required: 21 });
  } catch {}

  // 3. Шукаємо в типових місцях встановлення
  const candidates = [];
  if (process.platform === 'win32') {
    const bases = [
      process.env['JAVA_HOME'],
      'C:\\Program Files\\Java',
      'C:\\Program Files\\Eclipse Adoptium',
      'C:\\Program Files\\Microsoft',
      'C:\\Program Files\\BellSoft',
    ].filter(Boolean);
    for (const base of bases) {
      try {
        const dirs = await fs.readdir(base);
        for (const d of dirs) {
          if (/jdk|jre/i.test(d)) candidates.push(path.join(base, d, 'bin', 'java.exe'));
        }
      } catch {}
    }
  } else if (process.platform === 'darwin') {
    candidates.push('/Library/Java/JavaVirtualMachines');
  } else {
    candidates.push('/usr/lib/jvm/java-21-openjdk-amd64/bin/java',
                    '/usr/lib/jvm/temurin-21/bin/java');
  }

  for (const c of candidates) {
    if (await fs.pathExists(c)) {
      const ver = await getJavaVersion(c);
      if (ver && ver >= 17) return c;
    }
  }

  return null; // треба встановити
}

async function installJava(onLog, onProgress) {
  // Adoptium Temurin 21 API
  const JAVA_VERSION = '21';
  const platform = { win32: 'windows', darwin: 'mac', linux: 'linux' }[process.platform] || 'linux';
  const arch      = process.arch === 'x64' ? 'x64' : 'aarch64';
  const ext       = process.platform === 'win32' ? 'zip' : 'tar.gz';

  onLog(`☕ Визначення платформи: ${platform}/${arch}`);

  // Adoptium API для отримання посилання на актуальний реліз
  const apiUrl = `https://api.adoptium.net/v3/assets/latest/${JAVA_VERSION}/hotspot?architecture=${arch}&image_type=jre&os=${platform}&vendor=eclipse`;
  onLog(`🔍 Пошук JRE ${JAVA_VERSION} (${platform}/${arch})...`);

  let releaseInfo;
  try {
    const resp = await fetch(apiUrl);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    if (!data?.length) throw new Error('Немає доступних релізів');
    releaseInfo = data[0];
  } catch (err) {
    throw new Error(`Не вдалось отримати інформацію про Java: ${err.message}`);
  }

  const downloadUrl  = releaseInfo.binary.package.link;
  const fileSize     = releaseInfo.binary.package.size;
  const javaVersion  = releaseInfo.release_name;

  onLog(`⬇ Завантаження ${javaVersion} (${(fileSize / 1024 / 1024).toFixed(0)} МБ)...`);

  const tmpFile = path.join(app.getPath('temp'), `java-installer.${ext}`);
  await downloadFile(downloadUrl, tmpFile, (recv, total) => {
    const pct = Math.round((recv / total) * 70);
    onProgress({ text: `⬇ Java ${javaVersion}: ${(recv/1024/1024).toFixed(1)}/${(total/1024/1024).toFixed(1)} МБ`, progress: pct });
  });

  onLog(`📦 Розпаковування...`);
  onProgress({ text: '📦 Розпаковування Java...', progress: 72 });

  const javaDir = path.join(app.getPath('userData'), 'java');
  await fs.remove(javaDir).catch(() => {});
  await fs.ensureDir(javaDir);

  if (process.platform === 'win32') {
    const extractZip = require('extract-zip');
    const tmpExtract = path.join(app.getPath('temp'), 'java-extract');
    await fs.remove(tmpExtract).catch(() => {});
    await extractZip(tmpFile, { dir: tmpExtract });
    // Adoptium розпаковується як jdk-21.x.x-xxx/  — переміщуємо вміст
    const entries = await fs.readdir(tmpExtract);
    const jdkRoot = path.join(tmpExtract, entries[0]);
    await fs.copy(jdkRoot, javaDir);
    await fs.remove(tmpExtract).catch(() => {});
  } else {
    // tar.gz на Linux/Mac
    await new Promise((res, rej) => {
      const tar = require('child_process').spawn('tar', ['-xzf', tmpFile, '-C', javaDir, '--strip-components=1']);
      tar.on('close', code => code === 0 ? res() : rej(new Error(`tar exit ${code}`)));
      tar.on('error', rej);
    });
  }

  await fs.remove(tmpFile).catch(() => {});

  const javaExe = process.platform === 'win32'
    ? path.join(javaDir, 'bin', 'java.exe')
    : path.join(javaDir, 'bin', 'java');

  if (!(await fs.pathExists(javaExe))) throw new Error('Java не знайдена після розпаковування');

  // На Linux/Mac — даємо права виконання
  if (process.platform !== 'win32') {
    await fs.chmod(javaExe, '755');
  }

  onLog(`✅ Java ${javaVersion} встановлена: ${javaExe}`);
  onProgress({ text: `✅ Java ${javaVersion} встановлена!`, progress: 100 });
  return javaExe;
}

// IPC: перевірка + установка Java
ipcMain.handle('check-java', async () => {
  const p = await findJava();
  return { found: !!p, path: p };
});

ipcMain.handle('install-java', async (event) => {
  const onLog  = t => event.sender.send('java-install-log',      t);
  const onProg = d => event.sender.send('java-install-progress', d);
  try {
    const javaExe = await installJava(onLog, onProg);
    return { success: true, path: javaExe };
  } catch (err) {
    onLog(`❌ ${err.message}`);
    return { success: false, error: err.message };
  }
});

// ═════════════════════════════════════════════════════════════
//  АВТООНОВЛЕННЯ ЛАУНЧЕРА (electron-updater)
// ═════════════════════════════════════════════════════════════
let autoUpdater;
try {
  autoUpdater = require('electron-updater').autoUpdater;
  autoUpdater.autoDownload    = false; // Завантажуємо тільки після згоди користувача
  autoUpdater.autoInstallOnAppQuit = true; // Встановлюємо при наступному закритті

  autoUpdater.on('update-available', (info) => {
    send('launcher-update-available', {
      version: info.version,
      current: app.getVersion(),
      notes:   info.releaseNotes || '',
    });
  });

  autoUpdater.on('download-progress', (progress) => {
    send('launcher-download-progress', {
      percent:    Math.round(progress.percent),
      transferred: progress.transferred,
      total:      progress.total,
      speed:      progress.bytesPerSecond,
    });
  });

  autoUpdater.on('update-downloaded', () => {
    send('launcher-update-ready', {});
  });

  autoUpdater.on('error', (err) => {
    send('launcher-update-error', err.message);
  });
} catch (e) {
  // electron-updater не доступний (dev режим)
  autoUpdater = null;
}

ipcMain.handle('check-launcher-update', async () => {
  if (!autoUpdater) return null;
  try { await autoUpdater.checkForUpdates(); return true; }
  catch { return null; }
});

ipcMain.handle('download-launcher-update', async () => {
  if (!autoUpdater) return false;
  try { await autoUpdater.downloadUpdate(); return true; }
  catch (err) { send('launcher-update-error', err.message); return false; }
});

ipcMain.handle('install-launcher-update', () => {
  if (autoUpdater) autoUpdater.quitAndInstall();
});

// ═════════════════════════════════════════════════════════════
//  ВСТАНОВЛЕННЯ MINECRAFT + NEOFORGE
// ═════════════════════════════════════════════════════════════
// ── Власна реалізація встановлення Minecraft (без undici) ────
async function installMinecraft(mcVersion, rootDir, onProgress) {
  const RESOURCES_URL  = 'https://resources.download.minecraft.net';
  const VERSION_MANIFEST = 'https://launchermeta.mojang.com/mc/game/version_manifest_v2.json';

  // 1. Отримуємо маніфест версій
  onProgress({ phase: 'list', text: '📋 Отримання списку версій Minecraft...', progress: 2 });
  const manifest = await fetch(VERSION_MANIFEST).then(r => r.json());
  const verMeta  = manifest.versions.find(v => v.id === mcVersion);
  if (!verMeta) throw new Error(`Версія Minecraft ${mcVersion} не знайдена`);

  // 2. Завантажуємо version.json
  onProgress({ phase: 'json', text: `⬇ Завантаження version.json...`, progress: 4 });
  const verJson = await fetch(verMeta.url).then(r => r.json());
  const verDir  = path.join(rootDir, 'versions', mcVersion);
  await fs.ensureDir(verDir);
  await fs.writeJson(path.join(verDir, `${mcVersion}.json`), verJson);

  // 3. Завантажуємо minecraft.jar
  onProgress({ phase: 'jar', text: `⬇ Завантаження minecraft.jar...`, progress: 6 });
  const jarUrl  = verJson.downloads?.client?.url;
  const jarSha1 = verJson.downloads?.client?.sha1;
  const jarDest = path.join(verDir, `${mcVersion}.jar`);
  if (jarUrl) {
    await downloadFile(jarUrl, jarDest, (recv, total) => {
      const pct = Math.round(6 + (recv / total) * 24);
      onProgress({ phase: 'jar', text: `⬇ minecraft.jar (${(recv/1024/1024).toFixed(1)}/${(total/1024/1024).toFixed(1)} МБ)`, progress: pct });
    }, jarSha1);
  }

  // 4. Завантажуємо бібліотеки
  onProgress({ phase: 'libs', text: '📚 Завантаження бібліотек...', progress: 30 });
  const libs = (verJson.libraries || []).filter(lib => {
    if (!lib.rules) return true;
    return lib.rules.every(rule => {
      const osName = { win32: 'windows', darwin: 'osx', linux: 'linux' }[process.platform];
      if (rule.os) return (rule.action === 'allow') === (rule.os.name === osName);
      return rule.action === 'allow';
    });
  });

  for (let i = 0; i < libs.length; i++) {
    const lib  = libs[i];
    const art  = lib.downloads?.artifact;
    if (!art?.url) continue;
    const dest = path.join(rootDir, 'libraries', art.path);
    const pct  = Math.round(30 + (i / libs.length) * 35);
    onProgress({ phase: 'libs', text: `📚 ${lib.name} (${i+1}/${libs.length})`, progress: pct });
    await downloadFile(art.url, dest, null, art.sha1).catch(() => {});
  }

  // 5. Завантажуємо asset index
  onProgress({ phase: 'assets', text: '🖼 Завантаження індексу ресурсів...', progress: 65 });
  const assetIndex = verJson.assetIndex;
  const assetDir   = path.join(rootDir, 'assets');
  const indexDir   = path.join(assetDir, 'indexes');
  await fs.ensureDir(indexDir);
  const assetIndexData = await fetch(assetIndex.url).then(r => r.json());
  await fs.writeJson(path.join(indexDir, `${assetIndex.id}.json`), assetIndexData);

  // 6. Завантажуємо ресурси
  const objects = Object.entries(assetIndexData.objects || {});
  const objDir  = path.join(assetDir, 'objects');
  let downloaded = 0;

  // Завантажуємо паралельно по 10
  const chunks = [];
  for (let i = 0; i < objects.length; i += 10) chunks.push(objects.slice(i, i + 10));

  for (const chunk of chunks) {
    await Promise.all(chunk.map(async ([name, { hash, size }]) => {
      const prefix = hash.slice(0, 2);
      const dest   = path.join(objDir, prefix, hash);
      const url    = `${RESOURCES_URL}/${prefix}/${hash}`;
      await downloadFile(url, dest, null, hash).catch(() => {});
      downloaded++;
    }));
    const pct = Math.round(65 + (downloaded / objects.length) * 30);
    onProgress({ phase: 'assets', text: `🖼 Ресурси: ${downloaded}/${objects.length}`, progress: pct });
  }

  onProgress({ phase: 'mc-done', text: `✅ Minecraft ${mcVersion} встановлено!`, progress: 95 });
}

async function installNeoForge(version, rootDir, javaPath, onLog) {
  const url = `https://maven.neoforged.net/releases/net/neoforged/neoforge/${version}/neoforge-${version}-installer.jar`;
  const jar = path.join(app.getPath('temp'), `neoforge-${version}-installer.jar`);
  onLog(`⬇ Завантаження інсталятора NeoForge ${version}...`);
  await downloadFile(url, jar);
  onLog(`⚙ Встановлюємо NeoForge в: ${rootDir}`);
  onLog(`⚙ Це може зайняти кілька хвилин...`);
  await fs.ensureDir(rootDir);

  // NeoForge installer вимагає launcher_profiles.json — створюємо фейковий
  const profilesFile = path.join(rootDir, 'launcher_profiles.json');
  if (!(await fs.pathExists(profilesFile))) {
    onLog(`📝 Створюємо launcher_profiles.json...`);
    await fs.writeJson(profilesFile, {
      profiles: {
        default: {
          name: 'Default',
          type: 'latest-release',
          created: new Date().toISOString(),
          lastUsed: new Date().toISOString(),
          icon: 'Grass',
        }
      },
      settings: { enableSnapshots: false, enableAdvanced: false },
      version: 3,
    });
  }

  return new Promise((resolve, reject) => {
    const java = javaPath || 'java';
    const args = ['-jar', jar, '--installClient', rootDir];
    onLog(`☕ Java: ${java}`);
    onLog(`📁 Ціль: ${rootDir}`);

    const proc = execFile(java, args, {
      cwd: rootDir,
      env: { ...process.env, JAVA_HOME: path.dirname(path.dirname(java)) }
    });
    proc.stdout?.on('data', d => {
      const line = d.toString().trim();
      if (line) onLog(line);
    });
    proc.stderr?.on('data', d => {
      const line = d.toString().trim();
      if (line) onLog(line);
    });
    proc.on('close', code => {
      fs.remove(jar).catch(() => {});
      if (code === 0) {
        resolve();
      } else {
        // Перевіряємо чи все ж встановилось попри код помилки
        const profile = `neoforge-${version}`;
        const vJson = path.join(rootDir, 'versions', profile, `${profile}.json`);
        fs.pathExists(vJson).then(exists => {
          if (exists) {
            onLog(`⚠ Інсталятор завершився з кодом ${code}, але файли знайдено — продовжуємо`);
            resolve();
          } else {
            reject(new Error(`NeoForge installer: код ${code}. Спробуй запустити офіційний лаунчер Minecraft один раз, потім повтори.`));
          }
        });
      }
    });
    proc.on('error', reject);
  });
}

// Ручна установка з UI
ipcMain.handle('install-minecraft', async (event, { mcVersion, nfVersion, settings }) => {
  const s       = settings || {};
  const rootDir = getMCDir(s.installPath);
  const java    = s.javaPath || 'java';
  const onProg  = d  => send('install-progress', d);
  const onLog   = t  => send('install-progress', { phase: 'log', text: t, progress: -1 });

  try {
    // Авто-пошук Java якщо не задано
    if (!java) {
      onLog(`🔍 Пошук Java...`);
      java = await findJava();
    }
    if (!java) {
      onProg({ phase: 'error', text: '❌ Java не знайдена. Встановіть Java через лаунчер.', progress: 0 });
      return { success: false, error: 'java-not-found' };
    }
    onLog(`☕ Java: ${java}`);

    const mcJar = path.join(rootDir, 'versions', mcVersion, `${mcVersion}.jar`);
    if (!(await fs.pathExists(mcJar))) {
      onProg({ phase: 'start', text: `🎮 Встановлення Minecraft ${mcVersion}...`, progress: 0 });
      await installMinecraft(mcVersion, rootDir, onProg);
    } else {
      onProg({ phase: 'mc-done', text: `✅ Minecraft ${mcVersion} вже встановлений`, progress: 95 });
    }

    const nfVer       = nfVersion || CONFIG.NEOFORGE_VERSION;
    const profile     = `neoforge-${nfVer}`;
    const versionJson = path.join(rootDir, 'versions', profile, `${profile}.json`);
    if (!(await fs.pathExists(versionJson))) {
      onProg({ phase: 'neoforge', text: `⚙ Встановлення NeoForge ${nfVer}...`, progress: 95 });
      await installNeoForge(nfVer, rootDir, java, onLog);
    }

    onProg({ phase: 'done', text: '✅ Все встановлено! Можна грати.', progress: 100 });
    return { success: true };
  } catch (err) {
    onProg({ phase: 'error', text: `❌ ${err.message}`, progress: 0 });
    return { success: false, error: err.message };
  }
});

// ═════════════════════════════════════════════════════════════
//  СИНХРОНІЗАЦІЯ МОДІВ
// ═════════════════════════════════════════════════════════════
async function syncMods(force = false, settings = {}) {
  send('sync-status', { phase: 'check', text: 'Перевірка оновлень...', progress: 2 });
  const rootDir = getMCDir(settings.installPath);
  const modsDir = path.join(rootDir, 'mods');

  let modpack;
  try {
    const resp = await fetch(CONFIG.MODPACK_URL);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    modpack = await resp.json();
  } catch (err) {
    send('sync-status', { phase: 'error', text: `❌ Немає з'єднання: ${err.message}`, progress: 0 });
    return { success: false, error: err.message };
  }

  const cacheFile = path.join(app.getPath('userData'), 'modpack-cache.json');
  let cached = null;
  try { cached = await fs.readJson(cacheFile); } catch {}

  if (!force && cached && cached.version === modpack.version) {
    send('sync-status', { phase: 'verify', text: '🔎 Перевірка файлів...', progress: 15 });
    await fs.ensureDir(modsDir);
    const broken = [];
    for (const mod of modpack.mods) {
      const dest = path.join(modsDir, mod.filename);
      if (!(await fs.pathExists(dest))) { broken.push(mod); continue; }
      if (mod.sha1 && (await fileSha1(dest)) !== mod.sha1) broken.push(mod);
    }
    if (broken.length === 0) {
      send('sync-status', { phase: 'done', text: '✅ Все актуально!', progress: 100 });
      return { success: true, modpack };
    }
    send('sync-status', { phase: 'repair', text: `🔧 Відновлення ${broken.length} файлів...`, progress: 20 });
    await downloadModsList(broken, modsDir, 20, 100);
    await fs.writeJson(cacheFile, modpack);
    send('sync-status', { phase: 'done', text: '✅ Файли відновлено!', progress: 100 });
    return { success: true, modpack };
  }

  send('sync-status', {
    phase: 'update',
    text:  cached ? `🔄 Оновлення ${cached.version} → ${modpack.version}` : `📦 Встановлення ${modpack.version}`,
    progress: 5
  });
  await fs.ensureDir(modsDir);

  // Видаляємо моди яких немає в новій версії
  if (cached?.mods) {
    const newSet   = new Set(modpack.mods.map(m => m.filename));
    const toRemove = cached.mods.filter(m => !newSet.has(m.filename));
    if (toRemove.length > 0) {
      send('sync-status', { phase: 'cleanup', text: `🗑 Видалення ${toRemove.length} старих модів...`, progress: 8 });
      for (const old of toRemove) {
        const p = path.join(modsDir, old.filename);
        if (await fs.pathExists(p)) {
          await fs.remove(p);
          send('sync-status', { phase: 'cleanup', text: `🗑 Видалено: ${old.filename}`, progress: 8 });
        }
      }
    }
  }

  const toDownload = [];
  for (const mod of modpack.mods) {
    const dest = path.join(modsDir, mod.filename);
    if (!(await fs.pathExists(dest))) { toDownload.push(mod); continue; }
    if (mod.sha1 && (await fileSha1(dest)) !== mod.sha1) toDownload.push(mod);
  }
  if (toDownload.length > 0) await downloadModsList(toDownload, modsDir, 10, 95);

  await fs.writeJson(cacheFile, modpack);
  send('sync-status', { phase: 'done', text: `✅ ${modpack.name} ${modpack.version} готовий!`, progress: 100 });
  return { success: true, modpack };
}

async function downloadModsList(mods, modsDir, pStart, pEnd) {
  const range = pEnd - pStart;
  for (let i = 0; i < mods.length; i++) {
    const mod  = mods[i];
    const dest = path.join(modsDir, mod.filename);
    try {
      await downloadFile(mod.url, dest,
        (recv, total) => {
          send('sync-status', {
            phase: 'download',
            text:  `⬇ ${mod.name || mod.filename} (${i + 1}/${mods.length})`,
            progress: Math.round(pStart + ((i + recv / total) / mods.length) * range)
          });
        },
        mod.sha1 || null
      );
    } catch (err) {
      send('sync-status', { phase: 'warn', text: `⚠ Пропущено: ${mod.filename} — ${err.message}`, progress: -1 });
    }
  }
}

// ═════════════════════════════════════════════════════════════
//  ЗАПУСК ГРИ
// ═════════════════════════════════════════════════════════════
ipcMain.handle('launch-game', async (event, { auth, modpack, settings }) => {
  if (gameRunning) return { success: false, error: 'Гра вже запущена!' };

  const log = msg => { const s = String(msg).trim(); if (s) event.sender.send('game-log', s); };

  const s       = settings || {};
  const rootDir = getMCDir(s.installPath);
  const mc      = modpack?.minecraft     || CONFIG.MC_VERSION;
  const nfVer   = modpack?.loaderVersion || CONFIG.NEOFORGE_VERSION;
  const profile = `neoforge-${nfVer}`;

  // ── Авто-пошук Java ───────────────────────────────────────
  let java = s.javaPath || null;
  if (!java) {
    log(`🔍 Пошук Java...`);
    java = await findJava();
  }
  if (!java) {
    // Перевіряємо чи є стара java щоб показати правильне повідомлення
    const sysVer = await getJavaVersion('java').catch(() => null);
    if (sysVer && sysVer < 17) {
      event.sender.send('java-wrong-version', { found: sysVer, required: 21 });
    } else {
      event.sender.send('java-not-found', {});
    }
    return { success: false, error: 'java-not-found' };
  }

  log(`📁 Папка гри: ${rootDir}`);
  log(`☕ Java: ${java}`);
  log(`🎮 Профіль: ${profile}`);

  // Перевіряємо наявність Minecraft і NeoForge
  const mcJar       = path.join(rootDir, 'versions', mc, `${mc}.jar`);
  const versionJson = path.join(rootDir, 'versions', profile, `${profile}.json`);

  if (!(await fs.pathExists(mcJar)) || !(await fs.pathExists(versionJson))) {
    log(`⚙ Minecraft або NeoForge не знайдено — починаємо встановлення...`);
    event.sender.send('install-needed', {
      needsMC: !(await fs.pathExists(mcJar)),
      needsNF: !(await fs.pathExists(versionJson)),
      mc, nfVer
    });
    return { success: false, error: 'install-needed' };
  }

  try {
    gameRunning = true;
    log(`🚀 Генерація аргументів...`);

    // ── Безпечне визначення RAM ───────────────────────────────
    const os = require('os');
    const totalRamGB  = Math.floor(os.totalmem() / 1024 / 1024 / 1024);
    const freeRamGB   = Math.floor(os.freemem()  / 1024 / 1024 / 1024);
    const requestedGB = s.ramMax || 2;

    // Максимум: не більше 75% вільної RAM і не більше (totalRam - 2GB)
    const safeMaxGB = Math.max(1, Math.min(requestedGB, Math.floor(freeRamGB * 0.75), totalRamGB - 2));
    if (safeMaxGB < requestedGB) {
      log(`⚠ Запитано ${requestedGB}G RAM, але доступно лише ~${freeRamGB}G вільних. Виділяємо ${safeMaxGB}G.`);
      event.sender.send('ram-warning', { requested: requestedGB, safe: safeMaxGB, total: totalRamGB, free: freeRamGB });
    }
    const safeMinGB = Math.min(s.ramMin || 1, safeMaxGB);

    const launchOptions = {
      gamePath:    rootDir,
      javaPath:    java,
      version:     profile,
      gameProfile: { id: auth.uuid || '00000000000000000000000000000000', name: auth.name || 'Player' },
      accessToken: auth.access_token || '0',
      minMemory:   safeMinGB * 1024,
      maxMemory:   safeMaxGB * 1024,
    };

    const rawArgs = await generateArguments(launchOptions);
    const javaExe = rawArgs.shift();

    // Виправлення бага @xmcl/core — дублюємо прапор для кожного "голого" значення
    const REPEAT_FLAGS  = new Set(['--add-opens', '--add-exports', '--add-reads']);
    const isModuleValue = a => !a.startsWith('-') && a.includes('/') && a.includes('=') && !a.includes('\\') && !a.includes(';');
    const fixedArgs = [];
    let lastFlag = null;
    for (const arg of rawArgs) {
      if (REPEAT_FLAGS.has(arg)) { lastFlag = arg; fixedArgs.push(arg); }
      else if (lastFlag && isModuleValue(arg)) {
        if (!REPEAT_FLAGS.has(fixedArgs[fixedArgs.length - 1])) fixedArgs.push(lastFlag);
        fixedArgs.push(arg);
      } else {
        if (!REPEAT_FLAGS.has(arg)) lastFlag = null;
        fixedArgs.push(arg);
      }
    }

    // ── Авто-підключення до сервера ───────────────────────────
    if (CONFIG.SERVER_IP) {
      const [serverHost, serverPort] = CONFIG.SERVER_IP.split(':');
      fixedArgs.push('--server', serverHost);
      if (serverPort) fixedArgs.push('--port', serverPort);
      log(`🌐 Авто-підключення: ${CONFIG.SERVER_IP}`);
    }

    // ── Перевірка версії Java ─────────────────────────────────
    await new Promise(res => {
      const vProc = require('child_process').execFile(javaExe, ['-version'], { timeout: 5000 }, (err, stdout, stderr) => {
        const out = (stderr || stdout || '').toString().trim().split('\n')[0];
        if (err) log(`⚠ Java перевірка: ${err.message}`);
        else {
          log(`☕ ${out}`);
          const m = out.match(/version "(?:1\.)?(\d+)/);
          const ver = m ? parseInt(m[1]) : 0;
          if (ver > 0 && ver < 17) {
            log(`❌ Java ${ver} — занадто стара! NeoForge 1.21 потребує Java 21+`, 'err');
          }
        }
        res();
      });
    });

    // ── Записуємо сервер в servers.dat ───────────────────────
    if (CONFIG.SERVER_IP) {
      try {
        await ensureServerInList(rootDir, CONFIG.LAUNCHER_NAME + ' Server', CONFIG.SERVER_IP);
        log(`📋 Сервер ${CONFIG.SERVER_IP} додано до списку серверів`);
      } catch (e) {
        log(`⚠ Не вдалось записати servers.dat: ${e.message}`);
      }
    }

    log(`✅ Готово (${fixedArgs.length} аргументів). Запускаємо...`);
    log(`🔧 CMD: ${javaExe} ${fixedArgs.slice(0, 5).join(' ')} ...`);

    const proc = spawn(javaExe, fixedArgs, {
      cwd:      rootDir,
      detached: false,
      stdio:    ['ignore', 'pipe', 'pipe'],
    });
    proc.stdout?.on('data', b => log(b.toString()));
    proc.stderr?.on('data', b => {
      const line = b.toString().trim();
      if (line) log(`[ERR] ${line}`);
    });
    proc.on('error', err => {
      log(`❌ Не вдалось запустити процес: ${err.message}`);
      gameRunning = false;
      win?.show();
      event.sender.send('game-closed', -1);
      ipcMain.emit('game-state-changed');
    });
    proc.on('close', code => {
      log(`🔴 Гра завершена (код ${code})`);
      gameRunning = false;
      // Повертаємо лаунчер
      win?.show();
      win?.focus();
      if (tray) tray.setToolTip(CONFIG.LAUNCHER_NAME);
      event.sender.send('game-closed', code);
      ipcMain.emit('game-state-changed');
    });

    // Ховаємо лаунчер поки грає
    setTimeout(() => {
      if (gameRunning) {
        win?.hide();
        tray?.setToolTip(`${CONFIG.LAUNCHER_NAME} — гра запущена`);
        ipcMain.emit('game-state-changed');
      }
    }, 3000); // 3с щоб гра встигла відкритись

    return { success: true };
  } catch (err) {
    gameRunning = false;
    log(`❌ ${err.message}`);
    return { success: false, error: err.message };
  }
});

// ═════════════════════════════════════════════════════════════
//  АВТОРИЗАЦІЯ
// ═════════════════════════════════════════════════════════════
ipcMain.handle('auth-offline', async (_, username) => {
  const hash = crypto.createHash('md5').update('OfflinePlayer:' + username).digest('hex');
  const uuid = `${hash.slice(0,8)}-${hash.slice(8,12)}-3${hash.slice(13,16)}-8${hash.slice(17,20)}-${hash.slice(20,32)}`;
  return {
    success: true,
    auth:    { access_token: uuid, client_token: uuid, uuid, name: username, user_properties: '{}' },
    profile: { name: username, uuid },
  };
});

// ═════════════════════════════════════════════════════════════
//  ELECTRON BOOTSTRAP
// ═════════════════════════════════════════════════════════════
//  ВІКНО + ТРЕЙ
// ═════════════════════════════════════════════════════════════
const { Tray, Menu, nativeImage } = require('electron');
let tray = null;

function createTray() {
  let icon;
  const icoPath = path.join(__dirname, 'assets', 'icon.ico');
  const pngPath = path.join(__dirname, 'assets', 'icon.png');

  try {
    if (process.platform === 'win32' && require('fs').existsSync(icoPath)) {
      // Windows — беремо .ico напряму (найкраща якість у треї)
      icon = nativeImage.createFromPath(icoPath);
    } else if (require('fs').existsSync(pngPath)) {
      // Linux/Mac або якщо .ico немає — png, ресайз під трей
      const size = process.platform === 'darwin' ? 18 : 16;
      icon = nativeImage.createFromPath(pngPath).resize({ width: size, height: size });
    } else {
      icon = nativeImage.createEmpty();
    }
  } catch {
    icon = nativeImage.createEmpty();
  }

  tray = new Tray(icon);
  tray.setToolTip(CONFIG.LAUNCHER_NAME);

  const buildMenu = () => Menu.buildFromTemplate([
    {
      label: gameRunning ? '🎮 Гра запущена...' : `${CONFIG.LAUNCHER_NAME}`,
      enabled: false,
    },
    { type: 'separator' },
    {
      label: '🗔 Відкрити лаунчер',
      click: () => { win.show(); win.focus(); }
    },
    {
      label: '❌ Вийти',
      click: () => app.quit()
    },
  ]);

  tray.setContextMenu(buildMenu());

  // Клік по іконці — відкриває/ховає вікно
  tray.on('click', () => {
    if (win.isVisible()) {
      win.hide();
    } else {
      win.show();
      win.focus();
    }
  });

  // Оновлюємо меню при зміні стану гри
  const refreshMenu = () => tray?.setContextMenu(buildMenu());
  ipcMain.on('game-state-changed', refreshMenu);

  return tray;
}

function getAppIcon() {
  const icoPath = path.join(__dirname, 'assets', 'icon.ico');
  const pngPath = path.join(__dirname, 'assets', 'icon.png');
  if (process.platform === 'win32' && require('fs').existsSync(icoPath)) return icoPath;
  return pngPath;
}

function createWindow() {
  win = new BrowserWindow({
    width: 940, height: 580,
    minWidth: 860, minHeight: 540,
    frame: false,
    backgroundColor: '#080c0a',
    icon: getAppIcon(),
    webPreferences: { nodeIntegration: true, contextIsolation: false }
  });
  win.loadFile('index.html');
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });

  // Закриття хрестиком → ховаємо в трей (не виходимо)
  win.on('close', e => {
    if (!app.isQuitting) {
      e.preventDefault();
      win.hide();
      if (process.platform === 'darwin') app.dock?.hide();
    }
  });

  win.webContents.once('did-finish-load', async () => {
    const f = path.join(app.getPath('userData'), 'settings.json');
    let settings = {};
    try { settings = await fs.readJson(f); } catch {}
    setTimeout(() => syncMods(false, settings), 1000);

    setTimeout(() => {
      if (autoUpdater) autoUpdater.checkForUpdates().catch(() => {});
    }, 3000);
  });
}

app.whenReady().then(() => {
  createWindow();
  createTray();
});

app.on('before-quit', () => { app.isQuitting = true; });
app.on('window-all-closed', () => { /* не виходимо — живемо в треї */ });
app.on('activate', () => { win?.show(); }); // macOS dock клік

ipcMain.on('window-minimize', () => win.minimize());
ipcMain.on('window-close',    () => win.hide());   // хрестик → трей
ipcMain.on('window-maximize', () => win.isMaximized() ? win.unmaximize() : win.maximize());

ipcMain.handle('sync-mods', async (_, force) => {
  const f = path.join(app.getPath('userData'), 'settings.json');
  let settings = {};
  try { settings = await fs.readJson(f); } catch {}
  return syncMods(force, settings);
});
ipcMain.handle('get-config',         () => CONFIG);
ipcMain.handle('get-ram-info', () => {
  const os = require('os');
  return {
    total: Math.floor(os.totalmem() / 1024 / 1024 / 1024),
    free:  Math.floor(os.freemem()  / 1024 / 1024 / 1024),
  };
});

// Діагностика: повертає версію Java і перевіряє шлях
ipcMain.handle('diagnose-java', async (_, javaPath) => {
  const exe = javaPath || await findJava() || 'java';
  return new Promise(res => {
    require('child_process').execFile(exe, ['-version'], { timeout: 5000 }, (err, stdout, stderr) => {
      res({
        exe,
        version: (stderr || stdout || '').toString().trim(),
        error:   err ? err.message : null,
      });
    });
  });
});
ipcMain.handle('get-news', async () => {
  if (!CONFIG.NEWS_URL) return null;
  try {
    const resp = await fetch(CONFIG.NEWS_URL);
    if (!resp.ok) return null;
    return await resp.json();
  } catch { return null; }
});
ipcMain.handle('get-cached-modpack', async () => {
  try { return await fs.readJson(path.join(app.getPath('userData'), 'modpack-cache.json')); }
  catch { return null; }
});
ipcMain.handle('save-settings', async (_, s) => {
  await fs.writeJson(path.join(app.getPath('userData'), 'settings.json'), s);
  return true;
});
ipcMain.handle('load-settings', async () => {
  try { return await fs.readJson(path.join(app.getPath('userData'), 'settings.json')); }
  catch { return { ramMin: 2, ramMax: 4, javaPath: null, installPath: null }; }
});