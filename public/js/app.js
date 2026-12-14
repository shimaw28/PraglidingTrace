// ParaTrace — Main Application Controller
// Mobile-optimized responsive controller with rock-solid bidirectional Video <-> IGC <-> 3D <-> IMU sync.

import {
  parseIgc,
  interpolatePoint,
  formatLocalTime,
  formatDurationMmSs,
} from './igcParser.js';
import {
  processImuData,
  sampleImuAtVideoTime,
  estimateImuSyncOffset,
  findAirborneImuPeaks,
} from './imuAnalyzer.js';
import { VarioAudioSynth } from './varioAudio.js';
import {
  loadTerrainForFlight,
  applyGroundOverlayToTerrain,
  loadOverlayImage,
} from './terrain.js';
import { FlightScene3D } from './scene3d.js';
import { AltitudeSeekBar } from './altitudeBar.js';
import { getLang, setLang, t, applyStaticTranslations } from './i18n.js';

const $ = (id) => document.getElementById(id);

const state = {
  flight: null,
  terrain: null,
  groundOverlayImg: null,
  groundOverlayMeta: null,
  groundOverlayOpacity: 0,
  imu: null,
  imuHighGPeaks: [],
  imuOffsetSec: 0,
  imuIsHarness: false,
  scene3d: null,
  altBar: null,
  varioSynth: new VarioAudioSynth(),

  igcName: null,
  videoName: null,
  flightId: null,
  flightBundles: [],
  libraryFavOnly: false,
  librarySearch: '',
  filesManifest: null,
  localVideoObjectUrl: null,
  terrainZoom: (() => {
    try {
      const z = parseInt(localStorage.getItem('paratrace_terrain_zoom') || '16', 10);
      return z >= 14 && z <= 17 ? z : 16;
    } catch {
      return 16;
    }
  })(),

  // videoTime = flightT + videoOffsetSec
  videoOffsetSec: 0,
  flightT: 0,
  isPlaying: false,
  playbackRate: 1,
  hudVisible: true,
  mobileTab: 'scene',        // 'scene' | 'telemetry' | 'highlights' | 'log' | 'polar'
  desktopSubTab: 'telemetry', // 'telemetry' | 'highlights' | 'log' | 'polar'
  mobileSizeMode: 'split',   // 'split' | 'panel-max' | 'video-max'

  // Video sync bookkeeping (eliminates mobile readyState=0 deadlock & 80ms seek race)
  pendingVideoSeek: null,
  progSeekTarget: null,
  progSeekUntilMs: 0,
  lastScrubVideoSeekMs: 0,
  queuedScrubVideoT: null,
  hasStartedOnce: false,

  events: [],
  rafId: null,
  lastFrameMs: 0,
  tapTimer: null,
  lastTapMs: 0,
  lastTapSide: null,
};

