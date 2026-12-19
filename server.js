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
let status = 'offline'; // 'offline' | 'scheduled' | 'live'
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
    try {
      ffmpegProcess.kill('SIGTERM');
    } catch (_err) {
      // ignore
    }
    ffmpegProcess = null;
  }
  status = 'offline';
  startedAt = null;
  addLog(reason, 'warn');
}

function buildPlaylistFile(videoPaths) {
  const lines = videoPaths.map(p => {
    const isRemote = /^https?:\/\//i.test(p);
    const resolved = isRemote ? p : (path.isAbsolute(p) ? p : path.resolve(__dirname, p));
    const escaped = resolved.replace(/'/g, "'\\''");
    return `file '${escaped}'`;
  });
  fs.writeFileSync(PLAYLIST_FILE, lines.join('\n') + '\n', 'utf8');
}

function launchFfmpeg(cfg) {
  manualStop = false;
  currentConfig = cfg;

  const {
    rtmpUrl = 'rtmp://a.rtmp.youtube.com/live2',
    streamKey,
    videos = [],
    loop = true,
    resolution = '1280x720',
    fps = '30',
    bitrate = '2500',
    autoReconnect = true
  } = cfg;

  buildPlaylistFile(videos);

  const [width, height] = resolution.split('x');
  const fpsNum = parseInt(fps, 10) || 30;
  const brNum = parseInt(bitrate, 10) || 2500;
  const rtmpTarget = `${rtmpUrl.replace(/\/$/, '')}/${streamKey.trim()}`;

  const args = ['-re'];
  if (loop) {
    args.push('-stream_loop', '-1');
  }
  args.push(
    '-f', 'concat',
    '-safe', '0',
    '-protocol_whitelist', 'file,http,https,tcp,tls,crypto',
    '-i', PLAYLIST_FILE,
    '-vf', `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`,
    '-c:v', 'libx264',
    '-preset', 'ultrafast',
    '-b:v', `${brNum}k`,
    '-maxrate', `${brNum}k`,
    '-bufsize', `${brNum * 2}k`,
    '-pix_fmt', 'yuv420p',
    '-g', String(fpsNum * 2),
    '-r', String(fpsNum),
    '-c:a', 'aac',
    '-b:a', '128k',
    '-ar', '44100',
    '-f', 'flv',
    rtmpTarget
  );

  status = 'live';
  startedAt = Date.now();
  addLog(`Démarrage FFmpeg vers ${rtmpUrl} (${resolution} @ ${fpsNum}fps, ${brNum} kbps)...`, 'success');

  ffmpegProcess = spawn('ffmpeg', args);

  ffmpegProcess.stderr.on('data', (chunk) => {
    const text = chunk.toString().trim();
    if (text && (text.includes('frame=') || text.includes('Error') || text.includes('error'))) {
      const line = text.split('\n').pop();
      addLog(line, text.toLowerCase().includes('error') ? 'error' : 'info');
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

// Health check for cloud hosting (Render, Railway, Koyeb)
app.get('/health', (_req, res) => {
  res.status(200).json({ ok: true, status });
});

// Upload video files to ./videos
app.post('/api/upload', upload.array('videos', 20), (req, res) => {
  const uploaded = (req.files || []).map(f => ({
    title: f.originalname.replace(/\.[^/.]+$/, ''),
    path: `./videos/${f.filename}`,
    url: `/videos/${f.filename}`
  }));
  addLog(`${uploaded.length} vidéo(s) importée(s) sur le serveur.`, 'success');
  res.json({ ok: true, files: uploaded });
});

// List uploaded videos
app.get('/api/videos', (_req, res) => {
  const files = fs.readdirSync(VIDEOS_DIR)
    .filter(f => /\.(mp4|mov|mkv|webm|flv)$/i.test(f))
    .map(f => ({ title: f, path: `./videos/${f}`, url: `/videos/${f}` }));
  res.json({ ok: true, files });
});

// Start or schedule YouTube Live stream
app.post('/api/stream/start', (req, res) => {
  const { rtmpUrl, streamKey, videos, mode, loop, scheduleStart, scheduleEnd, resolution, fps, bitrate, autoReconnect } = req.body || {};

  if (!streamKey || String(streamKey).trim().length < 8) {
    return res.status(400).json({ ok: false, error: 'Clé de streaming YouTube invalide.' });
  }
  if (!Array.isArray(videos) || videos.length === 0) {
    return res.status(400).json({ ok: false, error: 'Ajoutez au moins une vidéo avant de lancer.' });
  }

  stopFfmpeg('Réinitialisation avant nouvelle diffusion.');

  const cfg = {
    rtmpUrl: rtmpUrl || 'rtmp://a.rtmp.youtube.com/live2',
    streamKey: String(streamKey).trim(),
    videos,
    loop: Boolean(loop),
    resolution: resolution || '1280x720',
    fps: fps || '30',
    bitrate: bitrate || '2500',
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
        const endMs = new Date(scheduleEnd).getTime();
        const endDelay = endMs - Date.now();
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
