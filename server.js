const express = require('express');
const multer = require('multer');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const VIDEOS_DIR = path.join(__dirname, 'videos');
const PLAYLIST_FILE = path.join(__dirname, 'playlist.txt');

fs.mkdirSync(VIDEOS_DIR, { recursive: true });

app.use(express.json({ limit: '10mb' }));
app.use(express.static(path.join(__dirname, 'public')));
app.use('/videos', express.static(VIDEOS_DIR));

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, VIDEOS_DIR),
  filename: (_req, file, cb) => {
    const safeName = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
    cb(null, `${Date.now()}_${safeName}`);
  }
});
const upload = multer({ storage });

let ffmpegProcess = null;
let scheduleStartTimer = null;
let scheduleEndTimer = null;
let reconnectTimer = null;
let manualStop = false;
let currentConfig = null;
let status = 'offline';
let startedAt = null;
const logs = [];

function addLog(message, level = 'info') {
  const entry = {
    time: new Date().toLocaleTimeString('fr-FR', { hour12: false }),
    level,
    message
  };
  logs.push(entry);
  if (logs.length > 200) logs.shift();
  console.log(`[${entry.time}] [${level.toUpperCase()}] ${message}`);
}

function clearTimers() {
  if (scheduleStartTimer) clearTimeout(scheduleStartTimer);
  if (scheduleEndTimer) clearTimeout(scheduleEndTimer);
  if (reconnectTimer) clearTimeout(reconnectTimer);
  scheduleStartTimer = null;
  scheduleEndTimer = null;
  reconnectTimer = null;
}

function stopFfmpeg(reason = 'Arrêt demandé par l’utilisateur.') {
  manualStop = true;
  clearTimers();
  if (ffmpegProcess) {
    try { ffmpegProcess.kill('SIGTERM'); } catch (_err) {}
    ffmpegProcess = null;
  }
  status = 'offline';
  startedAt = null;
  addLog(reason, 'warn');
}

