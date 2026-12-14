// IGC Parser & Flight Physics Analyzer (Enhanced with Ridge/Thermal Detection, Wind/TAS, Polar & Highlights)

const EARTH_R = 6371000;

function toRad(deg) {
  return (deg * Math.PI) / 180;
}

function toDeg(rad) {
  return (rad * 180) / Math.PI;
}

function normalizeAngleDelta(deg) {
  return ((deg + 180) % 360 + 360) % 360 - 180;
}

export function parseIgc(text, filename = '') {
  const lines = text.split(/\r?\n/);
  const meta = {
    filename,
    dateStr: null, // YYYY-MM-DD
    pilot: '',
    glider: '',
    site: '',
    timezone: 'UTC',
    tzOffsetMinutes: 0,
  };

  let ladRange = null;
  let lodRange = null;
  const xctDeviceChunks = [];
  const rawPoints = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith('HFDTE') || line.startsWith('HFDTEDATE:')) {
      const m = /(\d{2})(\d{2})(\d{2})/.exec(line);
      if (m) {
        meta.dateStr = `20${m[3]}-${m[2]}-${m[1]}`;
      }
    } else if (line.startsWith('HFPLTPILOTINCHARGE:')) {
      meta.pilot = line.slice('HFPLTPILOTINCHARGE:'.length).trim();
    } else if (line.startsWith('HFGTYGLIDERTYPE:')) {
      meta.glider = line.slice('HFGTYGLIDERTYPE:'.length).trim();
    } else if (line.startsWith('HOSITSite:') || line.startsWith('HFSIT:')) {
      const val = line.split(':').slice(1).join(':').trim();
      if (val && val !== '?') meta.site = val;
    } else if (line.startsWith('LXCTDEVICE ')) {
      xctDeviceChunks.push(line.slice('LXCTDEVICE '.length).trim());
    } else if (line.startsWith('I')) {
      const count = parseInt(line.slice(1, 3), 10);
      for (let i = 0; i < count; i++) {
        const base = 3 + i * 7;
        const start = parseInt(line.slice(base, base + 2), 10) - 1;
        const end = parseInt(line.slice(base + 2, base + 4), 10);
        const code = line.slice(base + 4, base + 7);
        if (code === 'LAD') ladRange = [start, end];
        if (code === 'LOD') lodRange = [start, end];
      }
    } else if (line.startsWith('B') && line.length >= 35) {
      const hh = parseInt(line.slice(1, 3), 10);
      const mm = parseInt(line.slice(3, 5), 10);
      const ss = parseInt(line.slice(5, 7), 10);

      const latDeg = parseInt(line.slice(7, 9), 10);
      let latMinStr = line.slice(9, 14);
      if (ladRange && line.length >= ladRange[1]) {
        latMinStr += line.slice(ladRange[0], ladRange[1]);
      }
      const latMin = parseInt(latMinStr, 10) / Math.pow(10, latMinStr.length - 2);
      let lat = latDeg + latMin / 60;
      if (line[14] === 'S') lat = -lat;

      const lonDeg = parseInt(line.slice(15, 18), 10);
      let lonMinStr = line.slice(18, 23);
      if (lodRange && line.length >= lodRange[1]) {
        lonMinStr += line.slice(lodRange[0], lodRange[1]);
      }
      const lonMin = parseInt(lonMinStr, 10) / Math.pow(10, lonMinStr.length - 2);
      let lon = lonDeg + lonMin / 60;
      if (line[23] === 'W') lon = -lon;

      const pressAlt = parseInt(line.slice(25, 30), 10);
      const gpsAlt = parseInt(line.slice(30, 35), 10);
      const alt = gpsAlt > 0 ? gpsAlt : pressAlt;

      if (!Number.isNaN(lat) && !Number.isNaN(lon) && !Number.isNaN(alt)) {
        rawPoints.push({ hh, mm, ss, lat, lon, alt, pressAlt, gpsAlt });
      }
    }
  }

  // Decode XCTrack timezone if present
  if (xctDeviceChunks.length > 0) {
    try {
      const decoded = atob(xctDeviceChunks.join(''));
      const json = JSON.parse(decoded);
      if (json?.os?.timezone) {
        meta.timezone = json.os.timezone;
      }
    } catch {}
  }

  const baseDate = meta.dateStr ? new Date(`${meta.dateStr}T00:00:00Z`) : new Date('2026-01-01T00:00:00Z');
  const baseMs = baseDate.getTime();
  let dayOffset = 0;
  let prevSecOfDay = -1;

  meta.tzOffsetMinutes = getTimezoneOffsetMinutes(meta.timezone, baseDate);

  const points = rawPoints.map((p, idx) => {
    const secOfDay = p.hh * 3600 + p.mm * 60 + p.ss;
    if (prevSecOfDay >= 0 && secOfDay < prevSecOfDay - 3600) {
      dayOffset += 86400;
    }
    prevSecOfDay = secOfDay;
    const utcMs = baseMs + (secOfDay + dayOffset) * 1000;
    return {
      idx,
      utcMs,
      t: 0,
      lat: p.lat,
      lon: p.lon,
      alt: p.alt,
      pressAlt: p.pressAlt,
      gnd: null,
      agl: null,
      x: 0,
      y: 0,
      vx: 0,
      vy: 0,
      speedKmh: 0,
      speedMs: 0,
      tasKmh: null,
      headwindKmh: null,
      vario: 0,
      heading: 0,
      turnRate: 0,
      bankAngle: 0,
      estGLoad: 1.0,
      pitchAngle: 0,
      glideRatio: null,
      isThermal: false,
      liftType: null, // 'thermal' | 'ridge' | null
    };
  });

  if (points.length === 0) {
    throw new Error('No valid B records found in IGC file');
  }

  const startMs = points[0].utcMs;
  const endMs = points[points.length - 1].utcMs;
  const duration = Math.max(1, (endMs - startMs) / 1000);

  let minLat = Infinity, maxLat = -Infinity;
  let minLon = Infinity, maxLon = -Infinity;
  let minAlt = Infinity, maxAlt = -Infinity;
  let maxAltPoint = points[0];

  for (const p of points) {
    p.t = (p.utcMs - startMs) / 1000;
    if (p.lat < minLat) minLat = p.lat;
    if (p.lat > maxLat) maxLat = p.lat;
    if (p.lon < minLon) minLon = p.lon;
    if (p.lon > maxLon) maxLon = p.lon;
    if (p.alt < minAlt) minAlt = p.alt;
    if (p.alt > maxAlt) {
      maxAlt = p.alt;
      maxAltPoint = p;
    }
  }

  const centerLat = (minLat + maxLat) / 2;
  const centerLon = (minLon + maxLon) / 2;
  const cosLat = Math.cos(toRad(centerLat));

  for (const p of points) {
    p.x = toRad(p.lon - centerLon) * EARTH_R * cosLat;
    p.y = toRad(p.lat - centerLat) * EARTH_R;
  }

  // Smoothed kinematics (central window +-2s)
  const WIN = 2;
  for (let i = 0; i < points.length; i++) {
    const i0 = Math.max(0, i - WIN);
    const i1 = Math.min(points.length - 1, i + WIN);
    const dt = points[i1].t - points[i0].t;
    if (dt > 0) {
      const dx = points[i1].x - points[i0].x;
      const dy = points[i1].y - points[i0].y;
      const dz = points[i1].alt - points[i0].alt;
      const dist = Math.hypot(dx, dy);
      points[i].vx = dx / dt;
      points[i].vy = dy / dt;
      points[i].speedMs = dist / dt;
      points[i].speedKmh = points[i].speedMs * 3.6;
      points[i].vario = dz / dt;
      points[i].pitchAngle = Math.max(
        -45,
        Math.min(45, toDeg(Math.atan2(points[i].vario, Math.max(points[i].speedMs, 1.5))))
      );
      if (dist > 0.5) {
        points[i].heading = (toDeg(Math.atan2(dx, dy)) + 360) % 360;
      } else if (i > 0) {
        points[i].heading = points[i - 1].heading;
      }
      if (points[i].vario < -0.15 && points[i].speedMs > 2) {
        points[i].glideRatio = Math.min(30, points[i].speedMs / -points[i].vario);
      }
    }
  }

  // Turn rate, estimated bank angle & coordinated G-load: tan(phi) = v * omega / g, G = 1 / cos(phi)
  const TURN_WIN = 2;
  for (let i = 0; i < points.length; i++) {
    const i0 = Math.max(0, i - TURN_WIN);
    const i1 = Math.min(points.length - 1, i + TURN_WIN);
    const dt = points[i1].t - points[i0].t;
    if (dt > 0) {
      const dHead = normalizeAngleDelta(points[i1].heading - points[i0].heading);
      const turnRate = dHead / dt;
      points[i].turnRate = turnRate;
      const omega = toRad(turnRate);
      const v = Math.max(points[i].speedMs, 0);
      const bankRad = Math.atan((v * omega) / 9.80665);
      points[i].bankAngle = Math.max(-65, Math.min(65, toDeg(bankRad)));
      points[i].estGLoad = Math.min(2.5, 1 / Math.max(0.4, Math.cos(bankRad)));
    }
  }

  // Detect Launch & Landing timestamps
  let launchIdx = 0;
  for (let i = 0; i < points.length; i++) {
    if (points[i].speedKmh >= 11) {
      launchIdx = Math.max(0, i - 2);
      break;
    }
  }
  let landingIdx = points.length - 1;
  for (let i = points.length - 1; i >= launchIdx; i--) {
    if (points[i].speedKmh >= 9) {
      landingIdx = Math.min(points.length - 1, i + 2);
      break;
    }
  }
  const launchT = points[launchIdx].t;
  const landingT = points[landingIdx].t;

  // Estimate wind vector from turning segments & compute airspeed (TAS) + headwind at each point
  const wind = estimateWind(points);
  if (wind) {
    for (const p of points) {
      // Ground velocity V_g = V_air + W => V_air = V_g - W
      const airVx = p.vx - wind.wx;
      const airVy = p.vy - wind.wy;
      p.tasKmh = Math.hypot(airVx, airVy) * 3.6;
      const hRad = toRad(p.heading);
      const hx = Math.sin(hRad);
      const hy = Math.cos(hRad);
      // Headwind > 0 when wind opposes heading
      p.headwindKmh = -(wind.wx * hx + wind.wy * hy) * 3.6;
    }
  }

  // Detect BOTH 360° Thermals AND Ridge / Figure-8 Soaring Climb Segments
  const liftSegments = detectLiftSegments(points);
  for (const seg of liftSegments) {
    for (let k = seg.startIdx; k <= seg.endIdx; k++) {
      points[k].liftType = seg.type;
      if (seg.type === 'thermal') points[k].isThermal = true;
    }
  }

  // Flight summary stats & peak moments
  let totalDist = 0;
  let maxVario = -Infinity;
  let maxVarioPoint = points[0];
  let minVario = Infinity;
  let maxSpeed = 0;
  let maxSpeedPoint = points[0];
  let totalClimb = 0;

  for (let i = 1; i < points.length; i++) {
    totalDist += Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
    if (points[i].vario > maxVario) {
      maxVario = points[i].vario;
      maxVarioPoint = points[i];
    }
    if (points[i].vario < minVario) minVario = points[i].vario;
    if (points[i].speedKmh > maxSpeed) {
      maxSpeed = points[i].speedKmh;
      maxSpeedPoint = points[i];
    }
    const dz = points[i].alt - points[i - 1].alt;
    if (dz > 0) totalClimb += dz;
  }

  // Build Glide Polar / Speed-vs-Vario bins (steady straight flight, |turnRate| < 6 deg/s)
  const polarBins = buildPolarBins(points, launchIdx, landingIdx, Boolean(wind));

  // Build curated Key Highlights for 1-tap jump
  const highlights = buildFlightHighlights({
    points,
    launchIdx,
    landingIdx,
    maxAltPoint,
    maxVarioPoint,
    maxSpeedPoint,
    liftSegments,
  });

  return {
    meta,
    points,
    startMs,
    endMs,
    duration,
    launchT,
    landingT,
    airborneDuration: Math.max(0, landingT - launchT),
    bounds: { minLat, maxLat, minLon, maxLon, minAlt, maxAlt, centerLat, centerLon },
    thermals: liftSegments, // Backward-compatible alias used by altitudeBar & summary
    liftSegments,
    highlights,
    polarBins,
    wind,
    stats: {
      totalDistKm: totalDist / 1000,
      straightDistKm:
        Math.hypot(points[landingIdx].x - points[launchIdx].x, points[landingIdx].y - points[launchIdx].y) / 1000,
      maxAlt,
      minAlt,
      maxVario: isFinite(maxVario) ? maxVario : 0,
      minVario: isFinite(minVario) ? minVario : 0,
      maxSpeed,
      totalClimb,
      thermalCount: liftSegments.filter((s) => s.type === 'thermal').length,
      ridgeCount: liftSegments.filter((s) => s.type === 'ridge').length,
    },
  };
}

