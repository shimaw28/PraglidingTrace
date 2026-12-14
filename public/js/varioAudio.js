// Synthesized Acoustic Variometer (XCTrack-inspired Web Audio beep generator)
// Off by default; user can toggle it on to hear climb beeps & sink tone synchronized with playback.

export class VarioAudioSynth {
  constructor() {
    this.enabled = false;
    this.ctx = null;
    this.nextBeepMs = 0;
    this.currentVario = 0;
    this.isPlaying = false;
  }

  toggle() {
    this.enabled = !this.enabled;
    if (this.enabled) {
      this._ensureContext();
    }
    return this.enabled;
  }

  setEnabled(flag) {
    this.enabled = Boolean(flag);
    if (this.enabled) this._ensureContext();
  }

  _ensureContext() {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (AudioCtx) {
        this.ctx = new AudioCtx();
      }
    }
    if (this.ctx && this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
  }

  update(varioMs, isPlaying) {
    this.currentVario = varioMs || 0;
    this.isPlaying = isPlaying;
    if (!this.enabled || !isPlaying || !this.ctx) return;
    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
      return;
    }

    const nowMs = performance.now();
    if (nowMs < this.nextBeepMs) return;

    if (varioMs >= 0.2) {
      // Climb beep: higher pitch and faster cadence as vario increases (+0.2 .. +5.0 m/s)
      const clamped = Math.min(5.0, varioMs);
      const freq = 520 + clamped * 175;
      const periodMs = Math.max(120, 520 - clamped * 82);
      const durSec = Math.min(0.18, (periodMs * 0.52) / 1000);
      this._beep(freq, freq * 1.04, durSec, 0.06, 'triangle');
      this.nextBeepMs = nowMs + periodMs;
    } else if (varioMs <= -2.0) {
      // Sink alarm tone: low soft buzz
      const clamped = Math.max(-5.0, varioMs);
      const freq = Math.max(170, 310 + clamped * 25);
      this._beep(freq, freq * 0.96, 0.22, 0.045, 'sawtooth');
      this.nextBeepMs = nowMs + 260;
    } else {
      this.nextBeepMs = nowMs + 90;
    }
  }

  _beep(freqStart, freqEnd, durationSec, gainPeak, type = 'triangle') {
    if (!this.ctx) return;
    try {
      const t0 = this.ctx.currentTime;
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freqStart, t0);
      osc.frequency.linearRampToValueAtTime(freqEnd, t0 + durationSec);

      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.exponentialRampToValueAtTime(gainPeak, t0 + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + durationSec);

      osc.connect(gain);
      gain.connect(this.ctx.destination);
      osc.start(t0);
      osc.stop(t0 + durationSec + 0.02);
    } catch {}
  }
}
