'use strict';

const { EventEmitter } = require('events');
const serverEvents = new EventEmitter();

// Exported API — main.js calls start() explicitly after user configures port
module.exports = {
  events:     serverEvents,
  start:      startServer,
  restart:    restartServer,
  stop:       stopServer,
  getConfig:  () => config,
  saveConfig: saveConfig,
};

const express = require('express');
const multer  = require('multer');
const WebSocket = require('ws');
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, exec, execFile } = require('child_process');
const cors = require('cors');
const axios = require('axios');
const crypto = require('crypto');
const ffmpegPath = (() => { try { return require('ffmpeg-static'); } catch { return null; } })();

// Writable user-data dir (set by electron/main.js before require; falls back to __dirname in dev)
const USER_DATA = process.env.DISGUISE_CMS_USERDATA || __dirname;
// Auto-downloaded FFmpeg binary location (HAP-capable, managed by ensureHapFfmpeg)
const HAP_FFMPEG_DIR  = path.join(USER_DATA, 'ffmpeg');
const HAP_FFMPEG_PATH = path.join(HAP_FFMPEG_DIR, 'ffmpeg.exe');
// Service scripts must be unpacked out of app.asar to be executable
const SCRIPTS_DIR = __dirname.includes('app.asar')
  ? path.join(process.resourcesPath, 'app.asar.unpacked')
  : __dirname;

const THUMB_CACHE = path.join(USER_DATA, '.thumb-cache');
if (!fs.existsSync(THUMB_CACHE)) fs.mkdirSync(THUMB_CACHE, { recursive: true });

// ─── Config ──────────────────────────────────────────────────────────────────

const CONFIG_FILE = path.join(USER_DATA, 'config.json');
const DEFAULT_CONFIG = {
  nasPath: '',
  directorIp: '',
  directorPort: 80,
  serverPort: 3500
};

function loadConfig() {
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      return { ...DEFAULT_CONFIG, ...JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) };
    }
  } catch (e) {
    console.error('Failed to load config:', e.message);
  }
  return { ...DEFAULT_CONFIG };
}

function saveConfig(cfg) {
  try {
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2));
  } catch (e) {
    console.error('Failed to save config:', e.message);
  }
}

let config = loadConfig();

// ─── Express + HTTP + WebSocket ───────────────────────────────────────────────

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ─── WebSocket broadcast ──────────────────────────────────────────────────────

function broadcast(data) {
  const msg = JSON.stringify(data);
  wss.clients.forEach(client => {
    if (client.readyState === WebSocket.OPEN) client.send(msg);
  });
}

wss.on('connection', ws => {
  ws.send(JSON.stringify({ type: 'connected', config: sanitiseConfig(config) }));
});

function sanitiseConfig(cfg) {
  return {
    nasPath:        cfg.nasPath,
    directorIp:     cfg.directorIp,
    directorPort:   cfg.directorPort,
    serverPort:     cfg.serverPort,
    ffmpegConvPath: cfg.ffmpegConvPath || ''
  };
}

// ─── Multer – dynamic destination so NAS path changes are picked up live ──────

const storage = multer.diskStorage({
  destination(req, file, cb) {
    const nasRoot = config.nasPath;
    if (!nasRoot) return cb(new Error('NAS path not configured'));

    const sub    = req.body.subfolder || req.query.subfolder || '';
    const relDir = req.body.relDir || '';
    const dest   = path.normalize(path.join(nasRoot, sub, relDir));
    if (!dest.startsWith(path.normalize(nasRoot))) return cb(new Error('Invalid path'));
    if (!fs.existsSync(dest)) fs.mkdirSync(dest, { recursive: true });
    cb(null, dest);
  },
  filename(req, file, cb) {
    const nasRoot = config.nasPath;
    const sub     = req.body.subfolder || req.query.subfolder || '';
    const relDir  = req.body.relDir || '';
    const dest    = path.join(nasRoot, sub, relDir, file.originalname);
    if (fs.existsSync(dest)) {
      const ext  = path.extname(file.originalname);
      const base = path.basename(file.originalname, ext);
      cb(null, `${base}_${Date.now()}${ext}`);
    } else {
      cb(null, file.originalname);
    }
  }
});

const upload = multer({ storage });

// ─── Config endpoints ─────────────────────────────────────────────────────────

app.get('/api/config', (req, res) => {
  res.json(sanitiseConfig(config));
});

app.post('/api/config', (req, res) => {
  config = { ...config, ...req.body };
  saveConfig(config);
  _hapFfmpegPath = null; // re-resolve on next conversion if ffmpegConvPath changed
  broadcast({ type: 'config_updated', config: sanitiseConfig(config) });
  res.json({ success: true, config: sanitiseConfig(config) });
});

// ─── FFmpeg HAP capability test (used by admin panel) ────────────────────────

app.get('/api/ffmpeg-check', (req, res) => {
  const bin = req.query.path || '';
  if (!bin) return res.json({ ok: false, error: 'No path provided' });
  if (!fs.existsSync(bin)) return res.json({ ok: false, error: 'File not found' });
  execFile(bin, ['-encoders', '-hide_banner'], { timeout: 8000 }, (err, stdout, stderr) => {
    const output = (stdout || stderr || '').toString();
    const hasHap = output.includes(' hap ');
    const versionMatch = output.match(/ffmpeg version (\S+)/i);
    res.json({ ok: hasHap, version: versionMatch ? versionMatch[1] : 'unknown', error: hasHap ? null : 'HAP encoder not found in this FFmpeg build' });
  });
});

// ─── FFmpeg auto-download status ─────────────────────────────────────────────

app.get('/api/ffmpeg-status', (req, res) => {
  const exists = fs.existsSync(HAP_FFMPEG_PATH);
  res.json({ ready: exists, downloading: _hapFfmpegDownloading, path: exists ? HAP_FFMPEG_PATH : null });
});

// ─── NAS file listing (supports subfolder via ?subfolder=relative/path) ──────

