/**
 * Contrôleur du joueur à la 3e personne (épaule droite).
 *
 * Déplacement marche / course / accroupi avec collisions solides, franchissement
 * d'obstacles bas et esquive (Espace), mode écoute (V), vie et dégâts, bruit
 * des pas (alimente l'IA), caméra à ressort avec anti-collision, zoom de visée,
 * secousses, lampe torche.
 */
import * as THREE from 'three';
import type { InputManager } from '../core/InputManager';
import type { Settings } from '../core/Settings';
import type { Physics, SurfaceType } from '../world/Physics';
import type { HumanoidRig } from '../rendering/ModelBuilders';

const RADIUS = 0.34;
const HEIGHT_STAND = 1.75;
const HEIGHT_CROUCH = 1.2;
const SPEED_WALK = 2.7;
const SPEED_RUN = 5.4;
const SPEED_CROUCH = 1.45;
const SPEED_AIM = 1.9;
const GRAVITY = 22;
export const MAX_HEALTH = 100;

/** Rayon du bruit des pas (m) selon l'allure, modulé par la surface. */
const STEP_NOISE = { sprint: 10, walk: 4.5, crouch: 1.2 };
const SURFACE_NOISE: Record<SurfaceType, number> = { concrete: 1, dirt: 0.85, grass: 0.7, water: 1.6, metal: 1.4 };

const damp = (cur: number, target: number, k: number, dt: number) => cur + (target - cur) * (1 - Math.exp(-k * dt));

function dampAngle(cur: number, target: number, k: number, dt: number): number {
  let d = target - cur;
  d = Math.atan2(Math.sin(d), Math.cos(d));
  return cur + d * (1 - Math.exp(-k * dt));
}

const _probe = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _test = new THREE.Vector3();

export class PlayerController {
  readonly position = new THREE.Vector3();
  readonly velocity = new THREE.Vector3();
  /** Orientation du corps (radians, 0 = +Z). */
  bodyYaw = 0;
  camYaw = 0;
  camPitch = -0.12;
  crouching = false;
  sprinting = false;
  aiming = false;
  listening = false;
  grounded = true;
  speed = 0;
  health = MAX_HEALTH;
  alive = true;
  /** Surface sous les pieds (pas différenciés). */
  surface: SurfaceType = 'concrete';
  /** Couverture végétale actuelle (0..1). */
  grassCover = 0;
  /** Flash rouge de dégâts (0..1), lu par le post-process. */
  damageFlash = 0;

  readonly flashlight: THREE.SpotLight;
  flashlightOn = false;

  onFootstep: ((surface: SurfaceType, loudness: number, noiseRadius: number) => void) | null = null;
  onHurt: ((amount: number) => void) | null = null;
  onDeath: (() => void) | null = null;
  onMoveNoise: ((radius: number) => void) | null = null;

  private camDist = 3.2;
  private readonly pivot = new THREE.Vector3();
  private readonly pivotSmoothed = new THREE.Vector3();
  private readonly camDir = new THREE.Vector3();
  private readonly right = new THREE.Vector3();
  private readonly desired = new THREE.Vector3();
  private readonly lookTarget = new THREE.Vector3();
  private readonly move = new THREE.Vector3();
  private readonly tmp = new THREE.Vector3();
  private crouchHeight = HEIGHT_STAND;
  private fov = 62;
  private stepTimer = 0;
  private lockTimer = 0;
  private shake = 0;
  private hurtCooldown = 0;

  // Esquive / franchissement
  private dodgeTimer = 0;
  private dodgeCooldown = 0;
  private readonly dodgeDir = new THREE.Vector3();
  private vaultT = -1;
  private vaultDur = 0.55;
  private vaultPeak = 0;
  private readonly vaultFrom = new THREE.Vector3();
  private readonly vaultTo = new THREE.Vector3();

