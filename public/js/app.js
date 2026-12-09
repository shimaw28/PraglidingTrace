// Main Application Controller
import { parseIgc, interpolatePoint, formatLocalTime } from './igcParser.js';
import { loadTerrainForFlight } from './terrain.js';
import { FlightScene3D } from './scene3d.js';
import { AltitudeSeekBar } from './altitudeBar.js';

const $ = (id) => document.getElementById(id);

const state = {
  flight: null,
  terrain: null,
  scene3d: null,
  altBar: null,
  igcName: null,
  videoName: null,
  metadata: null,
  // videoTime = flightT + videoOffsetSec
  // e.g. if video started 29s before IGC, videoOffsetSec = +29
  videoOffsetSec: 0,
  flightT: 0,
  isPlaying: false,
  playbackRate: 1,
  events: [],
  rafId: null,
  lastFrameMs: 0,
};

function parseFilenameStartTime(filename, tzOffsetMinutes) {
  // Matches VID_20261129_094132_046.mp4 -> local time 2026-11-29 09:41:32
  const m = /(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})/.exec(filename || '');
  if (!m) return null;
  const isoLocal = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`;
  const asUtcMs = Date.parse(isoLocal);
  if (Number.isNaN(asUtcMs)) return null;
  return asUtcMs - tzOffsetMinutes * 60000;
}

function estimateInitialVideoOffset(flight, videoName, metadata) {
  // 1. Prefer metadata.json recorded start timestamp
  if (metadata?.videos) {
    const entry = metadata.videos.find((v) => v.outputFile === videoName) || metadata.videos[0];
    if (entry?.startUtcMs) {
      return (flight.startMs - entry.startUtcMs) / 1000;
    }
    if (entry?.sourceFiles?.[0]) {
      const parsed = parseFilenameStartTime(entry.sourceFiles[0], flight.meta.tzOffsetMinutes);
      if (parsed != null) return (flight.startMs - parsed) / 1000;
    }
  }
  // 2. Fallback to video filename pattern
  const parsed = parseFilenameStartTime(videoName, flight.meta.tzOffsetMinutes);
  if (parsed != null) {
    return (flight.startMs - parsed) / 1000;
  }
  return 0;
}

function updateTelemetryPanel(pt) {
  if (!pt) return;
  $('tel-speed').textContent = `${pt.speedKmh.toFixed(1)} km/h`;
  $('tel-vario').textContent = `${pt.vario >= 0 ? '+' : ''}${pt.vario.toFixed(2)} m/s`;
  $('tel-vario').className = `tel-val ${pt.vario >= 0.2 ? 'pos' : pt.vario <= -1.2 ? 'neg' : 'neu'}`;
  $('tel-heading').textContent = `${Math.round(pt.heading)}°`;
  $('tel-turn').textContent = `${pt.turnRate >= 0 ? '+' : ''}${pt.turnRate.toFixed(1)} °/s`;
  $('tel-bank').textContent = `${pt.bankAngle >= 0 ? 'R ' : 'L '}${Math.abs(pt.bankAngle).toFixed(0)}°`;
  const pitch = pt.pitchAngle || 0;
  $('tel-pitch').textContent = `${pitch >= 0 ? '+' : ''}${pitch.toFixed(0)}°`;
  $('tel-glide').textContent = pt.glideRatio != null ? `1 : ${pt.glideRatio.toFixed(1)}` : '--';

  // Attitude indicator (roll)
  const wingLine = $('attitude-wing');
  if (wingLine) {
    wingLine.style.transform = `rotate(${pt.bankAngle.toFixed(1)}deg)`;
  }
  // Pitch indicator (nose up = counter-clockwise when facing right -> negative CSS rotate)
  const pitchBar = $('attitude-pitch');
  if (pitchBar) {
    pitchBar.style.transform = `rotate(${(-pitch).toFixed(1)}deg)`;
  }
  // Mini heading arrow in telemetry card
  const compassArrow = $('compass-arrow');
  if (compassArrow) {
    compassArrow.style.transform = `rotate(${pt.heading.toFixed(1)}deg)`;
  }

  // Infer simple flight state / command hint
  let phase = 'Glide';
  if (pt.isThermal) phase = pt.turnRate >= 0 ? 'Thermal (Right)' : 'Thermal (Left)';
  else if (Math.abs(pt.turnRate) > 10) phase = pt.turnRate > 0 ? 'Right Turn' : 'Left Turn';
  else if (pt.vario > 0.6) phase = 'Lift / Ridge';
  else if (pt.speedKmh < 8 && (pt.agl == null || pt.agl < 15)) phase = 'Ground / Launch';
  $('tel-phase').textContent = phase;
}

function syncVideoToFlight(flightT, force = false) {
  const video = $('flight-video');
  if (!video || !video.src || video.readyState < 1) return;
  const targetVideoT = flightT + state.videoOffsetSec;
  if (targetVideoT < 0 || (video.duration && targetVideoT > video.duration)) {
    $('video-sync-badge').textContent = 'Video Out of Range';
    return;
  }
  $('video-sync-badge').textContent = `Offset ${state.videoOffsetSec >= 0 ? '+' : ''}${state.videoOffsetSec.toFixed(1)}s`;
  if (force || Math.abs(video.currentTime - targetVideoT) > 0.25) {
    state.isSyncingVideo = true;
    video.currentTime = targetVideoT;
    setTimeout(() => {
      state.isSyncingVideo = false;
    }, 80);
  }
}

function setFlightTime(tSec, fromScrub = false, syncVideo = true) {
  if (!state.flight) return;
  state.flightT = Math.max(0, Math.min(state.flight.duration, tSec));
  const pt = interpolatePoint(state.flight, state.flightT);
  state.scene3d.updateGlider(pt);
  state.altBar.setCurrentTime(state.flightT);
  updateTelemetryPanel(pt);
  if (syncVideo) {
    syncVideoToFlight(state.flightT, fromScrub);
  }
}

function startPlayback(playVideo = true) {
  if (!state.flight || state.isPlaying) return;
  const video = $('flight-video');
  state.isPlaying = true;
  $('btn-play').textContent = '⏸ Pause';
  state.lastFrameMs = performance.now();

  if (playVideo && video && video.src && video.readyState >= 1) {
    const vt = state.flightT + state.videoOffsetSec;
    if (vt >= 0 && (!video.duration || vt < video.duration)) {
      if (Math.abs(video.currentTime - vt) > 0.25) {
        state.isSyncingVideo = true;
        video.currentTime = vt;
        setTimeout(() => {
          state.isSyncingVideo = false;
        }, 80);
      }
      video.playbackRate = Math.min(4, state.playbackRate);
      if (video.paused) video.play().catch(() => {});
    }
  }
  if (state.rafId) cancelAnimationFrame(state.rafId);
  tickLoop();
}

function stopPlayback(pauseVideo = true) {
  const video = $('flight-video');
  state.isPlaying = false;
  $('btn-play').textContent = '▶ Play';
  if (state.rafId) {
    cancelAnimationFrame(state.rafId);
    state.rafId = null;
  }
  if (pauseVideo && video && !video.paused) {
    video.pause();
  }
}

function togglePlay() {
  if (!state.flight) return;
  if (state.isPlaying) stopPlayback(true);
  else startPlayback(true);
}

function tickLoop() {
  if (!state.isPlaying) return;
  const now = performance.now();
  const dt = (now - state.lastFrameMs) / 1000;
  state.lastFrameMs = now;

  const video = $('flight-video');
  const useVideoClock =
    video &&
    video.src &&
    !video.paused &&
    video.readyState >= 2 &&
    state.playbackRate <= 4;

  if (useVideoClock) {
    const nextFlightT = video.currentTime - state.videoOffsetSec;
    if (nextFlightT >= 0 && nextFlightT <= state.flight.duration) {
      state.flightT = nextFlightT;
    } else {
      state.flightT += dt * state.playbackRate;
    }
  } else {
    state.flightT += dt * state.playbackRate;
  }

  if (state.flightT >= state.flight.duration) {
    state.flightT = state.flight.duration;
    setFlightTime(state.flightT, false);
    togglePlay();
    return;
  }

  const pt = interpolatePoint(state.flight, state.flightT);
  state.scene3d.updateGlider(pt);
  state.altBar.setCurrentTime(state.flightT);
  updateTelemetryPanel(pt);

  state.rafId = requestAnimationFrame(tickLoop);
}

async function saveAnnotations() {
  if (!state.igcName) return;
  await fetch(`/api/annotations?flight=${encodeURIComponent(state.igcName)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      offsetSec: state.videoOffsetSec,
      events: state.events,
    }),
  });
}