function detectLiftSegments(points) {
  const segments = [];
  let inClimb = false;
  let startIdx = 0;

  for (let i = 0; i < points.length; i++) {
    const w0 = Math.max(0, i - 5);
    const w1 = Math.min(points.length - 1, i + 5);
    const dt = Math.max(1, points[w1].t - points[w0].t);
    const v10 = (points[w1].alt - points[w0].alt) / dt;

    if (v10 > 0.15 && points[i].speedKmh > 8 && !inClimb) {
      inClimb = true;
      startIdx = i;
    } else if ((v10 < -0.12 || i === points.length - 1) && inClimb) {
      inClimb = false;
      const dur = points[i].t - points[startIdx].t;
      const gain = points[i].alt - points[startIdx].alt;
      if (dur >= 18 && gain >= 15) {
        let netTurn = 0;
        let absTurn = 0;
        for (let k = startIdx + 1; k <= i; k++) {
          const dh = normalizeAngleDelta(points[k].heading - points[k - 1].heading);
          netTurn += dh;
          absTurn += Math.abs(dh);
        }
        // Unilateral 360 circling => |netTurn| / absTurn > 0.55 and >= 300 deg net turn
        const isThermal360 = Math.abs(netTurn) >= 300 && Math.abs(netTurn) / Math.max(1, absTurn) >= 0.45;
        segments.push({
          type: isThermal360 ? 'thermal' : 'ridge',
          startIdx,
          endIdx: i,
          startT: points[startIdx].t,
          endT: points[i].t,
          duration: dur,
          gain,
          avgVario: gain / dur,
          netTurnDeg: Math.round(netTurn),
        });
      }
    }
  }
  return segments;
}

