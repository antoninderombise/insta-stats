/**
 * IA des infectés : machine à états finis
 *   Patrouille → Suspicion → Investigation du bruit → Poursuite → Attaque
 * (+ Étourdi, Mort), avec deux archétypes :
 *   - Rôdeur  : vue (cône + ligne de vue) et ouïe moyenne, rapide ;
 *   - Traqueur: aveugle, ouïe très fine, cliquetis d'écholocalisation,
 *               prise mortelle, vulnérable au feu et à la furtivité (surin).
 *
 * Perception : la visibilité du joueur dépend de la distance, de la posture,
 * des hautes herbes, de l'obscurité et de la lampe torche. Le bruit passe par
 * le NoiseBus (pas, tirs, impacts de projectiles, cris).
 */
import * as THREE from 'three';
import type { Physics } from '../world/Physics';
import type { AudioEngine } from '../core/AudioEngine';
import { buildRunner, buildStalker, optimizeRig, type CharacterMaterials, type HumanoidRig } from '../rendering/ModelBuilders';
import type { TextureFactory } from '../rendering/TextureFactory';

export enum AIState {
  Patrol = 'patrouille',
  Suspicious = 'suspicion',
  Investigate = 'investigation',
  Chase = 'poursuite',
  Attack = 'attaque',
  Stunned = 'etourdi',
  Dead = 'mort',
}

export interface Archetype {
  name: string;
  /** Portée de vue en mètres (0 = aveugle). */
  sightRange: number;
  /** Demi-angle du cône de vision (radians). */
  sightFov: number;
  /** Multiplicateur de portée auditive. */
  hearing: number;
  walkSpeed: number;
  investigateSpeed: number;
  runSpeed: number;
  health: number;
  damage: number;
  attackRange: number;
  headRadius: number;
}

export const ARCHETYPES = {
  runner: {
    name: 'Rôdeur',
    sightRange: 17,
    sightFov: 1.0,
    hearing: 1,
    walkSpeed: 1.05,
    investigateSpeed: 1.9,
    runSpeed: 4.9,
    health: 60,
    damage: 18,
    attackRange: 1.25,
    headRadius: 0.15,
  },
  stalker: {
    name: 'Traqueur',
    sightRange: 0,
    sightFov: 0,
    hearing: 2.4,
    walkSpeed: 0.85,
    investigateSpeed: 1.4,
    runSpeed: 3.7,
    health: 150,
    damage: 80,
    attackRange: 1.2,
    headRadius: 0.2,
  },
} satisfies Record<string, Archetype>;

export type EnemyType = keyof typeof ARCHETYPES;

export type NoiseKind = 'step' | 'gun' | 'melee' | 'impact' | 'glass' | 'fire' | 'voice';

/** Ce que l'IA doit savoir du joueur (évite une dépendance circulaire). */
export interface PlayerTarget {
  readonly position: THREE.Vector3;
  readonly crouching: boolean;
  readonly sprinting: boolean;
  readonly grassCover: number;
  readonly flashlightOn: boolean;
  readonly alive: boolean;
  readonly invulnerable: boolean;
  takeDamage(amount: number, from: THREE.Vector3): void;
}

export interface SpawnDef {
  type: EnemyType;
  patrol: THREE.Vector3[];
  yaw?: number;
}

// ---------------------------------------------------------------------------
// Bus de bruit
// ---------------------------------------------------------------------------

type NoiseListener = (pos: THREE.Vector3, radius: number, kind: NoiseKind, fromPlayer: boolean) => void;

export class NoiseBus {
  private listeners: NoiseListener[] = [];
  on(fn: NoiseListener): void {
    this.listeners.push(fn);
  }
  emit(pos: THREE.Vector3, radius: number, kind: NoiseKind, fromPlayer: boolean): void {
    for (const l of this.listeners) l(pos, radius, kind, fromPlayer);
  }
}

// ---------------------------------------------------------------------------
// Temporaires partagés (aucune allocation par frame)
// ---------------------------------------------------------------------------

