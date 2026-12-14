#!/usr/bin/env node
// CLI Flight Importer:
// Usage:
//   node scripts/import_flight.mjs <source_dir_or_files...> [--site "Atibaia"] [--title "Morning Ridge"]
// Automatically detects IGC, high-res MP4/MOV/INSV chunks, and iPhone Sensor Logger ZIP,
// extracts Insta360 IMU before downscaling, transcodes to 720p faststart via Mac GPU, generates thumb & flight.json!

import fs from 'node:fs';
import path from 'node:path';
import { importFlightBundle } from './flight_importer.mjs';

const args = process.argv.slice(2);
if (args.length === 0) {
  console.log('Usage: node scripts/import_flight.mjs <dir_or_files...> [--site "Name"] [--title "Title"]');
  process.exit(1);
}

let site = '';
let title = '';
const inputs = [];

for (let i = 0; i < args.length; i++) {
  if (args[i] === '--site' && args[i + 1]) {
    site = args[++i];
  } else if (args[i] === '--title' && args[i + 1]) {
    title = args[++i];
  } else {
    inputs.push(path.resolve(args[i]));
  }
}

const collectedFiles = [];
for (const inp of inputs) {
  if (!fs.existsSync(inp)) {
    console.error('Not found:', inp);
    process.exit(1);
  }
  const st = fs.statSync(inp);
  if (st.isDirectory()) {
    for (const f of fs.readdirSync(inp)) {
      const full = path.join(inp, f);
      if (fs.statSync(full).isFile()) collectedFiles.push(full);
    }
  } else {
    collectedFiles.push(inp);
  }
}

const igcs = collectedFiles.filter((f) => f.toLowerCase().endsWith('.igc')).sort();
const videos = collectedFiles.filter((f) => /\.(mp4|mov|webm|insv)$/i.test(f)).sort();
const harnesses = collectedFiles.filter((f) => /\.(zip|csv)$/i.test(f)).sort();

if (igcs.length === 0) {
  console.error('Error: At least one .igc file is required.');
  process.exit(1);
}

console.log('Importing flight:');
console.log('  IGC     :', igcs[0]);
console.log('  Video(s):', videos.length ? videos : '(none)');
console.log('  Harness :', harnesses[0] || '(none)');

const manifest = await importFlightBundle({
  igcPath: igcs[0],
  videoPaths: videos,
  harnessPath: harnesses[0] || null,
  site,
  title,
  onStatus: ({ stage, percent }) => {
    process.stdout.write(`\r  [${String(percent).padStart(3)}%] ${stage.padEnd(20)}`);
  },
});

console.log('\nDone! Created flight bundle:', manifest.id);
console.log('  Title  :', manifest.title);
console.log('  Offset :', `${manifest.offsetSec}s`);
console.log('  Files  :', manifest.files);
