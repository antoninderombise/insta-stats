/**
 * Déroulement de la partie : objectifs guidés, déclencheurs de zone,
 * interactions scénarisées (groupe électrogène, radio), siège final,
 * extraction, points de passage et statistiques de fin de partie.
 *
 * Le gestionnaire ne connaît le reste du jeu qu'à travers `MissionContext`
 * (pas de dépendance au HUD ni au DOM).
 */
import * as THREE from 'three';
import type { LevelInfo } from '../world/LevelBuilder';
import type { AudioEngine } from '../core/AudioEngine';
import type { EnemyManager, Enemy, NoiseBus, SpawnDef } from './EnemyAI';

export interface RunStats {
  startTime: number;
  stealthKills: number;
  combatKills: number;
  resourcesFound: number;
  deaths: number;
}

export function newRunStats(): RunStats {
  return { startTime: performance.now(), stealthKills: 0, combatKills: 0, resourcesFound: 0, deaths: 0 };
}

export type MissionStep = 'avenue' | 'generator' | 'shutter' | 'radio' | 'hold' | 'extract' | 'done';

export interface MissionContext {
  level: LevelInfo;
  player: { readonly position: THREE.Vector3; readonly alive: boolean };
  enemies: EnemyManager;
  noise: NoiseBus;
  audio: AudioEngine;
  setObjective(text: string): void;
  toast(text: string): void;
  zoneCard(title: string, subtitle: string): void;
  /** Enregistre le point de passage n (index dans level.checkpoints). */
  checkpoint(index: number): void;
  victory(): void;
}

export interface Interaction {
  label: string;
  use: () => void;
}

/** Durée du siège avant l'arrivée du camion (s). */
export const HOLD_DURATION = 45;
const SHUTTER_DELAY = 3;
const SHUTTER_TIME = 9;

const v = (x: number, z: number) => new THREE.Vector3(x, 0, z);

export class ObjectiveManager {
  step: MissionStep = 'avenue';
  private t = 0;
  private generatorOn = false;
  private generatorT = 0;
  private noiseTimer = 0;
  private shutterH = 0;
  private holdT = 0;
  private wave = 0;
  private huntTimer = 0;
  private gateT = -1;
  private horde: Enemy[] = [];
  private stopGenerator: (() => void) | null = null;
  private stopTruck: (() => void) | null = null;
  private lastObjective = '';

  constructor(private readonly ctx: MissionContext) {}

  /** Remet le monde dans l'état cohérent avec le point de passage n. */
  reset(checkpoint: number): void {
    const { parking, hospital } = this.ctx.level;
    this.stopGenerator?.();
    this.stopTruck?.();
    this.stopGenerator = this.stopTruck = null;
    this.horde = [];
    this.t = this.holdT = this.wave = this.huntTimer = 0;
    this.gateT = -1;
    this.lastObjective = '';

    const powered = checkpoint >= 2;
    this.generatorOn = powered;
    this.generatorT = powered ? 99 : 0;
    this.noiseTimer = 0;
    this.shutterH = powered ? parking.shutter.height : 0;
    this.applyShutter();
    this.applyPower(powered ? 1 : 0);
    if (powered) this.startGeneratorLoop();

    // Portail fermé, camion éteint.
    for (const leaf of hospital.gate.leaves) leaf.rotation.y = 0;
    hospital.gate.collider.minY = 0;
    hospital.gate.collider.maxY = 2.6;
    for (const l of hospital.truck.lamps) (l.material as THREE.MeshStandardMaterial).emissiveIntensity = 0;
    (hospital.radio.led.material as THREE.MeshStandardMaterial).emissiveIntensity = checkpoint >= 3 ? 3 : 0.15;

    this.step = (['avenue', 'generator', 'radio', 'hold'] as MissionStep[])[checkpoint] ?? 'avenue';
    this.refreshObjective(true);
  }

  /** Interaction scénarisée disponible devant le joueur (prioritaire sur le butin). */
  interaction(pos: THREE.Vector3): Interaction | null {
    const { parking, hospital } = this.ctx.level;
    if (this.step === 'generator' && !this.generatorOn && dist2(pos, parking.generator.pos) < 2.2 * 2.2) {
      return { label: 'Démarrer le groupe électrogène', use: () => this.startGenerator() };
    }
    if (this.step === 'radio' && dist2(pos, hospital.radio.pos) < 2.0 * 2.0) {
      return { label: 'Appeler les secours à la radio', use: () => this.useRadio() };
    }
    return null;
  }