const _eye = new THREE.Vector3();
const _tgt = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _probe = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const UP_OFFSETS = [0, 0.55, -0.55, 1.1, -1.1, 1.7, -1.7, 2.4, -2.4];

export interface EnemyHit {
  enemy: Enemy;
  distance: number;
  head: boolean;
  point: THREE.Vector3;
}

// ---------------------------------------------------------------------------
// Ennemi
// ---------------------------------------------------------------------------

export class Enemy {
  readonly arch: Archetype;
  state = AIState.Patrol;
  /** Hors de portée du joueur : IA et rendu suspendus. */
  asleep = false;
  shadowOn = true;
  health: number;
  suspicion = 0;
  readonly lastKnown = new THREE.Vector3();
  readonly moveTarget = new THREE.Vector3();
  speed = 0;
  yaw: number;
  /** Visible du joueur cette frame (pour l'indicateur de discrétion). */
  seesPlayer = false;
  burning = 0;

  private patrolIdx = 0;
  private waitTimer = 0;
  private stateTimer = 0;
  private lostTimer = 0;
  private attackCooldown = 0;
  private hitApplied = false;
  private stunTimer = 0;
  private voiceTimer = 2 + Math.random() * 6;
  private steerOffset = 0;
  private steerTimer = 0;
  private stuckTimer = 0;
  private readonly lastPos = new THREE.Vector3();
  readonly ring: THREE.Sprite;
  private ringPhase = Math.random();
  private shadowFar = false;
  private readonly meshes: THREE.Mesh[] = [];

  constructor(
    readonly type: EnemyType,
    readonly rig: HumanoidRig,
    readonly patrol: THREE.Vector3[],
    yaw: number,
    ringMat: THREE.SpriteMaterial,
  ) {
    this.arch = ARCHETYPES[type];
    this.health = this.arch.health;
    this.yaw = yaw;
    rig.root.position.copy(patrol[0]);
    rig.root.rotation.y = yaw;
    this.lastPos.copy(patrol[0]);
    this.ring = new THREE.Sprite(ringMat);
    this.ring.renderOrder = 999;
    this.ring.visible = false;
    rig.root.traverse((o) => {
      if ((o as THREE.Mesh).isMesh) this.meshes.push(o as THREE.Mesh);
    });
  }

  get position(): THREE.Vector3 {
    return this.rig.root.position;
  }

  get alive(): boolean {
    return this.state !== AIState.Dead;
  }

  get aware(): boolean {
    return this.state === AIState.Chase || this.state === AIState.Attack;
  }

  /** Le joueur est-il dans le dos de l'ennemi (élimination furtive possible) ? */
  isBehind(p: THREE.Vector3): boolean {
    const dx = p.x - this.position.x;
    const dz = p.z - this.position.z;
    const d = Math.hypot(dx, dz) || 1;
    const fx = Math.sin(this.yaw);
    const fz = Math.cos(this.yaw);
    return (dx * fx + dz * fz) / d < -0.25;
  }

  // ------------------------------------------------------------------ dégâts

  /** @returns true si l'ennemi meurt de ce coup. */
  damage(amount: number, from: THREE.Vector3 | null, stagger = true): boolean {
    if (!this.alive) return false;
    this.health -= amount;
    if (this.health <= 0) {
      this.die();
      return true;
    }
    if (stagger) this.rig.triggerStagger();
    if (from) {
      this.lastKnown.copy(from);
      this.suspicion = 1;
      if (!this.aware) this.enter(AIState.Chase);
    }
    return false;
  }

  stun(seconds: number): void {
    if (!this.alive) return;
    this.stunTimer = seconds;
    this.rig.triggerStagger();
    this.enter(AIState.Stunned);
  }

  die(): void {
    if (this.state === AIState.Dead) return;
    this.state = AIState.Dead;
    this.health = 0;
    this.speed = 0;
    this.burning = 0;
    this.ring.visible = false;
    this.rig.triggerDeath();
  }

  private enter(s: AIState): void {
    this.state = s;
    this.stateTimer = 0;
    if (s === AIState.Chase) this.lostTimer = 0;
  }

