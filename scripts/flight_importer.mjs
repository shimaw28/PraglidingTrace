// Reusable Flight Bundle Importer:
// Parses IGC -> extracts Insta360 IMU (before downscaling!) -> scales down high-res video with Mac GPU (VideoToolbox)
// -> generates thumbnail -> auto-computes IMU x GPS sync offset -> writes flights/<flightId>/flight.json

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseIgc } from '../public/js/igcParser.js';
import { processImuData, estimateImuSyncOffset } from '../public/js/imuAnalyzer.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, '..');
export const FLIGHTS_DIR = path.join(ROOT, 'flights');
export const GEOCODE_CACHE_PATH = path.join(ROOT, '.cache', 'geocode_cache.json');
export const GDRIVE_IGC_DIR =
  process.env.GDRIVE_IGC_DIR ||
  '/Users/sotaro/Library/CloudStorage/GoogleDrive-shima.w28@gmail.com/My Drive/AI/data/paragliding/igc';

let lastNominatimReqMs = 0;

function loadGeocodeCache() {
  try {
    if (fs.existsSync(GEOCODE_CACHE_PATH)) {
      return JSON.parse(fs.readFileSync(GEOCODE_CACHE_PATH, 'utf-8'));
    }
  } catch {}
  return {};
}

function saveGeocodeCache(cache) {
  try {
    fs.mkdirSync(path.dirname(GEOCODE_CACHE_PATH), { recursive: true });
    fs.writeFileSync(GEOCODE_CACHE_PATH, JSON.stringify(cache, null, 2), 'utf-8');
  } catch {}
}

/**
 * Reverse-geocode takeoff coordinates (lat, lon) into a concise flying site name
 * using OpenStreetMap Nominatim with persistent ~100m grid caching.
 */
