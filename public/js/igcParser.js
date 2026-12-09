// IGC Parser & Flight Physics Analyzer

const EARTH_R = 6371000;

function toRad(deg) {
  return (deg * Math.PI) / 180;
}

function toDeg(rad) {
  return (rad * 180) / Math.PI;
}

function normalizeAngleDelta(deg) {
  let d = ((deg + 180) % 360 + 360) % 360 - 180;
  return d;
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
        const dd = m[1];
        const mm = m[2];
        const yy = m[3];
        meta.dateStr = `20${yy}-${mm}-${dd}`;
      }
    } else if (line.startsWith('HFPLTPILOTINCHARGE:')) {
      meta.pilot = line.slice('HFPLTPILOTINCHARGE:'.length).trim();
    } else if (line.startsWith('HFGTYGLIDERTYPE:')) {
      meta.glider = line.slice('HFGTYGLIDERTYPE:'.length).trim();
    } else if (line.startsWith('HOSITSite:') || line.startsWith('HFSIT:')) {
      meta.site = line.split(':').slice(1).join(':').trim();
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

      rawPoints.push({ hh, mm, ss, lat, lon, alt, pressAlt, gpsAlt });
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

  // Compute UTC epoch timestamps
  const baseDate = meta.dateStr ? new Date(`${meta.dateStr}T00:00:00Z`) : new Date('2026-01-01T00:00:00Z');
  const baseMs = baseDate.getTime();
  let dayOffset = 0;
  let prevSecOfDay = -1;

  // Estimate timezone offset from meta.timezone (fallback to browser or -3h for America/Sao_Paulo)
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
      t: 0, // seconds from flight start
      lat: p.lat,
      lon: p.lon,
      alt: p.alt,
      gnd: null,
      agl: null,
      x: 0, // local meters East
      y: 0, // local meters North
      speedKmh: 0,
      speedMs: 0,
      vario: 0,
      heading: 0,
      turnRate: 0, // deg/s (+ right, - left)
      bankAngle: 0, // estimated deg (+ right, - left)
      pitchAngle: 0, // flight path pitch deg (+ up, - down)
      glideRatio: null,
      isThermal: false,
    };
  });

  if (points.length === 0) {
    throw new Error('No B records found in IGC file');
  }

  const startMs = points[0].utcMs;
  const endMs = points[points.length - 1].utcMs;

  // Compute local ENU coordinates centered at flight bounding box center
  let minLat = Infinity, maxLat = -Infinity;
  let minLon = Infinity, maxLon = -Infinity;
  let minAlt = Infinity, maxAlt = -Infinity;
  for (const p of points) {
    p.t = (p.utcMs - startMs) / 1000;
    if (p.lat < minLat) minLat = p.lat;
    if (p.lat > maxLat) maxLat = p.lat;
    if (p.lon < minLon) minLon = p.lon;
    if (p.lon > maxLon) maxLon = p.lon;
    if (p.alt < minAlt) minAlt = p.alt;
    if (p.alt > maxAlt) maxAlt = p.alt;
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

  // Turn rate and estimated bank angle: tan(phi) = v * omega / g
  const TURN_WIN = 2;
  for (let i = 0; i < points.length; i++) {
    const i0 = Math.max(0, i - TURN_WIN);
    const i1 = Math.min(points.length - 1, i + TURN_WIN);
    const dt = points[i1].t - points[i0].t;
    if (dt > 0) {
      const dHead = normalizeAngleDelta(points[i1].heading - points[i0].heading);
      const turnRate = dHead / dt; // deg/s
      points[i].turnRate = turnRate;
      const omega = toRad(turnRate);
      const v = Math.max(points[i].speedMs, 0);
      const bankRad = Math.atan((v * omega) / 9.80665);
      points[i].bankAngle = Math.max(-65, Math.min(65, toDeg(bankRad)));
    }
  }

  // Detect thermaling segments (sustained turning + net climb)
  const thermals = [];
  let inThermal = false;
  let thStart = 0;
  for (let i = 0; i < points.length; i++) {
    // Check 12s window
    const w0 = Math.max(0, i - 6);
    const w1 = Math.min(points.length - 1, i + 6);
    let cumAbsTurn = 0;
    let netTurn = 0;
    for (let k = w0 + 1; k <= w1; k++) {
      const dh = normalizeAngleDelta(points[k].heading - points[k - 1].heading);
      cumAbsTurn += Math.abs(dh);
      netTurn += dh;
    }
    const climb = points[w1].alt - points[w0].alt;
    const circling = Math.abs(netTurn) > 150 && climb > -2;
    points[i].isThermal = circling;

    if (circling && !inThermal) {
      inThermal = true;
      thStart = i;
    } else if (!circling && inThermal) {
      inThermal = false;
      if (points[i].t - points[thStart].t >= 18) {
        const gain = points[i].alt - points[thStart].alt;
        if (gain >= 15) {
          thermals.push({
            startIdx: thStart,
            endIdx: i,
            startT: points[thStart].t,
            endT: points[i].t,
            duration: points[i].t - points[thStart].t,
            gain,
            avgVario: gain / (points[i].t - points[thStart].t),
          });
        }
      }
    }
  }

  // Flight summary stats
  let totalDist = 0;
  let maxVario = -Infinity;
  let minVario = Infinity;
  let maxSpeed = 0;
  let totalClimb = 0;
  for (let i = 1; i < points.length; i++) {
    totalDist += Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
    if (points[i].vario > maxVario) maxVario = points[i].vario;
    if (points[i].vario < minVario) minVario = points[i].vario;
    if (points[i].speedKmh > maxSpeed) maxSpeed = points[i].speedKmh;
    const dz = points[i].alt - points[i - 1].alt;
    if (dz > 0) totalClimb += dz;
  }

  // Estimate wind vector from circling segments (simple ground-speed min/max circle fit)
  const wind = estimateWind(points);

  return {
    meta,
    points,
    startMs,
    endMs,
    duration: (endMs - startMs) / 1000,
    bounds: { minLat, maxLat, minLon, maxLon, minAlt, maxAlt, centerLat, centerLon },
    thermals,
    wind,
    stats: {
      totalDistKm: totalDist / 1000,
      maxAlt,
      minAlt,
      maxVario,
      minVario,
      maxSpeed,
      totalClimb,
    },
  };
}