  // ------------------------------------------------------------------ perception

  hear(pos: THREE.Vector3, radius: number, kind: NoiseKind, fromPlayer: boolean, playerPos: THREE.Vector3): void {
    if (!this.alive || this.state === AIState.Stunned) return;
    const d = this.position.distanceTo(pos);
    const eff = radius * this.arch.hearing;
    if (d > eff) return;
    const strength = 1 - d / eff;
    if (this.aware) {
      if (fromPlayer) {
        this.lastKnown.copy(pos);
        this.lostTimer = 0;
      }
      return;
    }
    if (fromPlayer) {
      const blind = this.arch.sightRange === 0;
      if (kind === 'gun' || (blind && strength > 0.45) || (!blind && kind !== 'step' && strength > 0.5)) {
        this.lastKnown.copy(kind === 'gun' && !blind ? playerPos : pos);
        this.suspicion = 1;
        return;
      }
      this.suspicion = Math.min(0.95, this.suspicion + strength * (blind ? 0.7 : 0.45));
      this.moveTarget.copy(pos);
      this.lastKnown.copy(pos);
      if (this.state === AIState.Patrol) this.enter(AIState.Suspicious);
      else if (this.state === AIState.Investigate) this.stateTimer = 0;
    } else {
      // Diversion (brique, bouteille, feu) : on va voir sans être sûr.
      this.moveTarget.copy(pos);
      this.lastKnown.copy(pos);
      this.suspicion = Math.max(this.suspicion, 0.5);
      this.enter(AIState.Investigate);
    }
  }

  private perceive(dt: number, player: PlayerTarget, physics: Physics, darkness: number): void {
    this.seesPlayer = false;
    const a = this.arch;
    const p = this.position;
    const pp = player.position;
    const dx = pp.x - p.x;
    const dz = pp.z - p.z;
    const dist = Math.hypot(dx, dz);
    if (!player.alive) {
      this.suspicion = Math.max(0, this.suspicion - dt * 0.3);
      return;
    }
    if (a.sightRange > 0 && dist < a.sightRange) {
      const fx = Math.sin(this.yaw);
      const fz = Math.cos(this.yaw);
      const cos = dist > 0.01 ? (dx * fx + dz * fz) / dist : 1;
      if (cos > Math.cos(a.sightFov) || dist < 2.2 || this.aware) {
        _eye.set(p.x, p.y + 1.6, p.z);
        _tgt.set(pp.x, pp.y + (player.crouching ? 0.85 : 1.4), pp.z);
        if (physics.lineOfSight(_eye, _tgt)) {
          let vis = Math.pow(1 - dist / a.sightRange, 0.7);
          if (player.crouching) vis *= 0.5;
          if (player.sprinting) vis *= 1.4;
          vis *= 1 - player.grassCover * (player.crouching ? 0.96 : 0.6);
          vis *= player.flashlightOn ? 1 + darkness * 0.8 : 1 - darkness * 0.75;
          if (this.aware) vis = Math.max(vis, 0.85);
          if (vis > 0.03) {
            const rate = this.aware ? 4 : dist < 5 ? 2.4 : 1.3;
            this.suspicion = Math.min(1.2, this.suspicion + vis * rate * dt);
            this.seesPlayer = true;
            this.lastKnown.copy(pp);
            this.lostTimer = 0;
          }
        }
      }
    } else if (a.sightRange === 0 && dist < 1.5 && !player.crouching) {
      // Le traqueur sent une présence collée à lui.
      this.suspicion = 1;
      this.lastKnown.copy(pp);
      this.lostTimer = 0;
    }
    if (!this.seesPlayer && !this.aware) this.suspicion = Math.max(0, this.suspicion - dt * 0.09);
  }

  // ------------------------------------------------------------------ déplacement

