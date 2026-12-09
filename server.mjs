import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const IGC_DIR = path.join(ROOT, 'igc');
const VIDEOS_DIR = path.join(ROOT, 'videos');
const CACHE_DIR = path.join(ROOT, '.cache', 'tiles');
const DATA_DIR = path.join(ROOT, 'data');

fs.mkdirSync(CACHE_DIR, { recursive: true });
fs.mkdirSync(DATA_DIR, { recursive: true });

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
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.igc': 'text/plain; charset=utf-8',
};

function sendJson(res, status, data) {
  const body = JSON.stringify(data, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-cache',
  });
  res.end(body);
}

function serveFileWithRange(req, res, filePath) {
  if (!fs.existsSync(filePath)) {
    res.writeHead(404);
    res.end('Not Found');
    return;
  }
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const total = stat.size;
  const range = req.headers.range;

  if (range) {
    const match = /bytes=(\d*)-(\d*)/.exec(range);
    if (!match) {
      res.writeHead(416, { 'Content-Range': `bytes */${total}` });
      res.end();
      return;
    }
    const start = match[1] ? parseInt(match[1], 10) : 0;
    const end = match[2] ? Math.min(parseInt(match[2], 10), total - 1) : total - 1;
    if (start > end || start >= total) {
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
      'Cache-Control': 'no-cache',
    });
    fs.createReadStream(filePath, { start, end }).pipe(res);
  } else {
    res.writeHead(200, {
      'Content-Length': total,
      'Accept-Ranges': 'bytes',
      'Content-Type': contentType,
      'Cache-Control': 'no-cache',
    });
    fs.createReadStream(filePath).pipe(res);
  }
}

async function serveCachedTile(res, kind, z, x, y) {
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
    const arrayBuf = await upstream.arrayBuffer();
    const buf = Buffer.from(arrayBuf);
    fs.writeFileSync(cachePath, buf);
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': buf.length,
      'Cache-Control': 'public, max-age=86400',
    });
    res.end(buf);
  } catch (err) {
    res.writeHead(502);
    res.end(`Tile fetch failed: ${err.message}`);
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const parsed = new URL(req.url, `http://${req.headers.host}`);
    const pathname = decodeURIComponent(parsed.pathname);

    if (pathname === '/api/files' && req.method === 'GET') {
      const igcs = fs.existsSync(IGC_DIR)
        ? fs.readdirSync(IGC_DIR).filter((f) => f.toLowerCase().endsWith('.igc'))
        : [];
      const videos = fs.existsSync(VIDEOS_DIR)
        ? fs.readdirSync(VIDEOS_DIR).filter((f) => /\.(mp4|webm|mov)$/i.test(f))
        : [];
      let metadata = null;
      const metaPath = path.join(VIDEOS_DIR, 'metadata.json');
      if (fs.existsSync(metaPath)) {
        try {
          metadata = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
        } catch {}
      }
      sendJson(res, 200, { igcs, videos, metadata });
      return;
    }

    if (pathname === '/api/annotations') {
      const flightId = (parsed.searchParams.get('flight') || 'default').replace(/[^a-zA-Z0-9._-]/g, '_');
      const filePath = path.join(DATA_DIR, `annotations_${flightId}.json`);
      if (req.method === 'GET') {
        if (fs.existsSync(filePath)) {
          sendJson(res, 200, JSON.parse(fs.readFileSync(filePath, 'utf-8')));
        } else {
          sendJson(res, 200, { offsetSec: null, events: [] });
        }
        return;
      }
      if (req.method === 'POST') {
        const body = await readBody(req);
        const json = JSON.parse(body);
        fs.writeFileSync(filePath, JSON.stringify(json, null, 2), 'utf-8');
        sendJson(res, 200, { ok: true });
        return;
      }
    }

    const tileMatch = /^\/api\/tile\/(dem|sat)\/(\d+)\/(\d+)\/(\d+)$/.exec(pathname);
    if (tileMatch && req.method === 'GET') {
      const [, kind, z, x, y] = tileMatch;
      await serveCachedTile(res, kind, z, x, y);
      return;
    }

    if (pathname.startsWith('/igc/')) {
      const rel = path.basename(pathname);
      serveFileWithRange(req, res, path.join(IGC_DIR, rel));
      return;
    }

    if (pathname.startsWith('/videos/')) {
      const rel = path.basename(pathname);
      serveFileWithRange(req, res, path.join(VIDEOS_DIR, rel));
      return;
    }

    const safeRel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const target = path.resolve(PUBLIC_DIR, safeRel);
    if (!target.startsWith(PUBLIC_DIR)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    serveFileWithRange(req, res, target);
  } catch (err) {
    res.writeHead(500);
    res.end(`Server error: ${err.message}`);
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Paragliding Flight Analyzer running at http://${HOST}:${PORT}`);
});