function parseFilenameStartTime(filename, tzOffsetMinutes) {
  const m = /(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})/.exec(filename || '');
  if (!m) return null;
  const isoLocal = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`;
  const asUtcMs = Date.parse(isoLocal);
  if (Number.isNaN(asUtcMs)) return null;
  return asUtcMs - tzOffsetMinutes * 60000;
}

function estimateInitialVideoOffset(flight, videoName, metadata) {
  const tzMin = flight.meta.tzOffsetMinutes || 0;
  const candidates = [];
  if (metadata?.videos) {
    const entry = metadata.videos.find((v) => v.outputFile === videoName) || metadata.videos[0];
    if (entry?.startUtcMs) {
      candidates.push(entry.startUtcMs);
      if (tzMin !== 0) {
        candidates.push(entry.startUtcMs - tzMin * 60000);
        candidates.push(entry.startUtcMs + tzMin * 60000);
      }
    }
    if (entry?.sourceFiles?.[0]) {
      const parsed = parseFilenameStartTime(entry.sourceFiles[0], tzMin);
      if (parsed != null) candidates.push(parsed);
    }
  }
  const parsed = parseFilenameStartTime(videoName, tzMin);
  if (parsed != null) candidates.push(parsed);
  if (candidates.length === 0) return 0;

  let bestMs = candidates[0];
  let bestAbs = Math.abs(flight.startMs - bestMs);
  for (const ms of candidates.slice(1)) {
    const d = Math.abs(flight.startMs - ms);
    if (d + 60000 < bestAbs) {
      bestMs = ms;
      bestAbs = d;
    }
  }
  return Number(((flight.startMs - bestMs) / 1000).toFixed(1));
}

function getKnownVideoDuration(video) {
  if (video && Number.isFinite(video.duration) && video.duration > 0) {
    return video.duration;
  }
  if (state.filesManifest?.metadata?.videos && state.videoName) {
    const entry = state.filesManifest.metadata.videos.find((v) => v.outputFile === state.videoName);
    if (entry?.totalDurationSec) return entry.totalDurationSec;
  }
  return null;
}

function hasActiveVideo(video) {
  return Boolean(video && (video.getAttribute('src') || video.src) && !video.error);
}

function markProgrammaticSeek(targetSec) {
  state.progSeekTarget = targetSec;
  state.progSeekUntilMs = performance.now() + 1800;
}

function isProgrammaticVideoEvent(video) {
  if (state.progSeekTarget == null) return false;
  if (performance.now() > state.progSeekUntilMs) return false;
  return Math.abs(video.currentTime - state.progSeekTarget) < 0.9;
}

function updateSyncBadges(statusText = null, isWarn = false) {
  const sign = state.videoOffsetSec >= 0 ? '+' : '';
  const offStr = `${sign}${state.videoOffsetSec.toFixed(1)}s`;
  const badge = $('video-sync-badge');
  if (badge) {
    badge.textContent = statusText || `Offset ${offStr}`;
  }
  const topPill = $('sync-status-pill');
  if (topPill) {
    topPill.textContent = isWarn ? `⚠ ${statusText || offStr}` : t('syncPill', { off: offStr });
    topPill.classList.toggle('warn', Boolean(isWarn));
  }
}

/**
 * Synchronize <video> currentTime to flightT + videoOffsetSec.
 * Handles readyState===0 on mobile browsers (queues pendingVideoSeek) and throttles HTTP Range seeks while scrubbing.
 */
function syncVideoToFlight(flightT, { force = false, throttle = false } = {}) {
  const video = $('flight-video');
  const emptyOverlay = $('video-empty');
  if (!hasActiveVideo(video)) {
    if (emptyOverlay) emptyOverlay.hidden = false;
    updateSyncBadges(t('syncNoVideo'), false);
    return;
  }

  const targetVideoT = flightT + state.videoOffsetSec;
  const knownDur = getKnownVideoDuration(video);

  if (targetVideoT < 0 || (knownDur != null && targetVideoT > knownDur)) {
    if (emptyOverlay) {
      emptyOverlay.textContent =
        targetVideoT < 0
          ? t('videoBeforeStart', { sec: Math.abs(targetVideoT).toFixed(1) })
          : t('videoAfterEnd', { sec: (targetVideoT - knownDur).toFixed(1) });
      emptyOverlay.hidden = false;
    }
    if (!video.paused) video.pause();
    updateSyncBadges(t('syncOutOfRange'), true);
    return;
  }

  if (emptyOverlay) emptyOverlay.hidden = true;
  updateSyncBadges();

  // Mobile browsers keep readyState === 0 until metadata loads or first play() gesture
  if (video.readyState < 1) {
    state.pendingVideoSeek = targetVideoT;
    return;
  }

  const drift = Math.abs(video.currentTime - targetVideoT);
  if (!force && drift <= 0.28) return;

  const now = performance.now();
  if (throttle) {
    // Avoid flooding 659MB MP4 HTTP Range requests on every pointermove pixel
    if ((video.seeking && now - state.lastScrubVideoSeekMs < 420) || now - state.lastScrubVideoSeekMs < 135) {
      state.queuedScrubVideoT = targetVideoT;
      return;
    }
  }

  state.queuedScrubVideoT = null;
  state.lastScrubVideoSeekMs = now;
  state.pendingVideoSeek = null;
  markProgrammaticSeek(targetVideoT);
  try {
    video.currentTime = targetVideoT;
  } catch {
    state.pendingVideoSeek = targetVideoT;
  }
}

function inferFlightPhase(pt) {
  if (!pt) return t('phaseGlide');
  if (pt.liftType === 'thermal' || pt.isThermal) {
    return pt.turnRate >= 0 ? t('phaseThermalR') : t('phaseThermalL');
  }
  if (pt.liftType === 'ridge') {
    return t('phaseRidge');
  }
  if (pt.speedKmh < 8 && (pt.agl == null || pt.agl < 18)) {
    return pt.t < (state.flight?.duration || 0) * 0.5 ? t('phaseLaunch') : t('phaseLanding');
  }
  if (Math.abs(pt.turnRate) > 12) {
    return pt.turnRate > 0 ? t('phaseRightTurn') : t('phaseLeftTurn');
  }
  if (pt.vario > 0.55) return t('phaseLift');
  if (pt.vario < -1.8) return t('phaseSink');
  return t('phaseGlide');
}

function updateTelemetryAndHud(pt) {
  if (!pt || !state.flight) return;

  const imuTime = pt.t + state.imuOffsetSec;
  const imuSample = state.imu ? sampleImuAtVideoTime(state.imu, imuTime) : null;
  const gForce = imuSample ? imuSample.g : pt.estGLoad || 1.0;
  const phase = inferFlightPhase(pt);
  const localClock = formatLocalTime(pt.utcMs, state.flight.meta.tzOffsetMinutes);

  // Transport time readout
  $('time-display').textContent = `${formatDurationMmSs(pt.t)} / ${formatDurationMmSs(state.flight.duration)}`;

  // 1. Cockpit Video HUD
  if (state.hudVisible) {
    $('hud-alt').textContent = `${Math.round(pt.alt)} m`;
    const aglEl = $('hud-agl');
    if (pt.agl != null) {
      aglEl.textContent = `${Math.round(pt.agl)} m`;
      aglEl.style.color = pt.agl < 35 ? '#f87171' : pt.agl < 80 ? '#fbbf24' : '#cbd5e1';
    } else {
      aglEl.textContent = '-- m';
      aglEl.style.color = '#cbd5e1';
    }
    $('hud-phase').textContent = phase;

    const vStr = `${pt.vario >= 0 ? '+' : ''}${pt.vario.toFixed(1)}`;
    const hudVario = $('hud-vario');
    hudVario.textContent = vStr;
    hudVario.style.color = pt.vario >= 0.3 ? '#4ade80' : pt.vario <= -1.3 ? '#38bdf8' : '#fde047';

    const vFill = $('hud-vario-fill');
    const pct = Math.min(50, (Math.abs(pt.vario) / 3.0) * 50);
    if (pt.vario >= 0) {
      vFill.style.bottom = '50%';
      vFill.style.height = `${pct}%`;
      vFill.style.background = pt.vario >= 1.2 ? '#f97316' : '#4ade80';
    } else {
      vFill.style.bottom = `${50 - pct}%`;
      vFill.style.height = `${pct}%`;
      vFill.style.background = '#38bdf8';
    }

    $('hud-speed').textContent = pt.speedKmh.toFixed(0);
    $('hud-tas').textContent = pt.tasKmh != null ? pt.tasKmh.toFixed(0) : '--';
    $('hud-gforce').textContent = gForce.toFixed(2);
    $('hud-bank').textContent = `${pt.bankAngle >= 0 ? 'R' : 'L'}${Math.abs(pt.bankAngle).toFixed(0)}°`;
    $('hud-time').textContent = localClock;
  }

  // 2. Telemetry & Real IMU Panel
  $('tel-phase').textContent = phase;
  $('tel-speed').textContent = `${pt.speedKmh.toFixed(1)} km/h`;
  $('tel-tas').textContent = pt.tasKmh != null ? `${pt.tasKmh.toFixed(1)} km/h` : '--';

  const telVario = $('tel-vario');
  telVario.textContent = `${pt.vario >= 0 ? '+' : ''}${pt.vario.toFixed(2)} m/s`;
  telVario.className = `tel-val ${pt.vario >= 0.25 ? 'pos' : pt.vario <= -1.2 ? 'neg' : 'neu'}`;

  $('tel-heading').textContent = `${Math.round(pt.heading)}°`;
  $('tel-turn').textContent = `${pt.turnRate >= 0 ? '+' : ''}${pt.turnRate.toFixed(1)} °/s`;
  $('tel-imu-turn').textContent = imuSample
    ? `${imuSample.yawRate >= 0 ? '+' : ''}${imuSample.yawRate.toFixed(1)} °/s`
    : '--';

  $('tel-bank').textContent = `${pt.bankAngle >= 0 ? 'R ' : 'L '}${Math.abs(pt.bankAngle).toFixed(0)}°`;
  const pitch = pt.pitchAngle || 0;
  $('tel-pitch').textContent = `${pitch >= 0 ? '+' : ''}${pitch.toFixed(0)}°`;

  $('tel-gforce').textContent = `${gForce.toFixed(2)} G`;
  $('tel-g-source').textContent = imuSample ? t('srcImu') : t('srcGps');
  const gBar = $('imu-g-bar');
  if (gBar) {
    // 0G -> 0%, 1.0G -> 40%, 2.5G -> 100%
    const gPct = Math.max(4, Math.min(100, (gForce / 2.5) * 100));
    gBar.style.height = `${gPct}%`;
  }

  $('tel-glide').textContent = pt.glideRatio != null ? `1 : ${pt.glideRatio.toFixed(1)}` : '--';
  $('tel-turbulence').textContent = imuSample ? `${imuSample.turbulence.toFixed(1)} °/s` : '--';

  if (pt.headwindKmh != null) {
    const hw = pt.headwindKmh;
    $('tel-wind-comp').textContent =
      hw >= 0 ? t('headwind', { v: hw.toFixed(0) }) : t('tailwind', { v: Math.abs(hw).toFixed(0) });
  } else {
    $('tel-wind-comp').textContent = '--';
  }

  // Attitude Dials
  const wingLine = $('attitude-wing');
  if (wingLine) wingLine.style.transform = `rotate(${pt.bankAngle.toFixed(1)}deg)`;
  const pitchBar = $('attitude-pitch');
  if (pitchBar) pitchBar.style.transform = `rotate(${(-pitch).toFixed(1)}deg)`;
  const compassArrow = $('compass-arrow');
  if (compassArrow) compassArrow.style.transform = `rotate(${pt.heading.toFixed(1)}deg)`;

  // Extended SensorLog Telemetry (Barometer, Orientation, Linear Accel) & Live Oscilloscope
  const slSection = $('sensorlog-section');
  if (slSection) {
    const hasExtended = Boolean(
      state.imu && (state.imu.hasBarometer || state.imu.hasOrientation || state.imu.hasLinearAccel)
    );
    slSection.hidden = !hasExtended;
    if (hasExtended) {
      const badge = $('sensorlog-device-badge');
      if (badge) {
        badge.textContent = state.imu.deviceMeta?.device || state.imu.camera || 'SensorLog';
      }
      const pEl = $('sl-pressure');
      if (pEl) pEl.textContent = imuSample?.pressureHpa != null ? `${imuSample.pressureHpa.toFixed(2)} hPa` : '--';

      const bvEl = $('sl-baro-vario');
      if (bvEl) {
        if (imuSample?.baroVario != null) {
          const bv = imuSample.baroVario;
          bvEl.textContent = `${bv >= 0 ? '+' : ''}${bv.toFixed(2)} m/s`;
          bvEl.className = `tel-val ${bv >= 0.25 ? 'pos' : bv <= -1.2 ? 'neg' : 'neu'}`;
        } else {
          bvEl.textContent = '--';
          bvEl.className = 'tel-val';
        }
      }

      const baEl = $('sl-baro-alt');
      if (baEl) {
        if (imuSample?.baroRelAlt != null) {
          const ba = imuSample.baroRelAlt;
          baEl.textContent = `${ba >= 0 ? '+' : ''}${ba.toFixed(1)} m`;
        } else {
          baEl.textContent = '--';
        }
      }

      const orEl = $('sl-orient-roll');
      if (orEl) {
        if (imuSample?.rollDeg != null) {
          const r = imuSample.rollDeg;
          orEl.textContent = `${r >= 0 ? 'R ' : 'L '}${Math.abs(r).toFixed(1)}°`;
        } else {
          orEl.textContent = '--';
        }
      }

      const opEl = $('sl-orient-pitch');
      if (opEl) {
        if (imuSample?.pitchDeg != null) {
          const p = imuSample.pitchDeg;
          opEl.textContent = `${p >= 0 ? '+' : ''}${p.toFixed(1)}°`;
        } else {
          opEl.textContent = '--';
        }
      }

      const laEl = $('sl-lin-acc');
      if (laEl) {
        laEl.textContent = imuSample?.linAccG != null ? `${imuSample.linAccG.toFixed(2)} G` : '--';
      }

      if (state.mobileTab === 'telemetry' || state.desktopSubTab === 'telemetry') {
        renderSensorLogWaveform(pt);
      }
    }
  }

  // Update Polar Live Operating Dot if polar view is active
  if (state.mobileTab === 'polar' || state.desktopSubTab === 'polar') {
    renderPolarCanvas(pt);
  }
}

function renderSensorLogWaveform(pt) {
  const canvas = $('sensorlog-wave-canvas');
  const imu = state.imu;
  if (!canvas || !imu || !pt) return;
  const rect = canvas.getBoundingClientRect();
  if (rect.width < 20 || rect.height < 20) return;

  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = Math.round(rect.width * dpr);
  const h = Math.round(rect.height * dpr);
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }

  const ctx = canvas.getContext('2d');
  ctx.save();
  ctx.scale(dpr, dpr);
  const cssW = rect.width;
  const cssH = rect.height;
  ctx.clearRect(0, 0, cssW, cssH);

  // Subtle horizontal grid & center zero line
  const padTop = 20;
  const padBot = 8;
  const plotH = cssH - padTop - padBot;
  const midY = padTop + plotH * 0.5;

  ctx.strokeStyle = 'rgba(148, 163, 184, 0.16)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, midY);
  ctx.lineTo(cssW, midY);
  ctx.stroke();

  // Rolling +/- 25 second window centered on current IMU time
  const halfSpanSec = 25;
  const centerImuT = pt.t + state.imuOffsetSec;
  const tStart = centerImuT - halfSpanSec;
  const tEnd = centerImuT + halfSpanSec;
  const stepSec = Math.max(0.1, (halfSpanSec * 2) / Math.max(120, Math.floor(cssW * 0.6)));

  const drawTrace = (getter, minV, maxV, color, width = 1.5) => {
    ctx.beginPath();
    let started = false;
    for (let tCur = tStart; tCur <= tEnd; tCur += stepSec) {
      const s = sampleImuAtVideoTime(imu, tCur);
      const val = s ? getter(s) : null;
      if (val == null) {
        started = false;
        continue;
      }
      const x = ((tCur - tStart) / (tEnd - tStart)) * cssW;
      const norm = Math.max(0, Math.min(1, (val - minV) / (maxV - minV)));
      const y = padTop + plotH * (1 - norm);
      if (!started) {
        ctx.moveTo(x, y);
        started = true;
      } else {
        ctx.lineTo(x, y);
      }
    }
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.stroke();
  };

  if (imu.hasOrientation) {
    drawTrace((s) => s.pitchDeg, -55, 55, 'rgba(251, 146, 60, 0.72)', 1.2);
    drawTrace((s) => s.rollDeg, -55, 55, 'rgba(56, 189, 248, 0.85)', 1.5);
  }
  if (imu.hasBarometer) {
    drawTrace((s) => s.baroVario, -3.2, 3.2, 'rgba(74, 222, 128, 0.9)', 1.7);
  }
  drawTrace((s) => s.g, 0.4, 2.2, 'rgba(232, 121, 249, 0.85)', 1.5);

  // Center playhead line
  const cx = Math.round(cssW * 0.5) + 0.5;
  ctx.strokeStyle = 'rgba(248, 250, 252, 0.75)';
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  ctx.moveTo(cx, padTop - 4);
  ctx.lineTo(cx, cssH - 2);
  ctx.stroke();

  // Time labels (-25s, NOW, +25s)
  ctx.fillStyle = 'rgba(148, 163, 184, 0.65)';
  ctx.font = '10px system-ui, -apple-system, sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText(`-${halfSpanSec}s`, 6, cssH - 4);
  ctx.textAlign = 'right';
  ctx.fillText(`+${halfSpanSec}s`, cssW - 6, cssH - 4);

  ctx.restore();
}

function setFlightTime(tSec, { fromScrub = false, dragging = false, syncVideo = true, snapCamera = false } = {}) {
  if (!state.flight) return;
  state.flightT = Math.max(0, Math.min(state.flight.duration, tSec));
  const pt = interpolatePoint(state.flight, state.flightT);
  state.scene3d.updateGlider(pt, snapCamera);
  state.altBar.setCurrentTime(state.flightT);
  updateTelemetryAndHud(pt);

  if (syncVideo) {
    syncVideoToFlight(state.flightT, { force: fromScrub && !dragging, throttle: dragging });
  }
}

function startPlayback(triggerVideo = true) {
  if (!state.flight || state.isPlaying) return;
  const video = $('flight-video');

  // If sitting at the very end of the flight, restart from beginning
  if (state.flightT >= state.flight.duration - 0.2) {
    state.flightT = 0;
  }

  state.isPlaying = true;
  state.hasStartedOnce = true;
  $('btn-play').textContent = t('pauseBtn');
  state.lastFrameMs = performance.now();

  if (triggerVideo && hasActiveVideo(video)) {
    const vt = state.flightT + state.videoOffsetSec;
    const knownDur = getKnownVideoDuration(video);
    const inRange = vt >= 0 && (knownDur == null || vt < knownDur - 0.2);

    if (inRange) {
      if (video.readyState >= 1) {
        if (Math.abs(video.currentTime - vt) > 0.3) {
          markProgrammaticSeek(vt);
          try {
            video.currentTime = vt;
          } catch {}
        }
      } else {
        // Queue seek for loadedmetadata AND call play() immediately inside user tap gesture!
        state.pendingVideoSeek = vt;
      }
      video.playbackRate = Math.min(4, state.playbackRate);
      if (video.paused) {
        const playPromise = video.play();
        if (playPromise && typeof playPromise.catch === 'function') {
          playPromise.catch(() => {
            // Fallback: if browser blocked unmuted play, retry muted so sync never fails
            if (!video.muted) {
              video.muted = true;
              updateMuteButton();
              video.play().catch(() => {});
            }
          });
        }
      }
    }
  }

  if (state.rafId) cancelAnimationFrame(state.rafId);
  tickLoop();
}

function stopPlayback(pauseVideo = true) {
  const video = $('flight-video');
  state.isPlaying = false;
  $('btn-play').textContent = t('playBtn');
  $('video-loading').hidden = true;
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
  if (!state.isPlaying || !state.flight) return;
  const now = performance.now();
  const dt = Math.min(0.25, Math.max(0, (now - state.lastFrameMs) / 1000));
  state.lastFrameMs = now;

  const video = $('flight-video');
  const videoAvailable = hasActiveVideo(video) && state.playbackRate <= 4;
  const expectedVideoT = state.flightT + state.videoOffsetSec;
  const knownDur = getKnownVideoDuration(video);
  const videoShouldPlay =
    videoAvailable && expectedVideoT >= 0 && (knownDur == null || expectedVideoT < knownDur - 0.25);

  if (videoShouldPlay && video.paused && state.pendingVideoSeek == null && video.readyState >= 2) {
    // Flight entered valid video window (e.g. after pre-video segment) -> kick off video
    syncVideoToFlight(state.flightT, { force: true });
    video.playbackRate = Math.min(4, state.playbackRate);
    video.play().catch(() => {});
  }

  if (videoAvailable && !video.paused) {
    if (video.seeking || video.readyState < 2) {
      // Video is actively buffering over network: hold flightT steady so 3D/HUD never drift ahead!
      $('video-loading').hidden = false;
    } else {
      $('video-loading').hidden = true;
      const nextFlightT = video.currentTime - state.videoOffsetSec;
      if (nextFlightT < 0) {
        // Pre-IGC video lead-in: keep IGC at 0s until video crosses offsetSec
        state.flightT = 0;
        updateSyncBadges(t('syncPreLead', { sec: nextFlightT.toFixed(1) }), false);
      } else if (nextFlightT <= state.flight.duration) {
        state.flightT = nextFlightT;
        updateSyncBadges();
      } else {
        state.flightT = state.flight.duration;
      }
    }
  } else {
    $('video-loading').hidden = true;
    state.flightT += dt * state.playbackRate;
    if (state.playbackRate > 4 && hasActiveVideo(video)) {
      // At 8x IGC fast-forward, periodically step video keyframes
      syncVideoToFlight(state.flightT, { throttle: true });
    }
  }

  if (state.flightT >= state.flight.duration) {
    state.flightT = state.flight.duration;
    setFlightTime(state.flightT, { syncVideo: true });
    stopPlayback(true);
    return;
  }

  const pt = interpolatePoint(state.flight, state.flightT);
  state.scene3d.updateGlider(pt);
  state.altBar.setCurrentTime(state.flightT);
  updateTelemetryAndHud(pt);
  state.varioSynth.update(pt.vario, true);

  state.rafId = requestAnimationFrame(tickLoop);
}

async function saveAnnotations() {
  if (state.flightId) {
    try {
      const resp = await fetch(`/api/flights/${encodeURIComponent(state.flightId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          offsetSec: state.videoOffsetSec,
          events: state.events,
        }),
      });
      if (resp.ok) {
        const updated = await resp.json();
        const idx = state.flightBundles.findIndex((b) => b.id === state.flightId);
        if (idx >= 0) state.flightBundles[idx] = updated;
        return;
      }
    } catch (err) {
      console.warn('Bundle save failed:', err);
    }
  }
  if (!state.igcName || state.igcName.startsWith('local:')) return;
  try {
    await fetch(`/api/annotations?flight=${encodeURIComponent(state.igcName)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        offsetSec: state.videoOffsetSec,
        events: state.events,
      }),
    });
  } catch (err) {
    console.warn('Annotation save failed:', err);
  }
}

function applyNewVideoOffset(newOffsetSec, confidenceMsg = '') {
  if (!Number.isFinite(newOffsetSec)) return;
  state.videoOffsetSec = Number(newOffsetSec.toFixed(1));
  $('offset-input').value = state.videoOffsetSec.toFixed(1);
  if (confidenceMsg) {
    $('sync-confidence').textContent = confidenceMsg;
  }
  if (!state.imuIsHarness) {
    state.imuOffsetSec = state.videoOffsetSec;
    state.scene3d.setVideoOffset(state.imuOffsetSec);
    state.altBar.setVideoOffset(state.imuOffsetSec);
    if (state.flight && state.imu) {
      state.imuHighGPeaks = findAirborneImuPeaks(state.flight, state.imu, state.imuOffsetSec, 4);
      renderHighlightsList();
    }
  }
  syncVideoToFlight(state.flightT, { force: true });
  if (state.flight) {
    updateTelemetryAndHud(interpolatePoint(state.flight, state.flightT));
  }
  saveAnnotations();
}

function renderEventsList() {
  const list = $('events-list');
  list.innerHTML = '';
  const sorted = [...state.events].sort((a, b) => a.t - b.t);
  if (sorted.length === 0) {
    list.innerHTML = `<div class="muted">${t('eventsEmpty')}</div>`;
    return;
  }
  for (const ev of sorted) {
    const row = document.createElement('div');
    row.className = 'event-item';
    const pt = state.flight ? interpolatePoint(state.flight, ev.t) : null;
    const tLabel = pt
      ? formatLocalTime(pt.utcMs, state.flight.meta.tzOffsetMinutes)
      : `${ev.t.toFixed(0)}s`;

    const timeEl = document.createElement('span');
    timeEl.className = 'ev-time';
    timeEl.textContent = tLabel;

    const tagEl = document.createElement('span');
    tagEl.className = 'ev-tag';
    tagEl.textContent = ev.tag;

    const noteEl = document.createElement('span');
    noteEl.className = 'ev-note';
    noteEl.textContent = ev.note || '';

    const delBtn = document.createElement('button');
    delBtn.className = 'ev-del';
    delBtn.title = t('deleteTitle');
    delBtn.textContent = '×';

    row.append(timeEl, tagEl, noteEl, delBtn);
    row.addEventListener('click', (e) => {
      if (e.target === delBtn) {
        state.events = state.events.filter((x) => x.id !== ev.id);
        state.altBar.setEvents(state.events);
        renderEventsList();
        saveAnnotations();
      } else {
        setFlightTime(ev.t, { fromScrub: true, snapCamera: true });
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

function formatHighlightText(item) {
  if (item.kind === 'launch') {
    return { title: t('hlLaunchTitle'), detail: t('hlLaunchDetail', { alt: item.alt }) };
  }
  if (item.kind === 'maxAlt') {
    return {
      title: t('hlMaxAltTitle', { alt: item.alt }),
      detail: t('hlMaxAltDetail', { gain: item.gain }),
    };
  }
  if (item.kind === 'maxVario') {
    return {
      title: t('hlMaxVarioTitle', { vario: item.vario.toFixed(2) }),
      detail: t('hlMaxVarioDetail', { alt: item.alt }),
    };
  }
  if (item.kind === 'maxSpeed') {
    return {
      title: t('hlMaxSpeedTitle', { spd: item.speed.toFixed(1) }),
      detail: t('hlMaxSpeedDetail', { alt: item.alt }),
    };
  }
  if (item.kind === 'climb') {
    const m = Math.floor(item.duration / 60);
    const s = Math.round(item.duration % 60);
    const dur = m > 0 ? t('durMinSec', { m, s }) : t('durSecOnly', { s });
    return {
      title:
        item.segType === 'thermal'
          ? t('hlThermalTitle', { gain: item.gain })
          : t('hlRidgeTitle', { gain: item.gain }),
      detail: t('hlClimbDetail', { vario: item.avgVario.toFixed(2), dur }),
    };
  }
  if (item.kind === 'landing') {
    return { title: t('hlLandingTitle'), detail: t('hlLandingDetail', { alt: item.alt }) };
  }
  if (item.kind === 'highG') {
    return {
      title: t('hlHighGTitle', { g: item.g.toFixed(2) }),
      detail: t('hlHighGDetail'),
    };
  }
  return { title: item.title || '', detail: item.detail || '' };
}

function renderHighlightsList() {
  const container = $('highlights-list');
  if (!container || !state.flight) return;
  container.innerHTML = '';

  const combined = [...(state.flight.highlights || [])];
  for (const peak of state.imuHighGPeaks) {
    combined.push({
      kind: 'highG',
      icon: '⚡',
      g: peak.g,
      t: Math.max(0, peak.flightT - 2.5),
    });
  }
  combined.sort((a, b) => a.t - b.t);

  for (const item of combined) {
    const card = document.createElement('div');
    card.className = 'highlight-card';
    const pt = interpolatePoint(state.flight, item.t);
    const clock = formatLocalTime(pt.utcMs, state.flight.meta.tzOffsetMinutes);
    const { title, detail } = formatHighlightText(item);

    card.innerHTML = `
      <span class="hl-icon">${item.icon}</span>
      <div class="hl-body">
        <div class="hl-title"></div>
        <div class="hl-detail"></div>
      </div>
      <span class="hl-time">${clock}</span>
    `;
    card.querySelector('.hl-title').textContent = title;
    card.querySelector('.hl-detail').textContent = detail;
    card.addEventListener('click', () => {
      setFlightTime(item.t, { fromScrub: true, snapCamera: true });
    });
    container.appendChild(card);
  }
}

function renderFlightSummary(flight) {
  const s = flight.stats;
  const windStr = flight.wind
    ? `${flight.wind.compassDir} (${Math.round(flight.wind.fromDeg)}°) ${flight.wind.speedKmh.toFixed(0)} km/h`
    : t('windNa');

  const mins = Math.floor(flight.duration / 60);
  const secs = Math.round(flight.duration % 60);
  $('flight-meta').textContent = t('metaSummary', {
    glider: flight.meta.glider || 'Paraglider',
    date: flight.meta.dateStr || '',
    min: mins,
    sec: secs,
    maxAlt: s.maxAlt,
  });

  const liftSummary =
    s.thermalCount > 0 && s.ridgeCount > 0
      ? t('liftBoth', { th: s.thermalCount, ri: s.ridgeCount })
      : s.thermalCount > 0
      ? t('liftThermalOnly', { th: s.thermalCount })
      : t('liftRidgeOnly', { ri: s.ridgeCount });

  $('summary-grid').innerHTML = `
    <div><span>${t('sumTotalClimb')}</span><b>+${Math.round(s.totalClimb)} m</b></div>
    <div><span>${t('sumMaxMinAlt')}</span><b>${s.maxAlt} / ${s.minAlt} m</b></div>
    <div><span>${t('sumMaxMinVario')}</span><b>+${s.maxVario.toFixed(1)} / ${s.minVario.toFixed(1)} m/s</b></div>
    <div><span>${t('sumMaxSpeed')}</span><b>${s.maxSpeed.toFixed(1)} km/h</b></div>
    <div><span>${t('sumTotalDist')}</span><b>${s.totalDistKm.toFixed(1)} km</b></div>
    <div><span>${t('sumLiftCount')}</span><b>${liftSummary}</b></div>
    <div><span>${t('sumEstWind')}</span><b>${windStr}</b></div>
    <div><span>${t('sumEstTas')}</span><b>${flight.wind ? `~${flight.wind.estAirspeedKmh.toFixed(0)} km/h` : '--'}</b></div>
  `;

  // Wind summary header inside Wind & Polar tab
  const windBox = $('wind-summary-box');
  if (windBox) {
    if (flight.wind) {
      windBox.innerHTML = t('windBanner', {
        dir: flight.wind.compassDir,
        deg: Math.round(flight.wind.fromDeg),
        spd: flight.wind.speedKmh.toFixed(1),
        tas: flight.wind.estAirspeedKmh.toFixed(1),
      });
    } else {
      windBox.textContent = t('windBannerNa');
    }
  }
}

function renderPolarCanvas(currentPt = null) {
  const canvas = $('polar-canvas');
  if (!canvas || !state.flight) return;
  const cssW = canvas.clientWidth;
  const cssH = canvas.clientHeight;
  if (cssW <= 10 || cssH <= 10) return;

  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
  }

  const ctx = canvas.getContext('2d');
  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.fillStyle = '#0f172a';
  ctx.fillRect(0, 0, cssW, cssH);

  const pt = currentPt || interpolatePoint(state.flight, state.flightT);

  // Left region: Wind Rose & Current Heading / Drift Compass
  const compassW = Math.min(155, Math.floor(cssW * 0.36));
  const cx = Math.floor(compassW * 0.52);
  const cy = Math.floor(cssH * 0.52);
  const r = Math.max(28, Math.min(compassW * 0.38, cssH * 0.36));

  ctx.strokeStyle = '#334155';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.stroke();

  ctx.fillStyle = '#64748b';
  ctx.font = 'bold 10px system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('N', cx, cy - r - 5);
  ctx.fillText('S', cx, cy + r + 11);
  ctx.fillText('E', cx + r + 8, cy + 3);
  ctx.fillText('W', cx - r - 9, cy + 3);

  // Wind arrow blowing across compass center
  if (state.flight.wind) {
    const toRad = (state.flight.wind.toDeg * Math.PI) / 180;
    const wx = Math.sin(toRad);
    const wy = -Math.cos(toRad);
    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    ctx.moveTo(cx - wx * r * 0.65, cy - wy * r * 0.65);
    ctx.lineTo(cx + wx * r * 0.65, cy + wy * r * 0.65);
    ctx.stroke();

    // Arrowhead
    const ax = cx + wx * r * 0.65;
    const ay = cy + wy * r * 0.65;
    ctx.fillStyle = '#38bdf8';
    ctx.beginPath();
    ctx.arc(ax, ay, 3.5, 0, Math.PI * 2);
    ctx.fill();
  }

  // Current glider heading vector (orange)
  if (pt) {
    const hRad = (pt.heading * Math.PI) / 180;
    const hx = Math.sin(hRad);
    const hy = -Math.cos(hRad);
    ctx.strokeStyle = '#f97316';
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(cx + hx * r * 0.82, cy + hy * r * 0.82);
    ctx.stroke();
  }

  // Right region: Speed (16..54 km/h) vs Sink/Vario (-2.5..+1.0 m/s) Polar Chart
  const plotLeft = compassW + 26;
  const plotRight = cssW - 14;
  const plotTop = 16;
  const plotBottom = cssH - 22;
  const plotW = Math.max(40, plotRight - plotLeft);
  const plotH = Math.max(40, plotBottom - plotTop);

  const minSpd = 16;
  const maxSpd = 54;
  const minVar = -2.5;
  const maxVar = 1.0;

  const spdToX = (s) => plotLeft + ((s - minSpd) / (maxSpd - minSpd)) * plotW;
  const varToY = (v) => plotTop + (1 - (v - minVar) / (maxVar - minVar)) * plotH;

  // Grid lines
  ctx.strokeStyle = '#1e293b';
  ctx.lineWidth = 1;
  ctx.fillStyle = '#64748b';
  ctx.font = '9.5px system-ui, sans-serif';
  ctx.textAlign = 'right';

  for (const v of [-2, -1, 0, 1]) {
    const y = Math.round(varToY(v)) + 0.5;
    ctx.beginPath();
    ctx.moveTo(plotLeft, y);
    ctx.lineTo(plotRight, y);
    ctx.strokeStyle = v === 0 ? 'rgba(148, 163, 184, 0.4)' : '#1e293b';
    ctx.stroke();
    ctx.fillText(`${v >= 0 ? '+' : ''}${v}`, plotLeft - 4, y + 3);
  }

  ctx.textAlign = 'center';
  for (const s of [20, 30, 40, 50]) {
    const x = Math.round(spdToX(s)) + 0.5;
    ctx.beginPath();
    ctx.moveTo(x, plotTop);
    ctx.lineTo(x, plotBottom);
    ctx.strokeStyle = '#1e293b';
    ctx.stroke();
    ctx.fillText(`${s}`, x, plotBottom + 13);
  }
  ctx.fillText(t('polarChartTitle'), plotLeft + plotW / 2, 11);

  // Measured polar curve
  const bins = state.flight.polarBins || [];
  if (bins.length >= 2) {
    ctx.beginPath();
    for (let i = 0; i < bins.length; i++) {
      const x = spdToX(bins[i].speedKmh);
      const y = varToY(Math.max(minVar, Math.min(maxVar, bins[i].stillAirSink)));
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = '#34d399';
    ctx.lineWidth = 2.2;
    ctx.stroke();

    for (const b of bins) {
      const x = spdToX(b.speedKmh);
      const y = varToY(Math.max(minVar, Math.min(maxVar, b.stillAirSink)));
      ctx.fillStyle = '#34d399';
      ctx.beginPath();
      ctx.arc(x, y, 2.8, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // Current live operating point dot
  if (pt) {
    const curSpd = pt.tasKmh ?? pt.speedKmh;
    const x = spdToX(Math.max(minSpd, Math.min(maxSpd, curSpd)));
    const y = varToY(Math.max(minVar, Math.min(maxVar, pt.vario)));
    ctx.beginPath();
    ctx.arc(x, y, 5, 0, Math.PI * 2);
    ctx.fillStyle = '#f97316';
    ctx.fill();
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }

  ctx.restore();
}

async function loadImuForCurrentVideo(videoName, flight, imuUrl = null) {
  state.imu = null;
  state.imuHighGPeaks = [];
  state.scene3d.setImuData(null, state.videoOffsetSec);
  state.altBar.setImuData(null, state.videoOffsetSec);

  if (!imuUrl && (!videoName || videoName.startsWith('local:'))) {
    $('imu-status').textContent = t('imuNone');
    return;
  }

  $('imu-status').textContent = t('imuLoading');
  try {
    let resp = imuUrl
      ? await fetch(imuUrl)
      : await fetch(`/api/imu?video=${encodeURIComponent(videoName)}`);
    if (!resp.ok && videoName && !videoName.startsWith('local:')) {
      // Fallback to static /imu/ path so pre-restart server instances also serve IMU seamlessly
      const m = /(VID_\d{8}_\d{6})/i.exec(videoName);
      const stem = m ? m[1] : videoName.replace(/_light\.[^.]+$/i, '').replace(/\.[^.]+$/, '');
      resp = await fetch(`/imu/imu_${encodeURIComponent(stem)}_10hz.json`);
    }
    if (!resp.ok) {
      $('imu-status').textContent = t('imuMissing');
      return;
    }
    const rawImu = await resp.json();
    const imu = processImuData(rawImu);
    if (!imu) {
      $('imu-status').textContent = t('imuEmpty');
      return;
    }
    state.imu = imu;
    state.scene3d.setImuData(imu, state.imuOffsetSec);
    state.altBar.setImuData(imu, state.imuOffsetSec);
    state.imuHighGPeaks = findAirborneImuPeaks(flight, imu, state.imuOffsetSec, 4);
    renderHighlightsList();
    updateTelemetryAndHud(interpolatePoint(flight, state.flightT));
    $('imu-status').textContent = `IMU: ${imu.camera} (${imu.stats.minG}..${imu.stats.maxG}G)`;
  } catch (err) {
    console.warn('IMU load failed:', err);
    $('imu-status').textContent = t('imuOffline');
  }
}

async function loadFlightData({
  igcText,
  igcName,
  videoSrc,
  videoName,
  metadata,
  flightId = null,
  bundle = null,
  imuUrl = null,
  initialT = 0,
}) {
  stopPlayback(true);
  state.flightId = flightId;
  state.igcName = igcName;
  state.videoName = videoName;
  state.hasStartedOnce = false;
  state.pendingVideoSeek = null;
  state.groundOverlayImg = null;
  state.groundOverlayMeta = bundle?.groundOverlayMeta || null;
  if ($('overlay-status')) $('overlay-status').textContent = t('overlayNone');

  const flight = parseIgc(igcText, igcName);
  state.flight = flight;

  // Load saved annotations & sync offset (prefer bundle flight.json if present)
  let saved = { offsetSec: null, events: [] };
  if (bundle) {
    saved = { offsetSec: bundle.offsetSec ?? null, events: bundle.events || [] };
  } else if (!igcName.startsWith('local:')) {
    try {
      saved = await fetch(`/api/annotations?flight=${encodeURIComponent(igcName)}`).then((r) => r.json());
    } catch {}
  }
  state.events = Array.isArray(saved.events) ? saved.events : [];
  const useHarnessImu = Boolean(!bundle?.files?.imuCam && bundle?.files?.imuHarnessJson);
  state.imuIsHarness = useHarnessImu;
  state.videoOffsetSec =
    saved.offsetSec != null
      ? saved.offsetSec
      : estimateInitialVideoOffset(flight, videoName, metadata);
  state.imuOffsetSec =
    useHarnessImu && typeof bundle?.harnessOffsetSec === 'number'
      ? bundle.harnessOffsetSec
      : state.videoOffsetSec;
  $('offset-input').value = state.videoOffsetSec.toFixed(1);
  $('sync-confidence').textContent = saved.offsetSec != null ? t('syncSaved') : t('syncEstimated');

  // Configure video source cleanly
  const video = $('flight-video');
  if (videoSrc) {
    video.src = videoSrc;
    video.style.display = 'block';
    $('video-empty').hidden = true;
    video.load();
  } else {
    video.removeAttribute('src');
    video.load();
    video.style.display = 'none';
    $('video-empty').textContent = t('videoNoneSelected');
    $('video-empty').hidden = false;
  }

  // Initial render before DEM & IMU arrive
  state.altBar.setFlight(flight);
  state.altBar.setVideoOffset(state.imuOffsetSec);
  state.altBar.setEvents(state.events);
  state.scene3d.setVideoOffset(state.imuOffsetSec);
  state.scene3d.setFlight(flight, null);
  renderFlightSummary(flight);
  renderHighlightsList();
  renderEventsList();
  setFlightTime(initialT || 0, { fromScrub: true, snapCamera: true });
  renderPolarCanvas();

  // Load IMU, optional Colab Ground Overlay, & 3D Terrain concurrently
  loadImuForCurrentVideo(videoName, flight, imuUrl);
  if (flightId && bundle?.files?.groundOverlay && bundle?.groundOverlayMeta?.bounds) {
    loadOverlayImage(`/flights/${encodeURIComponent(flightId)}/${encodeURIComponent(bundle.files.groundOverlay)}`)
      .then((img) => {
        if (state.flight !== flight) return;
        state.groundOverlayImg = img;
        state.groundOverlayMeta = bundle.groundOverlayMeta;
        if ($('overlay-status')) {
          $('overlay-status').textContent = t('overlayLoaded', {
            cov: bundle.groundOverlayMeta.coveragePct ?? '?',
          });
        }
        if (state.terrain) {
          applyGroundOverlayToTerrain(
            state.terrain,
            state.groundOverlayImg,
            state.groundOverlayMeta.bounds,
            state.groundOverlayOpacity
          );
          state.scene3d.refreshTerrainTexture();
        }
      })
      .catch(() => {});
  }
  await reloadTerrainForCurrentFlight();
}

async function reloadTerrainForCurrentFlight() {
  const flight = state.flight;
  if (!flight) return;
  $('terrain-status').textContent = t('terrainLoading');
  try {
    const maxTex = Math.min(
      4096,
      state.scene3d?.renderer?.capabilities?.maxTextureSize || 4096
    );
    const terrain = await loadTerrainForFlight(flight, {
      targetSatZoom: state.terrainZoom,
      maxTexSize: maxTex,
      maxSatTiles: state.terrainZoom >= 17 ? 144 : 64,
      onProgress: (done, total, z) => {
        if (state.flight === flight) {
          $('terrain-status').textContent = `Terrain: Z${z} (${done}/${total})`;
        }
      },
    });
    if (state.flight !== flight) return; // Guard against rapid file switch
    state.terrain = terrain;
    if (state.groundOverlayImg && state.groundOverlayMeta?.bounds) {
      applyGroundOverlayToTerrain(
        terrain,
        state.groundOverlayImg,
        state.groundOverlayMeta.bounds,
        state.groundOverlayOpacity
      );
    }
    state.scene3d.setFlight(flight, terrain);
    state.altBar.render();
    setFlightTime(state.flightT, { syncVideo: false });
    $('terrain-status').textContent = `${t('terrainOk')} (Z${terrain.satZoom} ${terrain.satWidth}×${terrain.satHeight})`;
  } catch (err) {
    console.warn('Terrain load failed:', err);
    $('terrain-status').textContent = t('terrainFlat');
  }
}

async function loadFlightBundle(bundle, initialT = 0) {
  const base = `/flights/${encodeURIComponent(bundle.id)}`;
  const igcText = await fetch(`${base}/${encodeURIComponent(bundle.files.igc)}`).then((r) => {
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.text();
  });
  const videoSrc = bundle.files.video ? `${base}/${encodeURIComponent(bundle.files.video)}` : '';
  const imuFile = bundle.files.imuCam || bundle.files.imuHarnessJson || null;
  const imuUrl = imuFile ? `${base}/${encodeURIComponent(imuFile)}` : null;

  try {
    const url = new URL(window.location.href);
    url.searchParams.set('flight', bundle.id);
    if (initialT > 0) url.searchParams.set('t', String(Math.round(initialT)));
    else url.searchParams.delete('t');
    window.history?.replaceState?.(null, '', url.toString());
  } catch {}

  await loadFlightData({
    igcText,
    igcName: bundle.files.igc,
    videoSrc,
    videoName: bundle.files.video || '',
    metadata: bundle.videoMeta ? { videos: [bundle.videoMeta] } : null,
    flightId: bundle.id,
    bundle,
    imuUrl,
    initialT,
  });
}

async function loadServerFlight(igcName, videoName, metadata) {
  const igcText = await fetch(`/igc/${encodeURIComponent(igcName)}`).then((r) => {
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.text();
  });
  const videoSrc = videoName ? `/videos/${encodeURIComponent(videoName)}` : '';
  await loadFlightData({ igcText, igcName, videoSrc, videoName, metadata });
}

function showVideoFeedback(symbol) {
  const el = $('video-tap-feedback');
  if (!el) return;
  el.textContent = symbol;
  el.hidden = false;
  clearTimeout(showVideoFeedback._timer);
  showVideoFeedback._timer = setTimeout(() => {
    el.hidden = true;
  }, 520);
}

function updateMuteButton() {
  const video = $('flight-video');
  const btn = $('btn-mute');
  if (!btn || !video) return;
  btn.textContent = video.muted ? '🔇' : '🔊';
  btn.classList.toggle('active', !video.muted);
}

function setActiveViews({ mobileTab, desktopSubTab }) {
  if (mobileTab) {
    state.mobileTab = mobileTab;
    $('workspace').dataset.mobileTab = mobileTab;
    document.querySelectorAll('[data-main-tab]').forEach((b) => {
      b.classList.toggle('active', b.dataset.mainTab === mobileTab);
    });
    if (mobileTab !== 'scene') {
      desktopSubTab = mobileTab;
    }
  }

  if (desktopSubTab) {
    state.desktopSubTab = desktopSubTab;
    document.querySelectorAll('[data-sub-tab]').forEach((b) => {
      b.classList.toggle('active', b.dataset.subTab === desktopSubTab);
    });
    document.querySelectorAll('[data-panel-view]').forEach((v) => {
      v.classList.toggle('active', v.dataset.panelView === desktopSubTab);
    });
  }

  // Ensure canvases redraw at their newly revealed dimensions
  requestAnimationFrame(() => {
    state.scene3d?.resize();
    state.altBar?.render();
    if (state.desktopSubTab === 'polar' || state.mobileTab === 'polar') {
      renderPolarCanvas();
    }
  });
}

function bindVideoEvents() {
  const video = $('flight-video');

  const applyPendingSeekIfReady = () => {
    if (state.pendingVideoSeek != null && video.readyState >= 1) {
      const target = state.pendingVideoSeek;
      state.pendingVideoSeek = null;
      const dur = getKnownVideoDuration(video);
      if (target >= 0 && (dur == null || target <= dur)) {
        markProgrammaticSeek(target);
        try {
          video.currentTime = target;
        } catch {}
      }
    } else if (state.flight && !state.hasStartedOnce) {
      syncVideoToFlight(state.flightT, { force: true });
    }
  };

  video.addEventListener('loadedmetadata', applyPendingSeekIfReady);
  video.addEventListener('canplay', () => {
    $('video-loading').hidden = true;
    if (state.pendingVideoSeek != null) applyPendingSeekIfReady();
  });

  video.addEventListener('waiting', () => {
    if (state.isPlaying) $('video-loading').hidden = false;
  });

  video.addEventListener('playing', () => {
    $('video-loading').hidden = true;
  });

  // Bidirectional sync when user uses native <video> controls, OS media keys, or AirPods
  video.addEventListener('play', () => {
    if (!state.flight) return;
    if (!state.isPlaying) {
      // If user hit native Play right at 0.0s before first play, jump to aligned flight start
      if (!state.hasStartedOnce && state.flightT === 0 && video.currentTime < 0.4 && state.videoOffsetSec > 0.5) {
        syncVideoToFlight(0, { force: true });
      }
      startPlayback(false);
    }
  });

  video.addEventListener('pause', () => {
    // Ignore automatic pause at video EOF or programmatic out-of-range pause
    if (!state.isPlaying || !state.flight) return;
    const dur = getKnownVideoDuration(video);
    if (dur != null && video.currentTime >= dur - 0.3) return;
    const expectedVt = state.flightT + state.videoOffsetSec;
    if (expectedVt < 0 || (dur != null && expectedVt > dur)) return;
    stopPlayback(false);
  });

  const onNativeVideoScrub = () => {
    if (!state.flight || isProgrammaticVideoEvent(video)) return;
    const nextFlightT = video.currentTime - state.videoOffsetSec;
    setFlightTime(nextFlightT, { fromScrub: false, syncVideo: false });
  };

  video.addEventListener('seeking', onNativeVideoScrub);
  video.addEventListener('seeked', () => {
    $('video-loading').hidden = true;
    // Flush any queued scrub position from fast touch dragging
    if (state.queuedScrubVideoT != null) {
      const target = state.queuedScrubVideoT;
      state.queuedScrubVideoT = null;
      markProgrammaticSeek(target);
      try {
        video.currentTime = target;
      } catch {}
      return;
    }
    onNativeVideoScrub();
  });

  // Fallback sync heartbeat (crucial when iOS throttles rAF in native fullscreen / PiP!)
  video.addEventListener('timeupdate', () => {
    if (!state.flight || video.paused || video.seeking) return;
    if (isProgrammaticVideoEvent(video)) return;
    const nextFlightT = video.currentTime - state.videoOffsetSec;
    if (nextFlightT >= 0 && nextFlightT <= state.flight.duration) {
      state.flightT = nextFlightT;
      const pt = interpolatePoint(state.flight, state.flightT);
      state.scene3d.updateGlider(pt);
      state.altBar.setCurrentTime(state.flightT);
      updateTelemetryAndHud(pt);
    }
  });

  video.addEventListener('volumechange', updateMuteButton);

  // Touch / Click Tap-to-Play & Double-Tap Left/Right +-5s Skip on Video Surface
  const tapZone = $('video-tap-zone');
  tapZone.addEventListener('click', (e) => {
    if (!state.flight) return;
    const rect = tapZone.getBoundingClientRect();
    const relX = (e.clientX - rect.left) / Math.max(1, rect.width);
    const side = relX < 0.34 ? 'left' : relX > 0.66 ? 'right' : 'center';
    const now = performance.now();

    if (side !== 'center' && now - state.lastTapMs < 310 && state.lastTapSide === side) {
      clearTimeout(state.tapTimer);
      state.lastTapMs = 0;
      const delta = side === 'left' ? -5 : 5;
      setFlightTime(state.flightT + delta, { fromScrub: true });
      showVideoFeedback(delta < 0 ? '⏪ -5s' : '⏩ +5s');
      return;
    }

    state.lastTapMs = now;
    state.lastTapSide = side;
    clearTimeout(state.tapTimer);
    state.tapTimer = setTimeout(() => {
      togglePlay();
      showVideoFeedback(state.isPlaying ? t('playBtn') : t('pauseBtn'));
    }, 210);
  });
}

function updateLegendText() {
  const mode = $('track-color-select')?.value || 'vario';
  const keyMap = {
    vario: 'legendVario',
    speed: 'legendSpeed',
    agl: 'legendAgl',
    gforce: 'legendGforce',
  };
  const el = $('scene-legend');
  if (el) el.textContent = t(keyMap[mode] || 'legendVario');
}

function updateLayoutButtonLabel() {
  const keyMap = {
    split: 'layoutSplit',
    'panel-max': 'layoutPanelMax',
    'video-max': 'layoutVideoMax',
  };
  const btn = $('btn-layout-mode');
  if (btn) btn.textContent = t(keyMap[state.mobileSizeMode] || 'layoutSplit');
}

function refreshLanguageUi() {
  applyStaticTranslations(document);
  const langSel = $('lang-select');
  if (langSel) langSel.value = getLang();

  $('btn-play').textContent = state.isPlaying ? t('pauseBtn') : t('playBtn');
  updateLayoutButtonLabel();
  updateLegendText();
  updateSyncBadges();

  const vidSel = $('video-select');
  if (vidSel && vidSel.options && vidSel.options[0] && vidSel.options[0].value === '') {
    vidSel.options[0].textContent = t('optNoVideo');
  }

  if (state.flight) {
    renderFlightSummary(state.flight);
    renderHighlightsList();
    renderEventsList();
    updateTelemetryAndHud(interpolatePoint(state.flight, state.flightT));
    state.altBar?.render();
    if (state.desktopSubTab === 'polar' || state.mobileTab === 'polar') {
      renderPolarCanvas();
    }
  }
  if (!$('flights-modal').hidden) {
    renderFlightsLibrary();
  }
}

function showFlightsModalSubView(viewName) {
  $('flights-list-view').hidden = viewName !== 'list';
  $('flight-edit-view').hidden = viewName !== 'edit';
  $('flight-import-view').hidden = viewName !== 'import';
  $('btn-toggle-import').textContent = viewName === 'list' ? t('btnToggleImport') : t('btnCancelImport');
}

async function fetchFlightBundles() {
  try {
    const resp = await fetch('/api/flights');
    if (resp.ok) {
      const data = await resp.json();
      state.flightBundles = Array.isArray(data.flights) ? data.flights : [];
      return state.flightBundles;
    }
  } catch {}
  return [];
}

function renderFlightsLibrary() {
  const grid = $('flights-grid');
  if (!grid) return;
  grid.innerHTML = '';

  const q = state.librarySearch.trim().toLowerCase();
  const filtered = state.flightBundles.filter((b) => {
    if (state.libraryFavOnly && !b.favorite) return false;
    if (!q) return true;
    const hay = `${b.title || ''} ${b.site || ''} ${b.glider || ''} ${b.dateStr || ''} ${b.notes || ''}`.toLowerCase();
    return hay.includes(q);
  });

  $('flights-count').textContent = t('flightsCount', { n: filtered.length });
  if (filtered.length === 0) {
    grid.innerHTML = `<div class="muted">${t('flightsEmpty')}</div>`;
    return;
  }

  for (const b of filtered) {
    const card = document.createElement('div');
    card.className = `flight-card${b.id === state.flightId ? ' active' : ''}`;
    const thumbHtml = b.files?.thumb
      ? `<img class="fc-thumb" src="/flights/${encodeURIComponent(b.id)}/${encodeURIComponent(b.files.thumb)}" alt="" loading="lazy" />`
      : `<div class="fc-thumb-empty">🪂</div>`;

    const durMin = Math.floor((b.durationSec || 0) / 60);
    const durSec = Math.round((b.durationSec || 0) % 60);
    const badges = [];
    if (b.files?.video) badges.push(t('badgeVideo'));
    if (b.files?.imuCam) badges.push(t('badgeCamImu'));
    if (b.files?.imuHarness) badges.push(t('badgeHarness'));
    if (b.files?.groundOverlay) badges.push(t('badgeOverlay'));
    if (b.events?.length) badges.push(t('badgeLogs', { n: b.events.length }));

    card.innerHTML = `
      <div class="fc-thumb-wrap">
        ${thumbHtml}
        <button class="fc-fav-btn${b.favorite ? ' fav' : ''}" title="Favorite">${b.favorite ? '★' : '☆'}</button>
      </div>
      <div class="fc-body">
        <div class="fc-title-row">
          <div class="fc-title"></div>
        </div>
        <div class="fc-sub"></div>
        <div class="fc-stats">
          <span>⏱ ${durMin}m${durSec}s</span>
          <span>🏔 ${b.stats?.maxAlt ?? '--'}m</span>
          <span>⬆ +${b.stats?.totalClimb ?? 0}m</span>
          <span>📏 ${b.stats?.totalDistKm ?? 0}km</span>
        </div>
        <div class="fc-badges">${badges.map((x) => `<span class="fc-badge">${x}</span>`).join('')}</div>
        <div class="fc-footer">
          <button class="mini-btn fc-attach-btn">${t('btnAttachMedia')}</button>
          <button class="mini-btn fc-edit-btn">${t('btnEditFlight')}</button>
          <button class="mini-btn fc-del-btn">${t('btnDeleteFlight')}</button>
        </div>
      </div>
    `;
    card.querySelector('.fc-title').textContent = b.title || b.id;
    card.querySelector('.fc-sub').textContent = [b.dateStr, b.site, b.glider].filter(Boolean).join(' • ');

    const favBtn = card.querySelector('.fc-fav-btn');
    favBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const nextFav = !b.favorite;
      b.favorite = nextFav;
      renderFlightsLibrary();
      await fetch(`/api/flights/${encodeURIComponent(b.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ favorite: nextFav }),
      }).catch(() => {});
    });

    const openEditForBundle = (e) => {
      e.stopPropagation();
      openFlightEditView(b);
    };
    card.querySelector('.fc-attach-btn').addEventListener('click', openEditForBundle);
    card.querySelector('.fc-edit-btn').addEventListener('click', openEditForBundle);

    card.querySelector('.fc-del-btn').addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!window.confirm(t('confirmDeleteFlight', { title: b.title || b.id }))) return;
      const resp = await fetch(`/api/flights/${encodeURIComponent(b.id)}`, { method: 'DELETE' });
      if (resp.ok) {
        await fetchFlightBundles();
        renderFlightsLibrary();
      }
    });

    card.addEventListener('click', async () => {
      $('flights-modal').hidden = true;
      await loadFlightBundle(b, 0);
    });

    grid.appendChild(card);
  }
}