function buildPolarBins(points, launchIdx, landingIdx, hasWind) {
  // Bin speed from 16 to 56 km/h in 4 km/h buckets for straight gliding segments
  const bins = [];
  for (let s = 16; s <= 52; s += 4) {
    bins.push({ speedMid: s + 2, sumVario: 0, sumSinkOnly: 0, sinkCount: 0, count: 0 });
  }
  for (let i = launchIdx; i <= landingIdx; i++) {
    const p = points[i];
    if (Math.abs(p.turnRate) > 6) continue;
    const spd = hasWind && p.tasKmh != null ? p.tasKmh : p.speedKmh;
    const bIdx = Math.floor((spd - 16) / 4);
    if (bIdx >= 0 && bIdx < bins.length) {
      bins[bIdx].sumVario += p.vario;
      bins[bIdx].count++;
      if (p.vario <= 0 && p.vario >= -3.5) {
        bins[bIdx].sumSinkOnly += p.vario;
        bins[bIdx].sinkCount++;
      }
    }
  }
  return bins
    .filter((b) => b.count >= 6)
    .map((b) => ({
      speedKmh: b.speedMid,
      avgVario: b.sumVario / b.count,
      stillAirSink: b.sinkCount >= 4 ? b.sumSinkOnly / b.sinkCount : b.sumVario / b.count,
      samples: b.count,
    }));
}

