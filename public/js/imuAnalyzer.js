// Insta360 IMU (Accelerometer + Gyroscope) Analyzer & GPS Cross-Correlation Sync
// Mount-invariant decomposition: automatically calibrates camera gravity axis during steady flight.

import { interpolatePoint } from './igcParser.js';

export function processImuData(raw) {
  if (!raw || !Array.isArray(raw.t) || raw.t.length < 10) return null;

  const n = raw.t.length;
  const sampleRateHz = raw.sampleRateHz || 10;
  const dt = 1 / sampleRateHz;

  // 1. Estimate average gravity unit vector in camera frame using middle 60% of recording
  const i0 = Math.floor(n * 0.2);
  const i1 = Math.max(i0 + 1, Math.floor(n * 0.8));
  let mx = 0;
  let my = 0;
  let mz = 0;
  for (let i = i0; i < i1; i++) {
    mx += raw.ax[i] || 0;
    my += raw.ay[i] || 0;
    mz += raw.az[i] || 0;
  }
  const gNorm = Math.hypot(mx, my, mz) || 1;
  const gravUnit = { x: mx / gNorm, y: my / gNorm, z: mz / gNorm };

  // 2. Decompose gyro into:
  //    - yawRateDps: rotation around gravity axis (+ right turn, - left turn, aligned with IGC turnRate)
  //    - pitchRollRateDps: angular rate perpendicular to gravity (wing pitch/roll surge & turbulence)
  //    - smoothedG: 0.5s smoothed G-load
  //    - smoothedYawDps: 1.5s smoothed yaw rate (matches GPS turnRate window)
  const rawYaw = new Float32Array(n);
  const pitchRollRate = new Float32Array(n);
  const gArr = Float32Array.from(raw.g);

  for (let i = 0; i < n; i++) {
    const gx = raw.gx[i] || 0;
    const gy = raw.gy[i] || 0;
    const gz = raw.gz[i] || 0;
    const dot = gx * gravUnit.x + gy * gravUnit.y + gz * gravUnit.z;
    // Right-hand rule around +Up gravity vector gives +CCW (left), so negate for compass +CW (right)
    rawYaw[i] = -dot;
    const totSq = gx * gx + gy * gy + gz * gz;
    pitchRollRate[i] = Math.sqrt(Math.max(0, totSq - dot * dot));
  }

  const smoothWinYaw = Math.max(1, Math.round(1.5 * sampleRateHz));
  const smoothWinTurb = Math.max(1, Math.round(1.0 * sampleRateHz));
  const smoothYaw = new Float32Array(n);
  const turbulence = new Float32Array(n);

  // Prefix sums for O(N) smoothing
  const prefYaw = new Float64Array(n + 1);
  const prefPR = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) {
    prefYaw[i + 1] = prefYaw[i] + rawYaw[i];
    prefPR[i + 1] = prefPR[i] + pitchRollRate[i];
  }

  let maxTurbulence = 0;
  for (let i = 0; i < n; i++) {
    const a0 = Math.max(0, i - smoothWinYaw);
    const a1 = Math.min(n - 1, i + smoothWinYaw);
    smoothYaw[i] = (prefYaw[a1 + 1] - prefYaw[a0]) / (a1 - a0 + 1);

    const b0 = Math.max(0, i - smoothWinTurb);
    const b1 = Math.min(n - 1, i + smoothWinTurb);
    const tb = (prefPR[b1 + 1] - prefPR[b0]) / (b1 - b0 + 1);
    turbulence[i] = tb;
    if (tb > maxTurbulence) maxTurbulence = tb;
  }

  let minG = Infinity;
  let maxG = -Infinity;
  for (let i = 0; i < n; i++) {
    const gv = gArr[i];
    if (gv < minG) minG = gv;
    if (gv > maxG) maxG = gv;
  }

  const hasOrientation = Array.isArray(raw.rollDeg) && raw.rollDeg.length === n;
  const hasBarometer = Array.isArray(raw.pressureHpa) && raw.pressureHpa.length === n;
  const hasLinearAccel = Array.isArray(raw.linAccG) && raw.linAccG.length === n;

  return {
    camera: raw.camera || 'Action Cam IMU',
    deviceMeta: raw.deviceMeta || null,
    durationSec: raw.durationSec || raw.t[n - 1] || 0,
    sampleRateHz,
    dt,
    length: n,
    gravUnit,
    t: Float32Array.from(raw.t),
    g: gArr,
    ax: Float32Array.from(raw.ax),
    ay: Float32Array.from(raw.ay),
    az: Float32Array.from(raw.az),
    rawYaw,
    smoothYaw,
    pitchRollRate,
    turbulence,
    hasOrientation,
    rollDeg: hasOrientation ? Float32Array.from(raw.rollDeg) : null,
    pitchDeg: hasOrientation ? Float32Array.from(raw.pitchDeg) : null,
    yawDeg: hasOrientation ? Float32Array.from(raw.yawDeg) : null,
    hasBarometer,
    pressureHpa: hasBarometer ? Float32Array.from(raw.pressureHpa) : null,
    baroRelAlt: hasBarometer ? Float32Array.from(raw.baroRelAlt) : null,
    baroVario: hasBarometer ? Float32Array.from(raw.baroVario) : null,
    hasLinearAccel,
    linAccG: hasLinearAccel ? Float32Array.from(raw.linAccG) : null,
    stats: {
      minG: raw.stats?.minG ?? Number(minG.toFixed(2)),
      maxG: raw.stats?.maxG ?? Number(maxG.toFixed(2)),
      maxTurbulence,
      ...(raw.stats || {}),
    },
  };
}