function uploadFileStreaming(url, file, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url, true);
    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable && onProgress) {
        onProgress(ev.loaded, ev.total);
      }
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) resolve();
      else reject(new Error(`Upload HTTP ${xhr.status}`));
    };
    xhr.onerror = () => reject(new Error('Network upload error'));
    xhr.send(file);
  });
}

async function runBrowserFlightImport() {
  const igcInput = $('import-igc-file');
  const videoInput = $('import-video-files');
  const harnessInput = $('import-harness-file');
  const igcFile = igcInput.files?.[0];
  const progressWrap = $('import-progress-wrap');
  const progressText = $('import-progress-text');
  const progressBar = $('import-progress-bar');

  if (!igcFile) {
    progressWrap.hidden = false;
    progressText.textContent = t('importNeedIgc');
    progressBar.style.width = '0%';
    return;
  }

  const videoFiles = [...(videoInput.files || [])];
  const harnessFiles = [...(harnessInput.files || [])];
  const startBtn = $('btn-start-import');
  startBtn.disabled = true;
  progressWrap.hidden = false;

  try {
    // 1. Init staging job
    const { jobId } = await fetch('/api/flights/import/init', { method: 'POST' }).then((r) => r.json());

    // 2. Stream files to disk with combined byte progress
    const queue = [
      { kind: 'igc', file: igcFile },
      ...videoFiles.map((f) => ({ kind: 'video', file: f })),
      ...harnessFiles.map((f) => ({ kind: 'harness', file: f })),
    ];
    const totalBytes = queue.reduce((s, item) => s + (item.file.size || 1), 0);
    let uploadedBytes = 0;

    for (const item of queue) {
      const url = `/api/flights/import/upload?job=${encodeURIComponent(jobId)}&kind=${item.kind}&name=${encodeURIComponent(item.file.name)}`;
      await uploadFileStreaming(url, item.file, (loaded) => {
        const pct = Math.min(99, Math.round(((uploadedBytes + loaded) / totalBytes) * 100));
        progressText.textContent = t('stageUploading', { pct });
        progressBar.style.width = `${Math.round(pct * 0.45)}%`;
      });
      uploadedBytes += item.file.size || 0;
    }

    // 3. Kick off background IMU extract + GPU downscale + thumbnail
    await fetch(`/api/flights/import/start?job=${encodeURIComponent(jobId)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: $('import-title').value.trim(),
        site: $('import-site').value.trim(),
      }),
    });

    // 4. Poll job status until done
    const stageLabels = {
      parsing_igc: () => t('stageParsingIgc'),
      extracting_imu: () => t('stageExtractingImu'),
      downscaling_video: (p) => t('stageDownscaling', { pct: p }),
      generating_thumb: () => t('stageThumb'),
      syncing_offset: () => t('stageSyncing'),
      done: () => t('stageDone'),
    };

    while (true) {
      await new Promise((r) => setTimeout(r, 900));
      const job = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`).then((r) => r.json());
      if (job.status === 'error') throw new Error(job.error || 'Import failed');
      const labelFn = stageLabels[job.stage] || (() => `${job.stage} (${job.percent}%)`);
      progressText.textContent = labelFn(job.percent || 0);
      progressBar.style.width = `${45 + Math.round((job.percent || 0) * 0.55)}%`;

      if (job.status === 'done') {
        await fetchFlightBundles();
        renderFlightsLibrary();
        const created = state.flightBundles.find((b) => b.id === job.flightId);
        igcInput.value = '';
        videoInput.value = '';
        harnessInput.value = '';
        $('import-title').value = '';
        $('import-site').value = '';
        showFlightsModalSubView('list');
        if (created) {
          $('flights-modal').hidden = true;
          await loadFlightBundle(created, 0);
        }
        break;
      }
    }
  } catch (err) {
    progressText.textContent = t('importError', { msg: err.message });
  } finally {
    startBtn.disabled = false;
  }
}

