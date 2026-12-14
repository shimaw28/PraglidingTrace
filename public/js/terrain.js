// High-Resolution Terrain DEM loader (AWS Terrarium) & Multi-Zoom Satellite Texture Composer
// Supports independent DEM zoom (14, bilinear interpolated) + sharp Satellite zoom (15/16/17),
// automatic mobile GPU texture-size capping (<= 4096px), concurrency-limited fetching, and progress callbacks.

const EARTH_R = 6371000;

function toRad(deg) {
  return (deg * Math.PI) / 180;
}

function lon2tileX(lon, z) {
  return ((lon + 180) / 360) * Math.pow(2, z);
}

function lat2tileY(lat, z) {
  const rad = toRad(lat);
  return (
    ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) *
    Math.pow(2, z)
  );
}

function tileX2lon(x, z) {
  return (x / Math.pow(2, z)) * 360 - 180;
}

function tileY2lat(y, z) {
  const n = Math.PI - (2 * Math.PI * y) / Math.pow(2, z);
  return (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
}

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`Failed to load ${url}`));
    img.src = url;
  });
}

async function runPool(tasks, concurrency = 12) {
  let idx = 0;
  const workers = Array.from({ length: Math.min(concurrency, tasks.length) }, async () => {
    while (idx < tasks.length) {
      const myIdx = idx++;
      await tasks[myIdx]();
    }
  });
  await Promise.all(workers);
}