export async function reverseGeocodeSite(lat, lon) {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return '';
  const key = `${lat.toFixed(3)},${lon.toFixed(3)}`;
  const cache = loadGeocodeCache();
  if (typeof cache[key] === 'string' && cache[key].length > 0) {
    return cache[key];
  }

  try {
    // Respect Nominatim's 1 req/sec rate limit
    const waitMs = Math.max(0, 1100 - (Date.now() - lastNominatimReqMs));
    if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
    lastNominatimReqMs = Date.now();

    const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=14&lat=${lat.toFixed(6)}&lon=${lon.toFixed(6)}`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 6000);
    const resp = await fetch(url, {
      headers: { 'User-Agent': 'ParaTrace/1.0 (paragliding flight log)' },
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    if (!resp.ok) return '';
    const data = await resp.json();
    const addr = data.address || {};
    const local =
      addr.suburb ||
      addr.neighbourhood ||
      addr.hamlet ||
      addr.village ||
      addr.locality ||
      data.name ||
      '';
    const muni = addr.town || addr.city || addr.municipality || addr.county || '';
    const parts = [];
    if (local) parts.push(local.trim());
    if (muni && !parts.some((p) => p.toLowerCase() === muni.trim().toLowerCase())) {
      parts.push(muni.trim());
    }
    const siteName = parts.join(', ') || (addr.state ? String(addr.state).trim() : '');
    if (siteName) {
      cache[key] = siteName;
      saveGeocodeCache(cache);
    }
    return siteName;
  } catch {
    return '';
  }
}

export function resolveBinary(name) {
  const candidates = [
    `/opt/homebrew/bin/${name}`,
    `/usr/local/bin/${name}`,
    `/usr/bin/${name}`,
    name,
  ];
  for (const c of candidates) {
    if (c === name) return c;
    if (fs.existsSync(c)) return c;
  }
  return name;
}

export const FFMPEG_BIN = resolveBinary('ffmpeg');
export const FFPROBE_BIN = resolveBinary('ffprobe');
export const PYTHON_BIN = resolveBinary('python3');

export function probeVideo(filePath) {
  const raw = execFileSync(
    FFPROBE_BIN,
    ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', filePath],
    { encoding: 'utf-8' }
  );
  const info = JSON.parse(raw);
  const vStream = info.streams?.find((s) => s.codec_type === 'video');
  const aStream = info.streams?.find((s) => s.codec_type === 'audio');
  const creationTime =
    info.format?.tags?.['com.apple.quicktime.creationdate'] ||
    info.format?.tags?.creation_time ||
    vStream?.tags?.creation_time ||
    null;
  const stat = fs.statSync(filePath);
  return {
    fileName: path.basename(filePath),
    fullPath: filePath,
    sizeBytes: stat.size,
    creationTimeUtc: creationTime,
    startUtcMs: creationTime ? Date.parse(creationTime) : null,
    durationSec: parseFloat(info.format?.duration || '0'),
    bitRate: parseInt(info.format?.bit_rate || '0', 10),
    video: vStream
      ? {
          codec: vStream.codec_name,
          width: vStream.width,
          height: vStream.height,
          fps: vStream.r_frame_rate,
        }
      : null,
    audio: aStream
      ? {
          codec: aStream.codec_name,
          sampleRate: aStream.sample_rate,
          channels: aStream.channels,
        }
      : null,
  };
}

export function generateThumbnail(videoPath, thumbPath, seekSec = null) {
  let targetSec = seekSec;
  if (targetSec == null) {
    try {
      const info = probeVideo(videoPath);
      targetSec = Math.min(180, Math.max(5, info.durationSec * 0.15));
    } catch {
      targetSec = 10;
    }
  }
  try {
    execFileSync(
      FFMPEG_BIN,
      [
        '-y',
        '-ss',
        targetSec.toFixed(1),
        '-i',
        videoPath,
        '-frames:v',
        '1',
        '-vf',
        'scale=640:-2',
        '-q:v',
        '4',
        thumbPath,
      ],
      { stdio: 'ignore' }
    );
    return fs.existsSync(thumbPath) && fs.statSync(thumbPath).size > 500;
  } catch {
    return false;
  }
}

/**
 * Extract Insta360 v3 IMU directly from source video file(s) into outJsonPath.
 * Gracefully returns false if video is not an Insta360 file.
 */
export function extractInsta360ImuFromFiles(videoPaths, outJsonPath) {
  if (!videoPaths || videoPaths.length === 0) return false;
  const pyCode = `
import json, math, re, struct, sys
from pathlib import Path

MAGIC = b'8db42d694ccc418790edff439fe026bf'
ACCEL_LSB = 1024.0
GYRO_LSB = 16.384

out_json = Path(sys.argv[1])
files = [Path(p) for p in sys.argv[2:]]

buckets_10 = {}
last_ts = -1
first_ts = None
total = 0
camera = 'Insta360'

for fp in files:
    sz = fp.stat().st_size
    if sz < 512:
        continue
    with open(fp, 'rb') as f:
        f.seek(sz - 72)
        hdr = f.read(72)
        if hdr[40:] != MAGIC:
            continue
        trailer_size, _ = struct.unpack('<II', hdr[32:40])
        trailer_start = sz - trailer_size
        f.seek(sz - 72 - 306)
        dir_bytes = f.read(300)
        entries = {}
        for i in range(0, 300, 10):
            rid, rfmt, rsz, roff = struct.unpack('<BBII', dir_bytes[i:i+10])
            if rsz > 0:
                entries[rid] = (rfmt, rsz, roff)
        if 0x03 not in entries:
            continue
        if 0x01 in entries:
            _, rsz1, roff1 = entries[0x01]
            f.seek(trailer_start + roff1)
            raw1 = f.read(min(rsz1, 4096))
            m = re.search(rb'Insta360[A-Za-z0-9 _.-]+', raw1)
            if m:
                camera = m.group(0).decode('ascii', errors='ignore').strip()
        _, rsz, roff = entries[0x03]
        f.seek(trailer_start + roff)
        buf = f.read(rsz)
    valid_len = (len(buf) // 20) * 20
    for ts_us, a0, a1, a2, g0, g1, g2 in struct.iter_unpack('<Q6H', buf[:valid_len]):
        if ts_us <= last_ts:
            continue
        last_ts = ts_us
        if first_ts is None:
            first_ts = ts_us
        total += 1
        ax = (a0 - 32768) / ACCEL_LSB
        ay = (a1 - 32768) / ACCEL_LSB
        az = (a2 - 32768) / ACCEL_LSB
        gx = (g0 - 32768) / GYRO_LSB
        gy = (g1 - 32768) / GYRO_LSB
        gz = (g2 - 32768) / GYRO_LSB
        b10 = (ts_us - first_ts) // 100_000
        acc = buckets_10.get(b10)
        if acc is None:
            buckets_10[b10] = [1, ax, ay, az, gx, gy, gz]
        else:
            acc[0] += 1; acc[1] += ax; acc[2] += ay; acc[3] += az
            acc[4] += gx; acc[5] += gy; acc[6] += gz

if total < 50:
    sys.exit(2)

t_arr, g_arr, ax_arr, ay_arr, az_arr, gx_arr, gy_arr, gz_arr = [], [], [], [], [], [], [], []
max_g, min_g = 0.0, 99.0
for b in sorted(buckets_10):
    c, ax, ay, az, gx, gy, gz_v = buckets_10[b]
    ax /= c; ay /= c; az /= c; gx /= c; gy /= c; gz_v /= c
    gf = math.sqrt(ax*ax + ay*ay + az*az)
    if gf > max_g: max_g = gf
    if gf < min_g: min_g = gf
    t_arr.append(round(b * 0.1, 1))
    g_arr.append(round(gf, 3))
    ax_arr.append(round(ax, 3)); ay_arr.append(round(ay, 3)); az_arr.append(round(az, 3))
    gx_arr.append(round(gx, 1)); gy_arr.append(round(gy, 1)); gz_arr.append(round(gz_v, 1))

payload = {
    'camera': camera,
    'sourceFiles': [f.name for f in files],
    'rawSamples': total,
    'rawRateHz': 1000,
    'sampleRateHz': 10,
    'firstTimestampUs': first_ts,
    'durationSec': round((last_ts - first_ts) / 1e6, 2),
    'stats': {'minG': round(min_g, 2), 'maxG': round(max_g, 2)},
    't': t_arr, 'g': g_arr, 'ax': ax_arr, 'ay': ay_arr, 'az': az_arr,
    'gx': gx_arr, 'gy': gy_arr, 'gz': gz_arr,
}
out_json.write_text(json.dumps(payload, separators=(',', ':')), encoding='utf-8')
`;
  try {
    execFileSync(PYTHON_BIN, ['-c', pyCode, outJsonPath, ...videoPaths], { stdio: 'ignore' });
    return fs.existsSync(outJsonPath) && fs.statSync(outJsonPath).size > 200;
  } catch {
    return false;
  }
}

function runFfmpegWithProgress(args, totalDurationSec, onProgress) {
  return new Promise((resolve) => {
    const proc = spawn(FFMPEG_BIN, [...args, '-progress', 'pipe:1', '-nostats'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    proc.stderr.on('data', (d) => {
      stderr += d.toString();
      if (stderr.length > 4000) stderr = stderr.slice(-4000);
    });
    let buf = '';
    proc.stdout.on('data', (d) => {
      buf += d.toString();
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() || '';
      for (const line of lines) {
        if (line.startsWith('out_time_us=')) {
          const us = parseInt(line.slice(12), 10);
          if (Number.isFinite(us) && totalDurationSec > 0 && onProgress) {
            const pct = Math.max(0, Math.min(99, Math.round((us / 1e6 / totalDurationSec) * 100)));
            onProgress(pct);
          }
        }
      }
    });
    proc.on('close', (code) => resolve({ code, stderr }));
    proc.on('error', (err) => resolve({ code: 1, stderr: err.message }));
  });
}

/**
 * Scale down 1 or more high-res source videos into a single seek-optimized 720p 25fps H.264 MP4.
 * Uses Apple VideoToolbox GPU on macOS with automatic fallback to libx264.
 */
export async function downscaleVideos(videoPaths, outputPath, onProgress = null) {
  const probed = videoPaths.map((p) => probeVideo(p));
  const totalDurationSec = probed.reduce((s, p) => s + (p.durationSec || 0), 0);
  const firstCreation = probed[0]?.creationTimeUtc || null;

  const concatListPath = `${outputPath}.concat.txt`;
  let inputArgs;
  if (videoPaths.length === 1) {
    inputArgs = ['-y', '-i', videoPaths[0]];
  } else {
    const body = videoPaths
      .map((p) => `file '${p.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`)
      .join('\n');
    fs.writeFileSync(concatListPath, body, 'utf-8');
    inputArgs = ['-y', '-f', 'concat', '-safe', '0', '-i', concatListPath];
  }

  const commonTail = [
    '-map', '0:v:0',
    '-map', '0:a:0?',
    '-map_metadata', '0',
    '-map_metadata:s:v', '0:s:v',
    '-map_metadata:s:a', '0:s:a?',
    ...(firstCreation ? ['-metadata', `creation_time=${firstCreation}`] : []),
    '-movflags', '+faststart+use_metadata_tags',
    outputPath,
  ];

  // Try Apple Silicon VideoToolbox hardware encoder first on macOS
  let res = { code: 1, stderr: '' };
  if (process.platform === 'darwin') {
    const vtArgs = [
      ...inputArgs,
      '-vf', 'scale=1280:-2,fps=25',
      '-c:v', 'h264_videotoolbox',
      '-b:v', '2.5M',
      '-maxrate', '3.5M',
      '-bufsize', '6M',
      '-g', '25',
      '-bf', '0',
      '-pix_fmt', 'yuv420p',
      '-c:a', 'aac',
      '-b:a', '96k',
      ...commonTail,
    ];
    res = await runFfmpegWithProgress(vtArgs, totalDurationSec, onProgress);
  }

  // Fallback to libx264 CPU encoder
  if (res.code !== 0) {
    const cpuArgs = [
      ...inputArgs,
      '-vf', 'scale=1280:-2,fps=25',
      '-c:v', 'libx264',
      '-preset', 'veryfast',
      '-crf', '26',
      '-maxrate', '2.5M',
      '-bufsize', '5M',
      '-g', '25',
      '-bf', '0',
      '-pix_fmt', 'yuv420p',
      '-c:a', 'aac',
      '-b:a', '96k',
      ...commonTail,
    ];
    res = await runFfmpegWithProgress(cpuArgs, totalDurationSec, onProgress);
  }

  fs.rmSync(concatListPath, { force: true });
  if (res.code !== 0) {
    throw new Error(`FFmpeg downscale failed: ${res.stderr.slice(-400)}`);
  }

  const outStat = fs.statSync(outputPath);
  return {
    outputSizeBytes: outStat.size,
    outputSizeMB: Number((outStat.size / (1024 * 1024)).toFixed(1)),
    creationTimeUtc: firstCreation,
    startUtcMs: probed[0]?.startUtcMs || null,
    totalDurationSec: Number(totalDurationSec.toFixed(2)),
    sourceFiles: probed.map((p) => p.fileName),
  };
}

function makeFlightId(flight, siteHint = '') {
  const dateStr = flight.meta.dateStr || new Date(flight.startMs).toISOString().slice(0, 10);
  const local = new Date(flight.startMs + (flight.meta.tzOffsetMinutes || 0) * 60000);
  const hh = String(local.getUTCHours()).padStart(2, '0');
  const mm = String(local.getUTCMinutes()).padStart(2, '0');
  const rawSlug = siteHint || flight.meta.site || flight.meta.glider || 'flight';
  const slug =
    rawSlug
      .replace(/SKY PARAGLIDERS\s*/i, '')
      .replace(/[^a-zA-Z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 24) || 'flight';
  let base = `${dateStr}_${hh}${mm}_${slug}`;
  let candidate = base;
  let seq = 2;
  while (fs.existsSync(path.join(FLIGHTS_DIR, candidate))) {
    candidate = `${base}_${seq++}`;
  }
  return candidate;
}

function parseFilenameStartMs(filename, tzOffsetMinutes = 0) {
  const m = /(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})/.exec(filename || '');
  if (!m) return null;
  const ms = Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`);
  return Number.isNaN(ms) ? null : ms - tzOffsetMinutes * 60000;
}

/**
 * Compute initial video sync offset (sec) while automatically detecting and correcting
 * action-camera / converter timezone quirks (e.g. local wall-clock time written into MP4
 * `creation_time` with a `Z` suffix, causing a ±3h / ±9h shift).
 */
export function resolveVideoStartOffset(flight, videoMeta, firstVideoPath = '') {
  const tzMin = flight.meta.tzOffsetMinutes || 0;
  const candidates = [];

  if (videoMeta?.startUtcMs && Number.isFinite(videoMeta.startUtcMs)) {
    candidates.push({ ms: videoMeta.startUtcMs, fixedTz: false });
    if (tzMin !== 0) {
      // Camera wrote local wall-clock time labeled 'Z' -> convert to true UTC
      candidates.push({ ms: videoMeta.startUtcMs - tzMin * 60000, fixedTz: true });
      candidates.push({ ms: videoMeta.startUtcMs + tzMin * 60000, fixedTz: true });
    }
  }
  const fnMs = parseFilenameStartMs(firstVideoPath || videoMeta?.sourceFiles?.[0] || '', tzMin);
  if (fnMs != null) {
    candidates.push({ ms: fnMs, fixedTz: true });
  }
  if (candidates.length === 0) return 0;

  let best = candidates[0];
  let bestAbs = Math.abs(flight.startMs - best.ms);
  for (const c of candidates.slice(1)) {
    const diffAbs = Math.abs(flight.startMs - c.ms);
    // Prefer a timezone-corrected / filename match when raw timestamp is off by >30 min
    if (diffAbs + 60000 < bestAbs) {
      best = c;
      bestAbs = diffAbs;
    }
  }

  if (best.fixedTz && videoMeta && bestAbs < 1800 * 1000) {
    videoMeta.rawCreationTimeUtc = videoMeta.creationTimeUtc;
    videoMeta.startUtcMs = best.ms;
    videoMeta.creationTimeUtc = new Date(best.ms).toISOString();
  }
  return Number(((flight.startMs - best.ms) / 1000).toFixed(1));
}

/**
 * Full end-to-end flight bundle builder.
 */
export async function importFlightBundle({
  igcPath,
  videoPaths = [],
  harnessPath = null,
  harnessPaths = [],
  title = '',
  site = '',
  notes = '',
  skipDownscaleIfSmall = false,
  onStatus = () => {},
}) {
  fs.mkdirSync(FLIGHTS_DIR, { recursive: true });
  onStatus({ stage: 'parsing_igc', percent: 5 });

  const igcText = fs.readFileSync(igcPath, 'utf-8');
  const flight = parseIgc(igcText, path.basename(igcPath));
  const flightId = makeFlightId(flight, site);
  const bundleDir = path.join(FLIGHTS_DIR, flightId);
  fs.mkdirSync(bundleDir, { recursive: true });

  // 1. Copy IGC into bundle
  const destIgc = path.join(bundleDir, 'track.igc');
  fs.copyFileSync(igcPath, destIgc);

  // 2. Optional Harness Sensor Logger ZIP/CSV (supports 1 long file or multiple split files; auto-trims to IGC window)
  let harnessFile = null;
  let harnessImuJson = null;
  let harnessOffsetSec = 0;
  const allHarness = [
    ...(harnessPath ? [harnessPath] : []),
    ...(Array.isArray(harnessPaths) ? harnessPaths : []),
  ].filter((p) => p && fs.existsSync(p));
  if (allHarness.length > 0) {
    const savedPaths = [];
    for (let i = 0; i < allHarness.length; i++) {
      const ext = path.extname(allHarness[i]).toLowerCase() || '.zip';
      const name = allHarness.length === 1 ? `imu_harness${ext}` : `imu_harness_${i + 1}${ext}`;
      const dest = path.join(bundleDir, name);
      fs.copyFileSync(allHarness[i], dest);
      savedPaths.push(dest);
    }
    harnessFile = allHarness.length === 1 ? path.basename(savedPaths[0]) : `${allHarness.length} files`;
    const outHarnessJson = path.join(bundleDir, 'imu_harness_10hz.json');
    const endMs = flight.startMs + flight.duration * 1000;
    if (extractSensorLogImu(savedPaths, outHarnessJson, { startMs: flight.startMs, endMs })) {
      harnessImuJson = 'imu_harness_10hz.json';
      try {
        const rawImu = JSON.parse(fs.readFileSync(outHarnessJson, 'utf-8'));
        const imu = processImuData(rawImu);
        let guess = 0;
        if (rawImu.startUtcMs && flight.startMs) {
          guess = Number(((flight.startMs - rawImu.startUtcMs) / 1000).toFixed(1));
        }
        const sync = estimateImuSyncOffset(flight, imu, guess, 90);
        harnessOffsetSec = sync && sync.correlation >= 0.35 ? sync.offsetSec : guess;
      } catch {}
    }
  }

  // 3. Videos: extract IMU BEFORE downscaling, then downscale & thumbnail
  let videoFile = null;
  let thumbFile = null;
  let imuCamFile = null;
  let videoMeta = null;
  let offsetSec = 0;

  const sortedVideos = [...videoPaths].filter((p) => fs.existsSync(p)).sort();
  if (sortedVideos.length > 0) {
    // 3a. Extract Insta360 IMU before FFmpeg strips binary trailer
    onStatus({ stage: 'extracting_imu', percent: 12 });
    const imuOutPath = path.join(bundleDir, 'imu_cam_10hz.json');
    if (extractInsta360ImuFromFiles(sortedVideos, imuOutPath)) {
      imuCamFile = 'imu_cam_10hz.json';
    }

    // 3b. Downscale / normalize video
    const destVideo = path.join(bundleDir, 'video_light.mp4');
    const firstProbe = probeVideo(sortedVideos[0]);
    const isAlreadyLight =
      skipDownscaleIfSmall &&
      sortedVideos.length === 1 &&
      firstProbe.video &&
      firstProbe.video.width <= 1280 &&
      firstProbe.video.codec === 'h264';

    if (isAlreadyLight) {
      fs.copyFileSync(sortedVideos[0], destVideo);
      videoMeta = {
        outputSizeBytes: firstProbe.sizeBytes,
        outputSizeMB: Number((firstProbe.sizeBytes / (1024 * 1024)).toFixed(1)),
        creationTimeUtc: firstProbe.creationTimeUtc,
        startUtcMs: firstProbe.startUtcMs,
        totalDurationSec: Number(firstProbe.durationSec.toFixed(2)),
        sourceFiles: [firstProbe.fileName],
      };
      onStatus({ stage: 'downscaling_video', percent: 85 });
    } else {
      onStatus({ stage: 'downscaling_video', percent: 18 });
      videoMeta = await downscaleVideos(sortedVideos, destVideo, (ffPct) => {
        const mapped = 18 + Math.round(ffPct * 0.68);
        onStatus({ stage: 'downscaling_video', percent: mapped });
      });
    }
    videoFile = 'video_light.mp4';

    // 3c. Thumbnail
    onStatus({ stage: 'generating_thumb', percent: 90 });
    const thumbPath = path.join(bundleDir, 'thumb.jpg');
    if (generateThumbnail(destVideo, thumbPath)) {
      thumbFile = 'thumb.jpg';
    }

    // 3d. Estimate initial offset + refine via IMU x GPS cross-correlation!
    onStatus({ stage: 'syncing_offset', percent: 95 });
    const guessOffset = resolveVideoStartOffset(flight, videoMeta, sortedVideos[0]);
    offsetSec = guessOffset;

    if (imuCamFile) {
      try {
        const rawImu = JSON.parse(fs.readFileSync(path.join(bundleDir, imuCamFile), 'utf-8'));
        const imu = processImuData(rawImu);
        const sync = estimateImuSyncOffset(flight, imu, guessOffset, 90);
        if (sync && sync.correlation >= 0.35) {
          offsetSec = sync.offsetSec;
        }
      } catch {}
    }
  }

  let finalSite = (site || (flight.meta.site && flight.meta.site !== '?' ? flight.meta.site : '')).trim();
  const launchPt = flight.points?.[0];
  if (!finalSite && launchPt) {
    finalSite = await reverseGeocodeSite(launchPt.lat, launchPt.lon);
  }
  const finalTitle =
    title ||
    `${flight.meta.dateStr || 'Flight'}${finalSite ? ` ${finalSite}` : ''}${
      flight.meta.glider ? ` (${flight.meta.glider.replace(/^SKY PARAGLIDERS\s*/i, '')})` : ''
    }`;

  const manifest = {
    id: flightId,
    title: finalTitle,
    site: finalSite,
    notes,
    favorite: false,
    tags: [],
    dateStr: flight.meta.dateStr || '',
    startUtcMs: flight.startMs,
    durationSec: Math.round(flight.duration),
    glider: flight.meta.glider || '',
    pilot: flight.meta.pilot || '',
    stats: {
      maxAlt: Math.round(flight.stats.maxAlt),
      minAlt: Math.round(flight.stats.minAlt),
      totalClimb: Math.round(flight.stats.totalClimb),
      totalDistKm: Number(flight.stats.totalDistKm.toFixed(1)),
      maxVario: Number(flight.stats.maxVario.toFixed(2)),
      maxSpeed: Number(flight.stats.maxSpeed.toFixed(1)),
    },
    files: {
      igc: 'track.igc',
      video: videoFile,
      thumb: thumbFile,
      imuCam: imuCamFile,
      imuHarness: harnessFile,
      imuHarnessJson: harnessImuJson,
    },
    videoMeta,
    offsetSec,
    harnessOffsetSec,
    events: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  fs.writeFileSync(path.join(bundleDir, 'flight.json'), JSON.stringify(manifest, null, 2), 'utf-8');
  onStatus({ stage: 'done', percent: 100, flightId });
  return manifest;
}

/**
 * Extract 10Hz IMU JSON from one or more iPhone/Android Sensor Logger ZIP/CSV files.
 * Automatically trims long / all-day recordings to the IGC flight window [startMs, endMs].
 */
export function extractSensorLogImu(inputPaths, outJsonPath, { startMs = null, endMs = null, marginSec = 60 } = {}) {
  const list = (Array.isArray(inputPaths) ? inputPaths : [inputPaths]).filter((p) => p && fs.existsSync(p));
  if (list.length === 0) return false;
  const scriptPath = path.join(__dirname, 'extract_sensorlog.py');
  if (!fs.existsSync(scriptPath)) return false;
  const args = [scriptPath, '--out', outJsonPath, '--margin-sec', String(marginSec)];
  if (typeof startMs === 'number' && Number.isFinite(startMs)) args.push('--start-ms', String(startMs));
  if (typeof endMs === 'number' && Number.isFinite(endMs)) args.push('--end-ms', String(endMs));
  args.push(...list);
  try {
    execFileSync(PYTHON_BIN, args, {
      stdio: 'pipe',
      timeout: 180000,
    });
    return fs.existsSync(outJsonPath) && fs.statSync(outJsonPath).size > 200;
  } catch {
    return false;
  }
}

/**
 * Attach video(s) and/or Sensor Logger ZIP/CSV file(s) to an existing flight bundle.
 * Extracts Insta360 IMU (before downscaling), scales down video via VideoToolbox,
 * generates thumbnail, merges/trims SensorLog to the IGC flight window, and auto-syncs offsetSec.
 */
export async function attachMediaToFlightBundle({
  flightId,
  videoPaths = [],
  harnessPath = null,
  harnessPaths = [],
  skipDownscaleIfSmall = false,
  onStatus = () => {},
}) {
  const bundleDir = path.join(FLIGHTS_DIR, flightId);
  const jsonPath = path.join(bundleDir, 'flight.json');
  const igcPath = path.join(bundleDir, 'track.igc');
  if (!fs.existsSync(jsonPath) || !fs.existsSync(igcPath)) {
    throw new Error(`Flight bundle not found: ${flightId}`);
  }

  onStatus({ stage: 'parsing_igc', percent: 5, flightId });
  const manifest = JSON.parse(fs.readFileSync(jsonPath, 'utf-8'));
  if (!manifest.files) manifest.files = { igc: 'track.igc' };
  const igcText = fs.readFileSync(igcPath, 'utf-8');
  const flight = parseIgc(igcText, manifest.sourceIgcFile || 'track.igc');

  // 1. Optional SensorLog ZIP/CSV (1 long all-day file OR multiple split files -> auto-merged & trimmed to IGC window)
  const allHarness = [
    ...(harnessPath ? [harnessPath] : []),
    ...(Array.isArray(harnessPaths) ? harnessPaths : []),
  ].filter((p) => p && fs.existsSync(p));
  if (allHarness.length > 0) {
    onStatus({ stage: 'extracting_imu', percent: 10, flightId });
    const savedPaths = [];
    for (let i = 0; i < allHarness.length; i++) {
      const ext = path.extname(allHarness[i]).toLowerCase() || '.zip';
      const name = allHarness.length === 1 ? `imu_harness${ext}` : `imu_harness_${i + 1}${ext}`;
      const dest = path.join(bundleDir, name);
      fs.copyFileSync(allHarness[i], dest);
      savedPaths.push(dest);
    }
    manifest.files.imuHarness =
      allHarness.length === 1 ? path.basename(savedPaths[0]) : `${allHarness.length} files`;

    const outHarnessJson = path.join(bundleDir, 'imu_harness_10hz.json');
    const endMs = flight.startMs + flight.duration * 1000;
    if (extractSensorLogImu(savedPaths, outHarnessJson, { startMs: flight.startMs, endMs })) {
      manifest.files.imuHarnessJson = 'imu_harness_10hz.json';
      try {
        const rawImu = JSON.parse(fs.readFileSync(outHarnessJson, 'utf-8'));
        const imu = processImuData(rawImu);
        let guess = 0;
        if (rawImu.startUtcMs && flight.startMs) {
          guess = Number(((flight.startMs - rawImu.startUtcMs) / 1000).toFixed(1));
        }
        const sync = estimateImuSyncOffset(flight, imu, guess, 90);
        manifest.harnessOffsetSec = sync && sync.correlation >= 0.35 ? sync.offsetSec : guess;
      } catch {}
    }
  }

  // 2. Optional Video(s): extract IMU BEFORE downscaling, then downscale & thumbnail
  const sortedVideos = [...videoPaths].filter((p) => fs.existsSync(p)).sort();
  if (sortedVideos.length > 0) {
    onStatus({ stage: 'extracting_imu', percent: 15, flightId });
    const imuOutPath = path.join(bundleDir, 'imu_cam_10hz.json');
    if (extractInsta360ImuFromFiles(sortedVideos, imuOutPath)) {
      manifest.files.imuCam = 'imu_cam_10hz.json';
    }

    const destVideo = path.join(bundleDir, 'video_light.mp4');
    const firstProbe = probeVideo(sortedVideos[0]);
    const isAlreadyLight =
      skipDownscaleIfSmall &&
      sortedVideos.length === 1 &&
      firstProbe.video &&
      firstProbe.video.width <= 1280 &&
      firstProbe.video.codec === 'h264';

    let videoMeta = null;
    if (isAlreadyLight) {
      fs.copyFileSync(sortedVideos[0], destVideo);
      videoMeta = {
        outputSizeBytes: firstProbe.sizeBytes,
        outputSizeMB: Number((firstProbe.sizeBytes / (1024 * 1024)).toFixed(1)),
        creationTimeUtc: firstProbe.creationTimeUtc,
        startUtcMs: firstProbe.startUtcMs,
        totalDurationSec: Number(firstProbe.durationSec.toFixed(2)),
        sourceFiles: [firstProbe.fileName],
      };
      onStatus({ stage: 'downscaling_video', percent: 85, flightId });
    } else {
      onStatus({ stage: 'downscaling_video', percent: 20, flightId });
      videoMeta = await downscaleVideos(sortedVideos, destVideo, (ffPct) => {
        const mapped = 20 + Math.round(ffPct * 0.66);
        onStatus({ stage: 'downscaling_video', percent: mapped, flightId });
      });
    }
    manifest.files.video = 'video_light.mp4';
    manifest.videoMeta = videoMeta;

    onStatus({ stage: 'generating_thumb', percent: 90, flightId });
    const thumbPath = path.join(bundleDir, 'thumb.jpg');
    if (generateThumbnail(destVideo, thumbPath)) {
      manifest.files.thumb = 'thumb.jpg';
    }

    onStatus({ stage: 'syncing_offset', percent: 95, flightId });
    const guessOffset = resolveVideoStartOffset(flight, videoMeta, sortedVideos[0]);
    let offsetSec = guessOffset;

    if (manifest.files.imuCam) {
      try {
        const rawImu = JSON.parse(fs.readFileSync(path.join(bundleDir, manifest.files.imuCam), 'utf-8'));
        const imu = processImuData(rawImu);
        const sync = estimateImuSyncOffset(flight, imu, guessOffset, 90);
        if (sync && sync.correlation >= 0.35) {
          offsetSec = sync.offsetSec;
        }
      } catch {}
    }
    manifest.offsetSec = offsetSec;
  }

  manifest.updatedAt = new Date().toISOString();
  fs.writeFileSync(jsonPath, JSON.stringify(manifest, null, 2), 'utf-8');
  onStatus({ stage: 'done', percent: 100, flightId });
  return manifest;
}

/**
 * Scan Google Drive IGC directory and create base flight bundles for any IGC files
 * not yet present in flights/. Existing bundles are matched by sourceIgcFile or
 * (startUtcMs + durationSec) so existing videos/overlays/notes are preserved.
 */
export async function syncGDriveIgcFlights(gdriveDir = GDRIVE_IGC_DIR) {
  fs.mkdirSync(FLIGHTS_DIR, { recursive: true });
  if (!gdriveDir || !fs.existsSync(gdriveDir)) {
    return { ok: false, gdriveDir, added: [], skipped: 0, total: 0, error: 'Google Drive IGC directory not found' };
  }

  // Load existing manifests
  const existing = [];
  for (const entry of fs.readdirSync(FLIGHTS_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('_')) continue;
    const jPath = path.join(FLIGHTS_DIR, entry.name, 'flight.json');
    if (!fs.existsSync(jPath)) continue;
    try {
      const m = JSON.parse(fs.readFileSync(jPath, 'utf-8'));
      existing.push({ manifest: m, jsonPath: jPath });
    } catch {}
  }

  const igcFiles = fs
    .readdirSync(gdriveDir)
    .filter((f) => f.toLowerCase().endsWith('.igc') && !f.startsWith('.'))
    .sort();

  const added = [];
  let skipped = 0;

  for (const fileName of igcFiles) {
    // Fast check by sourceIgcFile
    if (existing.some((e) => e.manifest.sourceIgcFile === fileName)) {
      skipped++;
      continue;
    }

    const fullPath = path.join(gdriveDir, fileName);
    let flight;
    try {
      const igcText = fs.readFileSync(fullPath, 'utf-8');
      flight = parseIgc(igcText, fileName);
    } catch {
      continue;
    }

    // Match against existing bundles by startUtcMs + durationSec to avoid duplicates
    const matched = existing.find(
      (e) =>
        e.manifest.startUtcMs &&
        Math.abs(e.manifest.startUtcMs - flight.startMs) <= 5000 &&
        Math.abs((e.manifest.durationSec || 0) - Math.round(flight.duration)) <= 10
    );
    if (matched) {
      if (!matched.manifest.sourceIgcFile) {
        matched.manifest.sourceIgcFile = fileName;
        matched.manifest.sourceIgcPath = fullPath;
        fs.writeFileSync(matched.jsonPath, JSON.stringify(matched.manifest, null, 2), 'utf-8');
      }
      skipped++;
      continue;
    }

    // Create new base flight bundle from Google Drive IGC
    const flightId = makeFlightId(flight, '');
    const bundleDir = path.join(FLIGHTS_DIR, flightId);
    fs.mkdirSync(bundleDir, { recursive: true });
    fs.copyFileSync(fullPath, path.join(bundleDir, 'track.igc'));

    let site = flight.meta.site && flight.meta.site !== '?' ? flight.meta.site : '';
    const launchPt = flight.points?.[0];
    if (!site && launchPt) {
      site = await reverseGeocodeSite(launchPt.lat, launchPt.lon);
    }
    const gliderShort = (flight.meta.glider || '').replace(/^SKY PARAGLIDERS\s*/i, '').trim();
    const local = new Date(flight.startMs + (flight.meta.tzOffsetMinutes || 0) * 60000);
    const hhmm = `${String(local.getUTCHours()).padStart(2, '0')}:${String(local.getUTCMinutes()).padStart(2, '0')}`;
    const title = `${flight.meta.dateStr || 'Flight'} ${hhmm}${site ? ` ${site}` : ''}${gliderShort ? ` (${gliderShort})` : ''}`;

    const manifest = {
      id: flightId,
      title,
      site,
      notes: '',
      favorite: false,
      tags: [],
      dateStr: flight.meta.dateStr || '',
      startUtcMs: flight.startMs,
      durationSec: Math.round(flight.duration),
      glider: flight.meta.glider || '',
      pilot: flight.meta.pilot || '',
      sourceIgcFile: fileName,
      sourceIgcPath: fullPath,
      stats: {
        maxAlt: Math.round(flight.stats.maxAlt),
        minAlt: Math.round(flight.stats.minAlt),
        totalClimb: Math.round(flight.stats.totalClimb),
        totalDistKm: Number(flight.stats.totalDistKm.toFixed(1)),
        maxVario: Number(flight.stats.maxVario.toFixed(2)),
        maxSpeed: Number(flight.stats.maxSpeed.toFixed(1)),
      },
      files: {
        igc: 'track.igc',
        video: null,
        thumb: null,
        imuCam: null,
        imuHarness: null,
        imuHarnessJson: null,
      },
      videoMeta: null,
      offsetSec: 0,
      events: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const jPath = path.join(bundleDir, 'flight.json');
    fs.writeFileSync(jPath, JSON.stringify(manifest, null, 2), 'utf-8');
    existing.push({ manifest, jsonPath: jPath });
    added.push(flightId);
  }

  return { ok: true, gdriveDir, added, skipped, total: igcFiles.length };
}

/**
 * Backfill empty/missing site names (and insert site into auto-generated titles)
 * for all existing flight bundles using takeoff reverse geocoding.
 */
export async function backfillMissingSites() {
  const updated = [];
  if (!fs.existsSync(FLIGHTS_DIR)) return updated;
  for (const entry of fs.readdirSync(FLIGHTS_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('_')) continue;
    const bundleDir = path.join(FLIGHTS_DIR, entry.name);
    const jPath = path.join(bundleDir, 'flight.json');
    const igcPath = path.join(bundleDir, 'track.igc');
    if (!fs.existsSync(jPath) || !fs.existsSync(igcPath)) continue;

    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(jPath, 'utf-8'));
    } catch {
      continue;
    }
    if (manifest.site && manifest.site.trim() && manifest.site.trim() !== '?') continue;

    let flight;
    try {
      flight = parseIgc(fs.readFileSync(igcPath, 'utf-8'), manifest.sourceIgcFile || 'track.igc');
    } catch {
      continue;
    }
    const p0 = flight.points?.[0];
    if (!p0) continue;

    const site = await reverseGeocodeSite(p0.lat, p0.lon);
    if (!site) continue;

    manifest.site = site;
    const gliderShort = (manifest.glider || '').replace(/^SKY PARAGLIDERS\s*/i, '').trim();
    if (manifest.title && !manifest.title.includes(site)) {
      if (gliderShort && manifest.title.includes(`(${gliderShort})`)) {
        manifest.title = manifest.title.replace(`(${gliderShort})`, `${site} (${gliderShort})`);
      } else if (gliderShort && manifest.title.endsWith(gliderShort)) {
        manifest.title = manifest.title.replace(gliderShort, `${site} (${gliderShort})`);
      } else {
        manifest.title = `${manifest.title} ${site}`;
      }
    }
    manifest.updatedAt = new Date().toISOString();
    fs.writeFileSync(jPath, JSON.stringify(manifest, null, 2), 'utf-8');
    updated.push({ id: manifest.id, site, title: manifest.title });
  }
  return updated;
}
