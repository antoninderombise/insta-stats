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
      this.startAmbience();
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

  // ================================================================== ambiances

  private ambWind: GainNode | null = null;
  private ambWindFilter: BiquadFilterNode | null = null;
  private ambRoom: GainNode | null = null;
  private musicBus: GainNode | null = null;
  private readonly loops: { gain: GainNode; pan: StereoPannerNode; pos: THREE.Vector3; level: number; maxDist: number; stop: () => void }[] = [];
  private outdoor = 1;
  private windPhase = 0;
  private birdTimer = 4;
  private dripTimer = 1;
  private creakTimer = 12;
  private beatTimer = 0;
  private musicTarget = 0;
  private musicNext = 0;
  private musicStep = 0;
  private readonly pluckCache = new Map<number, AudioBuffer>();

  /** Boucles continues : vent (extérieur) et grondement sourd (souterrain). */
  private startAmbience(): void {
    const ctx = this.ctx!;
    const loopNoise = (rate: number) => {
      const src = ctx.createBufferSource();
      src.buffer = this.noise;
      src.loop = true;
      src.playbackRate.value = rate;
      src.start();
      return src;
    };
    // Vent : bruit filtré dont la coupure ondule lentement (rafales).
    this.ambWindFilter = ctx.createBiquadFilter();
    this.ambWindFilter.type = 'lowpass';
    this.ambWindFilter.frequency.value = 420;
    this.ambWindFilter.Q.value = 0.8;
    this.ambWind = ctx.createGain();
    this.ambWind.gain.value = 0;
    loopNoise(0.5).connect(this.ambWindFilter).connect(this.ambWind).connect(this.master!);
    // Feuillage : souffle aigu très léger.
    const leaves = ctx.createBiquadFilter();
    leaves.type = 'bandpass';
    leaves.frequency.value = 5200;
    leaves.Q.value = 0.6;
    const leavesGain = ctx.createGain();
    leavesGain.gain.value = 0.05;
    loopNoise(1).connect(leaves).connect(leavesGain).connect(this.ambWind);
    // Souterrain : bourdonnement grave + rumeur lointaine.
    this.ambRoom = ctx.createGain();
    this.ambRoom.gain.value = 0;
    this.ambRoom.connect(this.master!);
    const send = ctx.createGain();
    send.gain.value = 0.6;
    this.ambRoom.connect(send).connect(this.reverbIn!);
    for (const [f, a] of [
      [48, 0.05],
      [72.5, 0.025],
    ]) {
      const o = ctx.createOscillator();
      o.frequency.value = f;
      const g = ctx.createGain();
      g.gain.value = a;
      o.connect(g).connect(this.ambRoom);
      o.start();
    }
    const rumble = ctx.createBiquadFilter();
    rumble.type = 'lowpass';
    rumble.frequency.value = 160;
    const rg = ctx.createGain();
    rg.gain.value = 0.35;
    loopNoise(0.3).connect(rumble).connect(rg).connect(this.ambRoom);
    // Bus musique (guitare) avec beaucoup de réverbération.
    this.musicBus = ctx.createGain();
    this.musicBus.gain.value = 0;
    this.musicBus.connect(this.master!);
    const mSend = ctx.createGain();
    mSend.gain.value = 0.55;
    this.musicBus.connect(mSend).connect(this.reverbIn!);
    this.setAmbience(this.outdoor);
  }

  /** 1 = plein air (vent, oiseaux), 0 = intérieur souterrain (bourdon, gouttes). */
  setAmbience(outdoor: number): void {
    this.outdoor = outdoor;
    if (!this.ctx || !this.ambWind || !this.ambRoom) return;
    const t = this.ctx.currentTime;
    this.ambWind.gain.setTargetAtTime(0.11 * outdoor + 0.015, t, 1.5);
    this.ambRoom.gain.setTargetAtTime(0.6 * (1 - outdoor), t, 1.5);
  }

  /** Volume cible de la guitare (menu, victoire) ; 0 = fondu de sortie. */
  setMusic(level: number): void {
    this.musicTarget = level;
    if (!this.ctx || !this.musicBus) return;
    this.musicBus.gain.setTargetAtTime(level, this.ctx.currentTime, level > 0 ? 1.2 : 2.0);
    if (level > 0 && this.musicNext < this.ctx.currentTime) this.musicNext = this.ctx.currentTime + 0.2;
  }

  /**
   * Mise à jour par frame : sons d'ambiance aléatoires, battements de cœur,
   * séquenceur de guitare, spatialisation des boucles positionnelles.
   * @param tension 0..1 (menace, vie basse) ; `drips` = sources de gouttes proches.
   */
  update(dt: number, tension: number, drips: THREE.Vector3[] | null, playing: boolean): void {
    const ctx = this.ctx;
    if (!ctx || ctx.state !== 'running') return;
    const t = ctx.currentTime;

    // Rafales de vent
    this.windPhase += dt;
    if (this.ambWindFilter) {
      const gust = 0.5 + 0.5 * Math.sin(this.windPhase * 0.23) * Math.sin(this.windPhase * 0.071 + 1.3);
      this.ambWindFilter.frequency.setTargetAtTime(260 + gust * 700, t, 0.3);
    }

    if (playing) {
      // Oiseaux et corbeaux (dehors, quand rien ne presse)
      this.birdTimer -= dt;
      if (this.birdTimer <= 0) {
        this.birdTimer = 5 + Math.random() * 11;
        if (this.outdoor > 0.5 && tension < 0.3) {
          if (Math.random() < 0.35) this.crow();
          else this.bird();
        }
      }
      // Gouttes d'eau (souterrain)
      this.dripTimer -= dt;
      if (this.dripTimer <= 0 && drips && drips.length) {
        this.dripTimer = 0.25 + Math.random() * 0.9;
        const d = drips[Math.floor(Math.random() * drips.length)];
        this.drip(d);
      }
      // Craquements lointains de structure (tension sourde)
      this.creakTimer -= dt;
      if (this.creakTimer <= 0) {
        this.creakTimer = 14 + Math.random() * 20;
        this.creak();
      }
      // Battements de cœur
      if (tension > 0.25) {
        this.beatTimer -= dt;
        if (this.beatTimer <= 0) {
          const bpm = 62 + tension * 70;
          this.beatTimer = 60 / bpm;
          this.heartbeat(Math.min(1, (tension - 0.2) * 1.4));
        }
      } else this.beatTimer = 0;
    }

    // Guitare : programmation avec anticipation (horloge audio précise)
    if (this.musicTarget > 0.001) {
      while (this.musicNext < t + 0.4) this.scheduleMusicStep();
    }

    // Boucles positionnelles (groupe électrogène, moteur du camion)
    for (const l of this.loops) {
      this.tmp.subVectors(l.pos, this.listenerPos);
      const d = this.tmp.length();
      const lvl = d > l.maxDist ? 0 : (l.level / (1 + d * 0.15)) * (1 - d / l.maxDist);
      l.gain.gain.setTargetAtTime(lvl, t, 0.1);
      l.pan.pan.setTargetAtTime(d > 0.01 ? THREE.MathUtils.clamp(this.tmp.dot(this.listenerRight) / d, -1, 1) * 0.8 : 0, t, 0.1);
    }
  }

  // ------------------------------------------------------------------ sons d'ambiance

  private bird(): void {
    this.tmp.set((Math.random() - 0.5) * 40, 8, (Math.random() - 0.5) * 40).add(this.listenerPos);
    const o = this.out(this.tmp, 0.18, 60, 0.4);
    if (!o) return;
    const t = this.ctx!.currentTime;
    const n = 2 + Math.floor(Math.random() * 4);
    const base = 2800 + Math.random() * 1500;
    for (let i = 0; i < n; i++) {
      const tt = t + i * (0.09 + Math.random() * 0.06);
      this.tone(o, tt, 0.07, 'sine', base * (1 + Math.random() * 0.3), base * 0.7, 0.35);
    }
  }

  private crow(): void {
    this.tmp.set((Math.random() - 0.5) * 60, 14, (Math.random() - 0.5) * 60).add(this.listenerPos);
    const o = this.out(this.tmp, 0.25, 80, 0.8);
    if (!o) return;
    const ctx = this.ctx!;
    const t = ctx.currentTime;
    for (let i = 0; i < 2 + Math.floor(Math.random() * 2); i++) {
      const tt = t + i * 0.42;
      const osc = ctx.createOscillator();
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(520, tt);
      osc.frequency.linearRampToValueAtTime(430, tt + 0.25);
      const f = ctx.createBiquadFilter();
      f.type = 'bandpass';
      f.frequency.value = 1300;
      f.Q.value = 3;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, tt);
      g.gain.linearRampToValueAtTime(0.5, tt + 0.03);
      g.gain.exponentialRampToValueAtTime(0.0001, tt + 0.3);
      osc.connect(f).connect(g).connect(o);
      osc.start(tt);
      osc.stop(tt + 0.32);
    }
  }

  private drip(pos: THREE.Vector3): void {
    const o = this.out(pos, 0.22, 28, 1.6);
    if (!o) return;
    const t = this.ctx!.currentTime;
    const f = 900 + Math.random() * 1400;
    this.tone(o, t, 0.09, 'sine', f, f * 1.9, 0.6);
  }

  private creak(): void {
    this.tmp.set((Math.random() - 0.5) * 50, 6, (Math.random() - 0.5) * 50).add(this.listenerPos);
    const o = this.out(this.tmp, 0.18, 80, 1.4);
    if (!o) return;
    const ctx = this.ctx!;
    const t = ctx.currentTime;
    const osc = ctx.createOscillator();
    osc.type = 'sawtooth';
    const f0 = 70 + Math.random() * 60;
    osc.frequency.setValueAtTime(f0, t);
    osc.frequency.linearRampToValueAtTime(f0 * 1.35, t + 1.6);
    const f = ctx.createBiquadFilter();
    f.type = 'bandpass';
    f.frequency.value = 700;
    f.Q.value = 6;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(0.5, t + 0.5);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 1.8);
    osc.connect(f).connect(g).connect(o);
    osc.start(t);
    osc.stop(t + 1.9);
  }

  /** Battement de cœur sourd (« lub-dub »), intensité 0..1. */
  private heartbeat(intensity: number): void {
    const o = this.out(null, 0.25 + intensity * 0.45, 0, 0.05);
    if (!o) return;
    const t = this.ctx!.currentTime;
    this.tone(o, t, 0.16, 'sine', 62, 38, 1);
    this.tone(o, t + 0.2, 0.14, 'sine', 55, 34, 0.6);
  }

  /** Accord dissonant qui enfle quand le joueur est repéré. */
  sting(): void {
    const o = this.out(null, 0.22, 0, 0.9);
    if (!o) return;
    const ctx = this.ctx!;
    const t = ctx.currentTime;
    for (const f of [146.8, 155.6, 220, 311.1]) {
      const osc = ctx.createOscillator();
      osc.type = 'sawtooth';
      osc.frequency.value = f * (1 + (Math.random() - 0.5) * 0.004);
      const filt = ctx.createBiquadFilter();
      filt.type = 'lowpass';
      filt.frequency.setValueAtTime(400, t);
      filt.frequency.exponentialRampToValueAtTime(2400, t + 0.5);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.linearRampToValueAtTime(0.18, t + 0.45);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 2.4);
      osc.connect(filt).connect(g).connect(o);
      osc.start(t);
      osc.stop(t + 2.5);
    }
  }

  // ------------------------------------------------------------------ guitare (Karplus-Strong)

  /** Corde pincée synthétisée hors ligne (mise en cache par note MIDI). */
  private pluck(midi: number): AudioBuffer {
    const hit = this.pluckCache.get(midi);
    if (hit) return hit;
    const ctx = this.ctx!;
    const sr = ctx.sampleRate;
    const freq = 440 * Math.pow(2, (midi - 69) / 12);
    const len = Math.floor(sr * 4.5);
    const buf = ctx.createBuffer(1, len, sr);
    const out = buf.getChannelData(0);
    const N = sr / freq;
    const n0 = Math.floor(N);
    const frac = N - n0;
    const line = new Float32Array(n0 + 2);
    // Excitation : bruit adouci (attaque au doigt, pas au médiator).
    let prev = 0;
    for (let i = 0; i < line.length; i++) {
      const r = Math.random() * 2 - 1;
      prev = prev * 0.55 + r * 0.45;
      line[i] = prev;
    }
    const decay = 0.9965 - Math.max(0, midi - 60) * 0.0004;
    let idx = 0;
    let last = 0;
    for (let i = 0; i < len; i++) {
      const a = line[idx];
      const b = line[(idx + 1) % line.length];
      const v = a + (b - a) * frac;
      out[i] = v;
      const nv = decay * 0.5 * (v + last);
      last = v;
      line[idx] = nv;
      idx = (idx + 1) % line.length;
    }
    // Fondu de fin pour éviter un clic.
    for (let i = len - 2000; i < len; i++) out[i] *= (len - i) / 2000;
    this.pluckCache.set(midi, buf);
    return buf;
  }

  private playNote(midi: number, when: number, vel: number, pan: number): void {
    const ctx = this.ctx!;
    const src = ctx.createBufferSource();
    src.buffer = this.pluck(midi);
    // Caisse de résonance : bosse vers 220 Hz, aigus adoucis.
    const body = ctx.createBiquadFilter();
    body.type = 'peaking';
    body.frequency.value = 220;
    body.Q.value = 1.2;
    body.gain.value = 5;
    const tone = ctx.createBiquadFilter();
    tone.type = 'lowpass';
    tone.frequency.value = 3200;
    const g = ctx.createGain();
    g.gain.value = vel * 0.32;
    const p = ctx.createStereoPanner();
    p.pan.value = pan;
    src.connect(body).connect(tone).connect(g).connect(p).connect(this.musicBus!);
    src.start(when);
    src.stop(when + 4.4);
  }

  /**
   * Arpège en 6/8, mélancolique (la mineur) : basse, puis doigté
   * descendant / montant sur trois cordes, et une note de mélodie éparse.
   */
  private scheduleMusicStep(): void {
    const eighth = 0.38;
    const chords: [number, number[], number | null][] = [
      [45, [57, 60, 64], 76], // la m
      [41, [57, 60, 65], 74], // fa maj7
      [43, [55, 60, 64], 72], // do / sol
      [40, [55, 59, 62], 71], // mi m7
      [38, [57, 60, 65], 69], // ré m9
      [41, [57, 60, 64], 72], // fa maj7 (sans fondamentale aiguë)
      [40, [56, 59, 64], 71], // mi (tierce majeure : tension)
      [45, [57, 60, 64], null], // la m (résolution)
    ];
    const pattern = [-1, 0, 1, 2, 1, 0];
    const bar = Math.floor(this.musicStep / 6) % chords.length;
    const step = this.musicStep % 6;
    const [bass, upper, melody] = chords[bar];
    const when = this.musicNext + (Math.random() - 0.5) * 0.015;
    const v = 0.75 + Math.random() * 0.2;
    if (step === 0) {
      this.playNote(bass, when, 1.0, -0.2);
      // Mélodie une mesure sur deux, légèrement retardée (rubato).
      if (melody && Math.floor(this.musicStep / 6) % 2 === 0) this.playNote(melody, when + 0.05, 0.75, 0.25);
    } else {
      const i = pattern[step];
      this.playNote(upper[i], when, v * (step === 3 ? 0.9 : 0.7), (i - 1) * 0.3);
    }
    // Ralenti à la fin de chaque cycle de huit mesures.
    const lastBar = bar === chords.length - 1;
    this.musicNext += eighth * (lastBar ? 1.25 : 1);
    this.musicStep++;
  }

  // ------------------------------------------------------------------ boucles positionnelles

  /** Boucle de moteur (groupe électrogène, camion) placée dans le monde. */
  engineLoop(pos: THREE.Vector3, baseHz: number, level: number, maxDist = 45): () => void {
    const ctx = this.ctx;
    if (!ctx || !this.master || !this.reverbIn) return () => undefined;
    const gain = ctx.createGain();
    gain.gain.value = 0;
    const pan = ctx.createStereoPanner();
    gain.connect(pan).connect(this.master);
    const send = ctx.createGain();
    send.gain.value = 0.5;
    pan.connect(send).connect(this.reverbIn);
    const osc = ctx.createOscillator();
    osc.type = 'sawtooth';
    osc.frequency.value = baseHz;
    const lfo = ctx.createOscillator();
    lfo.frequency.value = baseHz / 4;
    const lfoGain = ctx.createGain();
    lfoGain.gain.value = baseHz * 0.08;
    lfo.connect(lfoGain).connect(osc.frequency);
    const filt = ctx.createBiquadFilter();
    filt.type = 'lowpass';
    filt.frequency.value = baseHz * 6;
    const og = ctx.createGain();
    og.gain.value = 0.35;
    osc.connect(filt).connect(og).connect(gain);
    const nsrc = ctx.createBufferSource();
    nsrc.buffer = this.noise;
    nsrc.loop = true;
    const nf = ctx.createBiquadFilter();
    nf.type = 'bandpass';
    nf.frequency.value = baseHz * 9;
    nf.Q.value = 1.5;
    const ng = ctx.createGain();
    ng.gain.value = 0.5;
    nsrc.connect(nf).connect(ng).connect(gain);
    osc.start();
    lfo.start();
    nsrc.start();
    const entry = { gain, pan, pos: pos.clone(), level, maxDist, stop: () => undefined as void };
    entry.stop = () => {
      const t = ctx.currentTime;
      gain.gain.setTargetAtTime(0, t, 0.3);
      osc.stop(t + 1.5);
      lfo.stop(t + 1.5);
      nsrc.stop(t + 1.5);
      const i = this.loops.indexOf(entry);
      if (i >= 0) this.loops.splice(i, 1);
    };
    this.loops.push(entry);
    return entry.stop;
  }

  stopLoops(): void {
    for (const l of [...this.loops]) l.stop();
  }

  // ------------------------------------------------------------------ événements de mission

  /** Lanceur à tirette puis démarrage du moteur. */
  generatorStart(pos: THREE.Vector3): void {
    const o = this.out(pos, 0.6, 50, 0.6);
    if (!o) return;
    const t = this.ctx!.currentTime;
    for (let i = 0; i < 2; i++) {
      this.noiseBurst(o, t + i * 0.7, 0.35, 'bandpass', 600, 2, 0.8, 0.6);
      this.tone(o, t + i * 0.7 + 0.05, 0.4, 'sawtooth', 40, 70, 0.4);
    }
    this.tone(o, t + 1.45, 0.6, 'sawtooth', 35, 95, 0.6);
    this.noiseBurst(o, t + 1.45, 0.5, 'lowpass', 900, 1, 0.9);
  }

  /** Rideau métallique qui s'enroule (cliquetis répétés). */
  shutter(pos: THREE.Vector3, duration: number): void {
    const o = this.out(pos, 0.45, 60, 0.9);
    if (!o) return;
    const t = this.ctx!.currentTime;
    for (let tt = 0; tt < duration; tt += 0.11 + Math.random() * 0.05) {
      this.noiseBurst(o, t + tt, 0.05, 'bandpass', 1400 + Math.random() * 900, 4, 0.5);
    }
    this.tone(o, t, duration, 'sawtooth', 55, 52, 0.12);
  }

  /** Grésillement radio + bips. */
  radio(pos: THREE.Vector3): void {
    const o = this.out(pos, 0.5, 30, 0.3);
    if (!o) return;
    const t = this.ctx!.currentTime;
    this.noiseBurst(o, t, 1.2, 'bandpass', 2600, 0.8, 0.6, 1.4);
    for (let i = 0; i < 6; i++) this.tone(o, t + 1.3 + i * 0.16, i % 3 === 2 ? 0.28 : 0.09, 'sine', 1180, 1180, 0.35);
    this.noiseBurst(o, t + 2.6, 2.2, 'bandpass', 1400, 0.6, 0.35, 0.8);
  }

  /** Portail grillagé qui grince en s'ouvrant. */
  gate(pos: THREE.Vector3): void {
    const o = this.out(pos, 0.5, 50, 0.8);
    if (!o) return;
    const ctx = this.ctx!;
    const t = ctx.currentTime;
    const osc = ctx.createOscillator();
    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(180, t);
    osc.frequency.linearRampToValueAtTime(260, t + 0.8);
    osc.frequency.linearRampToValueAtTime(150, t + 1.8);
    const f = ctx.createBiquadFilter();
    f.type = 'bandpass';
    f.frequency.value = 1600;
    f.Q.value = 8;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(0.4, t + 0.2);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 2.0);
    osc.connect(f).connect(g).connect(o);
    osc.start(t);
    osc.stop(t + 2.1);
    this.noiseBurst(o, t + 1.9, 0.15, 'lowpass', 900, 1, 0.8);
  }

  /** Klaxon du camion de secours. */
  horn(pos: THREE.Vector3): void {
    const o = this.out(pos, 0.5, 120, 1.2);
    if (!o) return;
    const t = this.ctx!.currentTime;
    for (const [s, d] of [
      [0, 0.35],
      [0.5, 0.9],
    ]) {
      this.tone(o, t + s, d, 'sawtooth', 233, 231, 0.35);
      this.tone(o, t + s, d, 'sawtooth', 294, 292, 0.3);
    }
  }
}