export async function loadTerrainForFlight(
  flight,
  {
    targetSatZoom = 16,
    maxTexSize = 4096,
    maxSatTiles = 132,
    onProgress = null,
  } = {}
) {
  const { minLat, maxLat, minLon, maxLon, centerLat, centerLon } = flight.bounds;
  const padLat = Math.max(0.007, (maxLat - minLat) * 0.42);
  const padLon = Math.max(0.007, (maxLon - minLon) * 0.42);

  // Pick the highest satellite zoom <= targetSatZoom that fits GPU texture limits & reasonable tile count
  let satZoom = Math.max(13, Math.min(17, targetSatZoom));
  let satTxMin, satTxMax, satTyMin, satTyMax, satCols, satRows;
  while (satZoom >= 13) {
    satTxMin = Math.floor(lon2tileX(minLon - padLon, satZoom));
    satTxMax = Math.floor(lon2tileX(maxLon + padLon, satZoom));
    satTyMin = Math.floor(lat2tileY(maxLat + padLat, satZoom));
    satTyMax = Math.floor(lat2tileY(minLat - padLat, satZoom));
    satCols = satTxMax - satTxMin + 1;
    satRows = satTyMax - satTyMin + 1;
    if (
      satCols * satRows <= maxSatTiles &&
      satCols * 256 <= maxTexSize &&
      satRows * 256 <= maxTexSize
    ) {
      break;
    }
    satZoom--;
  }

  // Exact geographic bounds of the satellite texture grid
  const westLon = tileX2lon(satTxMin, satZoom);
  const eastLon = tileX2lon(satTxMax + 1, satZoom);
  const northLat = tileY2lat(satTyMin, satZoom);
  const southLat = tileY2lat(satTyMax + 1, satZoom);

  // DEM tiles (Terrarium 30m DEM peaks in detail around zoom 14)
  const demZoom = Math.min(14, satZoom);
  const demTxMin = Math.floor(lon2tileX(westLon, demZoom));
  const demTxMax = Math.floor(lon2tileX(eastLon - 1e-9, demZoom));
  const demTyMin = Math.floor(lat2tileY(northLat, demZoom));
  const demTyMax = Math.floor(lat2tileY(southLat + 1e-9, demZoom));
  const demCols = demTxMax - demTxMin + 1;
  const demRows = demTyMax - demTyMin + 1;

  const tileSize = 256;

  const demCanvas = document.createElement('canvas');
  demCanvas.width = demCols * tileSize;
  demCanvas.height = demRows * tileSize;
  const demCtx = demCanvas.getContext('2d', { willReadFrequently: true });

  const satCanvas = document.createElement('canvas');
  satCanvas.width = satCols * tileSize;
  satCanvas.height = satRows * tileSize;
  const satCtx = satCanvas.getContext('2d');
  satCtx.fillStyle = '#1e293b';
  satCtx.fillRect(0, 0, satCanvas.width, satCanvas.height);

  const totalTiles = demCols * demRows + satCols * satRows;
  let loadedTiles = 0;
  const bumpProgress = () => {
    loadedTiles++;
    if (onProgress) onProgress(loadedTiles, totalTiles, satZoom);
  };

  const tasks = [];

  for (let ty = demTyMin; ty <= demTyMax; ty++) {
    for (let tx = demTxMin; tx <= demTxMax; tx++) {
      const dx = (tx - demTxMin) * tileSize;
      const dy = (ty - demTyMin) * tileSize;
      tasks.push(async () => {
        try {
          const img = await loadImage(`/api/tile/dem/${demZoom}/${tx}/${ty}`);
          demCtx.drawImage(img, dx, dy);
        } catch {}
        bumpProgress();
      });
    }
  }

  for (let ty = satTyMin; ty <= satTyMax; ty++) {
    for (let tx = satTxMin; tx <= satTxMax; tx++) {
      const dx = (tx - satTxMin) * tileSize;
      const dy = (ty - satTyMin) * tileSize;
      tasks.push(async () => {
        try {
          const img = await loadImage(`/api/tile/sat/${satZoom}/${tx}/${ty}`);
          satCtx.drawImage(img, dx, dy);
        } catch {}
        bumpProgress();
      });
    }
  }

  await runPool(tasks, 12);

  const demW = demCanvas.width;
  const demH = demCanvas.height;
  const demData = demCtx.getImageData(0, 0, demW, demH).data;

  function decodePixel(px, py) {
    const cx = Math.max(0, Math.min(demW - 1, px));
    const cy = Math.max(0, Math.min(demH - 1, py));
    const idx = (cy * demW + cx) * 4;
    if (demData[idx + 3] === 0) return null;
    return demData[idx] * 256 + demData[idx + 1] + demData[idx + 2] / 256 - 32768;
  }

  // Bilinear elevation interpolation for smooth ridge slopes without staircase artifacts
  function sampleElevation(lat, lon) {
    const fx = (lon2tileX(lon, demZoom) - demTxMin) * tileSize - 0.5;
    const fy = (lat2tileY(lat, demZoom) - demTyMin) * tileSize - 0.5;
    const x0 = Math.floor(fx);
    const y0 = Math.floor(fy);
    const tx = Math.max(0, Math.min(1, fx - x0));
    const ty = Math.max(0, Math.min(1, fy - y0));

    const e00 = decodePixel(x0, y0);
    const e10 = decodePixel(x0 + 1, y0);
    const e01 = decodePixel(x0, y0 + 1);
    const e11 = decodePixel(x0 + 1, y0 + 1);
    if (e00 == null || e10 == null || e01 == null || e11 == null) {
      return e00 ?? e10 ?? e01 ?? e11 ?? null;
    }
    const top = e00 + (e10 - e00) * tx;
    const bot = e01 + (e11 - e01) * tx;
    return top + (bot - top) * ty;
  }

  // Populate GND and AGL on every IGC point
  let minGnd = Infinity;
  let maxGnd = -Infinity;
  for (const p of flight.points) {
    const gnd = sampleElevation(p.lat, p.lon);
    if (gnd != null) {
      p.gnd = gnd;
      p.agl = Math.max(0, p.alt - gnd);
      if (gnd < minGnd) minGnd = gnd;
      if (gnd > maxGnd) maxGnd = gnd;
    }
  }

  // Build local-meter bounds matching the satellite texture bounds exactly
  const cosLat = Math.cos(toRad(centerLat));
  const westX = toRad(westLon - centerLon) * EARTH_R * cosLat;
  const eastX = toRad(eastLon - centerLon) * EARTH_R * cosLat;
  const northY = toRad(northLat - centerLat) * EARTH_R;
  const southY = toRad(southLat - centerLat) * EARTH_R;

  // Higher-detail 192x192 elevation mesh aligned to satellite UVs
  const segX = 192;
  const segY = 192;
  const elevations = new Float32Array((segX + 1) * (segY + 1));
  let meshMinElev = Infinity;
  for (let iy = 0; iy <= segY; iy++) {
    const tyFrac = iy / segY;
    const lat = tileY2lat(satTyMin + tyFrac * satRows, satZoom);
    for (let ix = 0; ix <= segX; ix++) {
      const txFrac = ix / segX;
      const lon = tileX2lon(satTxMin + txFrac * satCols, satZoom);
      const elev = sampleElevation(lat, lon) ?? flight.bounds.minAlt - 100;
      elevations[iy * (segX + 1) + ix] = elev;
      if (elev < meshMinElev) meshMinElev = elev;
    }
  }

  // Keep a clean copy of the base satellite canvas so real-video ground overlays can be blended live at any opacity
  const baseSatCanvas = document.createElement('canvas');
  baseSatCanvas.width = satCanvas.width;
  baseSatCanvas.height = satCanvas.height;
  baseSatCanvas.getContext('2d').drawImage(satCanvas, 0, 0);

  return {
    satZoom,
    demZoom,
    satTxMin,
    satTyMin,
    satCols,
    satRows,
    satWidth: satCanvas.width,
    satHeight: satCanvas.height,
    westX,
    eastX,
    northY,
    southY,
    segX,
    segY,
    elevations,
    meshMinElev,
    minGnd: isFinite(minGnd) ? minGnd : flight.bounds.minAlt - 50,
    maxGnd: isFinite(maxGnd) ? maxGnd : flight.bounds.maxAlt,
    baseSatCanvas,
    satCanvas,
    sampleElevation,
  };
}