  update(dt: number): void {
    const ctx = this.ctx;
    const p = ctx.player.position;
    const { parking, hospital } = ctx.level;
    this.t += dt;

    // --- Groupe électrogène et rideau ------------------------------------------------
    if (this.generatorOn) {
      this.generatorT += dt;
      // Vibration du moteur, voyant allumé, néons qui s'allument en clignotant.
      parking.generator.body.position.set((Math.random() - 0.5) * 0.008, (Math.random() - 0.5) * 0.006, 0);
      const warm = Math.min(1, Math.max(0, (this.generatorT - 1.5) / 2.5));
      const flicker = warm < 1 ? (Math.random() < 0.35 ? 0.1 : 1) : Math.random() < 0.004 ? 0.4 : 1;
      this.applyPower(warm * flicker);
      // Le moteur fait du bruit : les infectés viennent voir (diversion).
      if (this.generatorT < 45) {
        this.noiseTimer -= dt;
        if (this.noiseTimer <= 0) {
          this.noiseTimer = 3.5;
          ctx.noise.emit(parking.generator.pos, 26, 'impact', false);
        }
      }
      if (this.generatorT > SHUTTER_DELAY && this.shutterH < parking.shutter.height) {
        if (this.shutterH === 0) ctx.audio.shutter(parking.shutter.mesh.position, SHUTTER_TIME);
        this.shutterH = Math.min(parking.shutter.height, this.shutterH + (parking.shutter.height / SHUTTER_TIME) * dt);
        this.applyShutter();
      }
    }

    switch (this.step) {
      case 'avenue':
        if (p.z < -70.5) {
          this.step = 'generator';
          ctx.checkpoint(1);
          ctx.zoneCard('Le parking', 'Zone 2');
        }
        break;
      case 'shutter':
        if (p.z < -121.5 && ctx.player.alive) {
          this.step = 'radio';
          ctx.checkpoint(2);
          ctx.zoneCard('La cour de l’hôpital', 'Zone 3');
        }
        break;
      case 'hold':
        this.updateHold(dt);
        break;
      case 'extract': {
        const e = hospital.extraction;
        if (p.x > e.minX && p.x < e.maxX && p.z > e.minZ && p.z < e.maxZ && ctx.player.alive) {
          this.step = 'done';
          ctx.victory();
        }
        break;
      }
      default:
        break;
    }

    // Portail qui s'ouvre (2 s)
    if (this.gateT >= 0 && this.gateT < 1) {
      this.gateT = Math.min(1, this.gateT + dt / 2);
      const e = 1 - (1 - this.gateT) ** 3;
      const [a, b] = hospital.gate.leaves;
      a.rotation.y = e * 1.65;
      b.rotation.y = -e * 1.65;
      if (this.gateT > 0.4) {
        hospital.gate.collider.minY = -50;
        hospital.gate.collider.maxY = -49;
      }
    }
    this.refreshObjective(false);
  }

  // ------------------------------------------------------------------ étapes

  private startGenerator(): void {
    const { parking } = this.ctx.level;
    this.generatorOn = true;
    this.generatorT = 0;
    this.noiseTimer = 1.5;
    this.step = 'shutter';
    this.ctx.audio.generatorStart(parking.generator.pos);
    setTimeout(() => {
      if (this.generatorOn && !this.stopGenerator) this.startGeneratorLoop();
    }, 1400);
    this.ctx.toast('Le moteur tousse… puis démarre.');
    this.refreshObjective(true);
  }

  private startGeneratorLoop(): void {
    this.stopGenerator?.();
    this.stopGenerator = this.ctx.audio.engineLoop(this.ctx.level.parking.generator.pos, 38, 0.5, 40);
  }

  private useRadio(): void {
    const { hospital } = this.ctx.level;
    this.ctx.audio.radio(hospital.radio.pos);
    (hospital.radio.led.material as THREE.MeshStandardMaterial).emissiveIntensity = 3;
    this.ctx.toast('« …reçu. Un camion arrive par le portail est. Tenez bon. »');
    this.ctx.checkpoint(3);
    this.step = 'hold';
    this.holdT = 0;
    this.wave = 0;
    this.refreshObjective(true);
  }

