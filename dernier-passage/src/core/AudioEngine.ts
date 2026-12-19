/**
 * Audio procédural (Web Audio API), sans aucun fichier externe.
 * Phase 2 : graphe de base (contexte, bus maître, réverbération synthétique)
 * et pas différenciés par surface. Phase 4 : ambiance complète (vent,
 * craquements, cliquetis spatialisés, armes, cœur, guitare du menu).
 */
import type { SurfaceType } from '../world/Physics';

/** Timbre des pas par surface : [filtre, fréquence, Q, durée]. */
const STEP_TIMBRE: Record<SurfaceType, [BiquadFilterType, number, number, number]> = {
  concrete: ['bandpass', 1400, 1.2, 0.09],
  metal: ['bandpass', 2600, 4, 0.1],
  dirt: ['lowpass', 900, 0.7, 0.12],
  grass: ['highpass', 2800, 0.6, 0.07],
  water: ['bandpass', 1800, 0.8, 0.16],
};

export class AudioEngine {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private noise: AudioBuffer | null = null;
  private volume: number;

  constructor(volume: number) {
    this.volume = volume;
  }

  /** Doit être appelé depuis un geste utilisateur (politique autoplay). */
  resume(): void {
    if (!this.ctx) {
      this.ctx = new AudioContext();
      this.master = this.ctx.createGain();
      this.master.gain.value = this.volume;
      this.master.connect(this.ctx.destination);
      const len = this.ctx.sampleRate;
      this.noise = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
      const d = this.noise.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
    }
    if (this.ctx.state === 'suspended') void this.ctx.resume();
  }

  setVolume(v: number): void {
    this.volume = v;
    if (this.master && this.ctx) this.master.gain.setTargetAtTime(v, this.ctx.currentTime, 0.05);
  }

  /** Pas : bruit filtré dont le timbre dépend de la surface. */
  footstep(surface: SurfaceType, loudness: number): void {
    const ctx = this.ctx;
    if (!ctx || !this.master || !this.noise) return;
    const t = ctx.currentTime;
    const src = ctx.createBufferSource();
    src.buffer = this.noise;
    src.playbackRate.value = 0.8 + Math.random() * 0.4;
    const filter = ctx.createBiquadFilter();
    const gain = ctx.createGain();
    const [type, freq, q, dur] = STEP_TIMBRE[surface];
    filter.type = type;
    filter.frequency.value = freq * (0.9 + Math.random() * 0.2);
    filter.Q.value = q;
    const peak = 0.05 + loudness * 0.22;
    gain.gain.setValueAtTime(0, t);
    gain.gain.linearRampToValueAtTime(peak, t + 0.008);
    gain.gain.exponentialRampToValueAtTime(0.0005, t + dur + (surface === 'water' ? 0.1 : 0));
    src.connect(filter).connect(gain).connect(this.master);
    src.start(t, Math.random() * 0.5);
    src.stop(t + dur + 0.15);
  }
}