function openFlightEditView(b) {
  if (!b) return;
  $('edit-flight-id').value = b.id;
  $('edit-flight-title').value = b.title || '';
  $('edit-flight-site').value = b.site || '';
  $('edit-flight-notes').value = b.notes || '';
  const curVid = $('attach-current-video');
  const curHar = $('attach-current-harness');
  if (curVid) {
    curVid.textContent = t('attachCurrent', {
      val: b.files?.video ? `${b.files.video}${b.videoMeta?.outputSizeMB ? ` (${b.videoMeta.outputSizeMB} MB)` : ''}` : t('attachNone'),
    });
  }
  if (curHar) {
    curHar.textContent = t('attachCurrent', {
      val: b.files?.imuHarness || t('attachNone'),
    });
  }
  if ($('attach-video-files')) $('attach-video-files').value = '';
  if ($('attach-harness-file')) $('attach-harness-file').value = '';
  if ($('attach-progress-wrap')) $('attach-progress-wrap').hidden = true;
  showFlightsModalSubView('edit');
}

async function runSyncGdrive() {
  const btn = $('btn-sync-gdrive');
  if (!btn) return;
  btn.disabled = true;
  const orig = btn.textContent;
  btn.textContent = t('syncGdriveRunning');
  try {
    const resp = await fetch('/api/flights/sync-gdrive', { method: 'POST' });
    const data = await resp.json();
    if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
    if (Array.isArray(data.flights)) state.flightBundles = data.flights;
    else await fetchFlightBundles();
    renderFlightsLibrary();
    $('flights-count').textContent = t('syncGdriveDone', {
      added: data.added?.length ?? 0,
      total: data.total ?? state.flightBundles.length,
    });
  } catch (err) {
    $('flights-count').textContent = t('syncGdriveError', { msg: err.message });
  } finally {
    btn.disabled = false;
    btn.textContent = t('btnSyncGdrive') || orig;
  }
}