function renderEventsList() {
  const list = $('events-list');
  list.innerHTML = '';
  const sorted = [...state.events].sort((a, b) => a.t - b.t);
  if (sorted.length === 0) {
    list.innerHTML = '<div class="muted">No command/event tags yet. Press tag buttons below to log maneuvers.</div>';
    return;
  }
  for (const ev of sorted) {
    const row = document.createElement('div');
    row.className = 'event-item';
    const pt = state.flight ? interpolatePoint(state.flight, ev.t) : null;
    const tLabel = pt
      ? formatLocalTime(pt.utcMs, state.flight.meta.tzOffsetMinutes)
      : `${ev.t.toFixed(0)}s`;
    row.innerHTML = `
      <span class="ev-time">${tLabel}</span>
      <span class="ev-tag">${ev.tag}</span>
      <span class="ev-note">${ev.note || ''}</span>
      <button class="ev-del" title="Delete">×</button>
    `;
    row.addEventListener('click', (e) => {
      if (e.target.classList.contains('ev-del')) {
        state.events = state.events.filter((x) => x.id !== ev.id);
        state.altBar.setEvents(state.events);
        renderEventsList();
        saveAnnotations();
      } else {
        setFlightTime(ev.t, true);
      }
    });
    list.appendChild(row);
  }
}