  constructor(
    readonly rig: HumanoidRig,
    private readonly input: InputManager,
    private readonly physics: Physics,
    private readonly camera: THREE.PerspectiveCamera,
    private readonly settings: Settings,
  ) {
    rig.root.traverse((o) => {
      if ((o as THREE.Mesh).isMesh) o.castShadow = true;
    });
    // Lampe torche : cône doux, portée moyenne, ombres (coûteuses → qualité élevée).
    this.flashlight = new THREE.SpotLight(0xfff1d6, 0, 28, 0.42, 0.55, 1.5);
    this.flashlight.castShadow = settings.values.quality === 'high';
    this.flashlight.shadow.mapSize.set(1024, 1024);
    this.flashlight.shadow.bias = -0.0008;
    this.flashlight.shadow.camera.near = 0.2;
    const socket = rig.sockets.flashlight;
    socket.add(this.flashlight);
    const target = new THREE.Object3D();
    target.position.set(0, -0.05, 4);
    socket.add(target);
    this.flashlight.target = target;
    settings.onChange((s, key) => {
      if (key === 'quality') this.flashlight.castShadow = s.quality === 'high';
    });
  }

  get invulnerable(): boolean {
    return this.dodgeTimer > 0.05 || this.vaultT >= 0;
  }

  get locked(): boolean {
    return this.lockTimer > 0;
  }

  spawn(at: THREE.Vector3, yaw: number): void {
    this.position.copy(at);
    this.velocity.set(0, 0, 0);
    this.bodyYaw = this.camYaw = yaw;
    this.camPitch = -0.12;
    this.rig.root.position.copy(at);
    this.rig.root.rotation.y = yaw;
    this.pivotSmoothed.copy(at).y += 1.55;
    this.camDist = 3.2;
    this.health = MAX_HEALTH;
    this.alive = true;
    this.rig.revive();
    this.crouching = false;
    this.damageFlash = 0;
    this.vaultT = -1;
    this.dodgeTimer = 0;
    this.lockTimer = 0;
  }

  setFlashlight(on: boolean): void {
    this.flashlightOn = on;
    this.flashlight.intensity = on ? 40 : 0;
    const lens = this.rig.sockets.flashlightLens as THREE.Mesh | undefined;
    if (lens) (lens.material as THREE.MeshStandardMaterial).emissiveIntensity = on ? 6 : 0;
  }

  /** Bloque les déplacements (élimination furtive, etc.). */
  lock(seconds: number): void {
    this.lockTimer = Math.max(this.lockTimer, seconds);
  }

  faceTowards(p: THREE.Vector3): void {
    this.bodyYaw = Math.atan2(p.x - this.position.x, p.z - this.position.z);
  }

  /** Recul de caméra (tir, coup). */
  kick(amount: number): void {
    this.camPitch = Math.min(0.75, this.camPitch + amount);
    this.shake = Math.min(1, this.shake + amount * 6);
  }

  heal(amount: number): void {
    this.health = Math.min(MAX_HEALTH, this.health + amount);
  }

  takeDamage(amount: number, from: THREE.Vector3, silent = false): void {
    if (!this.alive) return;
    this.health -= amount;
    this.damageFlash = Math.min(1, this.damageFlash + amount / 35);
    if (!silent || this.hurtCooldown <= 0) {
      this.shake = Math.min(1, this.shake + amount / 30);
      this.onHurt?.(amount);
      this.hurtCooldown = 0.6;
      if (!silent) {
        this.rig.triggerStagger();
        // Repoussé loin de l'attaquant.
        _dir.set(this.position.x - from.x, 0, this.position.z - from.z).normalize();
        this.velocity.addScaledVector(_dir, 3);
      }
    }
    if (this.health <= 0) {
      this.health = 0;
      this.alive = false;
      this.rig.triggerDeath();
      this.onDeath?.();
    }
  }

