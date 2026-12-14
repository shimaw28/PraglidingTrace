// Interactive Multi-Metric Altitude & Telemetry Seekbar
// Supports Touch Scrubbing, 2-Finger Pinch-to-Zoom & Pan on Smartphones, Wheel Zoom on Desktop,
// Lift Segment Bands (Thermal & Ridge), User Event Pins, and Secondary Metric Overlays (G-Force / Vario / Speed / Turbulence).

import { formatLocalTime, formatTzOffset, interpolatePoint } from './igcParser.js';
import { sampleImuAtVideoTime } from './imuAnalyzer.js';
import { t } from './i18n.js';

export class AltitudeSeekBar {
  constructor(canvas, statusEls, { onSeek }) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.statusEls = statusEls;
    this.onSeek = onSeek;

    this.flight = null;
    this.imu = null;
    this.videoOffsetSec = 0;
    this.events = [];
    this.overlayMetric = 'gforce'; // 'gforce' | 'vario' | 'speed' | 'turbulence' | 'none'

    this.currentT = 0;
    this.hoverT = null;
    this.isDragging = false;

    // Active pointers for 2-finger pinch zoom / pan on mobile
    this.pointers = new Map();
    this.pinchInitDist = 0;
    this.pinchInitSpan = 0;
    this.pinchInitCenterFrac = 0.5;
    this.pinchInitMidTime = 0;

    this.viewStart = 0;
    this.viewEnd = 1;