function addEventTag(tag, note = '') {
  if (!state.flight) return;
  state.events.push({
    id: `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    t: Number(state.flightT.toFixed(1)),
    tag,
    note,
  });
  state.altBar.setEvents(state.events);
  renderEventsList();
  saveAnnotations();
}

function renderFlightSummary(flight) {
  const s = flight.stats;
  const windStr = flight.wind
    ? `${Math.round(flight.wind.fromDeg)}° @ ${flight.wind.speedKmh.toFixed(0)} km/h (Airspeed ~${flight.wind.estAirspeedKmh.toFixed(0)} km/h)`
    : 'N/A';

  $('flight-meta').textContent =
    `${flight.meta.glider || 'Paraglider'} • ${flight.meta.dateStr || ''} • ${Math.floor(flight.duration / 60)}m${Math.round(flight.duration % 60)}s • Max ${s.maxAlt}m • Track ${s.totalDistKm.toFixed(1)}km`;

  $('summary-grid').innerHTML = `
    <div><span>Total Climb</span><b>+${Math.round(s.totalClimb)} m</b></div>
    <div><span>Max Vario</span><b>+${s.maxVario.toFixed(1)} m/s</b></div>
    <div><span>Min Vario</span><b>${s.minVario.toFixed(1)} m/s</b></div>
    <div><span>Max GS</span><b>${s.maxSpeed.toFixed(0)} km/h</b></div>
    <div><span>Thermals</span><b>${flight.thermals.length} detected</b></div>
    <div><span>Est. Wind</span><b>${windStr}</b></div>
  `;
}

async function loadFlight(igcName, videoName, metadata) {
  state.igcName = igcName;
  state.videoName = videoName;
  state.metadata = metadata;

  const igcText = await fetch(`/igc/${encodeURIComponent(igcName)}`).then((r) => r.text());
  const flight = parseIgc(igcText, igcName);
  state.flight = flight;

  // Load saved annotations & offset
  const saved = await fetch(`/api/annotations?flight=${encodeURIComponent(igcName)}`).then((r) => r.json());
  state.events = saved.events || [];
  state.videoOffsetSec =
    saved.offsetSec != null
      ? saved.offsetSec
      : estimateInitialVideoOffset(flight, videoName, metadata);
  $('offset-input').value = state.videoOffsetSec.toFixed(1);

  // Set video source if available
  const video = $('flight-video');
  if (videoName) {
    video.src = `/videos/${encodeURIComponent(videoName)}`;
    $('video-empty').style.display = 'none';
    video.style.display = 'block';
  } else {
    video.removeAttribute('src');
    video.style.display = 'none';
    $('video-empty').style.display = 'flex';
  }

  // Initial render before DEM arrives
  state.altBar.setFlight(flight);
  state.altBar.setEvents(state.events);
  state.scene3d.setFlight(flight, null);
  renderFlightSummary(flight);
  renderEventsList();
  setFlightTime(0, true);

  // Load DEM & Satellite terrain asynchronously
  $('terrain-status').textContent = 'Loading 3D terrain & GND...';
  try {
    const terrain = await loadTerrainForFlight(flight, 14);
    state.terrain = terrain;
    state.scene3d.setFlight(flight, terrain);
    state.altBar.render();
    setFlightTime(state.flightT, false);
    $('terrain-status').textContent = '3D Terrain Ready';
  } catch (err) {
    console.warn('Terrain load failed:', err);
    $('terrain-status').textContent = 'Terrain offline (flat mode)';
  }
}

async function init() {
  state.scene3d = new FlightScene3D($('scene3d-container'));
  state.altBar = new AltitudeSeekBar(
    $('altitude-canvas'),
    {
      alt: $('sb-alt'),
      agl: $('sb-agl'),
      gnd: $('sb-gnd'),
      vario: $('sb-vario'),
      speed: $('sb-speed'),
      time: $('sb-time'),
    },
    {
      onSeek: (t, dragging) => {
        setFlightTime(t, true);
      },
    }
  );

  // Controls
  $('btn-play').addEventListener('click', togglePlay);
  $('speed-select').addEventListener('change', (e) => {
    state.playbackRate = parseFloat(e.target.value);
    const video = $('flight-video');
    if (video) video.playbackRate = Math.min(4, state.playbackRate);
  });

  // Sync native <video> play / pause / seek controls back to IGC, 3D, and seekbar
  const video = $('flight-video');
  video.addEventListener('loadedmetadata', () => {
    if (state.flight) {
      syncVideoToFlight(state.flightT, true);
    }
  });
  video.addEventListener('pause', () => {
    if (state.isPlaying) {
      stopPlayback(false);
    }
  });
  video.addEventListener('play', () => {
    if (!state.isPlaying && state.flight) {
      // Ensure video starts aligned with current flightT (e.g. if user hits native Play right after load)
      syncVideoToFlight(state.flightT, false);
      startPlayback(false);
    }
  });
  video.addEventListener('seeked', () => {
    if (state.isSyncingVideo || !state.flight) return;
    const nextFlightT = video.currentTime - state.videoOffsetSec;
    setFlightTime(nextFlightT, false, false);
  });

  document.querySelectorAll('[data-cam]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('[data-cam]').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.scene3d.setCameraMode(btn.dataset.cam);
    });
  });

  // Video offset fine tuning
  const adjustOffset = (delta) => {
    state.videoOffsetSec = Number((state.videoOffsetSec + delta).toFixed(1));
    $('offset-input').value = state.videoOffsetSec.toFixed(1);
    syncVideoToFlight(state.flightT, true);
    saveAnnotations();
  };
  $('offset-minus-5').addEventListener('click', () => adjustOffset(-5));
  $('offset-minus-1').addEventListener('click', () => adjustOffset(-1));
  $('offset-plus-1').addEventListener('click', () => adjustOffset(1));
  $('offset-plus-5').addEventListener('click', () => adjustOffset(5));
  $('offset-input').addEventListener('change', (e) => {
    const val = parseFloat(e.target.value);
    if (!Number.isNaN(val)) {
      state.videoOffsetSec = val;
      syncVideoToFlight(state.flightT, true);
      saveAnnotations();
    }
  });

  // Quick command tag buttons
  document.querySelectorAll('[data-tag]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const note = $('custom-note').value.trim();
      addEventTag(btn.dataset.tag, note);
      $('custom-note').value = '';
    });
  });

  $('btn-reset-zoom').addEventListener('click', () => state.altBar.resetZoom());

  // Keyboard shortcuts
  window.addEventListener('keydown', (e) => {
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
    if (e.code === 'Space') {
      e.preventDefault();
      togglePlay();
    } else if (e.code === 'ArrowRight') {
      e.preventDefault();
      setFlightTime(state.flightT + (e.shiftKey ? 5 : 1), true);
    } else if (e.code === 'ArrowLeft') {
      e.preventDefault();
      setFlightTime(state.flightT - (e.shiftKey ? 5 : 1), true);
    }
  });

  // Discover files from server
  const files = await fetch('/api/files').then((r) => r.json());
  const igcSel = $('igc-select');
  const vidSel = $('video-select');
  igcSel.innerHTML = files.igcs.map((f) => `<option value="${f}">${f}</option>`).join('');
  vidSel.innerHTML =
    `<option value="">(No video)</option>` +
    files.videos.map((f) => `<option value="${f}">${f}</option>`).join('');

  const defaultIgc = files.igcs[0] || '';
  const defaultVid = files.videos[0] || '';
  if (defaultVid) vidSel.value = defaultVid;

  const reload = () => {
    if (igcSel.value) loadFlight(igcSel.value, vidSel.value, files.metadata);
  };
  igcSel.addEventListener('change', reload);
  vidSel.addEventListener('change', reload);

  if (defaultIgc) {
    await loadFlight(defaultIgc, defaultVid, files.metadata);
  }
}

init();