function buildFlightHighlights({
  points,
  launchIdx,
  landingIdx,
  maxAltPoint,
  maxVarioPoint,
  maxSpeedPoint,
  liftSegments,
}) {
  const list = [];

  list.push({
    kind: 'launch',
    icon: '🛫',
    alt: Math.round(points[launchIdx].alt),
    title: 'テイクオフ (離陸)',
    detail: `標高 ${Math.round(points[launchIdx].alt)} m`,
    t: points[launchIdx].t,
  });

  if (maxAltPoint) {
    const gain = Math.max(0, Math.round(maxAltPoint.alt - points[launchIdx].alt));
    list.push({
      kind: 'maxAlt',
      icon: '🏔',
      alt: Math.round(maxAltPoint.alt),
      gain,
      title: `最高高度 ${Math.round(maxAltPoint.alt)} m`,
      detail: `離陸比 +${gain} m`,
      t: maxAltPoint.t,
    });
  }

  if (maxVarioPoint && maxVarioPoint.vario > 0.3) {
    list.push({
      kind: 'maxVario',
      icon: '🚀',
      vario: maxVarioPoint.vario,
      alt: Math.round(maxVarioPoint.alt),
      title: `最大上昇率 +${maxVarioPoint.vario.toFixed(2)} m/s`,
      detail: `高度 ${Math.round(maxVarioPoint.alt)} m`,
      t: Math.max(0, maxVarioPoint.t - 3),
    });
  }

  if (maxSpeedPoint && maxSpeedPoint.speedKmh > 15) {
    list.push({
      kind: 'maxSpeed',
      icon: '💨',
      speed: maxSpeedPoint.speedKmh,
      alt: Math.round(maxSpeedPoint.alt),
      title: `最高対地速度 ${maxSpeedPoint.speedKmh.toFixed(1)} km/h`,
      detail: `高度 ${Math.round(maxSpeedPoint.alt)} m`,
      t: Math.max(0, maxSpeedPoint.t - 3),
    });
  }

  const topClimbs = [...liftSegments].sort((a, b) => b.gain - a.gain).slice(0, 3);
  for (const seg of topClimbs) {
    const label = seg.type === 'thermal' ? 'サーマル上昇' : 'リッジ / ソアリング上昇';
    const m = Math.floor(seg.duration / 60);
    const s = Math.round(seg.duration % 60);
    list.push({
      kind: 'climb',
      segType: seg.type,
      gain: Math.round(seg.gain),
      avgVario: seg.avgVario,
      duration: seg.duration,
      icon: seg.type === 'thermal' ? '🌀' : '⛰',
      title: `${label} +${Math.round(seg.gain)} m`,
      detail: `平均 +${seg.avgVario.toFixed(2)} m/s (${m > 0 ? `${m}分` : ''}${s}秒)`,
      t: seg.startT,
    });
  }

  list.push({
    kind: 'landing',
    icon: '🛬',
    alt: Math.round(points[landingIdx].alt),
    title: 'ランディング (着陸)',
    detail: `標高 ${Math.round(points[landingIdx].alt)} m`,
    t: Math.max(0, points[landingIdx].t - 5),
  });

  return list.sort((a, b) => a.t - b.t);
}