async function runAttachMediaToFlight() {
  const flightId = $('edit-flight-id')?.value;
  const videoInput = $('attach-video-files');
  const harnessInput = $('attach-harness-file');
  const progressWrap = $('attach-progress-wrap');
  const progressText = $('attach-progress-text');
  const progressBar = $('attach-progress-bar');
  const btn = $('btn-start-attach');
  if (!flightId) return;

  const videoFiles = [...(videoInput?.files || [])];
  const harnessFiles = [...(harnessInput?.files || [])];
  if (videoFiles.length === 0 && harnessFiles.length === 0) {
    progressWrap.hidden = false;
    progressText.textContent = t('attachNeedFile');
    progressBar.style.width = '0%';
    return;
  }

  btn.disabled = true;
  progressWrap.hidden = false;
  progressBar.style.width = '0%';

  try {
    const initResp = await fetch(`/api/flights/${encodeURIComponent(flightId)}/attach/init`, {
      method: 'POST',
    });
    const initData = await initResp.json();
    if (!initResp.ok) throw new Error(initData.error || `HTTP ${initResp.status}`);
    const { jobId } = initData;

    const queue = [
      ...videoFiles.map((f) => ({ kind: 'video', file: f })),
      ...harnessFiles.map((f) => ({ kind: 'harness', file: f })),
    ];
    const totalBytes = queue.reduce((s, item) => s + (item.file.size || 1), 0);
    let uploadedBytes = 0;

    for (const item of queue) {
      const url = `/api/flights/import/upload?job=${encodeURIComponent(jobId)}&kind=${item.kind}&name=${encodeURIComponent(item.file.name)}`;
      await uploadFileStreaming(url, item.file, (loaded) => {
        const pct = Math.min(99, Math.round(((uploadedBytes + loaded) / totalBytes) * 100));
        progressText.textContent = t('stageUploading', { pct });
        progressBar.style.width = `${Math.round(pct * 0.45)}%`;
      });
      uploadedBytes += item.file.size || 0;
    }

    const startResp = await fetch(
      `/api/flights/${encodeURIComponent(flightId)}/attach/start?job=${encodeURIComponent(jobId)}`,
      { method: 'POST' }
    );
    if (!startResp.ok) {
      const errData = await startResp.json().catch(() => ({}));
      throw new Error(errData.error || `HTTP ${startResp.status}`);
    }

    const stageLabels = {
      parsing_igc: () => t('stageParsingIgc'),
      extracting_imu: () => t('stageExtractingImu'),
      downscaling_video: (p) => t('stageDownscaling', { pct: p }),
      generating_thumb: () => t('stageThumb'),
      syncing_offset: () => t('stageSyncing'),
      done: () => t('attachDone'),
    };

    while (true) {
      await new Promise((r) => setTimeout(r, 900));
      const job = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`).then((r) => r.json());
      if (job.status === 'error') throw new Error(job.error || 'Attach failed');
      const labelFn = stageLabels[job.stage] || (() => `${job.stage} (${job.percent}%)`);
      progressText.textContent = labelFn(job.percent || 0);
      progressBar.style.width = `${45 + Math.round((job.percent || 0) * 0.55)}%`;

      if (job.status === 'done') {
        await fetchFlightBundles();
        renderFlightsLibrary();
        const updated = state.flightBundles.find((b) => b.id === flightId);
        videoInput.value = '';
        harnessInput.value = '';
        if (updated) {
          openFlightEditView(updated);
          if (state.flightId === flightId) {
            $('flights-modal').hidden = true;
            await loadFlightBundle(updated, state.flightT || 0);
          }
        }
        break;
      }
    }
  } catch (err) {
    progressText.textContent = t('importError', { msg: err.message });
  } finally {
    btn.disabled = false;
  }
}

async function init() {
  applyStaticTranslations(document);
  const langSel = $('lang-select');
  if (langSel) {
    langSel.value = getLang();
    langSel.addEventListener('change', (e) => {
      setLang(e.target.value);
      refreshLanguageUi();
    });
  }

  const tqSel = $('terrain-quality-select');
  if (tqSel) {
    tqSel.value = String(state.terrainZoom);
    tqSel.addEventListener('change', (e) => {
      const z = parseInt(e.target.value, 10);
      if (z >= 14 && z <= 17) {
        state.terrainZoom = z;
        try { localStorage.setItem('paratrace_terrain_zoom', String(z)); } catch {}
        reloadTerrainForCurrentFlight();
      }
    });
  }

  // One-click local Apple Silicon GPU Real-Video Ground Overlay Generator
  $('btn-generate-overlay')?.addEventListener('click', async () => {
    const progressWrap = $('overlay-gen-progress');
    const progressText = $('overlay-gen-text');
    const progressBar = $('overlay-gen-bar');
    const btn = $('btn-generate-overlay');

    if (!state.flightId) {
      $('overlay-status').textContent = t('ovNeedBundle');
      return;
    }
    btn.disabled = true;
    progressWrap.hidden = false;
    progressBar.style.width = '4%';
    progressText.textContent = t('ovStageDem');

    try {
      const initRes = await fetch(`/api/flights/${encodeURIComponent(state.flightId)}/overlay/generate`, {
        method: 'POST',
      });
      if (!initRes.ok) throw new Error(`HTTP ${initRes.status}`);
      const { jobId } = await initRes.json();

      const stageText = {
        parsing_dem: () => t('ovStageDem'),
        loading_model: () => t('ovStageModel'),
        projecting: (p) => t('ovStageProject', { pct: p }),
        blending: () => t('ovStageBlend'),
        done: () => t('ovStageDone'),
      };

      while (true) {
        await new Promise((r) => setTimeout(r, 850));
        const job = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`).then((r) => r.json());
        if (job.status === 'error') throw new Error(job.error || 'Generation failed');
        const fn = stageText[job.stage] || (() => `${job.stage} (${job.percent}%)`);
        progressText.textContent = fn(job.percent || 0);
        progressBar.style.width = `${Math.max(4, job.percent || 0)}%`;

        if (job.status === 'done') {
          const updated = await fetch(`/api/flights/${encodeURIComponent(state.flightId)}`).then((r) => r.json());
          const idx = state.flightBundles.findIndex((b) => b.id === state.flightId);
          if (idx >= 0) state.flightBundles[idx] = updated;

          if (updated.files?.groundOverlay && updated.groundOverlayMeta?.bounds) {
            const img = await loadOverlayImage(
              `/flights/${encodeURIComponent(state.flightId)}/${encodeURIComponent(updated.files.groundOverlay)}?t=${Date.now()}`
            );
            state.groundOverlayImg = img;
            state.groundOverlayMeta = updated.groundOverlayMeta;
            $('overlay-status').textContent = t('overlayLoaded', {
              cov: updated.groundOverlayMeta.coveragePct ?? '?',
            });
            if (state.terrain) {
              applyGroundOverlayToTerrain(
                state.terrain,
                img,
                updated.groundOverlayMeta.bounds,
                state.groundOverlayOpacity
              );
              state.scene3d.refreshTerrainTexture();
            }
          }
          setTimeout(() => {
            progressWrap.hidden = true;
          }, 1800);
          break;
        }
      }
    } catch (err) {
      progressText.textContent = t('importError', { msg: err.message });
    } finally {
      btn.disabled = false;
    }
  });

  // Real-Video Ground Overlay (Colab PNG + JSON) loader & live opacity slider
  $('overlay-opacity-slider')?.addEventListener('input', (e) => {
    const pct = parseInt(e.target.value, 10);
    state.groundOverlayOpacity = Math.max(0, Math.min(1, pct / 100));
    $('overlay-opacity-val').textContent = `${pct}%`;
    if (state.terrain && state.groundOverlayImg && state.groundOverlayMeta?.bounds) {
      applyGroundOverlayToTerrain(
        state.terrain,
        state.groundOverlayImg,
        state.groundOverlayMeta.bounds,
        state.groundOverlayOpacity
      );
      state.scene3d.refreshTerrainTexture();
    }
  });

  $('overlay-files-input')?.addEventListener('change', async (e) => {
    const files = [...(e.target.files || [])];
    const pngFile = files.find((f) => f.name.toLowerCase().endsWith('.png'));
    const jsonFile = files.find((f) => f.name.toLowerCase().endsWith('.json'));
    if (!pngFile || !jsonFile) {
      $('overlay-status').textContent = t('overlayNeedPair');
      e.target.value = '';
      return;
    }
    try {
      const meta = JSON.parse(await jsonFile.text());
      if (!meta?.bounds) throw new Error('Invalid overlay JSON');

      // Persist to current flight bundle on server if active
      if (state.flightId) {
        await uploadFileStreaming(
          `/api/flights/${encodeURIComponent(state.flightId)}/overlay?file=ground_overlay.png`,
          pngFile
        );
        await uploadFileStreaming(
          `/api/flights/${encodeURIComponent(state.flightId)}/overlay?file=ground_overlay.json`,
          jsonFile
        );
      }

      const objUrl = URL.createObjectURL(pngFile);
      const img = await loadOverlayImage(objUrl);
      URL.revokeObjectURL(objUrl);

      state.groundOverlayImg = img;
      state.groundOverlayMeta = meta;
      $('overlay-status').textContent = t('overlayLoaded', { cov: meta.coveragePct ?? '?' });
      if (state.terrain) {
        applyGroundOverlayToTerrain(
          state.terrain,
          img,
          meta.bounds,
          state.groundOverlayOpacity
        );
        state.scene3d.refreshTerrainTexture();
      }
    } catch (err) {
      console.warn('Overlay load failed:', err);
      $('overlay-status').textContent = err.message;
    }
    e.target.value = '';
  });

  state.scene3d = new FlightScene3D($('scene3d-container'));
  state.altBar = new AltitudeSeekBar(
    $('altitude-canvas'),
    {
      alt: $('sb-alt'),
      agl: $('sb-agl'),
      gnd: $('sb-gnd'),
      vario: $('sb-vario'),
      speed: $('sb-speed'),
      gforce: $('sb-gforce'),
      time: $('sb-time'),
    },
    {
      onSeek: (t, dragging) => {
        setFlightTime(t, { fromScrub: true, dragging });
      },
    }
  );

  bindVideoEvents();

  // Transport controls
  $('btn-play').addEventListener('click', togglePlay);
  $('btn-back-10').addEventListener('click', () => setFlightTime(state.flightT - 10, { fromScrub: true }));
  $('btn-back-1').addEventListener('click', () => setFlightTime(state.flightT - 1, { fromScrub: true }));
  $('btn-fwd-1').addEventListener('click', () => setFlightTime(state.flightT + 1, { fromScrub: true }));
  $('btn-fwd-10').addEventListener('click', () => setFlightTime(state.flightT + 10, { fromScrub: true }));

  $('speed-select').addEventListener('change', (e) => {
    state.playbackRate = parseFloat(e.target.value) || 1;
    const video = $('flight-video');
    if (video) video.playbackRate = Math.min(4, state.playbackRate);
  });

  $('btn-mute').addEventListener('click', () => {
    const video = $('flight-video');
    video.muted = !video.muted;
    updateMuteButton();
  });

  $('btn-vario-audio').addEventListener('click', () => {
    const on = state.varioSynth.toggle();
    $('btn-vario-audio').classList.toggle('active', on);
  });

  $('btn-hud-toggle').addEventListener('click', () => {
    state.hudVisible = !state.hudVisible;
    $('video-hud').hidden = !state.hudVisible;
    $('btn-hud-toggle').classList.toggle('active', state.hudVisible);
    if (state.hudVisible && state.flight) {
      updateTelemetryAndHud(interpolatePoint(state.flight, state.flightT));
    }
  });

  // Mobile layout size cycler (Split -> 3D/Panel Max -> Video Max)
  const sizeKeys = ['split', 'panel-max', 'video-max'];
  $('btn-layout-mode').addEventListener('click', () => {
    const curIdx = sizeKeys.indexOf(state.mobileSizeMode);
    state.mobileSizeMode = sizeKeys[(curIdx + 1) % sizeKeys.length];
    $('workspace').dataset.mobileSize = state.mobileSizeMode;
    updateLayoutButtonLabel();
    requestAnimationFrame(() => {
      state.scene3d.resize();
      state.altBar.render();
    });
  });

  // Mobile main view tabs & Desktop analysis sub-tabs
  document.querySelectorAll('[data-main-tab]').forEach((btn) => {
    btn.addEventListener('click', () => setActiveViews({ mobileTab: btn.dataset.mainTab }));
  });
  document.querySelectorAll('[data-sub-tab]').forEach((btn) => {
    btn.addEventListener('click', () => setActiveViews({ desktopSubTab: btn.dataset.subTab }));
  });

  // 3D Scene controls
  document.querySelectorAll('[data-cam]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('[data-cam]').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.scene3d.setCameraMode(btn.dataset.cam);
    });
  });

  $('track-color-select').addEventListener('change', (e) => {
    state.scene3d.setColorMode(e.target.value);
    updateLegendText();
  });

  $('btn-trail-focus').addEventListener('click', () => {
    const next = !state.scene3d.trailFocus;
    state.scene3d.setTrailFocus(next);
    $('btn-trail-focus').classList.toggle('active', next);
  });

  $('btn-focus-glider').addEventListener('click', () => {
    state.scene3d.focusOnGlider();
  });

  // Altitude Graph overlay & zoom buttons
  $('graph-overlay-select').addEventListener('change', (e) => {
    state.altBar.setOverlayMetric(e.target.value);
  });
  $('btn-zoom-in').addEventListener('click', () => state.altBar.zoomByFactor(0.65));
  $('btn-zoom-out').addEventListener('click', () => state.altBar.zoomByFactor(1.5));
  $('btn-reset-zoom').addEventListener('click', () => state.altBar.resetZoom());

  // Settings & Sync Modal
  const openModal = () => {
    $('settings-modal').hidden = false;
  };
  const closeModal = () => {
    $('settings-modal').hidden = true;
  };
  $('btn-open-settings').addEventListener('click', openModal);
  $('sync-status-pill').addEventListener('click', openModal);
  $('btn-close-settings').addEventListener('click', closeModal);
  $('settings-modal').addEventListener('click', (e) => {
    if (e.target === $('settings-modal')) closeModal();
  });

  // Offset fine tuning + IMU Auto-Sync + Align-to-Launch
  const adjustOffset = (delta) => applyNewVideoOffset(state.videoOffsetSec + delta, t('syncManual'));
  $('offset-minus-5').addEventListener('click', () => adjustOffset(-5));
  $('offset-minus-1').addEventListener('click', () => adjustOffset(-1));
  $('offset-minus-02').addEventListener('click', () => adjustOffset(-0.2));
  $('offset-plus-02').addEventListener('click', () => adjustOffset(0.2));
  $('offset-plus-1').addEventListener('click', () => adjustOffset(1));
  $('offset-plus-5').addEventListener('click', () => adjustOffset(5));
  $('offset-input').addEventListener('change', (e) => {
    const val = parseFloat(e.target.value);
    if (!Number.isNaN(val)) applyNewVideoOffset(val, t('syncNumeric'));
  });

  $('btn-auto-sync').addEventListener('click', () => {
    if (!state.flight || !state.imu) {
      $('sync-confidence').textContent = t('syncNoImu');
      return;
    }
    const guess = estimateInitialVideoOffset(
      state.flight,
      state.videoName,
      state.filesManifest?.metadata
    );
    const res = estimateImuSyncOffset(state.flight, state.imu, guess, 90);
    if (!res || res.correlation < 0.15) {
      $('sync-confidence').textContent = t('syncLowCorr');
      return;
    }
    applyNewVideoOffset(res.offsetSec, t('syncAutoDone', { r: res.correlation.toFixed(2) }));
  });

  $('btn-sync-launch').addEventListener('click', () => {
    const video = $('flight-video');
    if (!state.flight || !hasActiveVideo(video)) return;
    const launchT = state.flight.launchT || 0;
    const newOff = video.currentTime - launchT;
    state.flightT = launchT;
    applyNewVideoOffset(newOff, t('syncLaunchDone', { t: launchT.toFixed(0) }));
    setFlightTime(launchT, { syncVideo: false, snapCamera: true });
  });

  $('toggle-native-controls').addEventListener('change', (e) => {
    const showNative = e.target.checked;
    const video = $('flight-video');
    video.controls = showNative;
    $('video-tap-zone').hidden = showNative;
  });

  // Command tag buttons & JSON export/import
  document.querySelectorAll('[data-tag]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const note = $('custom-note').value.trim();
      addEventTag(btn.dataset.tag, note);
      $('custom-note').value = '';
    });
  });

  $('btn-export-log').addEventListener('click', () => {
    if (!state.flight) return;
    const blob = new Blob(
      [
        JSON.stringify(
          {
            flight: state.igcName,
            offsetSec: state.videoOffsetSec,
            exportedAt: new Date().toISOString(),
            events: state.events,
          },
          null,
          2
        ),
      ],
      { type: 'application/json' }
    );
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `paratrace_log_${(state.igcName || 'flight').replace(/[^a-z0-9_-]/gi, '_')}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });

  $('btn-import-log').addEventListener('click', () => $('import-log-input').click());
  $('import-log-input').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      if (Array.isArray(parsed.events)) {
        state.events = parsed.events;
        state.altBar.setEvents(state.events);
        renderEventsList();
      }
      if (typeof parsed.offsetSec === 'number') {
        applyNewVideoOffset(parsed.offsetSec, t('syncLogLoaded'));
      } else {
        saveAnnotations();
      }
    } catch (err) {
      console.warn('Invalid JSON log:', err);
    }
    e.target.value = '';
  });

  // Local device IGC / Video preview without server upload
  $('local-igc-input').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    const video = $('flight-video');
    await loadFlightData({
      igcText: text,
      igcName: `local:${file.name}`,
      videoSrc: hasActiveVideo(video) ? video.src : '',
      videoName: state.videoName || '',
      metadata: null,
    });
    closeModal();
    e.target.value = '';
  });

  $('local-video-input').addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (state.localVideoObjectUrl) URL.revokeObjectURL(state.localVideoObjectUrl);
    state.localVideoObjectUrl = URL.createObjectURL(file);
    state.videoName = `local:${file.name}`;
    const video = $('flight-video');
    video.src = state.localVideoObjectUrl;
    video.style.display = 'block';
    $('video-empty').hidden = true;
    video.load();
    if (state.flight) {
      const est = parseFilenameStartTime(file.name, state.flight.meta.tzOffsetMinutes);
      if (est != null) {
        applyNewVideoOffset((state.flight.startMs - est) / 1000, t('syncLocalEst'));
      } else {
        syncVideoToFlight(state.flightT, { force: true });
      }
    }
    closeModal();
    e.target.value = '';
  });

  // Keyboard shortcuts for desktop users
  window.addEventListener('keydown', (e) => {
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.tagName === 'SELECT') {
      return;
    }
    if (e.code === 'Space') {
      e.preventDefault();
      togglePlay();
    } else if (e.code === 'ArrowRight') {
      e.preventDefault();
      setFlightTime(state.flightT + (e.shiftKey ? 10 : 1), { fromScrub: true });
    } else if (e.code === 'ArrowLeft') {
      e.preventDefault();
      setFlightTime(state.flightT - (e.shiftKey ? 10 : 1), { fromScrub: true });
    } else if (e.code === 'KeyM') {
      const video = $('flight-video');
      video.muted = !video.muted;
      updateMuteButton();
    } else if (e.code === 'KeyH') {
      $('btn-hud-toggle').click();
    } else if (e.code === 'Escape') {
      if (!$('settings-modal').hidden) closeModal();
      if (!$('flights-modal').hidden) $('flights-modal').hidden = true;
    }
  });

  // Flight Library Modal & Importer Wiring
  const openFlightsModal = async () => {
    $('flights-modal').hidden = false;
    showFlightsModalSubView('list');
    await fetchFlightBundles();
    renderFlightsLibrary();
  };
  $('btn-open-flights').addEventListener('click', openFlightsModal);
  $('btn-close-flights').addEventListener('click', () => {
    $('flights-modal').hidden = true;
  });
  $('flights-modal').addEventListener('click', (e) => {
    if (e.target === $('flights-modal')) $('flights-modal').hidden = true;
  });
  $('btn-toggle-import').addEventListener('click', () => {
    const isList = !$('flights-list-view').hidden;
    showFlightsModalSubView(isList ? 'import' : 'list');
  });
  $('flights-search').addEventListener('input', (e) => {
    state.librarySearch = e.target.value;
    renderFlightsLibrary();
  });
  $('btn-fav-filter').addEventListener('click', () => {
    state.libraryFavOnly = !state.libraryFavOnly;
    $('btn-fav-filter').classList.toggle('active', state.libraryFavOnly);
    renderFlightsLibrary();
  });
  $('btn-cancel-edit').addEventListener('click', () => showFlightsModalSubView('list'));
  $('btn-save-edit').addEventListener('click', async () => {
    const id = $('edit-flight-id').value;
    if (!id) return;
    await fetch(`/api/flights/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: $('edit-flight-title').value.trim(),
        site: $('edit-flight-site').value.trim(),
        notes: $('edit-flight-notes').value,
      }),
    });
    await fetchFlightBundles();
    showFlightsModalSubView('list');
    renderFlightsLibrary();
  });
  $('btn-start-import').addEventListener('click', runBrowserFlightImport);
  $('btn-sync-gdrive')?.addEventListener('click', runSyncGdrive);
  $('btn-start-attach')?.addEventListener('click', runAttachMediaToFlight);
  $('btn-settings-attach-media')?.addEventListener('click', async () => {
    closeModal();
    $('flights-modal').hidden = false;
    await fetchFlightBundles();
    const cur = state.flightBundles.find((b) => b.id === state.flightId);
    if (cur) {
      openFlightEditView(cur);
    } else {
      showFlightsModalSubView('list');
      renderFlightsLibrary();
    }
  });

  if (typeof ResizeObserver !== 'undefined') {
    const polarWrap = $('polar-canvas')?.parentElement;
    if (polarWrap) {
      new ResizeObserver(() => {
        if (state.desktopSubTab === 'polar' || state.mobileTab === 'polar') {
          renderPolarCanvas();
        }
      }).observe(polarWrap);
    }
  }

  // Smoothly recalculate canvas dimensions after mobile portrait <-> landscape rotation settles
  const onOrientationChange = () => {
    requestAnimationFrame(() => {
      state.scene3d?.resize();
      state.altBar?.render();
    });
    setTimeout(() => {
      state.scene3d?.resize();
      state.altBar?.render();
    }, 160);
  };
  window.addEventListener('orientationchange', onOrientationChange);
  window.screen?.orientation?.addEventListener?.('change', onOrientationChange);

  // Discover Flight Bundles first (and legacy files for fallback selector)
  const bundles = await fetchFlightBundles();
  const files = await fetch('/api/files').then((r) => r.json()).catch(() => ({ igcs: [], videos: [] }));
  state.filesManifest = files;

  const igcSel = $('igc-select');
  const vidSel = $('video-select');
  igcSel.innerHTML = (files.igcs || []).map((f) => `<option value="${f}">${f}</option>`).join('');
  vidSel.innerHTML =
    `<option value="">${t('optNoVideo')}</option>` +
    (files.videos || []).map((f) => `<option value="${f}">${f}</option>`).join('');

  const defaultIgc = files.igcs?.[0] || '';
  const defaultVid = files.videos?.[0] || '';
  if (defaultVid) vidSel.value = defaultVid;

  const reload = () => {
    if (igcSel.value) loadServerFlight(igcSel.value, vidSel.value, files.metadata);
  };
  igcSel.addEventListener('change', reload);
  vidSel.addEventListener('change', reload);

  // Deep-link support: ?flight=<id>&t=<sec>
  const urlParams = new URLSearchParams(window.location?.search || '');
  const requestedFlightId = urlParams.get('flight');
  const requestedT = parseFloat(urlParams.get('t') || '0') || 0;

  if (bundles.length > 0) {
    const targetBundle =
      (requestedFlightId && bundles.find((b) => b.id === requestedFlightId)) || bundles[0];
    await loadFlightBundle(targetBundle, requestedT);
  } else if (defaultIgc) {
    await loadServerFlight(defaultIgc, defaultVid, files.metadata);
  }
}

init().catch((err) => {
  console.error('ParaTrace initialization failed:', err);
  const meta = $('flight-meta');
  if (meta) meta.textContent = t('initError', { msg: err.message });
});