  update(dt: number): void {
    const inp = this.input;
    this.lockTimer = Math.max(0, this.lockTimer - dt);
    this.hurtCooldown -= dt;
    this.damageFlash = damp(this.damageFlash, 0, 1.6, dt);
    const sens = 0.0022 * this.settings.values.mouseSensitivity * (this.aiming ? 0.6 : 1);

    // --- Caméra : rotation souris ---------------------------------------------
    this.camYaw -= inp.mouseDX * sens;
    this.camPitch -= inp.mouseDY * sens * (this.settings.values.invertY ? -1 : 1);
    this.camPitch = THREE.MathUtils.clamp(this.camPitch, -1.1, 0.75);

    if (!this.alive) {
      this.velocity.set(0, 0, 0);
      this.rig.update(dt, { speed: 0 });
      this.updateCamera(dt);
      return;
    }

    // --- États ---------------------------------------------------------------
    const free = !this.locked && this.vaultT < 0;
    if (inp.wasPressed('crouch') && free) this.crouching = !this.crouching;
    if (inp.wasPressed('flashlight')) this.setFlashlight(!this.flashlightOn);
    this.aiming = inp.aimHeld && free;
    this.listening = inp.isHeld('listen') && free && this.grounded;

    let fwd = 0;
    let strafe = 0;
    if (free) {
      if (inp.isHeld('forward')) fwd += 1;
      if (inp.isHeld('back')) fwd -= 1;
      if (inp.isHeld('left')) strafe -= 1;
      if (inp.isHeld('right')) strafe += 1;
      fwd = Math.max(-1, Math.min(1, fwd + inp.moveY));
      strafe = Math.max(-1, Math.min(1, strafe + inp.moveX));
      if (Math.abs(fwd) < 0.15) fwd = 0;
      if (Math.abs(strafe) < 0.15) strafe = 0;
    }
    const moving = fwd !== 0 || strafe !== 0;
    this.sprinting = moving && inp.isHeld('sprint') && !this.aiming && !this.listening && fwd >= 0;
    if (this.sprinting && this.crouching) this.crouching = false;

    const targetSpeed = !moving
      ? 0
      : this.listening
        ? SPEED_CROUCH
        : this.aiming
          ? SPEED_AIM
          : this.crouching
            ? SPEED_CROUCH
            : this.sprinting
              ? SPEED_RUN
              : SPEED_WALK;

    const sy = Math.sin(this.camYaw);
    const cy = Math.cos(this.camYaw);
    this.move.set(sy * fwd - cy * strafe, 0, cy * fwd + sy * strafe);
    if (moving) this.move.normalize();

    if (inp.wasPressed('jump') && free && this.grounded) this.tryVaultOrDodge(moving);

    // --- Franchissement en cours ----------------------------------------------
    if (this.vaultT >= 0) {
      this.vaultT += dt / this.vaultDur;
      const t = Math.min(1, this.vaultT);
      this.position.lerpVectors(this.vaultFrom, this.vaultTo, t);
      this.position.y += Math.sin(t * Math.PI) * this.vaultPeak;
      if (this.vaultT >= 1) {
        this.vaultT = -1;
        this.position.copy(this.vaultTo);
      }
      this.speed = 3;
      this.rig.root.position.copy(this.position);
      this.rig.root.rotation.y = this.bodyYaw;
      this.rig.update(dt, { speed: 3, crouch: true });
      this.updateCamera(dt);
      return;
    }

    // --- Vitesse ----------------------------------------------------------------
    this.dodgeCooldown -= dt;
    if (this.dodgeTimer > 0) {
      this.dodgeTimer -= dt;
      this.velocity.x = this.dodgeDir.x * 7.5;
      this.velocity.z = this.dodgeDir.z * 7.5;
    } else {
      const accel = moving ? 12 : 14;
      this.velocity.x = damp(this.velocity.x, this.move.x * targetSpeed, accel, dt);
      this.velocity.z = damp(this.velocity.z, this.move.z * targetSpeed, accel, dt);
    }

    // --- Intégration + collisions ---------------------------------------------------
    this.position.x += this.velocity.x * dt;
    this.position.z += this.velocity.z * dt;
    const height = this.crouching ? HEIGHT_CROUCH : HEIGHT_STAND;
    this.physics.resolveCylinder(this.position, RADIUS, height);

    const ground = this.physics.groundHeight(this.position.x, this.position.z, this.position.y, RADIUS);
    if (this.position.y <= ground + 0.001) {
      this.position.y = damp(this.position.y, ground, 25, dt);
      if (Math.abs(this.position.y - ground) < 0.005) this.position.y = ground;
      this.velocity.y = 0;
      this.grounded = true;
    } else {
      this.velocity.y -= GRAVITY * dt;
      this.position.y += this.velocity.y * dt;
      if (this.position.y < ground) {
        this.position.y = ground;
        this.velocity.y = 0;
      }
      this.grounded = this.position.y - ground < 0.05;
    }

    this.speed = Math.hypot(this.velocity.x, this.velocity.z);
    this.surface = this.physics.surfaceAt(this.position.x, this.position.z);
    this.grassCover = this.physics.grassCover(this.position.x, this.position.z);

    // --- Orientation du corps -------------------------------------------------------
    if (this.locked) {
      /* conservée (élimination furtive) */
    } else if (this.aiming || this.rig.isMeleeActive) this.bodyYaw = dampAngle(this.bodyYaw, this.camYaw, 18, dt);
    else if (this.speed > 0.2) this.bodyYaw = dampAngle(this.bodyYaw, Math.atan2(this.velocity.x, this.velocity.z), 10, dt);

    // --- Animation -----------------------------------------------------------------
    this.rig.root.position.copy(this.position);
    this.rig.root.rotation.y = this.bodyYaw;
    this.rig.update(dt, { speed: this.speed, crouch: this.crouching || this.listening, aim: this.aiming });

    // --- Pas (audio + bruit perçu par les infectés) ----------------------------------
    if (this.speed > 0.4 && this.grounded) {
      const cadence = this.sprinting ? 0.32 : this.crouching ? 0.62 : 0.46;
      this.stepTimer -= dt;
      if (this.stepTimer <= 0) {
        this.stepTimer = cadence;
        const loud = this.sprinting ? 1 : this.crouching || this.listening ? 0.15 : 0.45;
        const base = this.sprinting ? STEP_NOISE.sprint : this.crouching || this.listening ? STEP_NOISE.crouch : STEP_NOISE.walk;
        this.onFootstep?.(this.surface, loud, base * SURFACE_NOISE[this.surface]);
      }
    } else {
      this.stepTimer = 0.1;
    }

    this.updateCamera(dt);
  }

