// Interactive Altitude Profile Seekbar (XContest / SportsTrackLive inspired)
import { formatLocalTime, formatTzOffset, interpolatePoint } from './igcParser.js';

export class AltitudeSeekBar {
  constructor(canvas, statusEls, { onSeek }) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.statusEls = statusEls;
    this.onSeek = onSeek;

    this.flight = null;
    this.events = [];
    this.currentT = 0;
    this.hoverT = null;
    this.isDragging = false;

    // Zoom / pan window in flight seconds
    this.viewStart = 0;
    this.viewEnd = 1;

    this._bindEvents();
    this._onResize = () => this.render();
    window.addEventListener('resize', this._onResize);
  }

  setFlight(flight) {
    this.flight = flight;
    this.viewStart = 0;
    this.viewEnd = flight.duration;
    this.currentT = 0;
    this.render();
  }

  setEvents(events) {
    this.events = events || [];
    this.render();
  }

  setCurrentTime(tSec) {
    this.currentT = tSec;
    this.render();
    this._updateStatusBar(this.hoverT != null ? this.hoverT : this.currentT);
  }

  resetZoom() {
    if (!this.flight) return;
    this.viewStart = 0;
    this.viewEnd = this.flight.duration;
    this.render();
  }

  _xToTime(clientX) {
    const rect = this.canvas.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    return this.viewStart + frac * (this.viewEnd - this.viewStart);
  }

  _timeToX(t, width) {
    return ((t - this.viewStart) / Math.max(0.001, this.viewEnd - this.viewStart)) * width;
  }

  _bindEvents() {
    this.canvas.addEventListener('pointerdown', (e) => {
      if (!this.flight) return;
      this.isDragging = true;
      this.canvas.setPointerCapture(e.pointerId);
      const t = this._xToTime(e.clientX);
      this.currentT = t;
      this.onSeek(t, true);
      this.render();
      this._updateStatusBar(t);
    });

    this.canvas.addEventListener('pointermove', (e) => {
      if (!this.flight) return;
      const t = this._xToTime(e.clientX);
      if (this.isDragging) {
        this.currentT = t;
        this.hoverT = null;
        this.onSeek(t, true);
        this.render();
        this._updateStatusBar(t);
      } else {
        this.hoverT = t;
        this.render();
        this._updateStatusBar(t);
      }
    });

    const endDrag = (e) => {
      if (this.isDragging) {
        this.isDragging = false;
        try {
          this.canvas.releasePointerCapture(e.pointerId);
        } catch {}
        this.onSeek(this.currentT, false);
      }
    };
    this.canvas.addEventListener('pointerup', endDrag);
    this.canvas.addEventListener('pointercancel', endDrag);

    this.canvas.addEventListener('pointerleave', () => {
      this.hoverT = null;
      this.render();
      if (this.flight) this._updateStatusBar(this.currentT);
    });

    // Wheel zoom centered on cursor
    this.canvas.addEventListener(
      'wheel',
      (e) => {
        if (!this.flight) return;
        e.preventDefault();
        const centerT = this._xToTime(e.clientX);
        const span = this.viewEnd - this.viewStart;
        const factor = e.deltaY > 0 ? 1.25 : 0.8;
        const newSpan = Math.max(30, Math.min(this.flight.duration, span * factor));
        const ratio = (centerT - this.viewStart) / span;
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
      },
      { passive: false }
    );

    this.canvas.addEventListener('dblclick', () => this.resetZoom());
  }

  _updateStatusBar(tSec) {
    if (!this.flight) return;
    const pt = interpolatePoint(this.flight, tSec);
    const els = this.statusEls;

    els.alt.textContent = `${Math.round(pt.alt)} m`;
    els.agl.textContent = pt.agl != null ? `${Math.round(pt.agl)} m AGL` : `-- m AGL`;
    els.gnd.textContent = pt.gnd != null ? `${Math.round(pt.gnd)} m GND` : `-- m GND`;

    const varioStr = `${pt.vario >= 0 ? '+' : ''}${pt.vario.toFixed(1)} m/s`;
    els.vario.textContent = varioStr;
    // Dynamic vario badge color harmonized with dark UI
    if (pt.vario >= 1.5) {
      els.vario.style.background = 'rgba(249, 115, 22, 0.25)';
      els.vario.style.color = '#fb923c';
    } else if (pt.vario >= 0.3) {
      els.vario.style.background = 'rgba(74, 222, 128, 0.2)';
      els.vario.style.color = '#4ade80';
    } else if (pt.vario >= -1.2) {
      els.vario.style.background = 'rgba(250, 204, 21, 0.18)';
      els.vario.style.color = '#fde047';
    } else {
      els.vario.style.background = 'rgba(56, 189, 248, 0.22)';
      els.vario.style.color = '#38bdf8';
    }

    els.speed.textContent = `${Math.round(pt.speedKmh)} km/h`;
    const tzStr = formatTzOffset(this.flight.meta.tzOffsetMinutes);
    els.time.textContent = `${formatLocalTime(pt.utcMs, this.flight.meta.tzOffsetMinutes)}${tzStr}`;
  }

  render() {
    const canvas = this.canvas;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const cssW = canvas.clientWidth || 800;
    const cssH = canvas.clientHeight || 130;
    if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
      canvas.width = Math.round(cssW * dpr);
      canvas.height = Math.round(cssH * dpr);
    }

    const ctx = this.ctx;
    ctx.save();
    ctx.scale(dpr, dpr);

    // Dark navy theme matching the rest of the app
    ctx.fillStyle = '#0f172a';
    ctx.fillRect(0, 0, cssW, cssH);

    if (!this.flight) {
      ctx.fillStyle = '#94a3b8';
      ctx.font = '13px system-ui, sans-serif';
      ctx.fillText('Loading IGC altitude profile...', 16, cssH / 2);
      ctx.restore();
      return;
    }

    const pts = this.flight.points;
    const padTop = 10;
    const padBottom = 18;
    const plotH = cssH - padTop - padBottom;

    // Altitude scale (nice 500m grid lines like 1500m, 2000m)
    let minY = this.flight.bounds.minAlt - 80;
    for (const p of pts) {
      if (p.gnd != null && p.gnd - 40 < minY) minY = p.gnd - 40;
    }
    const maxY = Math.max(this.flight.bounds.maxAlt + 80, minY + 300);
    const gridStep = maxY - minY > 1200 ? 500 : 250;
    const scaleMin = Math.floor(minY / gridStep) * gridStep;
    const scaleMax = Math.ceil(maxY / gridStep) * gridStep;

    const altToY = (alt) =>
      padTop + plotH * (1 - (alt - scaleMin) / Math.max(1, scaleMax - scaleMin));

    // Horizontal altitude grid lines
    ctx.strokeStyle = '#1e293b';
    ctx.lineWidth = 1;
    ctx.fillStyle = '#64748b';
    ctx.font = '11px system-ui, sans-serif';
    for (let a = scaleMin; a <= scaleMax; a += gridStep) {
      const y = Math.round(altToY(a)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(cssW, y);
      ctx.stroke();
      if (y > 12 && y < cssH - 20) {
        ctx.fillText(`${a} m`, 6, y - 3);
      }
    }

    // Highlight thermal segments faintly
    ctx.fillStyle = 'rgba(249, 115, 22, 0.14)';
    for (const th of this.flight.thermals) {
      if (th.endT < this.viewStart || th.startT > this.viewEnd) continue;
      const x0 = this._timeToX(th.startT, cssW);
      const x1 = this._timeToX(th.endT, cssW);
      ctx.fillRect(x0, padTop, Math.max(2, x1 - x0), plotH);
    }

    // Slice visible points
    const visible = [];
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      if (p.t >= this.viewStart - 2 && p.t <= this.viewEnd + 2) {
        visible.push(p);
      }
    }

    if (visible.length > 1) {
      // 1. Subtle fill under flight path (represents AGL air column)
      ctx.beginPath();
      ctx.moveTo(this._timeToX(visible[0].t, cssW), cssH - padBottom);
      for (const p of visible) {
        ctx.lineTo(this._timeToX(p.t, cssW), altToY(p.alt));
      }
      ctx.lineTo(this._timeToX(visible[visible.length - 1].t, cssW), cssH - padBottom);
      ctx.closePath();
      ctx.fillStyle = 'rgba(249, 115, 22, 0.12)';
      ctx.fill();

      // 2. Dark slate terrain silhouette (GND)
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

      // 3. Bright orange flight altitude line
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

    // Time ticks along bottom (every 5 min or 1 min depending on zoom)
    const span = this.viewEnd - this.viewStart;
    const tickSec = span > 1500 ? 300 : span > 400 ? 120 : span > 120 ? 30 : 10;
    const tzMs = this.flight.meta.tzOffsetMinutes * 60000;
    const firstLocalSec = Math.ceil((this.flight.startMs + this.viewStart * 1000 + tzMs) / 1000 / tickSec) * tickSec;
    const endLocalSec = (this.flight.startMs + this.viewEnd * 1000 + tzMs) / 1000;

    ctx.font = 'bold 11px system-ui, sans-serif';
    ctx.textAlign = 'center';
    for (let ls = firstLocalSec; ls <= endLocalSec; ls += tickSec) {
      const utcMs = ls * 1000 - tzMs;
      const t = (utcMs - this.flight.startMs) / 1000;
      const x = this._timeToX(t, cssW);
      if (x < 24 || x > cssW - 24) continue;

      const d = new Date(ls * 1000);
      const hh = String(d.getUTCHours()).padStart(2, '0');
      const mm = String(d.getUTCMinutes()).padStart(2, '0');
      const isHour = d.getUTCMinutes() === 0 && d.getUTCSeconds() === 0;

      ctx.strokeStyle = isHour ? '#38bdf8' : 'rgba(148, 163, 184, 0.35)';
      ctx.lineWidth = isHour ? 1.5 : 1;
      ctx.beginPath();
      ctx.moveTo(x, cssH - padBottom - (isHour ? 10 : 5));
      ctx.lineTo(x, cssH - padBottom);
      ctx.stroke();

      ctx.fillStyle = isHour ? '#38bdf8' : '#94a3b8';
      ctx.fillText(`${hh}:${mm}`, x, cssH - 4);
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

      // Tag badge at top
      ctx.fillStyle = '#1e293b';
      ctx.font = '10px system-ui, sans-serif';
      const label = ev.tag || 'Mark';
      const tw = ctx.measureText(label).width + 8;
      ctx.fillRect(x - tw / 2, 2, tw, 14);
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 1;
      ctx.strokeRect(x - tw / 2, 2, tw, 14);
      ctx.fillStyle = '#e2e8f0';
      ctx.fillText(label, x - tw / 2 + 4, 12);
    }

    // Hover dashed line
    if (this.hoverT != null && !this.isDragging) {
      const hx = this._timeToX(this.hoverT, cssW);
      ctx.save();
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = '#64748b';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(hx, 0);
      ctx.lineTo(hx, cssH - padBottom);
      ctx.stroke();
      ctx.restore();
    }

    // Current playhead vertical line + dot on altitude curve
    const px = this._timeToX(this.currentT, cssW);
    if (px >= 0 && px <= cssW) {
      const curPt = interpolatePoint(this.flight, this.currentT);
      const py = altToY(curPt.alt);

      ctx.save();
      ctx.setLineDash([5, 3]);
      ctx.strokeStyle = '#f8fafc';
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      ctx.moveTo(px, 0);
      ctx.lineTo(px, cssH - padBottom);
      ctx.stroke();
      ctx.restore();

      ctx.beginPath();
      ctx.arc(px, py, 4.5, 0, Math.PI * 2);
      ctx.fillStyle = '#f97316';
      ctx.fill();
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }

    // Bottom axis border
    ctx.strokeStyle = '#334155';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(0, cssH - padBottom);
    ctx.lineTo(cssW, cssH - padBottom);
    ctx.stroke();

    ctx.restore();
  }
}