    this._bindEvents();
    this._onResize = () => this.render();
    window.addEventListener('resize', this._onResize);
    if (typeof ResizeObserver !== 'undefined' && canvas.parentElement) {
      this._ro = new ResizeObserver(() => this.render());
      this._ro.observe(canvas.parentElement);
    }
  }

  setFlight(flight) {
    this.flight = flight;
    this.viewStart = 0;
    this.viewEnd = flight.duration;
    this.currentT = 0;
    this.render();
  }

  setImuData(imu, videoOffsetSec = 0) {
    this.imu = imu;
    this.videoOffsetSec = videoOffsetSec;
    this.render();
    if (this.flight) this._updateStatusBar(this.currentT);
  }

  setVideoOffset(videoOffsetSec) {
    this.videoOffsetSec = videoOffsetSec;
    this.render();
    if (this.flight) this._updateStatusBar(this.currentT);
  }

  setOverlayMetric(metric) {
    this.overlayMetric = metric;
    this.render();
  }

  setEvents(events) {
    this.events = events || [];
    this.render();
  }

  setCurrentTime(tSec) {
    this.currentT = tSec;
    // Auto-follow playhead if zoomed in and playing near edge
    const span = this.viewEnd - this.viewStart;
    if (this.flight && !this.isDragging && span < this.flight.duration * 0.98) {
      if (tSec > this.viewEnd - span * 0.05 || tSec < this.viewStart) {
        let ns = tSec - span * 0.15;
        ns = Math.max(0, Math.min(this.flight.duration - span, ns));
        this.viewStart = ns;
        this.viewEnd = ns + span;
      }
    }
    this.render();
    this._updateStatusBar(this.hoverT != null ? this.hoverT : this.currentT);
  }

  resetZoom() {
    if (!this.flight) return;
    this.viewStart = 0;
    this.viewEnd = this.flight.duration;
    this.render();
  }

  zoomByFactor(factor, centerT = this.currentT) {
    if (!this.flight) return;
    const span = this.viewEnd - this.viewStart;
    const newSpan = Math.max(25, Math.min(this.flight.duration, span * factor));
    const ratio = Math.max(0, Math.min(1, (centerT - this.viewStart) / Math.max(1, span)));
    let ns = centerT - ratio * newSpan;
    let ne = ns + newSpan;
    if (ns < 0) {
      ne -= ns;
      ns = 0;
    }
    if (ne > this.flight.duration) {
      ns -= ne - this.flight.duration;
      ne = this.flight.duration;
    }
    this.viewStart = Math.max(0, ns);
    this.viewEnd = Math.min(this.flight.duration, ne);
    this.render();
  }

  _xToTime(clientX) {
    const rect = this.canvas.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
    return this.viewStart + frac * (this.viewEnd - this.viewStart);
  }

  _timeToX(t, width) {
    return ((t - this.viewStart) / Math.max(0.001, this.viewEnd - this.viewStart)) * width;
  }

  _bindEvents() {
    this.canvas.addEventListener('pointerdown', (e) => {
      if (!this.flight) return;
      this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      try {
        this.canvas.setPointerCapture(e.pointerId);
      } catch {}

      if (this.pointers.size === 2) {
        // Switch from 1-finger scrub to 2-finger pinch zoom & pan
        this.isDragging = false;
        const pts = [...this.pointers.values()];
        const rect = this.canvas.getBoundingClientRect();
        this.pinchInitDist = Math.max(20, Math.abs(pts[0].x - pts[1].x));
        this.pinchInitSpan = this.viewEnd - this.viewStart;
        const midX = (pts[0].x + pts[1].x) / 2;
        this.pinchInitCenterFrac = Math.max(0, Math.min(1, (midX - rect.left) / Math.max(1, rect.width)));
        this.pinchInitMidTime = this.viewStart + this.pinchInitCenterFrac * this.pinchInitSpan;
        return;
      }

      if (this.pointers.size === 1) {
        this.isDragging = true;
        const t = this._xToTime(e.clientX);
        this.currentT = t;
        this.onSeek(t, true);
        this.render();
        this._updateStatusBar(t);
      }
    });

    this.canvas.addEventListener('pointermove', (e) => {
      if (!this.flight) return;
      if (this.pointers.has(e.pointerId)) {
        this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      }

      if (this.pointers.size === 2) {
        const pts = [...this.pointers.values()];
        const rect = this.canvas.getBoundingClientRect();
        const dist = Math.max(18, Math.abs(pts[0].x - pts[1].x));
        const scale = this.pinchInitDist / dist;
        const newSpan = Math.max(25, Math.min(this.flight.duration, this.pinchInitSpan * scale));
        const midX = (pts[0].x + pts[1].x) / 2;
        const curFrac = Math.max(0, Math.min(1, (midX - rect.left) / Math.max(1, rect.width)));
        let ns = this.pinchInitMidTime - curFrac * newSpan;
        let ne = ns + newSpan;
        if (ns < 0) {
          ne -= ns;
          ns = 0;
        }
        if (ne > this.flight.duration) {
          ns -= ne - this.flight.duration;
          ne = this.flight.duration;
        }
        this.viewStart = Math.max(0, ns);
        this.viewEnd = Math.min(this.flight.duration, ne);
        this.render();
        return;
      }

      const t = this._xToTime(e.clientX);
      if (this.isDragging && this.pointers.size === 1) {
        this.currentT = t;
        this.hoverT = null;
        this.onSeek(t, true);
        this.render();
        this._updateStatusBar(t);
      } else if (e.pointerType === 'mouse') {
        this.hoverT = t;
        this.render();
        this._updateStatusBar(t);
      }
    });

    const endPointer = (e) => {
      this.pointers.delete(e.pointerId);
      try {
        this.canvas.releasePointerCapture(e.pointerId);
      } catch {}
      if (this.isDragging && this.pointers.size === 0) {
        this.isDragging = false;
        this.onSeek(this.currentT, false);
        this.render();
      } else if (this.pointers.size === 0) {
        this.isDragging = false;
      }
    };

    this.canvas.addEventListener('pointerup', endPointer);
    this.canvas.addEventListener('pointercancel', endPointer);

    this.canvas.addEventListener('pointerleave', (e) => {
      if (e.pointerType === 'mouse' && !this.isDragging) {
        this.hoverT = null;
        this.render();
        if (this.flight) this._updateStatusBar(this.currentT);
      }
    });

    this.canvas.addEventListener(
      'wheel',
      (e) => {
        if (!this.flight) return;
        e.preventDefault();
        const centerT = this._xToTime(e.clientX);
        this.zoomByFactor(e.deltaY > 0 ? 1.25 : 0.8, centerT);
      },
      { passive: false }
    );

    this.canvas.addEventListener('dblclick', () => this.resetZoom());
  }

  _updateStatusBar(tSec) {
    if (!this.flight) return;
    const pt = interpolatePoint(this.flight, tSec);
    const els = this.statusEls;
    if (!els) return;

    if (els.alt) els.alt.textContent = `${Math.round(pt.alt)} m`;
    if (els.agl) els.agl.textContent = pt.agl != null ? `${Math.round(pt.agl)} m AGL` : `-- m AGL`;
    if (els.gnd) els.gnd.textContent = pt.gnd != null ? `${Math.round(pt.gnd)} m GND` : `-- m GND`;

    if (els.vario) {
      els.vario.textContent = `${pt.vario >= 0 ? '+' : ''}${pt.vario.toFixed(1)} m/s`;
      if (pt.vario >= 1.5) {
        els.vario.style.background = 'rgba(249, 115, 22, 0.25)';
        els.vario.style.color = '#fb923c';
      } else if (pt.vario >= 0.3) {
        els.vario.style.background = 'rgba(74, 222, 128, 0.2)';
        els.vario.style.color = '#4ade80';
      } else if (pt.vario >= -1.2) {
        els.vario.style.background = 'rgba(250, 204, 21, 0.16)';
        els.vario.style.color = '#fde047';
      } else {
        els.vario.style.background = 'rgba(56, 189, 248, 0.22)';
        els.vario.style.color = '#38bdf8';
      }
    }

    if (els.speed) els.speed.textContent = `${Math.round(pt.speedKmh)} km/h`;

    if (els.gforce) {
      const imuSample = this.imu ? sampleImuAtVideoTime(this.imu, tSec + this.videoOffsetSec) : null;
      const gVal = imuSample ? imuSample.g : pt.estGLoad || 1.0;
      els.gforce.textContent = `${gVal.toFixed(2)} G`;
    }

    if (els.time) {
      const tzStr = formatTzOffset(this.flight.meta.tzOffsetMinutes);
      els.time.textContent = `${formatLocalTime(pt.utcMs, this.flight.meta.tzOffsetMinutes)}${tzStr}`;
    }
  }

  _drawSecondaryOverlay(ctx, visiblePts, padTop, plotH, cssW) {
    const metric = this.overlayMetric;
    if (!metric || metric === 'none') return;
    if ((metric === 'gforce' || metric === 'turbulence' || metric === 'baroVario' || metric === 'roll') && !this.imu) {
      if (metric !== 'gforce') return;
    }
    if (metric === 'baroVario' && !this.imu?.hasBarometer) return;
    if (metric === 'roll' && !this.imu?.hasOrientation) return;

    let minVal = 0;
    let maxVal = 1;
    let stroke = 'rgba(192, 132, 252, 0.78)';
    let label = '';

    if (metric === 'gforce') {
      minVal = 0.4;
      maxVal = 2.4;
      stroke = 'rgba(232, 121, 249, 0.78)';
      label = this.imu ? 'IMU G (0.4–2.4G)' : 'Est.G (0.4–2.4G)';
    } else if (metric === 'vario') {
      minVal = -3.0;
      maxVal = 3.0;
      stroke = 'rgba(74, 222, 128, 0.75)';
      label = 'Vario (±3 m/s)';
    } else if (metric === 'speed') {
      minVal = 0;
      maxVal = 60;
      stroke = 'rgba(56, 189, 248, 0.78)';
      label = 'GS (0–60 km/h)';
    } else if (metric === 'turbulence') {
      minVal = 0;
      maxVal = Math.max(40, Math.min(120, this.imu.stats.maxTurbulence || 60));
      stroke = 'rgba(250, 204, 21, 0.75)';
      label = t('ovLabelTurb');
    } else if (metric === 'baroVario') {
      minVal = -3.0;
      maxVal = 3.0;
      stroke = 'rgba(52, 211, 153, 0.85)';
      label = 'Baro Vario (±3 m/s)';
    } else if (metric === 'roll') {
      minVal = -60;
      maxVal = 60;
      stroke = 'rgba(56, 189, 248, 0.85)';
      label = 'Orient Roll (±60°)';
    }

    const valToY = (v) => {
      const clamped = Math.max(minVal, Math.min(maxVal, v));
      return padTop + plotH * (1 - (clamped - minVal) / (maxVal - minVal));
    };

    // Baseline (e.g. 1.0G or 0.0 m/s or 0 deg)
    if (metric === 'gforce' || metric === 'vario' || metric === 'baroVario' || metric === 'roll') {
      const refY = Math.round(valToY(metric === 'gforce' ? 1.0 : 0.0)) + 0.5;
      ctx.save();
      ctx.setLineDash([3, 4]);
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.25)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, refY);
      ctx.lineTo(cssW, refY);
      ctx.stroke();
      ctx.restore();
    }

    // Downsample step so overlay stays fast & crisp even on full flight
    const step = Math.max(1, Math.floor(visiblePts.length / Math.max(180, Math.floor(cssW * 0.75))));
    ctx.save();
    ctx.beginPath();
    let started = false;
    for (let i = 0; i < visiblePts.length; i += step) {
      const p = visiblePts[i];
      let val = null;
      if (metric === 'vario') val = p.vario;
      else if (metric === 'speed') val = p.speedKmh;
      else if (metric === 'gforce') {
        const s = this.imu ? sampleImuAtVideoTime(this.imu, p.t + this.videoOffsetSec) : null;
        val = s ? s.g : p.estGLoad || 1.0;
      } else if (metric === 'turbulence' && this.imu) {
        const s = sampleImuAtVideoTime(this.imu, p.t + this.videoOffsetSec);
        val = s ? s.turbulence : null;
      } else if (metric === 'baroVario' && this.imu?.hasBarometer) {
        const s = sampleImuAtVideoTime(this.imu, p.t + this.videoOffsetSec);
        val = s ? s.baroVario : null;
      } else if (metric === 'roll' && this.imu?.hasOrientation) {
        const s = sampleImuAtVideoTime(this.imu, p.t + this.videoOffsetSec);
        val = s ? s.rollDeg : null;
      }
      if (val == null) continue;
      const x = this._timeToX(p.t, cssW);
      const y = valToY(val);
      if (!started) {
        ctx.moveTo(x, y);
        started = true;
      } else {
        ctx.lineTo(x, y);
      }
    }
    ctx.strokeStyle = stroke;
    ctx.lineWidth = 1.35;
    ctx.stroke();

    if (label) {
      ctx.font = '10px system-ui, sans-serif';
      ctx.fillStyle = stroke;
      ctx.fillText(label, 56, padTop + 10);
    }
    ctx.restore();
  }

  render() {
    const canvas = this.canvas;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const cssW = canvas.clientWidth || 360;
    const cssH = canvas.clientHeight || 100;
    if (cssW <= 2 || cssH <= 2) return;

    if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
      canvas.width = Math.round(cssW * dpr);
      canvas.height = Math.round(cssH * dpr);
    }

    const ctx = this.ctx;
    ctx.save();
    ctx.scale(dpr, dpr);

    ctx.fillStyle = '#0f172a';
    ctx.fillRect(0, 0, cssW, cssH);

    if (!this.flight) {
      ctx.fillStyle = '#94a3b8';
      ctx.font = '12px system-ui, sans-serif';
      ctx.fillText(t('altLoading'), 14, cssH / 2);
      ctx.restore();
      return;
    }

    const pts = this.flight.points;
    const padTop = 8;
    const padBottom = 17;
    const plotH = Math.max(20, cssH - padTop - padBottom);

    let minY = this.flight.bounds.minAlt - 70;
    for (const p of pts) {
      if (p.gnd != null && p.gnd - 35 < minY) minY = p.gnd - 35;
    }
    const maxY = Math.max(this.flight.bounds.maxAlt + 70, minY + 260);
    const gridStep = maxY - minY > 1100 ? 500 : maxY - minY > 500 ? 200 : 100;
    const scaleMin = Math.floor(minY / gridStep) * gridStep;
    const scaleMax = Math.ceil(maxY / gridStep) * gridStep;

    const altToY = (alt) =>
      padTop + plotH * (1 - (alt - scaleMin) / Math.max(1, scaleMax - scaleMin));

    // Horizontal altitude grid lines
    ctx.strokeStyle = '#1e293b';
    ctx.lineWidth = 1;
    ctx.fillStyle = '#64748b';
    ctx.font = '10px system-ui, sans-serif';
    for (let a = scaleMin; a <= scaleMax; a += gridStep) {
      const y = Math.round(altToY(a)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(cssW, y);
      ctx.stroke();
      if (y > 11 && y < cssH - 19) {
        ctx.fillText(`${a}m`, 5, y - 2);
      }
    }

    // Highlight lift segments (Thermal = warm orange, Ridge = emerald green)
    const liftList = this.flight.liftSegments || this.flight.thermals || [];
    for (const seg of liftList) {
      if (seg.endT < this.viewStart || seg.startT > this.viewEnd) continue;
      const x0 = this._timeToX(seg.startT, cssW);
      const x1 = this._timeToX(seg.endT, cssW);
      ctx.fillStyle =
        seg.type === 'thermal' ? 'rgba(249, 115, 22, 0.16)' : 'rgba(52, 211, 153, 0.13)';
      ctx.fillRect(x0, padTop, Math.max(2, x1 - x0), plotH);
    }

    const visible = [];
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      if (p.t >= this.viewStart - 2 && p.t <= this.viewEnd + 2) {
        visible.push(p);
      }
    }

    if (visible.length > 1) {
      // 1. Air column fill
      ctx.beginPath();
      ctx.moveTo(this._timeToX(visible[0].t, cssW), cssH - padBottom);
      for (const p of visible) {
        ctx.lineTo(this._timeToX(p.t, cssW), altToY(p.alt));
      }
      ctx.lineTo(this._timeToX(visible[visible.length - 1].t, cssW), cssH - padBottom);
      ctx.closePath();
      ctx.fillStyle = 'rgba(249, 115, 22, 0.13)';
      ctx.fill();

      // 2. Terrain GND silhouette
      const hasGnd = visible.some((p) => p.gnd != null);
      if (hasGnd) {
        ctx.beginPath();
        ctx.moveTo(this._timeToX(visible[0].t, cssW), cssH - padBottom);
        for (const p of visible) {
          const g = p.gnd != null ? p.gnd : scaleMin;
          ctx.lineTo(this._timeToX(p.t, cssW), altToY(g));
        }
        ctx.lineTo(this._timeToX(visible[visible.length - 1].t, cssW), cssH - padBottom);
        ctx.closePath();
        ctx.fillStyle = '#334155';
        ctx.fill();
      }

      // 3. Secondary overlay trace (IMU G-Force / Vario / Speed / Turbulence)
      this._drawSecondaryOverlay(ctx, visible, padTop, plotH, cssW);

      // 4. Main altitude curve
      ctx.beginPath();
      for (let i = 0; i < visible.length; i++) {
        const x = this._timeToX(visible[i].t, cssW);
        const y = altToY(visible[i].alt);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = '#f97316';
      ctx.lineWidth = 2;
      ctx.stroke();
    }

    // Time ticks along bottom
    const span = this.viewEnd - this.viewStart;
    const minPxPerTick = cssW < 480 ? 58 : 72;
    const approxTicks = Math.max(3, Math.floor(cssW / minPxPerTick));
    const rawStep = span / approxTicks;
    const niceSteps = [5, 10, 15, 30, 60, 120, 300, 600, 900];
    const tickSec = niceSteps.find((s) => s >= rawStep) || 900;

    const tzMs = this.flight.meta.tzOffsetMinutes * 60000;
    const firstLocalSec =
      Math.ceil((this.flight.startMs + this.viewStart * 1000 + tzMs) / 1000 / tickSec) * tickSec;
    const endLocalSec = (this.flight.startMs + this.viewEnd * 1000 + tzMs) / 1000;

    ctx.font = '600 10px system-ui, sans-serif';
    ctx.textAlign = 'center';
    for (let ls = firstLocalSec; ls <= endLocalSec; ls += tickSec) {
      const utcMs = ls * 1000 - tzMs;
      const t = (utcMs - this.flight.startMs) / 1000;
      const x = this._timeToX(t, cssW);
      if (x < 22 || x > cssW - 22) continue;

      const d = new Date(ls * 1000);
      const hh = String(d.getUTCHours()).padStart(2, '0');
      const mm = String(d.getUTCMinutes()).padStart(2, '0');
      const ss = String(d.getUTCSeconds()).padStart(2, '0');
      const isHour = d.getUTCMinutes() === 0 && d.getUTCSeconds() === 0;

      ctx.strokeStyle = isHour ? '#38bdf8' : 'rgba(148, 163, 184, 0.35)';
      ctx.lineWidth = isHour ? 1.5 : 1;
      ctx.beginPath();
      ctx.moveTo(x, cssH - padBottom - (isHour ? 8 : 4));
      ctx.lineTo(x, cssH - padBottom);
      ctx.stroke();

      ctx.fillStyle = isHour ? '#38bdf8' : '#94a3b8';
      ctx.fillText(tickSec < 60 ? `${hh}:${mm}:${ss}` : `${hh}:${mm}`, x, cssH - 4);
    }
    ctx.textAlign = 'left';

    // User Command / Event markers
    for (const ev of this.events) {
      if (ev.t < this.viewStart || ev.t > this.viewEnd) continue;
      const x = this._timeToX(ev.t, cssW);
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.85)';
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, cssH - padBottom);
      ctx.stroke();

      ctx.fillStyle = '#1e293b';
      ctx.font = '9.5px system-ui, sans-serif';
      const label = ev.tag || 'Mark';
      const tw = ctx.measureText(label).width + 8;
      ctx.fillRect(x - tw / 2, 2, tw, 13);
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 1;
      ctx.strokeRect(x - tw / 2, 2, tw, 13);
      ctx.fillStyle = '#e2e8f0';
      ctx.fillText(label, x - tw / 2 + 4, 11.5);
    }

    // Hover dashed line
    if (this.hoverT != null && !this.isDragging) {
      const hx = this._timeToX(this.hoverT, cssW);
      ctx.save();
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = '#64748b';
      ctx.lineWidth = 1.3;
      ctx.beginPath();
      ctx.moveTo(hx, 0);
      ctx.lineTo(hx, cssH - padBottom);
      ctx.stroke();
      ctx.restore();
    }

    // Current playhead vertical line + touch-friendly thumb + dot
    const px = this._timeToX(this.currentT, cssW);
    if (px >= -4 && px <= cssW + 4) {
      const curPt = interpolatePoint(this.flight, this.currentT);
      const py = altToY(curPt.alt);

      ctx.save();
      ctx.strokeStyle = '#f8fafc';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(px, 0);
      ctx.lineTo(px, cssH - padBottom);
      ctx.stroke();

      // Top grab handle triangle/cap for intuitive touch scrubbing
      ctx.fillStyle = '#f97316';
      ctx.beginPath();
      ctx.moveTo(px - 6, 0);
      ctx.lineTo(px + 6, 0);
      ctx.lineTo(px, 7);
      ctx.closePath();
      ctx.fill();

      // Glowing dot on altitude curve
      ctx.beginPath();
      ctx.arc(px, py, this.isDragging ? 6 : 4.8, 0, Math.PI * 2);
      ctx.fillStyle = '#f97316';
      ctx.fill();
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 1.8;
      ctx.stroke();

      // Floating live scrub pill while dragging on touch
      if (this.isDragging) {
        const tz = this.flight.meta.tzOffsetMinutes;
        const txt = `${formatLocalTime(curPt.utcMs, tz)} • ${Math.round(curPt.alt)}m (${curPt.vario >= 0 ? '+' : ''}${curPt.vario.toFixed(1)}m/s)`;
        ctx.font = 'bold 10.5px system-ui, sans-serif';
        const bw = ctx.measureText(txt).width + 12;
        const bx = Math.max(4, Math.min(cssW - bw - 4, px - bw / 2));
        ctx.fillStyle = 'rgba(15, 23, 42, 0.92)';
        ctx.fillRect(bx, 9, bw, 17);
        ctx.strokeStyle = '#f97316';
        ctx.lineWidth = 1;
        ctx.strokeRect(bx, 9, bw, 17);
        ctx.fillStyle = '#f8fafc';
        ctx.fillText(txt, bx + 6, 21);
      }
      ctx.restore();
    }

    // Zoom window mini scrollbar indicator if zoomed in
    if (span < this.flight.duration * 0.99) {
      const zStartX = (this.viewStart / this.flight.duration) * cssW;
      const zWidth = Math.max(12, (span / this.flight.duration) * cssW);
      ctx.fillStyle = 'rgba(56, 189, 248, 0.55)';
      ctx.fillRect(zStartX, cssH - 2, zWidth, 2);
    }

    ctx.strokeStyle = '#334155';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(0, cssH - padBottom);
    ctx.lineTo(cssW, cssH - padBottom);
    ctx.stroke();

    ctx.restore();
  }
}