  /** Siège : vagues d'infectés sortant de l'hôpital, puis ouverture du portail. */
  private updateHold(dt: number): void {
    const ctx = this.ctx;
    const { hospital } = ctx.level;
    this.holdT += dt;
    const waves: [number, SpawnDef[]][] = [
      [3, this.waveDefs(['runner', 'runner', 'runner'], [0, 1, 2])],
      [17, this.waveDefs(['runner', 'stalker', 'runner'], [1, 0, 3])],
      [31, this.waveDefs(['runner', 'runner', 'runner', 'runner'], [2, 0, 3, 1])],
    ];
    if (this.wave < waves.length && this.holdT >= waves[this.wave][0]) {
      const spawned = ctx.enemies.spawn(waves[this.wave][1]);
      for (const e of spawned) e.hunt(ctx.player.position);
      this.horde.push(...spawned);
      ctx.audio.scream(hospital.hordeSpawns[this.wave % hospital.hordeSpawns.length]);
      if (this.wave === 0) ctx.toast('Les portes de l’hôpital cèdent…');
      this.wave++;
    }
    // La horde sait où vous êtes.
    this.huntTimer -= dt;
    if (this.huntTimer <= 0) {
      this.huntTimer = 2.5;
      for (const e of this.horde) if (e.alive && !e.aware) e.hunt(ctx.player.position);
    }
    if (this.holdT >= HOLD_DURATION) {
      this.step = 'extract';
      this.gateT = 0;
      ctx.audio.gate(hospital.gate.leaves[0].getWorldPosition(new THREE.Vector3()));
      ctx.audio.horn(hospital.truck.pos);
      this.stopTruck = ctx.audio.engineLoop(hospital.truck.pos, 30, 0.6, 60);
      for (const l of hospital.truck.lamps) (l.material as THREE.MeshStandardMaterial).emissiveIntensity = 6;
      ctx.toast('Le camion est là ! Le portail est ouvert.');
      this.refreshObjective(true);
    }
  }

  private waveDefs(types: ('runner' | 'stalker')[], doors: number[]): SpawnDef[] {
    const spawns = this.ctx.level.hospital.hordeSpawns;
    return types.map((type, i) => {
      const s = spawns[doors[i] % spawns.length];
      const p = v(s.x + (i - 1) * 0.9, s.z);
      return { type, patrol: [p, v(p.x * 0.6, -150)], yaw: Math.PI };
    });
  }

  // ------------------------------------------------------------------ affichage

  private objectiveText(): string {
    switch (this.step) {
      case 'avenue':
        return 'Traverser l’avenue jusqu’au parking, au sud.';
      case 'generator':
        return 'Le rideau de la sortie est fermé. Trouver le local technique et démarrer le groupe électrogène.';
      case 'shutter':
        return this.shutterH < this.ctx.level.parking.shutter.height - 0.01
          ? 'Le rideau se lève… Le bruit attire les infectés. Rejoindre la sortie sud.'
          : 'Rejoindre la sortie sud du parking.';
      case 'radio':
        return 'Trouver la radio du poste de commandement, dans la cour.';
      case 'hold':
        return `Tenir jusqu’à l’arrivée du camion : ${Math.max(0, Math.ceil(HOLD_DURATION - this.holdT))} s`;
      case 'extract':
        return 'Rejoindre le camion par le portail est.';
      default:
        return '';
    }
  }

  private refreshObjective(force: boolean): void {
    const text = this.objectiveText();
    if (force || text !== this.lastObjective) {
      this.lastObjective = text;
      this.ctx.setObjective(text);
    }
  }

  private applyShutter(): void {
    const { shutter } = this.ctx.level.parking;
    shutter.mesh.position.y = this.shutterH;
    shutter.collider.minY = this.shutterH;
  }

  /** 0 = parking éteint (seuls les blocs de secours), 1 = néons allumés. */
  private applyPower(k: number): void {
    const { parking } = this.ctx.level;
    parking.neon.emissiveIntensity = k * 3.2;
    (parking.pools.material as THREE.MeshBasicMaterial).opacity = k * 0.22;
    parking.pools.visible = k > 0.01;
    parking.emergency.emissiveIntensity = 2.2 * (1 - k * 0.6);
    (parking.generator.light.material as THREE.MeshStandardMaterial).emissiveIntensity = this.generatorOn ? 4 : 0.2;
  }

  /** Éclairage du parking (0..1) pour l'ambiance. */
  get power(): number {
    return this.generatorOn ? Math.min(1, Math.max(0, (this.generatorT - 1.5) / 2.5)) : 0;
  }

  /** Secondes de siège restantes, ou -1. */
  get holdRemaining(): number {
    return this.step === 'hold' ? Math.max(0, HOLD_DURATION - this.holdT) : -1;
  }
}

function dist2(a: THREE.Vector3, b: THREE.Vector3): number {
  const dx = a.x - b.x;
  const dz = a.z - b.z;
  return dx * dx + dz * dz;
}