function estimateWind(points) {
  const samples = [];
  for (const p of points) {
    if (Math.abs(p.turnRate) > 6 && p.speedMs > 2) {
      const rad = toRad(p.heading);
      samples.push({
        vx: p.speedMs * Math.sin(rad),
        vy: p.speedMs * Math.cos(rad),
      });
    }
  }
  if (samples.length < 30) return null;

  let sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0, sxz = 0, syz = 0, sz = 0;
  const n = samples.length;
  for (const s of samples) {
    const z = s.vx * s.vx + s.vy * s.vy;
    sx += s.vx;
    sy += s.vy;
    sxx += s.vx * s.vx;
    syy += s.vy * s.vy;
    sxy += s.vx * s.vy;
    sxz += s.vx * z;
    syz += s.vy * z;
    sz += z;
  }
  const a11 = sxx - (sx * sx) / n;
  const a12 = sxy - (sx * sy) / n;
  const a22 = syy - (sy * sy) / n;
  const b1 = 0.5 * (sxz - (sx * sz) / n);
  const b2 = 0.5 * (syz - (sy * sz) / n);
  const det = a11 * a22 - a12 * a12;
  if (Math.abs(det) < 1e-6) return null;

  const wx = (b1 * a22 - b2 * a12) / det;
  const wy = (a11 * b2 - a12 * b1) / det;
  const speedMs = Math.hypot(wx, wy);
  const speedKmh = speedMs * 3.6;
  const fromDeg = (toDeg(Math.atan2(-wx, -wy)) + 360) % 360;
  const estAirspeedMs =
    samples.reduce((acc, s) => acc + Math.hypot(s.vx - wx, s.vy - wy), 0) / n;

  if (speedKmh > 60 || estAirspeedMs < 4 || estAirspeedMs > 22) return null;
  return {
    wx,
    wy,
    speedKmh,
    speedMs,
    fromDeg,
    toDeg: (fromDeg + 180) % 360,
    compassDir: degToCompass16(fromDeg),
    estAirspeedKmh: estAirspeedMs * 3.6,
  };
}

