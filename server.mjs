import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  importFlightBundle,
  attachMediaToFlightBundle,
  syncGDriveIgcFlights,
  FLIGHTS_DIR,
  GDRIVE_IGC_DIR,
} from './scripts/flight_importer.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const IGC_DIR = path.join(ROOT, 'igc');
const VIDEOS_DIR = path.join(ROOT, 'videos');
const CACHE_DIR = path.join(ROOT, '.cache', 'tiles');
const DATA_DIR = path.join(ROOT, 'data');
const STAGING_DIR = path.join(FLIGHTS_DIR, '_staging');

fs.mkdirSync(CACHE_DIR, { recursive: true });
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(FLIGHTS_DIR, { recursive: true });
fs.mkdirSync(STAGING_DIR, { recursive: true });

const PORT = Number(process.env.PORT || 3456);
const HOST = process.env.HOST || '0.0.0.0';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.igc': 'text/plain; charset=utf-8',
  '.zip': 'application/zip',
};

const imuGzipCache = new Map();
const importJobs = new Map(); // jobId -> { id, status, stage, percent, stagingDir, igcPath, videoPaths, harnessPath, flightId, error }

function sendJson(req, res, status, data, allowGzip = false) {
  const raw = Buffer.from(JSON.stringify(data), 'utf-8');
  const acceptEnc = req.headers['accept-encoding'] || '';
  const useGzip = allowGzip && raw.length > 2048 && acceptEnc.includes('gzip');
  const body = useGzip ? zlib.gzipSync(raw) : raw;

  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-cache',
  };
  if (useGzip) {
    headers['Content-Encoding'] = 'gzip';
    headers['Vary'] = 'Accept-Encoding';
  }
  res.writeHead(status, headers);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  res.end(body);
}