function resolveVideoPath(p) {
  if (/^https?:\/\//i.test(p)) return p;
  return path.isAbsolute(p) ? p : path.resolve(__dirname, p);
}

function launchFfmpeg(cfg) {
  manualStop = false;
  currentConfig = cfg;

  const {
    rtmpUrl = 'rtmp://a.rtmp.youtube.com/live2',
    streamKey,
    videos = [],
    loop = true,
    autoReconnect = true
  } = cfg;

  const resolvedVideos = videos.map(resolveVideoPath);
  const rtmpTarget = `${rtmpUrl.replace(/\/$/, '')}/${streamKey.trim()}`;

  const args = ['-re'];
  if (resolvedVideos.length === 1) {
    if (loop) args.push('-stream_loop', '-1');
    args.push('-i', resolvedVideos[0]);
  } else {
    const lines = resolvedVideos.map(v => `file '${v.replace(/'/g, "'\\''")}'`);
    fs.writeFileSync(PLAYLIST_FILE, lines.join('\n') + '\n', 'utf8');
    if (loop) args.push('-stream_loop', '-1');
    args.push('-f', 'concat', '-safe', '0', '-i', PLAYLIST_FILE);
  }

  // Ultra-light stream copy for video + clean AAC audio for YouTube Live
  args.push(
    '-c:v', 'copy',
    '-c:a', 'aac',
    '-b:a', '128k',
    '-ar', '44100',
    '-flvflags', 'no_duration_filesize',
    '-f', 'flv',
    rtmpTarget
  );

  status = 'live';
  startedAt = Date.now();
  addLog(`Démarrage FFmpeg (mode copie directe ultra-léger) vers ${rtmpUrl}...`, 'success');

  ffmpegProcess = spawn('ffmpeg', args);

  ffmpegProcess.stderr.on('data', (chunk) => {
    const lines = chunk.toString().split('\n').map(l => l.trim()).filter(Boolean);
    for (const line of lines) {
      if (line.includes('frame=')) {
        addLog(line, 'info');
      } else if (/error|invalid|no such file|failed|refused|denied/i.test(line)) {
        addLog(`FFmpeg: ${line}`, 'error');
      }
    }
  });

  ffmpegProcess.on('close', (code) => {
    ffmpegProcess = null;
    if (manualStop) return;
    addLog(`Processus FFmpeg terminé (code ${code}).`, code === 0 ? 'info' : 'error');
    if (autoReconnect && currentConfig) {
      addLog('Reconnexion automatique dans 5 secondes...', 'warn');
      reconnectTimer = setTimeout(() => launchFfmpeg(currentConfig), 5000);
    } else {
      status = 'offline';
      startedAt = null;
    }
  });
}

app.get('/health', (_req, res) => res.status(200).json({ ok: true, status }));

app.post('/api/upload', upload.array('videos', 20), (req, res) => {
  const uploaded = (req.files || []).map(f => ({
    title: f.originalname.replace(/\.[^/.]+$/, ''),
    path: `./videos/${f.filename}`,
    url: `/videos/${f.filename}`
  }));
  addLog(`${uploaded.length} vidéo(s) importée(s) sur le serveur.`, 'success');
  res.json({ ok: true, files: uploaded });
});

app.get('/api/videos', (_req, res) => {
  const files = fs.readdirSync(VIDEOS_DIR)
    .filter(f => /\.(mp4|mov|mkv|webm|flv)$/i.test(f))
    .map(f => ({ title: f, path: `./videos/${f}`, url: `/videos/${f}` }));
  res.json({ ok: true, files });
});

app.post('/api/stream/start', (req, res) => {
  const { rtmpUrl, streamKey, videos, mode, loop, scheduleStart, scheduleEnd, autoReconnect } = req.body || {};

  if (!streamKey || String(streamKey).trim().length < 8) {
    return res.status(400).json({ ok: false, error: 'Clé de streaming YouTube invalide.' });
  }
  if (!Array.isArray(videos) || videos.length === 0) {
    return res.status(400).json({ ok: false, error: 'Ajoutez au moins une vidéo avant de lancer.' });
  }

  for (const v of videos) {
    if (!/^https?:\/\//i.test(v)) {
      const fullPath = resolveVideoPath(v);
      if (!fs.existsSync(fullPath)) {
        return res.status(400).json({
          ok: false,
          error: `Fichier introuvable sur le serveur (${path.basename(v)}). Ré-importez votre vidéo.`
        });
      }
    }
  }

  stopFfmpeg('Réinitialisation avant nouvelle diffusion.');

  const cfg = {
    rtmpUrl: rtmpUrl || 'rtmp://a.rtmp.youtube.com/live2',
    streamKey: String(streamKey).trim(),
    videos,
    loop: Boolean(loop),
    autoReconnect: autoReconnect !== false
  };

  if (mode === 'schedule' && scheduleStart) {
    const startMs = new Date(scheduleStart).getTime();
    const delay = startMs - Date.now();
    if (delay > 1000) {
      status = 'scheduled';
      addLog(`Live programmé pour le ${new Date(startMs).toLocaleString('fr-FR')}.`, 'warn');
      scheduleStartTimer = setTimeout(() => launchFfmpeg(cfg), delay);
      if (scheduleEnd) {
        const endDelay = new Date(scheduleEnd).getTime() - Date.now();
        if (endDelay > delay) {
          scheduleEndTimer = setTimeout(() => stopFfmpeg('Heure de fin programmée atteinte.'), endDelay);
        }
      }
      return res.json({ ok: true, status: 'scheduled' });
    }
  }

  launchFfmpeg(cfg);
  if (mode === 'schedule' && scheduleEnd) {
    const endDelay = new Date(scheduleEnd).getTime() - Date.now();
    if (endDelay > 1000) {
      scheduleEndTimer = setTimeout(() => stopFfmpeg('Heure de fin programmée atteinte.'), endDelay);
    }
  }

  res.json({ ok: true, status: 'live' });
});

app.post('/api/stream/stop', (_req, res) => {
  stopFfmpeg();
  res.json({ ok: true, status: 'offline' });
});

app.get('/api/stream/status', (_req, res) => {
  res.json({
    ok: true,
    status,
    uptimeSeconds: startedAt ? Math.floor((Date.now() - startedAt) / 1000) : 0,
    logs: logs.slice(-50)
  });
});

app.listen(PORT, '0.0.0.0', () => {
  addLog(`StreamLoop Studio prêt sur le port ${PORT}`, 'success');
});
