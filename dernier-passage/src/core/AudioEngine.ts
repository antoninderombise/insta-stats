/**
 * Audio procédural (Web Audio API), sans aucun fichier externe.
 *
 * Bus : sources → (sec) master  +  (envoi) réverbération à convolution
 * synthétique → master. Les sons positionnés sont spatialisés en stéréo
 * (panoramique + atténuation selon la distance à l'auditeur).
 *
 * Phase 3 : pas, armes, impacts, verre, feu, voix des infectés, cliquetis.
 * Phase 4 : ambiance (vent, craquements), cœur, guitare du menu.
 */
import * as THREE from 'three';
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
  private reverbIn: GainNode | null = null;
  private noise: AudioBuffer | null = null;
  private volume: number;
  /** 0 = extérieur sec, 1 = souterrain très réverbérant. */
  private reverbAmount = 0.25;

  private readonly listenerPos = new THREE.Vector3();
  private readonly listenerRight = new THREE.Vector3(1, 0, 0);
  private readonly tmp = new THREE.Vector3();

  constructor(volume: number) {
    this.volume = volume;
  }

  get ready(): boolean {
    return this.ctx !== null;
  }

  /** Doit être appelé depuis un geste utilisateur (politique autoplay). */
  resume(): void {
    if (!this.ctx) {
      const ctx = new AudioContext();
      this.ctx = ctx;
      this.master = ctx.createGain();
      this.master.gain.value = this.volume;
      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = -14;
      comp.ratio.value = 4;
      this.master.connect(comp).connect(ctx.destination);
      const len = ctx.sampleRate * 2;
      this.noise = ctx.createBuffer(1, len, ctx.sampleRate);
      const d = this.noise.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
      // Réverbération : réponse impulsionnelle stéréo synthétique (bruit à décroissance exponentielle).
      const conv = ctx.createConvolver();
      const irLen = Math.floor(ctx.sampleRate * 2.4);
      const ir = ctx.createBuffer(2, irLen, ctx.sampleRate);
      for (let c = 0; c < 2; c++) {
        const ch = ir.getChannelData(c);
        for (let i = 0; i < irLen; i++) ch[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / irLen, 3.2);
      }
      conv.buffer = ir;
      this.reverbIn = ctx.createGain();
      this.reverbIn.gain.value = this.reverbAmount;
      this.reverbIn.connect(conv).connect(this.master);
    }
    if (this.ctx.state === 'suspended') void this.ctx.resume();
  }

  setVolume(v: number): void {
    this.volume = v;
    if (this.master && this.ctx) this.master.gain.setTargetAtTime(v, this.ctx.currentTime, 0.05);
  }

  setReverb(amount: number): void {
    this.reverbAmount = amount;
    if (this.reverbIn && this.ctx) this.reverbIn.gain.setTargetAtTime(amount, this.ctx.currentTime, 0.5);
  }

  /** Position/orientation de l'auditeur (caméra), à appeler chaque frame. */
  setListener(camera: THREE.Camera): void {
    this.listenerPos.copy(camera.position);
    this.listenerRight.set(1, 0, 0).applyQuaternion(camera.quaternion);
  }

  // ------------------------------------------------------------------ routage

  /** Crée la sortie d'un son : gain → panoramique → master (+ envoi réverb). */
  private out(pos: THREE.Vector3 | null, gain: number, maxDist = 40, wet = 1): GainNode | null {
    const ctx = this.ctx;
    if (!ctx || !this.master || !this.reverbIn) return null;
    const g = ctx.createGain();
    let level = gain;
    let pan = 0;
    if (pos) {
      this.tmp.subVectors(pos, this.listenerPos);
      const d = this.tmp.length();
      if (d > maxDist) return null;
      level *= 1 / (1 + d * 0.18) * Math.max(0, 1 - d / maxDist);
      pan = d > 0.01 ? THREE.MathUtils.clamp(this.tmp.dot(this.listenerRight) / d, -1, 1) * 0.85 : 0;
    }
    g.gain.value = level;
    const p = ctx.createStereoPanner();
    p.pan.value = pan;
    g.connect(p);
    p.connect(this.master);
    if (wet > 0) {
      const send = ctx.createGain();
      send.gain.value = wet;
      p.connect(send).connect(this.reverbIn);
    }
    return g;
  }

  private noiseBurst(dest: AudioNode, t: number, dur: number, type: BiquadFilterType, freq: number, q: number, peak: number, rate = 1): void {
    const ctx = this.ctx!;
    const src = ctx.createBufferSource();
    src.buffer = this.noise;
    src.playbackRate.value = rate;
    const f = ctx.createBiquadFilter();
    f.type = type;
    f.frequency.value = freq;
    f.Q.value = q;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(peak, t + 0.004);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(f).connect(g).connect(dest);
    src.start(t, Math.random() * 1.5);
    src.stop(t + dur + 0.05);
  }

  private tone(dest: AudioNode, t: number, dur: number, type: OscillatorType, f0: number, f1: number, peak: number): void {
    const ctx = this.ctx!;
    const o = ctx.createOscillator();
    o.type = type;
    o.frequency.setValueAtTime(f0, t);
    o.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t + dur);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(peak, t + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g).connect(dest);
    o.start(t);
    o.stop(t + dur + 0.05);
  }

  // ------------------------------------------------------------------ joueur

  /** Pas : bruit filtré dont le timbre dépend de la surface. */
  footstep(surface: SurfaceType, loudness: number): void {
    const o = this.out(null, 0.05 + loudness * 0.22, 0, 0.25);
    if (!o) return;
    const [type, freq, q, dur] = STEP_TIMBRE[surface];
    const t = this.ctx!.currentTime;
    this.noiseBurst(o, t, dur + (surface === 'water' ? 0.1 : 0), type, freq * (0.9 + Math.random() * 0.2), q, 1, 0.8 + Math.random() * 0.4);
    if (surface === 'water') this.tone(o, t + 0.02, 0.12, 'sine', 900 + Math.random() * 300, 400, 0.15);
  }

  /** Détonation : claquement + corps grave + queue réverbérée. */
  gunshot(pos: THREE.Vector3 | null = null): void {
    const o = this.out(pos, 0.9, 90, 1.6);
    if (!o) return;
    const t = this.ctx!.currentTime;
    this.noiseBurst(o, t, 0.06, 'highpass', 1800, 0.7, 1.2);
    this.noiseBurst(o, t, 0.35, 'lowpass', 900, 0.8, 0.9, 0.6);
    this.tone(o, t, 0.18, 'sine', 140, 45, 1.0);
  }

  dryFire(): void {
    const o = this.out(null, 0.3, 0, 0.1);
    if (!o) return;
    this.noiseBurst(o, this.ctx!.currentTime, 0.04, 'bandpass', 3500, 6, 1);
  }

  reload(): void {
    const o = this.out(null, 0.35, 0, 0.1);
    if (!o) return;
    const t = this.ctx!.currentTime;
    this.noiseBurst(o, t, 0.05, 'bandpass', 2200, 5, 1);
    this.noiseBurst(o, t + 0.55, 0.06, 'bandpass', 1600, 4, 1);
    this.noiseBurst(o, t + 0.85, 0.05, 'bandpass', 3000, 6, 1.2);
  }

  swing(): void {
    const o = this.out(null, 0.18, 0, 0.1);
    if (!o) return;
    const ctx = this.ctx!;
    const t = ctx.currentTime;
    const src = ctx.createBufferSource();
    src.buffer = this.noise;
    const f = ctx.createBiquadFilter();
    f.type = 'bandpass';
    f.Q.value = 1.5;
    f.frequency.setValueAtTime(500, t);
    f.frequency.exponentialRampToValueAtTime(2500, t + 0.18);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(1, t + 0.08);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.22);
    src.connect(f).connect(g).connect(o);
    src.start(t);
    src.stop(t + 0.3);
  }

  /** Impact sourd (coup, brique, balle dans un corps). */
  thud(pos: THREE.Vector3 | null, strength = 1): void {
    const o = this.out(pos, 0.5 * strength, 40, 0.5);
    if (!o) return;
    const t = this.ctx!.currentTime;
    this.tone(o, t, 0.16, 'sine', 160, 55, 1);
    this.noiseBurst(o, t, 0.09, 'lowpass', 1200, 0.7, 0.6);
  }

  /** Impact de balle sur décor (ricochet). */
  ricochet(pos: THREE.Vector3): void {
    const o = this.out(pos, 0.35, 50, 0.6);
    if (!o) return;
    const t = this.ctx!.currentTime;
    this.noiseBurst(o, t, 0.05, 'bandpass', 2800, 2, 1);
    if (Math.random() < 0.4) this.tone(o, t + 0.01, 0.25, 'sine', 2400 + Math.random() * 1200, 1200, 0.18);
  }

  /** Verre qui éclate : éclats aigus aléatoires. */
  glass(pos: THREE.Vector3): void {
    const o = this.out(pos, 0.6, 60, 0.8);
    if (!o) return;
    const t = this.ctx!.currentTime;
    this.noiseBurst(o, t, 0.25, 'highpass', 3500, 0.8, 1);
    for (let i = 0; i < 7; i++) {
      this.tone(o, t + Math.random() * 0.18, 0.08 + Math.random() * 0.15, 'triangle', 2500 + Math.random() * 4000, 2000, 0.12);
    }
  }

  /** Embrasement du cocktail Molotov. */
  ignite(pos: THREE.Vector3): void {
    const o = this.out(pos, 0.7, 50, 0.6);
    if (!o) return;
    const ctx = this.ctx!;
    const t = ctx.currentTime;
    const src = ctx.createBufferSource();
    src.buffer = this.noise;
    const f = ctx.createBiquadFilter();
    f.type = 'lowpass';
    f.frequency.setValueAtTime(300, t);
    f.frequency.exponentialRampToValueAtTime(2200, t + 0.35);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(1, t + 0.2);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 1.4);
    src.connect(f).connect(g).connect(o);
    src.start(t);
    src.stop(t + 1.5);
  }

  /** Crépitement du feu (appelé périodiquement tant qu'il brûle). */
  crackle(pos: THREE.Vector3): void {
    const o = this.out(pos, 0.25, 30, 0.3);
    if (!o) return;
    const t = this.ctx!.currentTime;
    for (let i = 0; i < 4; i++) this.noiseBurst(o, t + Math.random() * 0.3, 0.02, 'bandpass', 1500 + Math.random() * 2500, 3, 0.8);
  }

  pickup(): void {
    const o = this.out(null, 0.2, 0, 0.1);
    if (!o) return;
    const t = this.ctx!.currentTime;
    this.noiseBurst(o, t, 0.08, 'bandpass', 1200, 2, 1);
    this.tone(o, t + 0.03, 0.15, 'sine', 660, 640, 0.3);
  }

  craft(): void {
    const o = this.out(null, 0.25, 0, 0.1);
    if (!o) return;
    const t = this.ctx!.currentTime;
    for (let i = 0; i < 3; i++) this.noiseBurst(o, t + i * 0.12, 0.07, 'bandpass', 900 + i * 300, 2, 1);
  }

  hurt(): void {
    const o = this.out(null, 0.5, 0, 0.2);
    if (!o) return;
    const t = this.ctx!.currentTime;
    this.tone(o, t, 0.25, 'sawtooth', 210, 120, 0.25);
    this.noiseBurst(o, t, 0.12, 'lowpass', 700, 1, 0.6);
  }

  // ------------------------------------------------------------------ infectés

  /** Cri du rôdeur qui repère sa proie : formants rauques montants. */
  scream(pos: THREE.Vector3): void {
    const o = this.out(pos, 0.7, 70, 0.9);
    if (!o) return;
    const ctx = this.ctx!;
    const t = ctx.currentTime;
    const osc = ctx.createOscillator();
    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(220, t);
    osc.frequency.linearRampToValueAtTime(420 + Math.random() * 80, t + 0.25);
    osc.frequency.linearRampToValueAtTime(260, t + 0.9);
    const shaper = ctx.createWaveShaper();
    const curve = new Float32Array(256);
    for (let i = 0; i < 256; i++) {
      const x = (i / 255) * 2 - 1;
      curve[i] = Math.tanh(x * 4);
    }
    shaper.curve = curve;
    const f = ctx.createBiquadFilter();
    f.type = 'bandpass';
    f.frequency.value = 1100;
    f.Q.value = 2;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(0.5, t + 0.08);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 1.0);
    osc.connect(shaper).connect(f).connect(g).connect(o);
    this.noiseBurst(o, t, 0.9, 'bandpass', 1800, 1.2, 0.35);
    osc.start(t);
    osc.stop(t + 1.05);
  }

  /** Râle bas des rôdeurs en patrouille. */
  growl(pos: THREE.Vector3): void {
    const o = this.out(pos, 0.35, 25, 0.4);
    if (!o) return;
    const t = this.ctx!.currentTime;
    this.tone(o, t, 0.6, 'sawtooth', 90 + Math.random() * 30, 70, 0.25);
    this.noiseBurst(o, t, 0.6, 'bandpass', 500, 3, 0.4, 0.5);
  }

  /** Cliquetis organique du traqueur (écholocalisation) : rafale de clics secs. */
  click(pos: THREE.Vector3): void {
    const o = this.out(pos, 0.75, 35, 0.7);
    if (!o) return;
    const t = this.ctx!.currentTime;
    const n = 4 + Math.floor(Math.random() * 5);
    for (let i = 0; i < n; i++) {
      const tt = t + i * (0.045 + Math.random() * 0.03);
      this.noiseBurst(o, tt, 0.018, 'bandpass', 2200 + Math.random() * 900, 9, 1.4);
      this.tone(o, tt, 0.03, 'square', 380 + Math.random() * 120, 200, 0.12);
    }
  }
}