  /** Avance vers `target` avec évitement d'obstacles par « antennes ». */
  private moveTowards(target: THREE.Vector3, speed: number, dt: number, physics: Physics): number {
    const p = this.position;
    _dir.set(target.x - p.x, 0, target.z - p.z);
    const dist = _dir.length();
    if (dist < 0.05) return dist;
    _dir.multiplyScalar(1 / dist);
    this.steerTimer -= dt;
    if (this.steerTimer <= 0) {
      this.steerTimer = 0.25;
      this.steerOffset = 0;
      _probe.set(p.x, p.y + 0.8, p.z);
      const look = Math.min(1.6, dist);
      for (const off of UP_OFFSETS) {
        const c = Math.cos(off);
        const s = Math.sin(off);
        _a.set(_dir.x * c + _dir.z * s, 0, -_dir.x * s + _dir.z * c);
        const h = physics.raycast(_probe, _a, look);
        if (!h || h.collider === null) {
          this.steerOffset = off;
          break;
        }
      }
    }
    const c = Math.cos(this.steerOffset);
    const s = Math.sin(this.steerOffset);
    const mx = _dir.x * c + _dir.z * s;
    const mz = -_dir.x * s + _dir.z * c;
    const step = Math.min(dist, speed * dt);
    p.x += mx * step;
    p.z += mz * step;
    physics.resolveCylinder(p, 0.32, 1.7);
    p.y = physics.groundHeight(p.x, p.z, p.y, 0.3);
    this.turnTo(Math.atan2(mx, mz), dt, speed > 2 ? 9 : 5);
    this.speed = speed;
    return dist;
  }

  private turnTo(yaw: number, dt: number, k = 6): void {
    const d = Math.atan2(Math.sin(yaw - this.yaw), Math.cos(yaw - this.yaw));
    this.yaw += d * (1 - Math.exp(-k * dt));
  }

  private face(target: THREE.Vector3, dt: number, k = 6): void {
    this.turnTo(Math.atan2(target.x - this.position.x, target.z - this.position.z), dt, k);
  }

  // ------------------------------------------------------------------ mise à jour