// Fast sRGB <-> linear LUTs for perceptual OKLab color harmonization
const SRGB_TO_LIN = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const c = i / 255;
  SRGB_TO_LIN[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function linToSrgbByte(c) {
  const v = c <= 0 ? 0 : c >= 1 ? 1 : c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
  return Math.max(0, Math.min(255, Math.round(v * 255)));
}

function rgbToOklab(rByte, gByte, bByte, out, idx) {
  const r = SRGB_TO_LIN[rByte];
  const g = SRGB_TO_LIN[gByte];
  const b = SRGB_TO_LIN[bByte];
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  out[idx] = 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s;
  out[idx + 1] = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s;
  out[idx + 2] = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s;
}

function oklabToRgbBytes(L, a, b, outBytes, p4) {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.2914855480 * b;
  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;
  outBytes[p4] = linToSrgbByte(+4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s);
  outBytes[p4 + 1] = linToSrgbByte(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s);
  outBytes[p4 + 2] = linToSrgbByte(-0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s);
}

// Fast O(N) separable box blur (2 passes approximates Gaussian)
function boxBlurFloat(src, tmp, dst, w, h, radius) {
  const win = radius * 2 + 1;
  // Horizontal
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let sum = 0;
    for (let x = -radius; x <= radius; x++) {
      sum += src[row + Math.max(0, Math.min(w - 1, x))];
    }
    for (let x = 0; x < w; x++) {
      tmp[row + x] = sum / win;
      const addX = Math.min(w - 1, x + radius + 1);
      const subX = Math.max(0, x - radius);
      sum += src[row + addX] - src[row + subX];
    }
  }
  // Vertical
  for (let x = 0; x < w; x++) {
    let sum = 0;
    for (let y = -radius; y <= radius; y++) {
      sum += tmp[Math.max(0, Math.min(h - 1, y)) * w + x];
    }
    for (let y = 0; y < h; y++) {
      dst[y * w + x] = sum / win;
      const addY = Math.min(h - 1, y + radius + 1);
      const subY = Math.max(0, y - radius);
      sum += tmp[addY * w + x] - tmp[subY * w + x];
    }
  }
}