  /** Espace : franchit un obstacle bas devant soi, sinon esquive courte. */
  private tryVaultOrDodge(moving: boolean): void {
    const fx = moving ? this.move.x : Math.sin(this.bodyYaw);
    const fz = moving ? this.move.z : Math.cos(this.bodyYaw);
    _dir.set(fx, 0, fz).normalize();
    _probe.set(this.position.x, this.position.y + 0.45, this.position.z);
    const low = this.physics.raycast(_probe, _dir, 1.1);
    if (low && low.collider) {
      const top = low.collider.maxY - this.position.y;
      _probe.y = this.position.y + 1.3;
      const high = this.physics.raycast(_probe, _dir, low.distance + 0.9);
      if (top < 1.15 && (!high || !high.collider)) {
        // Cherche un point d'atterrissage libre derrière l'obstacle.
        for (let d = low.distance + 0.45; d <= low.distance + 2.2; d += 0.15) {
          _test.set(this.position.x + _dir.x * d, this.position.y, this.position.z + _dir.z * d);
          const ox = _test.x;
          const oz = _test.z;
          this.physics.resolveCylinder(_test, RADIUS, HEIGHT_CROUCH);
          if (Math.abs(_test.x - ox) < 1e-4 && Math.abs(_test.z - oz) < 1e-4) {
            this.vaultFrom.copy(this.position);
            this.vaultTo.set(_test.x, this.physics.groundHeight(_test.x, _test.z, this.position.y, RADIUS), _test.z);
            this.vaultPeak = Math.max(0.3, top + 0.15);
            this.vaultDur = 0.35 + d * 0.12;
            this.vaultT = 0;
            this.bodyYaw = Math.atan2(_dir.x, _dir.z);
            this.velocity.set(0, 0, 0);
            this.onMoveNoise?.(3);
            return;
          }
        }
      }
    }
    if (this.dodgeCooldown > 0) return;
    // Esquive : dans la direction du mouvement, sinon pas de recul.
    if (moving) this.dodgeDir.copy(this.move);
    else this.dodgeDir.set(-Math.sin(this.bodyYaw), 0, -Math.cos(this.bodyYaw));
    this.dodgeTimer = 0.26;
    this.dodgeCooldown = 0.85;
    this.onMoveNoise?.(4);
  }