export function degToCompass16(deg) {
  const dirs = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
  const idx = Math.round((((deg % 360) + 360) % 360) / 22.5) % 16;
  return dirs[idx];
}

function getTimezoneOffsetMinutes(tzName, dateObj) {
  if (!tzName || tzName === 'UTC') return 0;
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tzName,
      timeZoneName: 'shortOffset',
    }).formatToParts(dateObj);
    const tzPart = parts.find((p) => p.type === 'timeZoneName')?.value || '';
    const m = /GMT([+-])(\d{1,2})(?::?(\d{2}))?/.exec(tzPart);
    if (m) {
      const sign = m[1] === '+' ? 1 : -1;
      const hrs = parseInt(m[2], 10);
      const mins = parseInt(m[3] || '0', 10);
      return sign * (hrs * 60 + mins);
    }
  } catch {}
  return 0;
}

export function formatLocalTime(utcMs, tzOffsetMinutes) {
  const local = new Date(utcMs + tzOffsetMinutes * 60000);
  const hh = String(local.getUTCHours()).padStart(2, '0');
  const mm = String(local.getUTCMinutes()).padStart(2, '0');
  const ss = String(local.getUTCSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

export function formatTzOffset(tzOffsetMinutes) {
  const sign = tzOffsetMinutes >= 0 ? '+' : '-';
  const abs = Math.abs(tzOffsetMinutes);
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  return `${sign}${hh}:${mm}`;
}

export function formatDurationMmSs(sec) {
  if (!Number.isFinite(sec)) return '00:00';
  const sign = sec < 0 ? '-' : '';
  const abs = Math.abs(Math.round(sec));
  const m = Math.floor(abs / 60);
  const s = String(abs % 60).padStart(2, '0');
  return `${sign}${m}:${s}`;
}

export function interpolatePoint(flight, tSec) {
  const pts = flight.points;
  if (tSec <= pts[0].t) return pts[0];
  const last = pts[pts.length - 1];
  if (tSec >= last.t) return last;

  let lo = 0;
  let hi = pts.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (pts[mid].t <= tSec) lo = mid;
    else hi = mid;
  }
  const a = pts[lo];
  const b = pts[hi];
  const dt = b.t - a.t;
  const f = dt > 0 ? (tSec - a.t) / dt : 0;

  const dHead = normalizeAngleDelta(b.heading - a.heading);
  const alt = a.alt + (b.alt - a.alt) * f;
  const gnd = a.gnd != null && b.gnd != null ? a.gnd + (b.gnd - a.gnd) * f : a.gnd;
  const tasKmh =
    a.tasKmh != null && b.tasKmh != null ? a.tasKmh + (b.tasKmh - a.tasKmh) * f : a.tasKmh ?? b.tasKmh;
  const headwindKmh =
    a.headwindKmh != null && b.headwindKmh != null
      ? a.headwindKmh + (b.headwindKmh - a.headwindKmh) * f
      : a.headwindKmh ?? b.headwindKmh;

  return {
    idx: lo,
    t: tSec,
    utcMs: a.utcMs + (b.utcMs - a.utcMs) * f,
    lat: a.lat + (b.lat - a.lat) * f,
    lon: a.lon + (b.lon - a.lon) * f,
    alt,
    gnd,
    agl: gnd != null ? Math.max(0, alt - gnd) : null,
    x: a.x + (b.x - a.x) * f,
    y: a.y + (b.y - a.y) * f,
    speedMs: a.speedMs + (b.speedMs - a.speedMs) * f,
    speedKmh: a.speedKmh + (b.speedKmh - a.speedKmh) * f,
    tasKmh,
    headwindKmh,
    vario: a.vario + (b.vario - a.vario) * f,
    heading: (a.heading + dHead * f + 360) % 360,
    turnRate: a.turnRate + (b.turnRate - a.turnRate) * f,
    bankAngle: a.bankAngle + (b.bankAngle - a.bankAngle) * f,
    estGLoad: a.estGLoad + (b.estGLoad - a.estGLoad) * f,
    pitchAngle: a.pitchAngle + (b.pitchAngle - a.pitchAngle) * f,
    glideRatio:
      a.glideRatio != null && b.glideRatio != null
        ? a.glideRatio + (b.glideRatio - a.glideRatio) * f
        : a.glideRatio ?? b.glideRatio,
    isThermal: a.isThermal,
    liftType: a.liftType,
  };
}