app.get('/api/files', (req, res) => {
  const nasRoot = config.nasPath;
  if (!nasRoot) return res.json({ files: [], folders: [], error: 'NAS path not configured' });

  // Prevent path traversal — subfolder must stay inside nasRoot
  const sub    = req.query.subfolder || '';
  const target = path.normalize(path.join(nasRoot, sub));
  if (!target.startsWith(path.normalize(nasRoot))) {
    return res.status(400).json({ error: 'Invalid path' });
  }

  try {
    const entries = fs.readdirSync(target, { withFileTypes: true });
    const folders = entries.filter(e => e.isDirectory()).map(e => e.name);
    const files   = entries.filter(e => e.isFile()).map(e => {
      const stat = fs.statSync(path.join(target, e.name));
      return { name: e.name, size: stat.size, modified: stat.mtime };
    });
    res.json({ files, folders, subfolder: sub });
  } catch (err) {
    res.json({ files: [], folders: [], error: err.message });
  }
});

// ─── File sizes (used by writing-detection) ──────────────────────────────────

app.get('/api/file-sizes', (req, res) => {
  const nasRoot = config.nasPath;
  if (!nasRoot) return res.json({});
  const sub    = req.query.subfolder || '';
  const target = path.normalize(path.join(nasRoot, sub));
  if (!target.startsWith(path.normalize(nasRoot))) return res.status(400).json({});
  try {
    const entries = fs.readdirSync(target, { withFileTypes: true });
    const sizes = {};
    for (const e of entries) {
      if (!e.isFile()) continue;
      try { sizes[e.name] = fs.statSync(path.join(target, e.name)).size; } catch {}
    }
    res.json(sizes);
  } catch { res.json({}); }
});

// ─── Thumbnail endpoint (serves image files from NAS path) ───────────────────

const IMAGE_EXTS = new Set(['.png','.jpg','.jpeg','.gif','.bmp','.webp','.tif','.tiff']);
const MIME = { '.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.gif':'image/gif',
               '.bmp':'image/bmp','.webp':'image/webp','.tif':'image/tiff','.tiff':'image/tiff' };

app.get('/api/thumbnail', (req, res) => {
  const { dir, name } = req.query;
  if (!name || !dir) return res.status(400).send('dir and name required');
  if (name.includes('..') || name.includes('/') || name.includes('\\')) return res.status(403).send('Forbidden');

  const target = path.join(dir, name);
  const ext = path.extname(name).toLowerCase();
  if (!IMAGE_EXTS.has(ext)) return res.status(415).send('Not an image');
  if (!fs.existsSync(target)) return res.status(404).send('Not found');

  res.setHeader('Content-Type', MIME[ext] || 'application/octet-stream');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  fs.createReadStream(target).pipe(res);
});

// ─── Video thumbnail endpoint ─────────────────────────────────────────────────

const VIDEO_THUMB_EXTS = new Set(['.mp4','.mov','.avi','.mkv','.wmv','.webm','.mxf','.m2ts','.ts','.mts','.r3d']);

app.get('/api/video-thumbnail', (req, res) => {
  if (!ffmpegPath) return res.status(503).send('ffmpeg not available');
  const { dir, name } = req.query;
  if (!name || !dir) return res.status(400).send('dir and name required');
  if (name.includes('..') || name.includes('/') || name.includes('\\')) return res.status(403).send('Forbidden');

  const ext = path.extname(name).toLowerCase();
  if (!VIDEO_THUMB_EXTS.has(ext)) return res.status(415).send('Not a video');

  const src = path.join(dir, name);
  if (!fs.existsSync(src)) return res.status(404).send('Not found');

  const cacheKey = crypto.createHash('md5').update(src).digest('hex');
  const cachePath = path.join(THUMB_CACHE, cacheKey + '.jpg');

  const serve = () => {
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    fs.createReadStream(cachePath).pipe(res);
  };

  if (fs.existsSync(cachePath)) return serve();

  execFile(ffmpegPath, [
    '-ss', '2', '-i', src,
    '-vframes', '1', '-q:v', '4',
    '-vf', 'scale=320:-1',
    '-y', cachePath
  ], { timeout: 15000 }, (err) => {
    if (err || !fs.existsSync(cachePath)) return res.status(500).send('Thumbnail generation failed');
    serve();
  });
});

// ─── Create folder inside NAS ─────────────────────────────────────────────────