  private updateCamera(dt: number): void {
    this.crouchHeight = damp(this.crouchHeight, !this.alive ? 0.7 : this.crouching || this.listening ? 1.15 : 1.58, 8, dt);
    this.pivot.copy(this.position);
    this.pivot.y += this.crouchHeight;
    this.pivotSmoothed.x = damp(this.pivotSmoothed.x, this.pivot.x, 20, dt);
    this.pivotSmoothed.y = damp(this.pivotSmoothed.y, this.pivot.y, 12, dt);
    this.pivotSmoothed.z = damp(this.pivotSmoothed.z, this.pivot.z, 20, dt);

    const cp = Math.cos(this.camPitch);
    this.camDir.set(Math.sin(this.camYaw) * cp, Math.sin(this.camPitch), Math.cos(this.camYaw) * cp);
    this.right.set(-Math.cos(this.camYaw), 0, Math.sin(this.camYaw));

    const shoulder = this.aiming ? 0.78 : 0.62;
    const wanted = !this.alive ? 4.2 : this.aiming ? 1.75 : this.sprinting ? 3.5 : 3.1;

    const origin = this.tmp.copy(this.pivotSmoothed);
    let shoulderLen = shoulder;
    const hs = this.physics.raycast(origin, this.right, shoulder + 0.2);
    if (hs) shoulderLen = Math.max(0, hs.distance - 0.2);
    origin.addScaledVector(this.right, shoulderLen);

    this.desired.copy(this.camDir).negate();
    const hit = this.physics.raycast(origin, this.desired, wanted + 0.25);
    const allowed = hit ? Math.max(0.35, hit.distance - 0.25) : wanted;
    this.camDist = allowed < this.camDist ? allowed : damp(this.camDist, allowed, 4, dt);

    this.camera.position.copy(origin).addScaledVector(this.desired, this.camDist);
    // Secousse amortie
    this.shake = damp(this.shake, 0, 7, dt);
    if (this.shake > 0.002) {
      const s = this.shake * 0.06;
      this.camera.position.x += (Math.random() - 0.5) * s;
      this.camera.position.y += (Math.random() - 0.5) * s;
      this.camera.position.z += (Math.random() - 0.5) * s;
    }
    this.lookTarget.copy(origin).addScaledVector(this.camDir, 10);
    this.camera.lookAt(this.lookTarget);

    const targetFov = this.aiming ? 44 : this.sprinting ? 68 : 62;
    this.fov = damp(this.fov, targetFov, 10, dt);
    if (Math.abs(this.camera.fov - this.fov) > 0.01) {
      this.camera.fov = this.fov;
      this.camera.updateProjectionMatrix();
    }
  }
}