function estimateWind(points) {
  // Fit circle to (vx, vy) during turning segments: center = wind vector, radius = airspeed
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

  // Algebraic circle fit (Kasa)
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
  // Wind direction: where wind blows FROM (meteorological convention)
  const fromDeg = (toDeg(Math.atan2(-wx, -wy)) + 360) % 360;
  const estAirspeedMs =
    samples.reduce((acc, s) => acc + Math.hypot(s.vx - wx, s.vy - wy), 0) / n;

  if (speedKmh > 60 || estAirspeedMs < 4 || estAirspeedMs > 22) return null;
  return {
    speedKmh,
    speedMs,
    fromDeg,
    estAirspeedKmh: estAirspeedMs * 3.6,
  };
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
  return {
    idx: lo,
    t: tSec,
    utcMs: a.utcMs + (b.utcMs - a.utcMs) * f,
    lat: a.lat + (b.lat - a.lat) * f,
    lon: a.lon + (b.lon - a.lon) * f,
    alt,
    gnd,
    agl: gnd != null ? alt - gnd : null,
    x: a.x + (b.x - a.x) * f,
    y: a.y + (b.y - a.y) * f,
    speedMs: a.speedMs + (b.speedMs - a.speedMs) * f,
    speedKmh: a.speedKmh + (b.speedKmh - a.speedKmh) * f,
    vario: a.vario + (b.vario - a.vario) * f,
    heading: (a.heading + dHead * f + 360) % 360,
    turnRate: a.turnRate + (b.turnRate - a.turnRate) * f,
    bankAngle: a.bankAngle + (b.bankAngle - a.bankAngle) * f,
    pitchAngle: a.pitchAngle + (b.pitchAngle - a.pitchAngle) * f,
    glideRatio: a.glideRatio != null && b.glideRatio != null
      ? a.glideRatio + (b.glideRatio - a.glideRatio) * f
      : a.glideRatio ?? b.glideRatio,
    isThermal: a.isThermal,
  };
}