app.post('/api/mkdir', (req, res) => {
  const nasRoot = config.nasPath;
  if (!nasRoot) return res.status(400).json({ error: 'NAS path not configured' });

  const { subfolder = '', name } = req.body;
  if (!name || /[\\/:*?"<>|]/.test(name)) {
    return res.status(400).json({ error: 'Invalid folder name' });
  }

  const target = path.normalize(path.join(nasRoot, subfolder, name));
  if (!target.startsWith(path.normalize(nasRoot))) {
    return res.status(400).json({ error: 'Invalid path' });
  }

  try {
    fs.mkdirSync(target, { recursive: true });
    broadcast({ type: 'folder_created', path: path.join(subfolder, name) });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Upload to NAS ────────────────────────────────────────────────────────────

app.post('/api/upload', (req, res) => {
  upload.array('files')(req, res, err => {
    if (err) return res.status(500).json({ error: err.message });
    if (!req.files || req.files.length === 0)
      return res.status(400).json({ error: 'No files provided' });

    const uploaded = req.files.map(f => ({ name: f.filename, size: f.size }));
    req.files.forEach(f => codecCache.delete(f.path));
    broadcast({ type: 'upload_complete', files: uploaded });
    res.json({ success: true, files: uploaded });
  });
});

// ─── Delete from NAS ─────────────────────────────────────────────────────────

app.delete('/api/files/:filename', (req, res) => {
  const nasRoot = config.nasPath;
  const sub     = req.query.subfolder || '';
  const fp      = path.normalize(path.join(nasRoot, sub, req.params.filename));
  if (!fp.startsWith(path.normalize(nasRoot))) return res.status(400).json({ error: 'Invalid path' });
  try {
    fs.unlinkSync(fp);
    codecCache.delete(fp);
    broadcast({ type: 'file_deleted', name: req.params.filename });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Directory browser (for NAS path selection in admin) ─────────────────────

app.get('/api/browse', (req, res) => {
  let dir = req.query.path || 'C:\\';
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    const dirs = entries
      .filter(e => e.isDirectory())
      .map(e => ({ name: e.name, path: path.join(dir, e.name) }));
    res.json({ current: dir, parent: path.dirname(dir), dirs });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ─── Robocopy transfer (NAS → machine) ───────────────────────────────────────

const activeTransfers = new Map();

app.post('/api/transfer', (req, res) => {
  const { targetPath, files, subfolder } = req.body;
  const nasRoot = config.nasPath;
  if (!nasRoot)    return res.status(400).json({ error: 'NAS path not configured' });
  if (!targetPath) return res.status(400).json({ error: 'Target path required' });

  // Source is NAS root or a subfolder within it
  const sourcePath = subfolder
    ? path.normalize(path.join(nasRoot, subfolder))
    : nasRoot;

  if (!sourcePath.startsWith(path.normalize(nasRoot))) {
    return res.status(400).json({ error: 'Invalid source path' });
  }

  const transferId = `tx_${Date.now()}`;

  // Count total files for progress tracking
  let totalFiles = 0;
  try {
    if (files && files.length > 0) {
      totalFiles = files.length;
    } else {
      totalFiles = fs.readdirSync(sourcePath).filter(f =>
        fs.statSync(path.join(sourcePath, f)).isFile()
      ).length;
    }
  } catch {}

  let args;
  if (files !== undefined && files !== null) {
    // Explicit file list supplied (Push Selected, or Push All after conversion)
    if (files.length === 0) {
      return res.status(400).json({ error: 'No files to transfer — all conversions may have failed' });
    }
    args = [sourcePath, targetPath, ...files, '/MT:8', '/W:1', '/R:2', '/NP', '/NDL'];
  } else {
    // No file list — mirror entire source folder (/MIR)
    args = [sourcePath, targetPath, '/MIR', '/MT:8', '/W:1', '/R:2', '/NP', '/NDL'];
  }

  broadcast({ type: 'transfer_start', id: transferId, source: sourcePath, target: targetPath, total: totalFiles });

  const proc = spawn('robocopy', args, { windowsHide: true });
  activeTransfers.set(transferId, proc);

  let doneFiles = 0;
  proc.stdout.on('data', data => {
    data.toString().split('\r\n').filter(l => l.trim()).forEach(line => {
      broadcast({ type: 'transfer_log', id: transferId, line });
      // Robocopy marks each transferred file with a status word + size + filename
      if (/^\s+(New File|Newer|Older)\s+[\d,]+\s+/i.test(line)) {
        doneFiles++;
        const filename = line.trim().replace(/^(New File|Newer|Older)\s+[\d,]+\s+/i, '');
        broadcast({ type: 'transfer_progress', id: transferId, done: doneFiles, total: totalFiles, filename });
      }
    });
  });

  proc.stderr.on('data', data => {
    broadcast({ type: 'transfer_log', id: transferId, line: `[ERR] ${data.toString().trim()}`, isError: true });
  });

  proc.on('close', code => {
    activeTransfers.delete(transferId);
    const success = code < 8;
    broadcast({ type: 'transfer_complete', id: transferId, success, exitCode: code });
  });

  res.json({ success: true, transferId });
});

app.delete('/api/transfer/:id', (req, res) => {
  const proc = activeTransfers.get(req.params.id);
  if (proc) {
    proc.kill();
    activeTransfers.delete(req.params.id);
    res.json({ success: true });
  } else {
    res.status(404).json({ error: 'Transfer not found' });
  }
});

// ─── Video conversion to HAP .mov (before push to disguise) ──────────────────

// Codecs that disguise accepts natively — no conversion needed
const ACCEPTABLE_VIDEO_CODECS = new Set(['hap', 'qtrle', 'notchlc', 'prores', 'prores_ks']);

// Codec probe cache — keyed by absolute file path; cleared on upload/delete
const codecCache = new Map();

// Resolved once on first conversion attempt — prefers auto-downloaded / system FFmpeg
let _hapFfmpegPath = null;
let _hapFfmpegDownloading = false;

function checkHapSupport(binPath) {
  return new Promise(resolve => {
    execFile(binPath, ['-encoders', '-hide_banner'], { timeout: 8000 }, (err, stdout, stderr) => {
      resolve((stdout || stderr || '').toString().includes(' hap '));
    });
  });
}

function findFfmpegExe(dir) {
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isFile() && entry.name.toLowerCase() === 'ffmpeg.exe') return full;
      if (entry.isDirectory()) { const found = findFfmpegExe(full); if (found) return found; }
    }
  } catch {}
  return null;
}

async function ensureHapFfmpeg() {
  if (fs.existsSync(HAP_FFMPEG_PATH)) {
    const ok = await checkHapSupport(HAP_FFMPEG_PATH);
    if (ok) {
      console.log('[ffmpeg-dl] Auto-downloaded FFmpeg ready');
      broadcast({ type: 'ffmpeg_download_done', path: HAP_FFMPEG_PATH });
      return;
    }
    // Stale binary without HAP — remove and re-download
    try { fs.unlinkSync(HAP_FFMPEG_PATH); } catch {}
  }

  if (_hapFfmpegDownloading) return;
  _hapFfmpegDownloading = true;

  const DOWNLOAD_URL = 'https://github.com/BtbN/FFmpeg-Builds/releases/latest/download/ffmpeg-master-latest-win64-gpl.zip';
  const zipPath    = path.join(HAP_FFMPEG_DIR, 'ffmpeg-download.zip');
  const extractDir = path.join(HAP_FFMPEG_DIR, 'ffmpeg-extracted');

  try {
    if (!fs.existsSync(HAP_FFMPEG_DIR)) fs.mkdirSync(HAP_FFMPEG_DIR, { recursive: true });

    console.log('[ffmpeg-dl] Downloading HAP-capable FFmpeg…');
    broadcast({ type: 'ffmpeg_download_start' });

    const response = await axios({ method: 'GET', url: DOWNLOAD_URL, responseType: 'stream', timeout: 600000 });
    const totalBytes = parseInt(response.headers['content-length'] || '0', 10);
    let downloaded = 0;

    await new Promise((resolve, reject) => {
      const writer = fs.createWriteStream(zipPath);
      response.data.on('data', chunk => {
        downloaded += chunk.length;
        const pct = totalBytes > 0 ? Math.round(downloaded / totalBytes * 100) : -1;
        broadcast({ type: 'ffmpeg_download_progress', pct, downloaded, total: totalBytes });
      });
      response.data.pipe(writer);
      writer.on('finish', resolve);
      writer.on('error', reject);
      response.data.on('error', reject);
    });

    broadcast({ type: 'ffmpeg_download_progress', pct: 100, stage: 'extracting' });
    console.log('[ffmpeg-dl] Extracting…');

    await new Promise((resolve, reject) => {
      execFile('powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command',
         `Expand-Archive -Path "${zipPath}" -DestinationPath "${extractDir}" -Force`],
        { timeout: 180000, windowsHide: true },
        (err, stdout, stderr) => {
          if (err) reject(new Error(`Extraction failed: ${stderr || err.message}`));
          else resolve();
        }
      );
    });

    const exeSrc = findFfmpegExe(extractDir);
    if (!exeSrc) throw new Error('ffmpeg.exe not found in downloaded archive');

    fs.renameSync(exeSrc, HAP_FFMPEG_PATH);
    try { fs.unlinkSync(zipPath); } catch {}
    try { fs.rmSync(extractDir, { recursive: true, force: true }); } catch {}

    const hasHap = await checkHapSupport(HAP_FFMPEG_PATH);
    if (!hasHap) throw new Error('Downloaded FFmpeg does not include the HAP encoder');

    _hapFfmpegPath = null; // force re-resolve on next conversion
    console.log('[ffmpeg-dl] FFmpeg with HAP support installed at', HAP_FFMPEG_PATH);
    broadcast({ type: 'ffmpeg_download_done', path: HAP_FFMPEG_PATH });

  } catch (err) {
    console.error('[ffmpeg-dl] Failed:', err.message);
    broadcast({ type: 'ffmpeg_download_error', error: err.message });
    try { if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath); } catch {}
    try { if (fs.existsSync(extractDir)) fs.rmSync(extractDir, { recursive: true, force: true }); } catch {}
  } finally {
    _hapFfmpegDownloading = false;
  }
}

async function getHapFfmpegPath() {
  if (_hapFfmpegPath) return _hapFfmpegPath;

  // 1. User-configured path (set in Admin panel) — highest priority
  if (config.ffmpegConvPath && fs.existsSync(config.ffmpegConvPath)) {
    const hasHap = await new Promise(resolve => {
      execFile(config.ffmpegConvPath, ['-encoders', '-hide_banner'], { timeout: 8000 }, (err, stdout, stderr) => {
        resolve((stdout || stderr || '').toString().includes(' hap '));
      });
    });
    if (hasHap) {
      _hapFfmpegPath = config.ffmpegConvPath;
      console.log(`[convert] Using configured FFmpeg: ${config.ffmpegConvPath}`);
      return _hapFfmpegPath;
    }
    console.warn(`[convert] Configured FFmpeg path does not support HAP: ${config.ffmpegConvPath}`);
  }

  // 2. Auto-downloaded HAP-capable FFmpeg (ensureHapFfmpeg downloads this on startup)
  if (fs.existsSync(HAP_FFMPEG_PATH)) {
    const ok = await checkHapSupport(HAP_FFMPEG_PATH);
    if (ok) {
      _hapFfmpegPath = HAP_FFMPEG_PATH;
      console.log('[convert] Using auto-downloaded FFmpeg');
      return _hapFfmpegPath;
    }
  }

  // 3. Check if the bundled ffmpeg-static supports HAP
  if (ffmpegPath) {
    const bundledHasHap = await new Promise(resolve => {
      execFile(ffmpegPath, ['-encoders', '-hide_banner'], { timeout: 8000 }, (err, stdout, stderr) => {
        resolve((stdout || stderr || '').toString().includes(' hap '));
      });
    });
    if (bundledHasHap) {
      _hapFfmpegPath = ffmpegPath;
      console.log('[convert] Bundled FFmpeg supports HAP');
      return _hapFfmpegPath;
    }
  }

  // 4. System PATH ffmpeg (installed via gyan.dev, chocolatey, etc.)
  const systemPath = await new Promise(resolve => {
    exec('where ffmpeg', (err, stdout) => {
      const lines = (stdout || '').trim().split(/\r?\n/);
      // Skip the ffmpeg-static path if it appears in results
      const candidate = lines.map(l => l.trim()).find(l =>
        l.toLowerCase().endsWith('ffmpeg.exe') &&
        ffmpegPath && !l.startsWith(path.dirname(ffmpegPath))
      ) || lines.map(l => l.trim()).find(l => l.toLowerCase().endsWith('ffmpeg.exe'));
      resolve(candidate || null);
    });
  });

  if (systemPath) {
    const systemHasHap = await new Promise(resolve => {
      execFile(systemPath, ['-encoders', '-hide_banner'], { timeout: 8000 }, (err, stdout, stderr) => {
        resolve((stdout || stderr || '').toString().includes(' hap '));
      });
    });
    if (systemHasHap) {
      _hapFfmpegPath = systemPath;
      console.log(`[convert] Using system FFmpeg for HAP: ${systemPath}`);
      return _hapFfmpegPath;
    }
  }

  return null; // No HAP-capable FFmpeg found
}

function probeFile(filePath) {
  return new Promise(resolve => {
    execFile(ffmpegPath, ['-i', filePath, '-hide_banner'], { timeout: 15000 }, (err, stdout, stderr) => {
      const out = (stderr || stdout || '').toString();
      const codecM = out.match(/Stream\s+#\d+:\d+[^:]*:\s+Video:\s+(\w+)/i);
      const durM   = out.match(/Duration:\s+(\d+):(\d+):(\d+\.?\d*)/);
      resolve({
        codec:    codecM ? codecM[1].toLowerCase() : null,
        duration: durM   ? +durM[1] * 3600 + +durM[2] * 60 + parseFloat(durM[3]) : 0
      });
    });
  });
}

function hapConvert(hapFfmpeg, inputPath, outputPath, onProgress) {
  return new Promise((resolve, reject) => {
    // -vf format=rgba: HAP encoder requires RGBA pixel input (converts from YUV source)
    const args = ['-i', inputPath, '-vf', 'format=rgba', '-c:v', 'hap', '-an', '-y', outputPath];
    const proc = spawn(hapFfmpeg, args, { windowsHide: true });
    let stderrBuf = '';
    proc.stderr.on('data', data => {
      const text = data.toString();
      stderrBuf += text;
      const m = text.match(/time=(\d+):(\d+):(\d+\.?\d*)/);
      if (m) onProgress(+m[1] * 3600 + +m[2] * 60 + parseFloat(m[3]));
    });
    proc.on('close', code => {
      if (code === 0) return resolve();
      // Pull the most relevant error lines from FFmpeg output
      const errLines = stderrBuf.split('\n')
        .filter(l => /error|unknown|invalid|not found|no such|unsupported/i.test(l))
        .slice(-4).join(' | ').trim();
      reject(new Error(errLines || `FFmpeg exited with code ${code}`));
    });
    proc.on('error', err => reject(new Error(`Could not start FFmpeg: ${err.message}`)));
  });
}

app.post('/api/convert', async (req, res) => {
  const hapFfmpeg = await getHapFfmpegPath();
  if (!hapFfmpeg) {
    return res.status(503).json({
      error: 'No FFmpeg build with HAP encoder found. Install the full FFmpeg build ' +
             '(https://www.gyan.dev/ffmpeg/builds/ → ffmpeg-release-full.7z) and ensure ' +
             'ffmpeg.exe is on your system PATH, then restart the server.'
    });
  }
  const { files, subfolder } = req.body;
  if (!Array.isArray(files) || files.length === 0) {
    return res.json({ conversions: {}, failed: [], skipped: [] });
  }

  const nasRoot = config.nasPath;
  if (!nasRoot) return res.status(400).json({ error: 'NAS path not configured' });

  const { outputSubfolder } = req.body;

  const sourceDir = subfolder
    ? path.normalize(path.join(nasRoot, subfolder))
    : path.normalize(nasRoot);
  if (!sourceDir.startsWith(path.normalize(nasRoot))) {
    return res.status(400).json({ error: 'Invalid path' });
  }

  // Output directory: sourceDir/converted/ (or sourceDir if no outputSubfolder)
  const outDir = outputSubfolder
    ? path.normalize(path.join(sourceDir, outputSubfolder))
    : sourceDir;
  if (!outDir.startsWith(path.normalize(nasRoot))) {
    return res.status(400).json({ error: 'Invalid output path' });
  }
  const outDirCreated = !fs.existsSync(outDir);
  if (outDirCreated) {
    fs.mkdirSync(outDir, { recursive: true });
    broadcast({ type: 'folder_created', path: path.join(subfolder || '', outputSubfolder || '') });
  }

  const convId    = `conv_${Date.now()}`;
  const toConvert = [];
  const skipped   = [];

  for (const filename of files) {
    const ext = path.extname(filename).toLowerCase();
    if (!VIDEO_THUMB_EXTS.has(ext)) { skipped.push(filename); continue; }
    const fp = path.join(sourceDir, path.basename(filename));
    const { codec, duration } = await probeFile(fp);
    if (codec && ACCEPTABLE_VIDEO_CODECS.has(codec)) {
      skipped.push(filename);
    } else {
      toConvert.push({ filename, fp, codec, duration });
    }
  }

  if (toConvert.length === 0) {
    return res.json({ convId, conversions: {}, failed: [], skipped });
  }

  broadcast({ type: 'convert_start', id: convId, total: toConvert.length });

  const conversions = {};
  const failed      = [];
  const errors      = {};

  for (let i = 0; i < toConvert.length; i++) {
    const { filename, fp, duration } = toConvert[i];
    const outName = path.basename(filename, path.extname(filename)) + '.mov';
    const outPath = path.join(outDir, outName);

    broadcast({ type: 'convert_file_start', id: convId, file: filename, out: outName, index: i + 1, total: toConvert.length });

    try {
      await hapConvert(hapFfmpeg, fp, outPath, currentTime => {
        const pct = duration > 0 ? Math.min(99, Math.round(currentTime / duration * 100)) : -1;
        broadcast({ type: 'convert_file_progress', id: convId, file: filename, index: i + 1, total: toConvert.length, pct });
      });
      conversions[filename] = outName;
      // Cache the converted file as acceptable so it won't show pink in the converted/ folder
      codecCache.set(outPath, { codec: 'hap', needsConversion: false });
      broadcast({ type: 'convert_file_done', id: convId, file: filename, out: outName, index: i + 1, total: toConvert.length, success: true });
    } catch (err) {
      failed.push(filename);
      errors[filename] = err.message;
      console.error(`[convert] ${filename}: ${err.message}`);
      broadcast({ type: 'convert_file_done', id: convId, file: filename, index: i + 1, total: toConvert.length, success: false, error: err.message });
    }
  }

  broadcast({ type: 'convert_done', id: convId });
  res.json({ convId, conversions, failed, errors, skipped });
});

// ─── List files at any accessible path (for target machine browsing) ──────────

app.get('/api/target/files', (req, res) => {
  const { path: targetPath } = req.query;
  if (!targetPath) return res.json({ files: [], error: 'No path provided' });
  try {
    const entries = fs.readdirSync(targetPath, { withFileTypes: true });
    const files = entries.filter(e => e.isFile()).map(e => {
      const stat = fs.statSync(path.join(targetPath, e.name));
      return { name: e.name, size: stat.size, modified: stat.mtime };
    });
    res.json({ files });
  } catch (err) {
    res.json({ files: [], error: err.message });
  }
});

// ─── Codec status for NAS folder (drives pink-border unsupported files) ──────

app.get('/api/codec-status', async (req, res) => {
  const nasRoot = config.nasPath;
  if (!nasRoot || !ffmpegPath) return res.json({});

  const sub = req.query.subfolder || '';
  const sourceDir = sub
    ? path.normalize(path.join(nasRoot, sub))
    : path.normalize(nasRoot);
  if (!sourceDir.startsWith(path.normalize(nasRoot))) {
    return res.status(400).json({ error: 'Invalid path' });
  }

  const result = {};
  try {
    const entries = fs.readdirSync(sourceDir, { withFileTypes: true });
    const videoFiles = entries
      .filter(e => e.isFile() && VIDEO_THUMB_EXTS.has(path.extname(e.name).toLowerCase()))
      .map(e => e.name);

    for (const filename of videoFiles) {
      const fp = path.join(sourceDir, filename);
      if (codecCache.has(fp)) {
        result[filename] = codecCache.get(fp);
      } else {
        const { codec } = await probeFile(fp);
        const info = {
          codec: codec || 'unknown',
          needsConversion: !codec || !ACCEPTABLE_VIDEO_CODECS.has(codec)
        };
        codecCache.set(fp, info);
        result[filename] = info;
      }
    }
  } catch (e) {
    console.error('[codec-status]', e.message);
  }
  res.json(result);
});

// ─── Director: Python script proxy ───────────────────────────────────────────

app.post('/api/director/python', async (req, res) => {
  const { script } = req.body;
  if (!script) return res.status(400).json({ error: 'script required' });
  const { directorIp, directorPort = 80 } = config;
  if (!directorIp) return res.status(400).json({ error: 'Director IP not configured' });
  try {
    const r = await axios.post(
      `http://${directorIp}:${directorPort}/api/session/python/execute`,
      { script }, { timeout: 30000 }
    );
    res.json(r.data);
  } catch (err) {
    const detail = err.response?.data ? JSON.stringify(err.response.data) : err.message;
    res.status(500).json({ error: detail });
  }
});

// ─── Director: probe a specific IP ───────────────────────────────────────────

app.post('/api/director/probe', async (req, res) => {
  const { ip, port = 80 } = req.body;
  if (!ip) return res.status(400).json({ error: 'IP required' });

  try {
    const { data } = await axios.get(
      `http://${ip}:${port}/api/session/status/session`,
      { timeout: 3000 }
    );
    res.json({ reachable: true, session: data });
  } catch (err) {
    res.json({ reachable: false, error: err.message });
  }
});

// ─── Director: auto-detect via mDNS + subnet scan ────────────────────────────

app.get('/api/director/detect', async (req, res) => {
  const results = [];

  // --- Phase 1: mDNS / DNS-SD ------------------------------------------------
  const mdnsResults = await discoverViaMdns();
  results.push(...mdnsResults);

  // --- Phase 2: subnet probe (parallel) --------------------------------------
  const subnetResults = await probeSubnet(config.directorPort || 80);
  for (const r of subnetResults) {
    if (!results.find(x => x.ip === r.ip)) results.push(r);
  }

  res.json({ directors: results });
});

async function discoverViaMdns() {
  return new Promise(resolve => {
    const found = [];
    let mdns;
    try {
      mdns = require('multicast-dns')();
    } catch (e) {
      return resolve([]);
    }

    const ipMap = {};

    mdns.on('response', response => {
      // Collect A records → IP map
      response.additionals.forEach(r => {
        if (r.type === 'A') ipMap[r.name] = r.data;
      });
      // PTR answers → service name
      response.answers.forEach(r => {
        if (r.name && r.name.includes('_d3director')) {
          const hostname = r.data;
          const ip = ipMap[hostname] || null;
          if (!found.find(f => f.hostname === hostname)) {
            found.push({ hostname, ip, source: 'mdns' });
          }
        }
      });
    });

    mdns.query({ questions: [{ name: '_d3director._tcp.local', type: 'PTR' }] });

    setTimeout(() => {
      try { mdns.destroy(); } catch (e) {}
      resolve(found);
    }, 4000);
  });
}

function getLocalSubnets() {
  const subnets = new Set();
  const ifaces = os.networkInterfaces();
  for (const iface of Object.values(ifaces)) {
    for (const addr of iface) {
      if (addr.family === 'IPv4' && !addr.internal) {
        const parts = addr.address.split('.');
        subnets.add(`${parts[0]}.${parts[1]}.${parts[2]}`);
      }
    }
  }
  return [...subnets];
}

async function probeSubnet(port) {
  const subnets = getLocalSubnets();
  const found = [];
  const probes = [];

  for (const subnet of subnets) {
    for (let i = 1; i <= 254; i++) {
      const ip = `${subnet}.${i}`;
      probes.push(
        axios.get(`http://${ip}:${port}/api/session/status/session`, { timeout: 800 })
          .then(({ data }) => {
            const hostname = data.result?.director?.hostname || data.result?.director?.name || ip;
            found.push({ ip, hostname, source: 'probe', session: data });
          })
          .catch(() => {})
      );
    }
  }

  await Promise.all(probes);
  return found;
}

// ─── Director: get session info from configured director ─────────────────────

app.get('/api/director/session', async (req, res) => {
  const { directorIp, directorPort = 80 } = config;
  if (!directorIp) return res.json({ connected: false, error: 'Director not configured' });

  try {
    const { data } = await axios.get(
      `http://${directorIp}:${directorPort}/api/session/status/session`,
      { timeout: 3000 }
    );
    res.json({ connected: true, session: data });
  } catch (err) {
    res.json({ connected: false, error: err.message });
  }
});

// ─── Director: auto-detect NAS path from project path ────────────────────────

app.get('/api/director/detect-nas', async (req, res) => {
  const { directorIp, directorPort = 80 } = config;
  if (!directorIp) return res.status(400).json({ error: 'Director not configured' });

  try {
    const base = `http://${directorIp}:${directorPort}`;
    const [sessionRes, projectRes] = await Promise.all([
      axios.get(`${base}/api/session/status/session`, { timeout: 3000 }),
      axios.get(`${base}/api/session/status/project`, { timeout: 3000 }),
    ]);

    const sessionData = sessionRes.data;
    const projectData = projectRes.data;

    const director = sessionData.result?.director || {};
    const hostname = director.hostname || director.name || directorIp;

    const projectPath = projectData.result?.projectPath || '';
    if (!projectPath) {
      return res.json({ hostname, projectPath, suggestedPath: null, error: 'No project loaded on Director — open a project in disguise first' });
    }
    // projectPath is relative to d3 Projects, e.g. "Tunnel\Tunnel - infiledv2.d3"
    const projectFolder = projectPath.split(/[\\\/]/)[0];
    if (!projectFolder) {
      return res.json({ hostname, projectPath, suggestedPath: null, error: `Could not parse project folder from: ${projectPath}` });
    }
    const suggestedPath = `\\\\${hostname}\\d3 Projects\\${projectFolder}\\objects\\VideoFile`;
    res.json({ hostname, projectPath, projectFolder, suggestedPath });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Schedule storage ─────────────────────────────────────────────────────────

const SCHEDULE_FILE = path.join(USER_DATA, 'schedule.json');

function loadSchedule() {
  try { if (fs.existsSync(SCHEDULE_FILE)) return JSON.parse(fs.readFileSync(SCHEDULE_FILE, 'utf8')); }
  catch {}
  return [];
}
function persistSchedule() {
  try { fs.writeFileSync(SCHEDULE_FILE, JSON.stringify(scheduleEvents, null, 2)); } catch {}
}

let scheduleEvents = loadSchedule();

app.get('/api/schedule', (_req, res) => res.json(scheduleEvents));

app.post('/api/schedule', (req, res) => {
  const evt = req.body;
  if (!evt.id) evt.id = `evt_${Date.now()}`;
  scheduleEvents = scheduleEvents.filter(e => e.id !== evt.id);
  scheduleEvents.push(evt);
  persistSchedule();
  res.json({ success: true, event: evt });
});

app.delete('/api/schedule/:id', (req, res) => {
  scheduleEvents = scheduleEvents.filter(e => e.id !== req.params.id);
  persistSchedule();
  res.json({ success: true });
});

// ─── Director: play a named track ────────────────────────────────────────────

app.post('/api/director/play-track', async (req, res) => {
  const { trackName } = req.body;
  if (!trackName) return res.status(400).json({ error: 'trackName required' });
  const { directorIp, directorPort = 80 } = config;
  if (!directorIp) return res.status(400).json({ error: 'Director not configured' });
  const script = buildPlayScript(trackName);
  try {
    const r = await axios.post(
      `http://${directorIp}:${directorPort}/api/session/python/execute`,
      { script }, { timeout: 10000 }
    );
    res.json(r.data);
  } catch (err) {
    const detail = err.response?.data ?? err.message;
    console.error('[play-track] director error:', JSON.stringify(detail));
    res.status(500).json({ error: detail });
  }
});

function buildPlayScript(trackName) {
  const safe = trackName.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `
tm = guisystem.currentTransportManager
all_tracks = list(tm.setList.tracks)
tgt_idx = next((i for i, t in enumerate(all_tracks) if t.description == "${safe}"), -1)
if tgt_idx == -1:
    print('ERROR:track not found: ${safe}')
else:
    if tm.player.hasTrack:
        curr_desc = tm.track.description
        curr_idx = next((i for i, t in enumerate(all_tracks) if t.description == curr_desc), 0)
    else:
        curr_idx = 0
    delta = tgt_idx - curr_idx
    if delta != 0:
        tm.addCommand(TransportCommand.makeNudgeTrack(state, tm, delta))
    tm.addCommand(TransportCommand.makeJumpToFrame(state, tm, 0))
    tm.addCommand(TransportCommand.makePlayMode(state, tm, PlayMode(0)))
    print('SUCCESS:playing ${safe}')
`.trim();
}

// ─── Scheduler daemon (fires every 5 s, triggers within a 5 s window) ─────────

const _schedTriggered = new Set();

function schedEventKey(evt, now) {
  if (evt.repeat === 'none') return evt.id;
  return `${evt.id}_${now.getFullYear()}-${now.getMonth()}-${now.getDate()}`;
}

setInterval(() => {
  if (!config.directorIp || !scheduleEvents.length) return;
  const now = new Date();
  const nowMs = now.getTime();
  for (const evt of scheduleEvents) {
    const start = new Date(evt.startTime);
    const key   = schedEventKey(evt, now);
    let fire = false;
    if (evt.repeat === 'none') {
      fire = nowMs >= start.getTime() && nowMs < start.getTime() + 2000;
    } else if (evt.repeat === 'daily') {
      fire = now.getHours() === start.getHours() &&
             now.getMinutes() === start.getMinutes() && now.getSeconds() < 2;
    } else if (evt.repeat === 'weekly') {
      fire = now.getDay() === start.getDay() &&
             now.getHours() === start.getHours() &&
             now.getMinutes() === start.getMinutes() && now.getSeconds() < 2;
    }
    if (fire && !_schedTriggered.has(key)) {
      _schedTriggered.add(key);
      setTimeout(() => _schedTriggered.delete(key), 65000);
      console.log(`[scheduler] Triggering "${evt.trackName}"`);
      broadcast({ type: 'schedule_trigger', event: evt });
      const script = buildPlayScript(evt.trackName);
      axios.post(
        `http://${config.directorIp}:${config.directorPort || 80}/api/session/python/execute`,
        { script }, { timeout: 10000 }
      ).catch(e => console.error('[scheduler]', e.message));
    }
  }
}, 1000);

// ─── Service status ───────────────────────────────────────────────────────────

app.get('/api/service/status', (req, res) => {
  exec('sc query "DisguiseCMS"', (err, stdout) => {
    if (err) return res.json({ installed: false });
    const running = stdout.includes('RUNNING');
    res.json({ installed: true, running });
  });
});

app.post('/api/service/install', (req, res) => {
  const script = path.join(SCRIPTS_DIR, 'install-service.js');
  exec(`node "${script}"`, (err, stdout, stderr) => {
    if (err) return res.status(500).json({ error: stderr || err.message });
    res.json({ success: true, output: stdout });
  });
});

app.post('/api/service/uninstall', (req, res) => {
  const script = path.join(SCRIPTS_DIR, 'uninstall-service.js');
  exec(`node "${script}"`, (err, stdout, stderr) => {
    if (err) return res.status(500).json({ error: stderr || err.message });
    res.json({ success: true, output: stdout });
  });
});

// ─── Home dashboard data ──────────────────────────────────────────────────────

app.get('/api/home', (req, res) => {
  const now   = new Date();
  const in24h = now.getTime() + 24 * 60 * 60 * 1000;

  function nextOccurrence(evt) {
    const start = new Date(evt.startTime);
    if (evt.repeat === 'none') return start.getTime() >= now.getTime() ? start : null;
    if (evt.repeat === 'daily') {
      for (let d = 0; d <= 1; d++) {
        const c = new Date(now);
        c.setDate(c.getDate() + d);
        c.setHours(start.getHours(), start.getMinutes(), 0, 0);
        if (c.getTime() >= now.getTime()) return c;
      }
    }
    if (evt.repeat === 'weekly') {
      for (let d = 0; d <= 7; d++) {
        const c = new Date(now);
        c.setDate(c.getDate() + d);
        if (c.getDay() === start.getDay()) {
          c.setHours(start.getHours(), start.getMinutes(), 0, 0);
          if (c.getTime() >= now.getTime()) return c;
        }
      }
    }
    return null;
  }

  const upcoming = scheduleEvents
    .map(evt => { const t = nextOccurrence(evt); return t && t.getTime() <= in24h ? { ...evt, nextTime: t.toISOString() } : null; })
    .filter(Boolean)
    .sort((a, b) => new Date(a.nextTime) - new Date(b.nextTime));

  const VIDEO_EXTS_SRV = new Set(['mp4','mov','avi','mkv','wmv','webm','mxf','r3d','m2ts','ts','mts']);
  let fileCount = 0, videoCount = 0;
  if (config.nasPath) {
    try {
      const entries = fs.readdirSync(config.nasPath);
      for (const f of entries) {
        try {
          const st = fs.statSync(path.join(config.nasPath, f));
          if (!st.isFile()) continue;
          fileCount++;
          if (VIDEO_EXTS_SRV.has(path.extname(f).slice(1).toLowerCase())) videoCount++;
        } catch {}
      }
    } catch {}
  }

  res.json({
    serverTime: now.toISOString(),
    upcoming,
    nas: { fileCount, videoCount, path: config.nasPath || '' },
    director: { ip: config.directorIp || '', port: config.directorPort || 80 },
    hostname: os.hostname(),
  });
});

// ─── Background image ─────────────────────────────────────────────────────────

app.get('/api/background-image', (req, res) => {
  const imgPath = config.backgroundImagePath;
  if (!imgPath || !fs.existsSync(imgPath)) return res.status(404).send('Not found');
  const ext = path.extname(imgPath).toLowerCase();
  const mime = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
                 '.webp': 'image/webp', '.gif': 'image/gif' }[ext] || 'image/jpeg';
  res.setHeader('Content-Type', mime);
  res.setHeader('Cache-Control', 'no-cache');
  fs.createReadStream(imgPath).pipe(res);
});

// ─── Server info ──────────────────────────────────────────────────────────────

app.get('/api/server-info', (req, res) => {
  const ifaces = os.networkInterfaces();
  const ips = [];
  for (const iface of Object.values(ifaces)) {
    for (const addr of iface) {
      if (addr.family === 'IPv4' && !addr.internal) ips.push(addr.address);
    }
  }
  res.json({ ips, port: config.serverPort || 3500, hostname: os.hostname() });
});

// ─── Start (called explicitly — never auto-starts under Electron) ────────────

function startServer(portOverride) {
  const PORT = portOverride || config.serverPort || 3500;
  if (portOverride && portOverride !== config.serverPort) {
    config.serverPort = PORT;
    saveConfig(config);
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`\n  Disguise CMS running on port ${PORT}`);
    const networkIps = [];
    for (const iface of Object.values(os.networkInterfaces())) {
      for (const addr of iface) {
        if (addr.family === 'IPv4' && !addr.internal) {
          networkIps.push(addr.address);
          console.log(`  Network: http://${addr.address}:${PORT}`);
        }
      }
    }
    console.log('');
    serverEvents.emit('started', { port: PORT, networkIps, hostname: os.hostname() });

    // Non-blocking: download a HAP-capable FFmpeg in the background if not already present
    ensureHapFfmpeg().catch(err => console.error('[ffmpeg-dl] Unhandled error:', err.message));

    if (!process.env.DISGUISE_CMS_ELECTRON && process.env.DISGUISE_CMS_SERVICE !== '1') {
      exec(`start http://localhost:${PORT}`);
    }
  });

  server.once('error', err => {
    const msg = err.code === 'EADDRINUSE'
      ? `Port ${PORT} is already in use. Choose a different port.`
      : err.message;
    console.error('Server error:', msg);
    serverEvents.emit('error', { message: msg, code: err.code });
    if (!process.env.DISGUISE_CMS_ELECTRON) process.exit(1);
  });
}

function restartServer(portOverride) {
  wss.clients.forEach(c => c.terminate());
  server.close(() => startServer(portOverride));
}

function stopServer() {
  wss.clients.forEach(c => c.terminate());
  server.close(() => serverEvents.emit('stopped'));
}

// Auto-start only when invoked directly: node server.js
if (require.main === module) {
  startServer();
}