  update(dt: number, ctx: EnemyContext): void {
    const { player, physics, audio } = ctx;
    this.speed = 0;
    if (this.state === AIState.Dead) {
      this.rig.update(dt, { speed: 0 });
      return;
    }

    // Brûlure
    if (this.burning > 0) {
      this.burning -= dt;
      const dps = this.type === 'stalker' ? 55 : 40;
      if (this.damage(dps * dt, null, false)) {
        ctx.onKill?.(this, false);
        this.rig.update(dt, { speed: 0 });
        return;
      }
    }

    this.perceive(dt, player, physics, ctx.darkness);
    this.stateTimer += dt;
    this.attackCooldown -= dt;
    const a = this.arch;
    const pp = player.position;
    const distToPlayer = Math.hypot(pp.x - this.position.x, pp.z - this.position.z);

    switch (this.state) {
      case AIState.Patrol: {
        if (this.suspicion > 0.3) {
          this.enter(AIState.Suspicious);
          break;
        }
        if (this.patrol.length > 1) {
          if (this.waitTimer > 0) {
            this.waitTimer -= dt;
          } else {
            const target = this.patrol[this.patrolIdx];
            if (this.moveTowards(target, a.walkSpeed, dt, physics) < 0.4) {
              this.patrolIdx = (this.patrolIdx + 1) % this.patrol.length;
              this.waitTimer = 1 + Math.random() * 3;
            }
          }
        } else if (this.position.distanceTo(this.patrol[0]) > 0.5) {
          this.moveTowards(this.patrol[0], a.walkSpeed, dt, physics);
        }
        break;
      }
      case AIState.Suspicious: {
        this.face(this.lastKnown, dt, 4);
        if (this.suspicion >= 1) this.startChase(ctx);
        else if (this.stateTimer > 1.6) {
          if (this.suspicion > 0.25) {
            this.moveTarget.copy(this.lastKnown);
            this.enter(AIState.Investigate);
          } else this.enter(AIState.Patrol);
        }
        break;
      }
      case AIState.Investigate: {
        if (this.suspicion >= 1) {
          this.startChase(ctx);
          break;
        }
        const d = this.position.distanceTo(this.moveTarget);
        if (d > 0.7 && this.stateTimer < 14) {
          this.moveTowards(this.moveTarget, a.investigateSpeed, dt, physics);
          this.stateTimer = Math.min(this.stateTimer, 10);
        } else {
          // Regarde autour, puis abandonne.
          this.turnTo(this.yaw + Math.sin(this.stateTimer * 1.3) * 0.8, dt, 1.5);
          if (this.stateTimer > 14 || (d <= 0.7 && (this.lostTimer += dt) > 4)) {
            this.suspicion *= 0.3;
            this.enter(AIState.Patrol);
          }
        }
        break;
      }
      case AIState.Chase: {
        this.lostTimer += dt;
        const target = this.lostTimer < 0.6 || this.seesPlayer ? pp : this.lastKnown;
        if (player.alive && distToPlayer < a.attackRange && Math.abs(pp.y - this.position.y) < 1) {
          this.enter(AIState.Attack);
          break;
        }
        this.moveTowards(target, a.runSpeed, dt, physics);
        const giveUp = a.sightRange === 0 ? 3.5 : 6;
        if (!player.alive || (this.lostTimer > giveUp && this.position.distanceTo(this.lastKnown) < 1.2)) {
          this.moveTarget.copy(this.lastKnown);
          this.suspicion = 0.6;
          this.lostTimer = 0;
          this.enter(AIState.Investigate);
        }
        break;
      }
      case AIState.Attack: {
        this.face(pp, dt, 10);
        if (!this.rig.isAttacking && this.attackCooldown <= 0) {
          if (distToPlayer > a.attackRange + 0.35 || !player.alive) {
            this.enter(player.alive ? AIState.Chase : AIState.Investigate);
            break;
          }
          this.rig.triggerAttack();
          this.hitApplied = false;
          this.attackCooldown = this.type === 'stalker' ? 1.6 : 1.1;
        }
        const prog = this.rig.attackProgress;
        if (prog >= 0.42 && !this.hitApplied) {
          this.hitApplied = true;
          if (distToPlayer < a.attackRange + 0.55 && player.alive && !player.invulnerable) player.takeDamage(a.damage, this.position);
        }
        if (!this.rig.isAttacking && this.attackCooldown < 0.6 && distToPlayer > a.attackRange + 0.35) this.enter(AIState.Chase);
        break;
      }
      case AIState.Stunned: {
        this.stunTimer -= dt;
        if (this.stunTimer <= 0) {
          if (this.suspicion >= 1) this.enter(AIState.Chase);
          else {
            this.moveTarget.copy(this.lastKnown);
            this.enter(AIState.Investigate);
          }
        }
        break;
      }
    }

    // Anti-blocage : si coincé en mouvement, change de côté.
    if (this.speed > 0.5) {
      const moved = this.lastPos.distanceTo(this.position);
      if (moved < this.speed * dt * 0.2) {
        this.stuckTimer += dt;
        if (this.stuckTimer > 0.6) {
          this.steerOffset = (Math.random() < 0.5 ? -1 : 1) * (1.2 + Math.random());
          this.steerTimer = 0.8;
          this.stuckTimer = 0;
        }
      } else this.stuckTimer = 0;
    }
    this.lastPos.copy(this.position);

    // Voix
    this.voiceTimer -= dt;
    if (this.voiceTimer <= 0) {
      if (this.type === 'stalker') {
        this.voiceTimer = this.aware ? 0.7 + Math.random() * 0.5 : 1.3 + Math.random() * 1.4;
        audio.click(this.position);
        this.ringPhase = 0;
      } else {
        this.voiceTimer = this.aware ? 2 + Math.random() * 2 : 6 + Math.random() * 8;
        audio.growl(this.position);
        this.ringPhase = 0;
      }
    }

    this.rig.root.rotation.y = this.yaw;
    this.rig.update(dt, {
      speed: this.speed,
      chase: this.state === AIState.Chase || this.state === AIState.Attack,
      clicking: this.type === 'stalker',
    });
  }

