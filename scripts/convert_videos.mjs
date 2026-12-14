import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const TOOLS_DIR = path.join(ROOT, '.tools');
const VIDEOS_DIR = path.join(ROOT, 'videos');
const SOURCE_DIR = process.argv[2] || 'E:\\pictures';

function findBinary(name) {
  function walk(dir, depth = 0) {
    if (depth > 3 || !fs.existsSync(dir)) return null;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isFile() && entry.name.toLowerCase() === name.toLowerCase()) return full;
      if (entry.isDirectory()) {
        const found = walk(full, depth + 1);
        if (found) return found;
      }
    }
    return null;
  }
  return walk(TOOLS_DIR) || name;
}

const FFMPEG = findBinary('ffmpeg.exe');
const FFPROBE = findBinary('ffprobe.exe');

fs.mkdirSync(VIDEOS_DIR, { recursive: true });

const mp4s = fs
  .readdirSync(SOURCE_DIR)
  .filter((f) => f.toLowerCase().endsWith('.mp4'))
  .sort();

if (mp4s.length === 0) {
  console.error('No .mp4 files found in', SOURCE_DIR);
  process.exit(1);
}

console.log('Probing source videos:', mp4s);
const probed = mp4s.map((name) => {
  const fullPath = path.join(SOURCE_DIR, name);
  const stat = fs.statSync(fullPath);
  const raw = execFileSync(
    FFPROBE,
    ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', fullPath],
    { encoding: 'utf-8' }
  );
  const info = JSON.parse(raw);
  const vStream = info.streams.find((s) => s.codec_type === 'video');
  const aStream = info.streams.find((s) => s.codec_type === 'audio');
  const creationTime =
    info.format?.tags?.['com.apple.quicktime.creationdate'] ||
    info.format?.tags?.creation_time ||
    vStream?.tags?.creation_time ||
    null;
  return {
    fileName: name,
    fullPath,
    sizeBytes: stat.size,
    lastModifiedIso: stat.mtime.toISOString(),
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
});

// Group consecutive chunks sharing the same VID_YYYYMMDD_HHMMSS prefix
const basePrefix = mp4s[0].replace(/_\d+\.mp4$/i, '');
const outputFile = `${basePrefix}_light.mp4`;
const outputPath = path.join(VIDEOS_DIR, outputFile);

const concatListPath = path.join(VIDEOS_DIR, '_concat_list.txt');
const concatBody = probed
  .map((p) => `file '${p.fullPath.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`)
  .join('\n');
fs.writeFileSync(concatListPath, concatBody, 'utf-8');

const firstCreation = probed[0].creationTimeUtc;
const totalDurationSec = probed.reduce((sum, p) => sum + p.durationSec, 0);

console.log(`Converting ${probed.length} chunk(s) (${totalDurationSec.toFixed(1)}s) -> ${outputPath}`);

const commonInputArgs = ['-y', '-f', 'concat', '-safe', '0', '-i', concatListPath];
const commonMetaArgs = [
  '-map', '0:v:0',
  '-map', '0:a:0?',
  '-map_metadata', '0',
  '-map_metadata:s:v', '0:s:v',
  '-map_metadata:s:a', '0:s:a?',
  ...(firstCreation ? ['-metadata', `creation_time=${firstCreation}`] : []),
  '-metadata', `comment=Converted for interactive paragliding scrub from ${mp4s.join(', ')}`,
  '-movflags', '+faststart+use_metadata_tags',
];

// Try NVENC first (fast on RTX 3060), fallback to libx264
const nvencArgs = [
  '-hwaccel', 'cuda',
  ...commonInputArgs,
  '-vf', 'scale=1280:-2,fps=25',
  '-c:v', 'h264_nvenc',
  '-preset', 'p4',
  '-rc', 'vbr',
  '-cq', '28',
  '-maxrate', '2.5M',
  '-bufsize', '5M',
  '-g', '25',
  '-bf', '0',
  '-pix_fmt', 'yuv420p',
  '-c:a', 'aac',
  '-b:a', '96k',
  ...commonMetaArgs,
  outputPath,
];

let res = spawnSync(FFMPEG, nvencArgs, { stdio: 'inherit' });
if (res.status !== 0) {
  console.warn('NVENC failed, falling back to libx264...');
  const cpuArgs = [
    ...commonInputArgs,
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
    ...commonMetaArgs,
    outputPath,
  ];
  res = spawnSync(FFMPEG, cpuArgs, { stdio: 'inherit' });
}

fs.rmSync(concatListPath, { force: true });

if (res.status !== 0) {
  console.error('FFmpeg conversion failed with code', res.status);
  process.exit(res.status || 1);
}

const outStat = fs.statSync(outputPath);
const metadata = {
  generatedAtUtc: new Date().toISOString(),
  sourceDirectory: SOURCE_DIR,
  videos: [
    {
      outputFile,
      outputSizeBytes: outStat.size,
      outputSizeMB: Number((outStat.size / (1024 * 1024)).toFixed(1)),
      profile: '1280x720 25fps H.264 GOP=25 (1s keyframe, no B-frames, faststart)',
      creationTimeUtc: firstCreation,
      startUtcMs: probed[0].startUtcMs,
      totalDurationSec: Number(totalDurationSec.toFixed(2)),
      sourceFiles: mp4s,
      chunks: probed,
    },
  ],
};

const metaPath = path.join(VIDEOS_DIR, 'metadata.json');
fs.writeFileSync(metaPath, JSON.stringify(metadata, null, 2), 'utf-8');
console.log('Saved metadata to', metaPath);
console.log(`Done! Output size: ${metadata.videos[0].outputSizeMB} MB`);