function buildHarmonizedOverlayCanvas(terrain, overlayImg, x0, y0, w, h) {
  const rx = Math.max(0, Math.floor(x0));
  const ry = Math.max(0, Math.floor(y0));
  const rx1 = Math.min(terrain.satWidth, Math.ceil(x0 + w));
  const ry1 = Math.min(terrain.satHeight, Math.ceil(y0 + h));
  const rw = rx1 - rx;
  const rh = ry1 - ry;
  if (rw <= 2 || rh <= 2) return null;

  const ovCanvas = document.createElement('canvas');
  ovCanvas.width = rw;
  ovCanvas.height = rh;
  const ovCtx = ovCanvas.getContext('2d', { willReadFrequently: true });
  ovCtx.drawImage(overlayImg, x0 - rx, y0 - ry, w, h);

  const baseCtx = terrain.baseSatCanvas.getContext('2d', { willReadFrequently: true });
  const ovImgData = ovCtx.getImageData(0, 0, rw, rh);
  const baseImgData = baseCtx.getImageData(rx, ry, rw, rh);
  const ovPx = ovImgData.data;
  const basePx = baseImgData.data;

  const n = rw * rh;
  const ovLab = new Float32Array(n * 3);
  const baseLab = new Float32Array(n * 3);
  const alphaW = new Float32Array(n);

  // 1. Clean sparse low-alpha fringe and gather weighted global OKLab statistics
  let wSum = 0;
  let ovSumL = 0, ovSumA = 0, ovSumB = 0;
  let bsSumL = 0, bsSumA = 0, bsSumB = 0;

  for (let i = 0; i < n; i++) {
    const p4 = i * 4;
    const rawA = ovPx[p4 + 3] / 255;
    if (rawA <= 0.16) {
      alphaW[i] = 0;
      continue;
    }
    // Smoothstep fringe suppression to remove sparse raycast edge ripples
    const t = Math.min(1, (rawA - 0.16) / 0.72);
    const aClean = t * t * (3 - 2 * t);
    alphaW[i] = aClean;

    const p3 = i * 3;
    rgbToOklab(ovPx[p4], ovPx[p4 + 1], ovPx[p4 + 2], ovLab, p3);
    rgbToOklab(basePx[p4], basePx[p4 + 1], basePx[p4 + 2], baseLab, p3);

    if (aClean > 0.25) {
      wSum += aClean;
      ovSumL += ovLab[p3] * aClean;
      ovSumA += ovLab[p3 + 1] * aClean;
      ovSumB += ovLab[p3 + 2] * aClean;
      bsSumL += baseLab[p3] * aClean;
      bsSumA += baseLab[p3 + 1] * aClean;
      bsSumB += baseLab[p3 + 2] * aClean;
    }
  }

  if (wSum < 50) {
    return { canvas: ovCanvas, rx, ry };
  }

  const ovMeanL = ovSumL / wSum;
  const ovMeanA = ovSumA / wSum;
  const ovMeanB = ovSumB / wSum;
  const bsMeanL = bsSumL / wSum;
  const bsMeanA = bsSumA / wSum;
  const bsMeanB = bsSumB / wSum;

  let ovVarL = 0, ovVarA = 0, ovVarB = 0;
  let bsVarL = 0, bsVarA = 0, bsVarB = 0;
  for (let i = 0; i < n; i++) {
    const aClean = alphaW[i];
    if (aClean <= 0.25) continue;
    const p3 = i * 3;
    const dOL = ovLab[p3] - ovMeanL;
    const dOA = ovLab[p3 + 1] - ovMeanA;
    const dOB = ovLab[p3 + 2] - ovMeanB;
    const dBL = baseLab[p3] - bsMeanL;
    const dBA = baseLab[p3 + 1] - bsMeanA;
    const dBB = baseLab[p3 + 2] - bsMeanB;
    ovVarL += dOL * dOL * aClean;
    ovVarA += dOA * dOA * aClean;
    ovVarB += dOB * dOB * aClean;
    bsVarL += dBL * dBL * aClean;
    bsVarA += dBA * dBA * aClean;
    bsVarB += dBB * dBB * aClean;
  }

  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const scaleL = clamp(Math.sqrt(bsVarL / wSum) / Math.max(Math.sqrt(ovVarL / wSum), 0.015), 0.72, 1.45);
  const scaleA = clamp(Math.sqrt(bsVarA / wSum) / Math.max(Math.sqrt(ovVarA / wSum), 0.008), 0.70, 1.55);
  const scaleB = clamp(Math.sqrt(bsVarB / wSum) / Math.max(Math.sqrt(ovVarB / wSum), 0.008), 0.70, 1.55);

  // 2. Global Reinhard transfer + weighted local difference fields for low-frequency harmonization
  const diffL = new Float32Array(n);
  const diffA = new Float32Array(n);
  const diffB = new Float32Array(n);

  for (let i = 0; i < n; i++) {
    const aClean = alphaW[i];
    if (aClean <= 0) continue;
    const p3 = i * 3;
    const mL = (ovLab[p3] - ovMeanL) * scaleL + bsMeanL;
    const mA = (ovLab[p3 + 1] - ovMeanA) * scaleA + bsMeanA;
    const mB = (ovLab[p3 + 2] - ovMeanB) * scaleB + bsMeanB;
    ovLab[p3] = mL;
    ovLab[p3 + 1] = mA;
    ovLab[p3 + 2] = mB;
    diffL[i] = (baseLab[p3] - mL) * aClean;
    diffA[i] = (baseLab[p3 + 1] - mA) * aClean;
    diffB[i] = (baseLab[p3 + 2] - mB) * aClean;
  }

  // 3. Normalized low-frequency color & illumination harmonization (preserves crisp real-video detail)
  const radius = Math.max(10, Math.min(44, Math.round(Math.min(rw, rh) * 0.045)));
  const tmp = new Float32Array(n);
  const blurW = new Float32Array(n);
  const blurDL = new Float32Array(n);
  const blurDA = new Float32Array(n);
  const blurDB = new Float32Array(n);

  boxBlurFloat(alphaW, tmp, blurW, rw, rh, radius);
  boxBlurFloat(blurW, tmp, blurW, rw, rh, radius);

  boxBlurFloat(diffL, tmp, blurDL, rw, rh, radius);
  boxBlurFloat(blurDL, tmp, blurDL, rw, rh, radius);

  boxBlurFloat(diffA, tmp, blurDA, rw, rh, radius);
  boxBlurFloat(blurDA, tmp, blurDA, rw, rh, radius);

  boxBlurFloat(diffB, tmp, blurDB, rw, rh, radius);
  boxBlurFloat(blurDB, tmp, blurDB, rw, rh, radius);

  // Gently feather outer boundary alpha as well
  const featherR = Math.max(3, Math.min(10, Math.round(radius * 0.25)));
  const smoothA = new Float32Array(n);
  boxBlurFloat(alphaW, tmp, smoothA, rw, rh, featherR);

  for (let i = 0; i < n; i++) {
    const p4 = i * 4;
    const aOrig = alphaW[i];
    if (aOrig <= 0.001) {
      ovPx[p4 + 3] = 0;
      continue;
    }
    const p3 = i * 3;
    const invW = blurW[i] > 1e-4 ? 1 / blurW[i] : 0;
    const L = clamp(ovLab[p3] + 0.55 * (blurDL[i] * invW), 0.02, 0.98);
    const a = ovLab[p3 + 1] + 0.78 * (blurDA[i] * invW);
    const b = ovLab[p3 + 2] + 0.78 * (blurDB[i] * invW);
    oklabToRgbBytes(L, a, b, ovPx, p4);
    // Keep crisp interior while softly melting thin outer edges
    const aOut = Math.min(aOrig, smoothA[i] * 1.15);
    ovPx[p4 + 3] = Math.max(0, Math.min(255, Math.round(aOut * 255)));
  }

  ovCtx.putImageData(ovImgData, 0, 0);
  return { canvas: ovCanvas, rx, ry };
}