  private startChase(ctx: EnemyContext): void {
    this.enter(AIState.Chase);
    this.suspicion = 1;
    if (this.type === 'runner') {
      ctx.audio.scream(this.position);
      ctx.alert(this);
    } else ctx.audio.click(this.position);
  }

  /** Horde : fonce directement sur une position (le joueur). */
  hunt(pos: THREE.Vector3): void {
    if (!this.alive) return;
    this.lastKnown.copy(pos);
    this.moveTarget.copy(pos);
    this.suspicion = 1;
    this.enter(AIState.Chase);
  }

  /** Alerte par un congénère : va voir où était le joueur. */
  alertTo(pos: THREE.Vector3): void {
    if (!this.alive || this.aware) return;
    this.lastKnown.copy(pos);
    this.moveTarget.copy(pos);
    this.suspicion = Math.max(this.suspicion, 0.7);
    this.enter(AIState.Investigate);
  }

  /** Onde sonore du mode écoute + ombres coupées au loin. */
  updateVisuals(dt: number, listening: boolean, camPos: THREE.Vector3): void {
    const d = this.position.distanceTo(camPos);
    const far = d > 32;
    if (far !== this.shadowFar) {
      this.shadowFar = far;
      for (const m of this.meshes) m.castShadow = !far;
    }
    if (!listening || !this.alive || d > 30) {
      this.ring.visible = false;
      return;
    }
    const audible = this.speed > 0.3 || this.type === 'stalker' || this.aware;
    this.ringPhase += dt * (this.aware ? 1.4 : 0.8);
    const ph = this.ringPhase % 1;
    this.ring.visible = audible;
    this.ring.position.set(this.position.x, this.position.y + 1.2, this.position.z);
    const s = 0.6 + ph * 2.6;
    this.ring.scale.set(s, s, 1);
    (this.ring.material as THREE.SpriteMaterial).opacity = 0.9 * (1 - ph);
  }

  // ------------------------------------------------------------------ hitbox

  /**
   * Intersection rayon / hitbox (sphère de tête, capsule du corps).
   * Les matrices monde sont supposées à jour.
   */
  raycast(origin: THREE.Vector3, dir: THREE.Vector3, maxDist: number, out: EnemyHit): boolean {
    if (!this.alive) return false;
    // Rejet rapide : sphère englobante.
    _a.copy(this.position).y += 1.0;
    const toC = _b.subVectors(_a, origin);
    const proj = toC.dot(dir);
    if (proj < 0 || proj > maxDist + 1.2) return false;
    if (toC.lengthSq() - proj * proj > 1.4 * 1.4) return false;

    let best = maxDist;
    let head = false;
    // Tête
    this.rig.head.localToWorld(_a.set(0, 0.1, 0.01));
    const th = raySphere(origin, dir, _a, this.arch.headRadius);
    if (th >= 0 && th < best) {
      best = th;
      head = true;
    }
    // Corps : segment bassin → haut du torse
    this.rig.hips.getWorldPosition(_a);
    _a.y -= 0.05;
    this.rig.chest.localToWorld(_b.set(0, 0.32, 0));
    const tb = rayCapsule(origin, dir, _a, _b, this.type === 'stalker' ? 0.3 : 0.25);
    if (tb >= 0 && tb < best) {
      best = tb;
      head = false;
    }
    // Jambes (approximation : capsule bassin → sol)
    this.rig.hips.getWorldPosition(_a);
    _b.copy(this.position).y += 0.1;
    const tl = rayCapsule(origin, dir, _a, _b, 0.2);
    if (tl >= 0 && tl < best) {
      best = tl;
      head = false;
    }
    if (best >= maxDist) return false;
    out.enemy = this;
    out.distance = best;
    out.head = head;
    out.point.copy(origin).addScaledVector(dir, best);
    return true;
  }
}

export interface EnemyContext {
  player: PlayerTarget;
  physics: Physics;
  audio: AudioEngine;
  darkness: number;
  alert: (from: Enemy) => void;
  onKill?: (e: Enemy, stealth: boolean) => void;
}

