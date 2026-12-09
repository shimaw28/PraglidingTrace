// Terrain DEM loader (AWS Terrarium tiles) & Satellite Texture composer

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
    img.onerror = (e) => reject(new Error(`Failed to load ${url}`));
    img.src = url;
  });
}

export async function loadTerrainForFlight(flight, zoom = 14) {
  const { minLat, maxLat, minLon, maxLon, centerLat, centerLon } = flight.bounds;
  const padLat = Math.max(0.008, (maxLat - minLat) * 0.45);
  const padLon = Math.max(0.008, (maxLon - minLon) * 0.45);

  const txMin = Math.floor(lon2tileX(minLon - padLon, zoom));
  const txMax = Math.floor(lon2tileX(maxLon + padLon, zoom));
  const tyMin = Math.floor(lat2tileY(maxLat + padLat, zoom));
  const tyMax = Math.floor(lat2tileY(minLat - padLat, zoom));

  const cols = txMax - txMin + 1;
  const rows = tyMax - tyMin + 1;
  const tileSize = 256;

  // Stitch DEM tiles into one offscreen canvas
  const demCanvas = document.createElement('canvas');
  demCanvas.width = cols * tileSize;
  demCanvas.height = rows * tileSize;
  const demCtx = demCanvas.getContext('2d', { willReadFrequently: true });

  const satCanvas = document.createElement('canvas');
  satCanvas.width = cols * tileSize;
  satCanvas.height = rows * tileSize;
  const satCtx = satCanvas.getContext('2d');

  const jobs = [];
  for (let ty = tyMin; ty <= tyMax; ty++) {
    for (let tx = txMin; tx <= txMax; tx++) {
      const dx = (tx - txMin) * tileSize;
      const dy = (ty - tyMin) * tileSize;
      jobs.push(
        loadImage(`/api/tile/dem/${zoom}/${tx}/${ty}`)
          .then((img) => demCtx.drawImage(img, dx, dy))
          .catch(() => {})
      );
      jobs.push(
        loadImage(`/api/tile/sat/${zoom}/${tx}/${ty}`)
          .then((img) => satCtx.drawImage(img, dx, dy))
          .catch(() => {})
      );
    }
  }
  await Promise.all(jobs);

  const demData = demCtx.getImageData(0, 0, demCanvas.width, demCanvas.height).data;

  function sampleElevation(lat, lon) {
    const fx = (lon2tileX(lon, zoom) - txMin) * tileSize;
    const fy = (lat2tileY(lat, zoom) - tyMin) * tileSize;
    const px = Math.max(0, Math.min(demCanvas.width - 1, Math.round(fx)));
    const py = Math.max(0, Math.min(demCanvas.height - 1, Math.round(fy)));
    const idx = (py * demCanvas.width + px) * 4;
    const r = demData[idx];
    const g = demData[idx + 1];
    const b = demData[idx + 2];
    const a = demData[idx + 3];
    if (a === 0) return null;
    // Terrarium formula: (R * 256 + G + B / 256) - 32768
    return r * 256 + g + b / 256 - 32768;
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

  // Build local-meter bounds for the stitched terrain grid
  const westLon = tileX2lon(txMin, zoom);
  const eastLon = tileX2lon(txMax + 1, zoom);
  const northLat = tileY2lat(tyMin, zoom);
  const southLat = tileY2lat(tyMax + 1, zoom);

  const cosLat = Math.cos(toRad(centerLat));
  const westX = toRad(westLon - centerLon) * EARTH_R * cosLat;
  const eastX = toRad(eastLon - centerLon) * EARTH_R * cosLat;
  const northY = toRad(northLat - centerLat) * EARTH_R;
  const southY = toRad(southLat - centerLat) * EARTH_R;

  // Build elevation grid for 3D mesh
  const segX = 128;
  const segY = 128;
  const elevations = new Float32Array((segX + 1) * (segY + 1));
  let meshMinElev = Infinity;
  for (let iy = 0; iy <= segY; iy++) {
    const tyFrac = iy / segY;
    const lat = tileY2lat(tyMin + tyFrac * rows, zoom);
    for (let ix = 0; ix <= segX; ix++) {
      const txFrac = ix / segX;
      const lon = tileX2lon(txMin + txFrac * cols, zoom);
      const elev = sampleElevation(lat, lon) ?? flight.bounds.minAlt - 100;
      elevations[iy * (segX + 1) + ix] = elev;
      if (elev < meshMinElev) meshMinElev = elev;
    }
  }

  return {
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
    satCanvas,
    sampleElevation,
  };
}