export function sampleImuAtVideoTime(imu, videoTimeSec) {
  if (!imu || videoTimeSec == null || videoTimeSec < 0 || videoTimeSec > imu.durationSec) {
    return null;
  }
  const fIdx = videoTimeSec * imu.sampleRateHz;
  const i0 = Math.max(0, Math.min(imu.length - 1, Math.floor(fIdx)));
  const i1 = Math.min(imu.length - 1, i0 + 1);
  const frac = Math.max(0, Math.min(1, fIdx - i0));

  const lerp = (arr) => arr[i0] + (arr[i1] - arr[i0]) * frac;

  return {
    videoT: videoTimeSec,
    g: lerp(imu.g),
    yawRate: lerp(imu.smoothYaw),
    instantYawRate: lerp(imu.rawYaw),
    pitchRollRate: lerp(imu.pitchRollRate),
    turbulence: lerp(imu.turbulence),
    ax: lerp(imu.ax),
    ay: lerp(imu.ay),
    az: lerp(imu.az),
    rollDeg: imu.hasOrientation ? lerp(imu.rollDeg) : null,
    pitchDeg: imu.hasOrientation ? lerp(imu.pitchDeg) : null,
    yawDeg: imu.hasOrientation ? lerp(imu.yawDeg) : null,
    pressureHpa: imu.hasBarometer ? lerp(imu.pressureHpa) : null,
    baroRelAlt: imu.hasBarometer ? lerp(imu.baroRelAlt) : null,
    baroVario: imu.hasBarometer ? lerp(imu.baroVario) : null,
    linAccG: imu.hasLinearAccel ? lerp(imu.linAccG) : null,
  };
}

/**
 * Automatically estimate videoOffsetSec (videoTime = flightT + offsetSec)
 * by maximizing Pearson correlation between IGC GPS turn rate and mount-invariant IMU yaw rate.
 */
export function estimateImuSyncOffset(flight, imu, centerGuessSec = 0, searchSpanSec = 90) {
  if (!flight || !imu) return null;

  const minOff = centerGuessSec - searchSpanSec;
  const maxOff = centerGuessSec + searchSpanSec;
  const startFt = Math.max(15, flight.launchT || 15);
  const endFt = Math.min(flight.duration - 20, (flight.landingT || flight.duration) - 15);
  if (endFt - startFt < 30) return null;

  // Pre-sample IGC turnRate at 1s intervals during airborne phase
  const ftSamples = [];
  for (let ft = Math.ceil(startFt); ft <= Math.floor(endFt); ft += 1) {
    const pt = interpolatePoint(flight, ft);
    if (pt.speedKmh >= 10) {
      ftSamples.push({ ft, turn: pt.turnRate });
    }
  }
  if (ftSamples.length < 25) return null;

  const evalOffset = (off) => {
    let num = 0;
    let da = 0;
    let db = 0;
    let count = 0;
    for (let i = 0; i < ftSamples.length; i++) {
      const s = ftSamples[i];
      const vi = Math.round((s.ft + off) * imu.sampleRateHz);
      if (vi < 0 || vi >= imu.length) continue;
      const a = s.turn;
      const b = imu.smoothYaw[vi];
      num += a * b;
      da += a * a;
      db += b * b;
      count++;
    }
    if (count < 20 || da < 1e-6 || db < 1e-6) return -1;
    return num / Math.sqrt(da * db);
  };

  // Coarse search (0.5s steps), then fine search (0.1s steps)
  let coarseBest = centerGuessSec;
  let coarseScore = -1;
  for (let off = minOff; off <= maxOff; off += 0.5) {
    const r = evalOffset(off);
    if (r > coarseScore) {
      coarseScore = r;
      coarseBest = off;
    }
  }

  let bestOffset = coarseBest;
  let bestScore = coarseScore;
  for (let off = coarseBest - 2.0; off <= coarseBest + 2.0; off += 0.1) {
    const r = evalOffset(off);
    if (r > bestScore) {
      bestScore = r;
      bestOffset = off;
    }
  }

  // Compensate ~0.5s typical GPS NMEA heading filter lag relative to instant gyro
  const gpsLagCompensated = Number((bestOffset + 0.5).toFixed(1));

  return {
    rawOffsetSec: Number(bestOffset.toFixed(1)),
    offsetSec: gpsLagCompensated,
    correlation: Number(bestScore.toFixed(3)),
  };
}

/**
 * Extract notable airborne High-G / dynamic maneuvers from IMU aligned to flight time.
 */
export function findAirborneImuPeaks(flight, imu, videoOffsetSec, maxCount = 4) {
  if (!flight || !imu) return [];
  const startFt = (flight.launchT ?? 0) + 10;
  const endFt = (flight.landingT ?? flight.duration) - 12;
  if (endFt <= startFt) return [];

  const candidates = [];
  const minSepIdx = Math.round(12 * imu.sampleRateHz); // at least 12s apart

  for (let i = 5; i < imu.length - 5; i++) {
    const vt = imu.t[i];
    const ft = vt - videoOffsetSec;
    if (ft < startFt || ft > endFt) continue;
    const g = imu.g[i];
    if (g >= 1.45 && g >= imu.g[i - 1] && g >= imu.g[i + 1]) {
      candidates.push({ idx: i, flightT: Number(ft.toFixed(1)), g: Number(g.toFixed(2)) });
    }
  }

  candidates.sort((a, b) => b.g - a.g);
  const picked = [];
  for (const c of candidates) {
    if (picked.every((p) => Math.abs(p.idx - c.idx) >= minSepIdx)) {
      picked.push(c);
      if (picked.length >= maxCount) break;
    }
  }
  return picked.sort((a, b) => a.flightT - b.flightT);
}