function serveFileWithRange(req, res, filePath, { cacheControl = 'no-cache' } = {}) {
  if (!fs.existsSync(filePath)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const total = stat.size;
  const etag = `W/"${total.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
  const range = req.headers.range;
  const isHead = req.method === 'HEAD';

  if (!range && req.headers['if-none-match'] === etag) {
    res.writeHead(304, { ETag: etag, 'Cache-Control': cacheControl });
    res.end();
    return;
  }

  if (range) {
    const match = /bytes=(\d*)-(\d*)/.exec(range);
    if (!match || (match[1] === '' && match[2] === '')) {
      res.writeHead(416, { 'Content-Range': `bytes */${total}` });
      res.end();
      return;
    }
    let start = match[1] ? parseInt(match[1], 10) : 0;
    let end = match[2] ? Math.min(parseInt(match[2], 10), total - 1) : total - 1;
    if (match[1] === '' && match[2] !== '') {
      const suffixLen = parseInt(match[2], 10);
      start = Math.max(0, total - suffixLen);
      end = total - 1;
    }
    if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= total) {
      res.writeHead(416, { 'Content-Range': `bytes */${total}` });
      res.end();
      return;
    }
    const chunkSize = end - start + 1;
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': chunkSize,
      'Content-Type': contentType,
      'Cache-Control': cacheControl,
      ETag: etag,
    });
    if (isHead) {
      res.end();
      return;
    }
    const stream = fs.createReadStream(filePath, { start, end });
    const cleanup = () => {
      if (!stream.destroyed) stream.destroy();
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
    stream.on('error', () => {
      if (!res.headersSent) res.writeHead(500);
      res.destroy();
    });
    stream.pipe(res);
  } else {
    res.writeHead(200, {
      'Content-Length': total,
      'Accept-Ranges': 'bytes',
      'Content-Type': contentType,
      'Cache-Control': cacheControl,
      ETag: etag,
    });
    if (isHead) {
      res.end();
      return;
    }
    const stream = fs.createReadStream(filePath);
    const cleanup = () => {
      if (!stream.destroyed) stream.destroy();
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
    stream.on('error', () => {
      if (!res.headersSent) res.writeHead(500);
      res.destroy();
    });
    stream.pipe(res);
  }
}

function serveGzippedJsonFile(req, res, fullPath) {
  if (!fs.existsSync(fullPath)) {
    res.writeHead(404);
    res.end('Not Found');
    return;
  }
  const stat = fs.statSync(fullPath);
  const cacheKey = `${fullPath}:${stat.mtimeMs}`;
  const acceptEnc = req.headers['accept-encoding'] || '';

  if (acceptEnc.includes('gzip')) {
    let gzBuf = imuGzipCache.get(cacheKey);
    if (!gzBuf) {
      gzBuf = zlib.gzipSync(fs.readFileSync(fullPath));
      if (imuGzipCache.size > 6) imuGzipCache.clear();
      imuGzipCache.set(cacheKey, gzBuf);
    }
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Encoding': 'gzip',
      'Content-Length': gzBuf.length,
      'Cache-Control': 'public, max-age=3600',
      Vary: 'Accept-Encoding',
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    res.end(gzBuf);
    return;
  }
  serveFileWithRange(req, res, fullPath, { cacheControl: 'public, max-age=3600' });
}

async function serveCachedTile(req, res, kind, z, x, y) {
  const safeName = `${kind}_${z}_${x}_${y}.${kind === 'dem' ? 'png' : 'jpg'}`;
  const cachePath = path.join(CACHE_DIR, safeName);
  const contentType = kind === 'dem' ? 'image/png' : 'image/jpeg';

  if (fs.existsSync(cachePath)) {
    const buf = fs.readFileSync(cachePath);
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': buf.length,
      'Cache-Control': 'public, max-age=86400',
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    res.end(buf);
    return;
  }

  const url =
    kind === 'dem'
      ? `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`
      : `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`;

  try {
    const upstream = await fetch(url);
    if (!upstream.ok) {
      res.writeHead(upstream.status);
      res.end(`Upstream error ${upstream.status}`);
      return;
    }
    const buf = Buffer.from(await upstream.arrayBuffer());
    fs.writeFileSync(cachePath, buf);
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': buf.length,
      'Cache-Control': 'public, max-age=86400',
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    res.end(buf);
  } catch (err) {
    res.writeHead(502);
    res.end(`Tile fetch failed: ${err.message}`);
  }
}

function readBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > maxBytes) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
    req.on('error', reject);
  });
}

function sanitizeId(id) {
  if (!id || !/^[a-zA-Z0-9._-]+$/.test(id) || id.startsWith('_')) return null;
  return id;
}

function listFlightBundles() {
  if (!fs.existsSync(FLIGHTS_DIR)) return [];
  const entries = fs.readdirSync(FLIGHTS_DIR, { withFileTypes: true });
  const list = [];
  for (const ent of entries) {
    if (!ent.isDirectory() || ent.name.startsWith('_')) continue;
    const jsonPath = path.join(FLIGHTS_DIR, ent.name, 'flight.json');
    if (!fs.existsSync(jsonPath)) continue;
    try {
      const data = JSON.parse(fs.readFileSync(jsonPath, 'utf-8'));
      data.id = ent.name;
      list.push(data);
    } catch {}
  }
  list.sort((a, b) => (b.startUtcMs || 0) - (a.startUtcMs || 0) || b.id.localeCompare(a.id));
  return list;
}

function matchImuForVideo(videoName, imuFiles) {
  if (!videoName || !imuFiles.length) return null;
  const m = /(VID_\d{8}_\d{6})/i.exec(videoName);
  if (m) {
    const found = imuFiles.find((f) => f.toLowerCase().includes(m[1].toLowerCase()));
    if (found) return found;
  }
  const stem = videoName.replace(/_light\.[^.]+$/i, '').replace(/\.[^.]+$/, '');
  return imuFiles.find((f) => f.includes(stem)) || imuFiles[0] || null;
}

function runGDriveSyncAsync(timeoutMs = 15000) {
  return new Promise((resolve) => {
    const code =
      "import('./scripts/flight_importer.mjs').then(async m => console.log(JSON.stringify(await m.syncGDriveIgcFlights())))";
    execFile(
      process.execPath,
      ['-e', code],
      { cwd: ROOT, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          resolve({
            ok: false,
            gdriveDir: GDRIVE_IGC_DIR,
            added: [],
            skipped: 0,
            total: 0,
            error: err.killed
              ? 'Google Drive folder access timed out (check macOS Files & Folders permission)'
              : (stderr || err.message || 'Sync failed').trim(),
          });
          return;
        }
        try {
          resolve(JSON.parse(stdout.trim()));
        } catch {
          resolve({
            ok: false,
            gdriveDir: GDRIVE_IGC_DIR,
            added: [],
            skipped: 0,
            total: 0,
            error: 'Invalid sync output',
          });
        }
      }
    );
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const parsed = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = decodeURIComponent(parsed.pathname);
    const isGetOrHead = req.method === 'GET' || req.method === 'HEAD';

    if (pathname === '/api/health' && isGetOrHead) {
      sendJson(req, res, 200, { ok: true, uptimeSec: Math.round(process.uptime()) });
      return;
    }

    // --- Flight Bundle Library APIs ---
    if (pathname === '/api/flights' && isGetOrHead) {
      sendJson(req, res, 200, { flights: listFlightBundles(), gdriveIgcDir: GDRIVE_IGC_DIR }, true);
      return;
    }

    // Sync Google Drive IGC folder -> flights/ base bundles
    if (pathname === '/api/flights/sync-gdrive' && req.method === 'POST') {
      const result = await runGDriveSyncAsync(20000);
      sendJson(req, res, result.ok ? 200 : 500, {
        ...result,
        flights: listFlightBundles(),
      });
      return;
    }

    // Attach video(s) and/or SensorLog to an EXISTING flight bundle
    const attachInitMatch = /^\/api\/flights\/([^/]+)\/attach\/init$/.exec(pathname);
    if (attachInitMatch && req.method === 'POST') {
      const id = sanitizeId(attachInitMatch[1]);
      if (!id || !fs.existsSync(path.join(FLIGHTS_DIR, id, 'flight.json'))) {
        sendJson(req, res, 404, { error: 'Flight not found' });
        return;
      }
      const jobId = `attach_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      const stagingDir = path.join(STAGING_DIR, jobId);
      fs.mkdirSync(stagingDir, { recursive: true });
      importJobs.set(jobId, {
        id: jobId,
        status: 'uploading',
        stage: 'uploading',
        percent: 0,
        stagingDir,
        igcPath: null,
        videoPaths: [],
        harnessPaths: [],
        flightId: id,
        error: null,
      });
      sendJson(req, res, 200, { jobId, flightId: id });
      return;
    }

    const attachStartMatch = /^\/api\/flights\/([^/]+)\/attach\/start$/.exec(pathname);
    if (attachStartMatch && req.method === 'POST') {
      const id = sanitizeId(attachStartMatch[1]);
      const jobId = parsed.searchParams.get('job');
      const job = importJobs.get(jobId);
      if (!job || !id || job.flightId !== id) {
        sendJson(req, res, 400, { error: 'Invalid attach job or flight ID' });
        return;
      }
      if (job.videoPaths.length === 0 && (!job.harnessPaths || job.harnessPaths.length === 0)) {
        sendJson(req, res, 400, { error: 'No video or SensorLog file uploaded' });
        return;
      }
      job.status = 'running';
      job.stage = 'parsing_igc';
      job.percent = 5;

      attachMediaToFlightBundle({
        flightId: id,
        videoPaths: job.videoPaths,
        harnessPaths: job.harnessPaths,
        onStatus: ({ stage, percent }) => {
          job.stage = stage;
          job.percent = percent;
        },
      })
        .then((manifest) => {
          job.status = 'done';
          job.stage = 'done';
          job.percent = 100;
          job.flightId = manifest.id;
          fs.rmSync(job.stagingDir, { recursive: true, force: true });
        })
        .catch((err) => {
          job.status = 'error';
          job.error = err.message || 'Attach failed';
          fs.rmSync(job.stagingDir, { recursive: true, force: true });
        });

      sendJson(req, res, 202, { ok: true, jobId, flightId: id });
      return;
    }

    // Streaming Upload + Background Transcode Job APIs
    if (pathname === '/api/flights/import/init' && req.method === 'POST') {
      const jobId = `job_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      const stagingDir = path.join(STAGING_DIR, jobId);
      fs.mkdirSync(stagingDir, { recursive: true });
      importJobs.set(jobId, {
        id: jobId,
        status: 'uploading',
        stage: 'uploading',
        percent: 0,
        stagingDir,
        igcPath: null,
        videoPaths: [],
        harnessPaths: [],
        flightId: null,
        error: null,
      });
      sendJson(req, res, 200, { jobId });
      return;
    }

    if (pathname === '/api/flights/import/upload' && req.method === 'PUT') {
      const jobId = parsed.searchParams.get('job');
      const kind = parsed.searchParams.get('kind'); // 'igc' | 'video' | 'harness'
      const rawName = path.basename(parsed.searchParams.get('name') || 'file.bin');
      const safeName = rawName.replace(/[^a-zA-Z0-9._-]/g, '_');
      const job = importJobs.get(jobId);
      if (!job) {
        sendJson(req, res, 404, { error: 'Unknown import job' });
        return;
      }
      const destPath = path.join(job.stagingDir, `${Date.now()}_${safeName}`);
      await new Promise((resolve, reject) => {
        const ws = fs.createWriteStream(destPath);
        req.pipe(ws);
        ws.on('finish', resolve);
        ws.on('error', reject);
        req.on('error', reject);
      });
      if (kind === 'igc') job.igcPath = destPath;
      else if (kind === 'video') job.videoPaths.push(destPath);
      else if (kind === 'harness') {
        if (!job.harnessPaths) job.harnessPaths = [];
        job.harnessPaths.push(destPath);
      }
      sendJson(req, res, 200, { ok: true, saved: path.basename(destPath) });
      return;
    }

    if (pathname === '/api/flights/import/start' && req.method === 'POST') {
      const jobId = parsed.searchParams.get('job');
      const job = importJobs.get(jobId);
      if (!job || !job.igcPath) {
        sendJson(req, res, 400, { error: 'Job missing IGC file' });
        return;
      }
      let meta = {};
      try {
        const body = await readBody(req);
        if (body) meta = JSON.parse(body);
      } catch {}

      job.status = 'running';
      job.stage = 'parsing_igc';
      job.percent = 5;

      // Kick off background downscale + IMU extract + thumbnail generation
      importFlightBundle({
        igcPath: job.igcPath,
        videoPaths: job.videoPaths,
        harnessPaths: job.harnessPaths || [],
        title: typeof meta.title === 'string' ? meta.title.trim() : '',
        site: typeof meta.site === 'string' ? meta.site.trim() : '',
        notes: typeof meta.notes === 'string' ? meta.notes.trim() : '',
        onStatus: ({ stage, percent, flightId }) => {
          job.stage = stage;
          job.percent = percent;
          if (flightId) job.flightId = flightId;
        },
      })
        .then((manifest) => {
          job.status = 'done';
          job.stage = 'done';
          job.percent = 100;
          job.flightId = manifest.id;
          fs.rmSync(job.stagingDir, { recursive: true, force: true });
        })
        .catch((err) => {
          job.status = 'error';
          job.error = err.message || 'Import failed';
          fs.rmSync(job.stagingDir, { recursive: true, force: true });
        });

      sendJson(req, res, 202, { ok: true, jobId });
      return;
    }

    const jobMatch = /^\/api\/jobs\/([a-zA-Z0-9_-]+)$/.exec(pathname);
    if (jobMatch && isGetOrHead) {
      const job = importJobs.get(jobMatch[1]);
      if (!job) {
        sendJson(req, res, 404, { error: 'Job not found' });
        return;
      }
      sendJson(req, res, 200, {
        id: job.id,
        status: job.status,
        stage: job.stage,
        percent: job.percent,
        flightId: job.flightId,
        error: job.error,
      });
      return;
    }

    // One-click local Apple Silicon GPU (MPS) Real-Video Ground Overlay generator
    const overlayGenMatch = /^\/api\/flights\/([^/]+)\/overlay\/generate$/.exec(pathname);
    if (overlayGenMatch && req.method === 'POST') {
      const id = sanitizeId(overlayGenMatch[1]);
      if (!id) {
        sendJson(req, res, 400, { error: 'Invalid flight ID' });
        return;
      }
      const bundleDir = path.join(FLIGHTS_DIR, id);
      const jsonPath = path.join(bundleDir, 'flight.json');
      if (!fs.existsSync(jsonPath)) {
        sendJson(req, res, 404, { error: 'Flight not found' });
        return;
      }
      const venvPy = path.join(ROOT, '.venv', 'bin', 'python');
      const pyBin = fs.existsSync(venvPy) ? venvPy : '/opt/homebrew/bin/python3';
      const scriptPath = path.join(ROOT, 'scripts', 'generate_ground_overlay.py');

      const jobId = `ov_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      const job = {
        id: jobId,
        status: 'running',
        stage: 'parsing_dem',
        percent: 3,
        flightId: id,
        error: null,
      };
      importJobs.set(jobId, job);

      const proc = spawn(pyBin, [scriptPath, id], { stdio: ['ignore', 'pipe', 'pipe'] });
      let outBuf = '';
      let errBuf = '';
      proc.stdout.on('data', (chunk) => {
        outBuf += chunk.toString();
        const lines = outBuf.split(/\r?\n/);
        outBuf = lines.pop() || '';
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const msg = JSON.parse(line);
            if (msg.stage) job.stage = msg.stage;
            if (typeof msg.percent === 'number') job.percent = msg.percent;
            if (msg.coveragePct != null) job.coveragePct = msg.coveragePct;
          } catch {}
        }
      });
      proc.stderr.on('data', (chunk) => {
        errBuf += chunk.toString();
        if (errBuf.length > 3000) errBuf = errBuf.slice(-3000);
      });
      proc.on('close', (code) => {
        if (code === 0) {
          job.status = 'done';
          job.stage = 'done';
          job.percent = 100;
        } else {
          job.status = 'error';
          job.error = errBuf.trim().split('\n').pop() || `Exit code ${code}`;
        }
      });
      proc.on('error', (err) => {
        job.status = 'error';
        job.error = err.message;
      });

      sendJson(req, res, 202, { ok: true, jobId });
      return;
    }

    // Upload Colab-generated ground_overlay.png / ground_overlay.json into a flight bundle
    const overlayMatch = /^\/api\/flights\/([^/]+)\/overlay$/.exec(pathname);
    if (overlayMatch && req.method === 'PUT') {
      const id = sanitizeId(overlayMatch[1]);
      const file = path.basename(parsed.searchParams.get('file') || '');
      if (!id || !['ground_overlay.png', 'ground_overlay.json'].includes(file)) {
        sendJson(req, res, 400, { error: 'Invalid flight ID or overlay filename' });
        return;
      }
      const bundleDir = path.join(FLIGHTS_DIR, id);
      const jsonPath = path.join(bundleDir, 'flight.json');
      if (!fs.existsSync(jsonPath)) {
        sendJson(req, res, 404, { error: 'Flight not found' });
        return;
      }
      const destPath = path.join(bundleDir, file);
      await new Promise((resolve, reject) => {
        const ws = fs.createWriteStream(destPath);
        req.pipe(ws);
        ws.on('finish', resolve);
        ws.on('error', reject);
        req.on('error', reject);
      });
      const cur = JSON.parse(fs.readFileSync(jsonPath, 'utf-8'));
      if (!cur.files) cur.files = {};
      if (file === 'ground_overlay.png') {
        cur.files.groundOverlay = 'ground_overlay.png';
      } else if (file === 'ground_overlay.json') {
        cur.files.groundOverlayMeta = 'ground_overlay.json';
        try {
          cur.groundOverlayMeta = JSON.parse(fs.readFileSync(destPath, 'utf-8'));
        } catch {}
      }
      cur.updatedAt = new Date().toISOString();
      fs.writeFileSync(jsonPath, JSON.stringify(cur, null, 2), 'utf-8');
      sendJson(req, res, 200, cur);
      return;
    }

    const flightApiMatch = /^\/api\/flights\/([^/]+)$/.exec(pathname);
    if (flightApiMatch) {
      const id = sanitizeId(flightApiMatch[1]);
      if (!id) {
        sendJson(req, res, 400, { error: 'Invalid flight ID' });
        return;
      }
      const bundleDir = path.join(FLIGHTS_DIR, id);
      const jsonPath = path.join(bundleDir, 'flight.json');
      if (!fs.existsSync(jsonPath)) {
        sendJson(req, res, 404, { error: 'Flight not found' });
        return;
      }
      if (isGetOrHead) {
        sendJson(req, res, 200, JSON.parse(fs.readFileSync(jsonPath, 'utf-8')));
        return;
      }
      if (req.method === 'PATCH') {
        const body = JSON.parse(await readBody(req));
        const cur = JSON.parse(fs.readFileSync(jsonPath, 'utf-8'));
        if (typeof body.title === 'string') cur.title = body.title.trim();
        if (typeof body.site === 'string') cur.site = body.site.trim();
        if (typeof body.notes === 'string') cur.notes = body.notes;
        if (typeof body.favorite === 'boolean') cur.favorite = body.favorite;
        if (Array.isArray(body.tags)) cur.tags = body.tags.map((x) => String(x).trim()).filter(Boolean);
        if (typeof body.offsetSec === 'number' && Number.isFinite(body.offsetSec)) {
          cur.offsetSec = body.offsetSec;
        }
        if (Array.isArray(body.events)) cur.events = body.events;
        cur.updatedAt = new Date().toISOString();
        fs.writeFileSync(jsonPath, JSON.stringify(cur, null, 2), 'utf-8');
        sendJson(req, res, 200, cur);
        return;
      }
      if (req.method === 'DELETE') {
        fs.rmSync(bundleDir, { recursive: true, force: true });
        sendJson(req, res, 200, { ok: true });
        return;
      }
    }

    // Serve static files inside a flight bundle: /flights/<id>/<filename>
    const flightAssetMatch = /^\/flights\/([^/]+)\/([^/]+)$/.exec(pathname);
    if (flightAssetMatch && isGetOrHead) {
      const id = sanitizeId(flightAssetMatch[1]);
      const file = path.basename(flightAssetMatch[2]);
      if (!id || !file) {
        res.writeHead(400);
        res.end('Bad Request');
        return;
      }
      const target = path.join(FLIGHTS_DIR, id, file);
      if (file.startsWith('imu_') && file.endsWith('.json')) {
        serveGzippedJsonFile(req, res, target);
        return;
      }
      const cache = /\.(mp4|webm|mov|jpg|jpeg|png)$/i.test(file)
        ? 'public, max-age=3600'
        : 'public, max-age=300';
      serveFileWithRange(req, res, target, { cacheControl: cache });
      return;
    }

    // --- Legacy / Compatibility Endpoints ---
    if (pathname === '/api/files' && isGetOrHead) {
      const igcs = fs.existsSync(IGC_DIR)
        ? fs.readdirSync(IGC_DIR).filter((f) => f.toLowerCase().endsWith('.igc')).sort()
        : [];
      const videos = fs.existsSync(VIDEOS_DIR)
        ? fs.readdirSync(VIDEOS_DIR).filter((f) => /\.(mp4|webm|mov)$/i.test(f)).sort()
        : [];
      const imus = fs.existsSync(DATA_DIR)
        ? fs.readdirSync(DATA_DIR).filter((f) => /^imu_.*_10hz\.json$/i.test(f)).sort()
        : [];
      let metadata = null;
      const metaPath = path.join(VIDEOS_DIR, 'metadata.json');
      if (fs.existsSync(metaPath)) {
        try {
          metadata = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
        } catch {}
      }
      const videoImuMap = {};
      for (const v of videos) {
        const matched = matchImuForVideo(v, imus);
        if (matched) videoImuMap[v] = matched;
      }
      sendJson(req, res, 200, { igcs, videos, imus, videoImuMap, metadata });
      return;
    }

    if (pathname === '/api/imu' && isGetOrHead) {
      const imuFiles = fs.existsSync(DATA_DIR)
        ? fs.readdirSync(DATA_DIR).filter((f) => /^imu_.*_10hz\.json$/i.test(f)).sort()
        : [];
      let target = parsed.searchParams.get('file');
      if (!target) {
        const video = parsed.searchParams.get('video') || '';
        target = matchImuForVideo(video, imuFiles);
      }
      if (!target) {
        sendJson(req, res, 404, { error: 'No matching IMU file' });
        return;
      }
      serveGzippedJsonFile(req, res, path.join(DATA_DIR, path.basename(target)));
      return;
    }

    if (pathname === '/api/annotations') {
      const flightId = (parsed.searchParams.get('flight') || 'default').replace(/[^a-zA-Z0-9._-]/g, '_');
      const filePath = path.join(DATA_DIR, `annotations_${flightId}.json`);
      if (isGetOrHead) {
        if (fs.existsSync(filePath)) {
          try {
            sendJson(req, res, 200, JSON.parse(fs.readFileSync(filePath, 'utf-8')));
          } catch {
            sendJson(req, res, 200, { offsetSec: null, events: [] });
          }
        } else {
          sendJson(req, res, 200, { offsetSec: null, events: [] });
        }
        return;
      }
      if (req.method === 'POST') {
        const body = await readBody(req);
        const json = JSON.parse(body);
        const safePayload = {
          offsetSec: typeof json.offsetSec === 'number' && Number.isFinite(json.offsetSec) ? json.offsetSec : null,
          events: Array.isArray(json.events) ? json.events : [],
        };
        fs.writeFileSync(filePath, JSON.stringify(safePayload, null, 2), 'utf-8');
        sendJson(req, res, 200, { ok: true });
        return;
      }
    }

    const tileMatch = /^\/api\/tile\/(dem|sat)\/(\d+)\/(\d+)\/(\d+)$/.exec(pathname);
    if (tileMatch && isGetOrHead) {
      const [, kind, z, x, y] = tileMatch;
      await serveCachedTile(req, res, kind, z, x, y);
      return;
    }

    if (pathname.startsWith('/igc/') && isGetOrHead) {
      const rel = path.basename(pathname);
      serveFileWithRange(req, res, path.join(IGC_DIR, rel), { cacheControl: 'public, max-age=300' });
      return;
    }

    if (pathname.startsWith('/videos/') && isGetOrHead) {
      const rel = path.basename(pathname);
      serveFileWithRange(req, res, path.join(VIDEOS_DIR, rel), { cacheControl: 'public, max-age=3600' });
      return;
    }

    const safeRel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const target = path.resolve(PUBLIC_DIR, safeRel);
    if (!target.startsWith(PUBLIC_DIR)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    serveFileWithRange(req, res, target, { cacheControl: 'no-cache' });
  } catch (err) {
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    }
    res.end(`Server error: ${err.message}`);
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Paragliding Flight Analyzer running at http://${HOST}:${PORT}`);
  // Non-blocking background sync so server is immediately responsive even if CloudStorage is slow
  runGDriveSyncAsync(20000).then((syncRes) => {
    if (syncRes.ok) {
      console.log(
        `Google Drive IGC sync (${syncRes.gdriveDir}): ${syncRes.added.length} added, ${syncRes.skipped} existing (total ${syncRes.total})`
      );
    } else {
      console.warn(`Google Drive IGC sync skipped: ${syncRes.error}`);
    }
  });
});