/**
 * Composite a geographically bounded real-video ground overlay onto terrain.satCanvas
 * using exact Web Mercator coordinates + perceptual OKLab color harmonization against the base satellite map.
 * Safe to call repeatedly as user drags opacity slider (0..1).
 */
export function applyGroundOverlayToTerrain(terrain, overlayImg, overlayBounds, opacity = 0) {
  if (!terrain || !terrain.baseSatCanvas || !terrain.satCanvas) return false;
  const ctx = terrain.satCanvas.getContext('2d');
  ctx.clearRect(0, 0, terrain.satWidth, terrain.satHeight);
  ctx.globalAlpha = 1.0;
  ctx.drawImage(terrain.baseSatCanvas, 0, 0);

  if (!overlayImg || !overlayBounds || opacity <= 0.005) return true;

  const z = terrain.satZoom;
  const tileSize = 256;
  const x0 = (lon2tileX(overlayBounds.westLon, z) - terrain.satTxMin) * tileSize;
  const x1 = (lon2tileX(overlayBounds.eastLon, z) - terrain.satTxMin) * tileSize;
  const y0 = (lat2tileY(overlayBounds.northLat, z) - terrain.satTyMin) * tileSize;
  const y1 = (lat2tileY(overlayBounds.southLat, z) - terrain.satTyMin) * tileSize;

  const w = x1 - x0;
  const h = y1 - y0;
  if (w <= 2 || h <= 2) return false;

  const boundsKey = `${overlayBounds.westLon},${overlayBounds.eastLon},${overlayBounds.northLat},${overlayBounds.southLat}`;
  let cached = terrain._harmonizedOverlay;
  if (!cached || cached.img !== overlayImg || cached.boundsKey !== boundsKey) {
    const built = buildHarmonizedOverlayCanvas(terrain, overlayImg, x0, y0, w, h);
    cached = built ? { img: overlayImg, boundsKey, ...built } : null;
    terrain._harmonizedOverlay = cached;
  }

  ctx.save();
  ctx.globalAlpha = Math.max(0, Math.min(1, opacity));
  if (cached && cached.canvas) {
    ctx.drawImage(cached.canvas, cached.rx, cached.ry);
  } else {
    ctx.drawImage(overlayImg, x0, y0, w, h);
  }
  ctx.restore();
  return true;
}

export { loadImage as loadOverlayImage };