// ---------------------------------------------------------------------------
// Gestionnaire
// ---------------------------------------------------------------------------

export class EnemyManager {
  readonly enemies: Enemy[] = [];
  /** 0 = plein jour, 1 = obscurité totale (réduit la vue des rôdeurs). */
  darkness = 0;
  listening = false;
  onKill: ((e: Enemy, stealth: boolean) => void) | null = null;
  private readonly ringMat: THREE.SpriteMaterial;
  private readonly ctx: EnemyContext;
  private readonly hit: EnemyHit = { enemy: null as unknown as Enemy, distance: 0, head: false, point: new THREE.Vector3() };
  private readonly tmpHit: EnemyHit = { enemy: null as unknown as Enemy, distance: 0, head: false, point: new THREE.Vector3() };

  constructor(
    private readonly scene: THREE.Scene,
    private readonly mats: CharacterMaterials,
    tex: TextureFactory,
    physics: Physics,
    audio: AudioEngine,
    player: PlayerTarget,
    noise: NoiseBus,
  ) {
    this.ringMat = new THREE.SpriteMaterial({
      map: tex.ring(),
      color: 0xdfe8f0,
      transparent: true,
      depthTest: false,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      fog: false,
    });
    this.ctx = {
      player,
      physics,
      audio,
      darkness: 0,
      alert: (from) => {
        for (const e of this.enemies) {
          if (e !== from && e.position.distanceTo(from.position) < 16) e.alertTo(player.position);
        }
      },
      onKill: (e, s) => this.onKill?.(e, s),
    };
    noise.on((pos, radius, kind, fromPlayer) => {
      for (const e of this.enemies) e.hear(pos, radius, kind, fromPlayer, player.position);
    });
  }

  private seed = 30;
  spawn(defs: SpawnDef[]): Enemy[] {
    const out: Enemy[] = [];
    for (const d of defs) {
      const rig = d.type === 'runner' ? buildRunner(this.mats, this.seed++) : buildStalker(this.mats, this.seed++);
      optimizeRig(rig);
      const e = new Enemy(d.type, rig, d.patrol, d.yaw ?? 0, this.ringMat);
      this.scene.add(rig.root, e.ring);
      this.enemies.push(e);
      out.push(e);
    }
    return out;
  }

  clear(): void {
    for (const e of this.enemies) {
      this.scene.remove(e.rig.root, e.ring);
      e.rig.root.traverse((o) => {
        if ((o as THREE.Mesh).isMesh) (o as THREE.Mesh).geometry.dispose();
      });
    }
    this.enemies.length = 0;
  }

  update(dt: number, camPos: THREE.Vector3): void {
    this.ctx.darkness = this.darkness;
    // Les infectés lointains (autre zone) dorment : ni IA ni rendu.
    const pp = this.ctx.player.position;
    for (const e of this.enemies) {
      const dx = e.position.x - pp.x;
      const dz = e.position.z - pp.z;
      const asleep = dx * dx + dz * dz > (e.aware ? 90 * 90 : 48 * 48);
      e.rig.root.visible = !asleep;
      // Ombres portées uniquement pour les ennemis proches (coût de la passe d'ombre).
      const shadow = dx * dx + dz * dz < 24 * 24;
      if (shadow !== e.shadowOn) {
        e.shadowOn = shadow;
        e.rig.root.traverse((o) => {
          if ((o as THREE.Mesh).isMesh) o.castShadow = shadow;
        });
      }
      e.asleep = asleep;
      if (!asleep) e.update(dt, this.ctx);
    }
    // Séparation entre infectés vivants.
    for (let i = 0; i < this.enemies.length; i++) {
      const a = this.enemies[i];
      if (!a.alive) continue;
      for (let j = i + 1; j < this.enemies.length; j++) {
        const b = this.enemies[j];
        if (!b.alive) continue;
        const dx = b.position.x - a.position.x;
        const dz = b.position.z - a.position.z;
        const d2 = dx * dx + dz * dz;
        if (d2 < 0.49 && d2 > 1e-6) {
          const d = Math.sqrt(d2);
          const push = (0.7 - d) / 2;
          a.position.x -= (dx / d) * push;
          a.position.z -= (dz / d) * push;
          b.position.x += (dx / d) * push;
          b.position.z += (dz / d) * push;
        }
      }
    }
    for (const e of this.enemies) {
      if (e.asleep) e.ring.visible = false;
      else e.updateVisuals(dt, this.listening, camPos);
    }
  }

  /** Premier infecté touché par un rayon (matrices mises à jour au préalable). */
  raycast(origin: THREE.Vector3, dir: THREE.Vector3, maxDist: number): EnemyHit | null {
    let found = false;
    let best = maxDist;
    for (const e of this.enemies) {
      if (!e.alive) continue;
      e.rig.root.updateMatrixWorld(true);
      if (e.raycast(origin, dir, best, this.tmpHit)) {
        best = this.tmpHit.distance;
        this.hit.enemy = this.tmpHit.enemy;
        this.hit.distance = this.tmpHit.distance;
        this.hit.head = this.tmpHit.head;
        this.hit.point.copy(this.tmpHit.point);
        found = true;
      }
    }
    return found ? this.hit : null;
  }

  /** Niveau d'alerte global pour le HUD : 0 caché … 1 repéré. */
  threat(): { level: number; hunted: boolean; seen: boolean } {
    let level = 0;
    let hunted = false;
    let seen = false;
    for (const e of this.enemies) {
      if (!e.alive || e.asleep) continue;
      if (e.aware) hunted = true;
      if (e.seesPlayer) seen = true;
      level = Math.max(level, Math.min(1, e.suspicion));
    }
    return { level: hunted ? 1 : level, hunted, seen };
  }

  get aliveCount(): number {
    return this.enemies.filter((e) => e.alive).length;
  }
}

// ---------------------------------------------------------------------------

function raySphere(o: THREE.Vector3, d: THREE.Vector3, c: THREE.Vector3, r: number): number {
  const ox = o.x - c.x;
  const oy = o.y - c.y;
  const oz = o.z - c.z;
  const b = ox * d.x + oy * d.y + oz * d.z;
  const cc = ox * ox + oy * oy + oz * oz - r * r;
  const disc = b * b - cc;
  if (disc < 0) return -1;
  const t = -b - Math.sqrt(disc);
  return t >= 0 ? t : -1;
}

/** Rayon / capsule : distance minimale rayon-segment, puis recul sur le rayon. */
function rayCapsule(o: THREE.Vector3, d: THREE.Vector3, a: THREE.Vector3, b: THREE.Vector3, r: number): number {
  // Points les plus proches entre la droite o + t d et le segment a→b.
  const ux = d.x, uy = d.y, uz = d.z;
  const vx = b.x - a.x, vy = b.y - a.y, vz = b.z - a.z;
  const wx = o.x - a.x, wy = o.y - a.y, wz = o.z - a.z;
  const A = 1;
  const B = ux * vx + uy * vy + uz * vz;
  const C = vx * vx + vy * vy + vz * vz;
  const D = ux * wx + uy * wy + uz * wz;
  const E = vx * wx + vy * wy + vz * wz;
  const den = A * C - B * B;
  let s = den > 1e-8 ? (A * E - B * D) / den : 0;
  s = Math.max(0, Math.min(1, s));
  // t correspondant au point du segment.
  const px = a.x + vx * s, py = a.y + vy * s, pz = a.z + vz * s;
  const t = (px - o.x) * ux + (py - o.y) * uy + (pz - o.z) * uz;
  if (t < 0) return -1;
  const cx = o.x + ux * t - px, cy = o.y + uy * t - py, cz = o.z + uz * t - pz;
  const dist2 = cx * cx + cy * cy + cz * cz;
  if (dist2 > r * r) return -1;
  return Math.max(0, t - Math.sqrt(r * r - dist2));
}
