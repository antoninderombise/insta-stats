/**
 * Contrôleur du joueur à la 3e personne (épaule droite).
 *
 * Phase 2 : déplacement marche/course/accroupi avec collisions solides,
 * montée des trottoirs, caméra à ressort avec anti-collision murs, zoom de
 * visée, lampe torche. Les actions de combat, furtivité et interactions sont
 * branchées en Phase 3.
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

const damp = (cur: number, target: number, k: number, dt: number) => cur + (target - cur) * (1 - Math.exp(-k * dt));

function dampAngle(cur: number, target: number, k: number, dt: number): number {
  let d = target - cur;
  d = Math.atan2(Math.sin(d), Math.cos(d));
  return cur + d * (1 - Math.exp(-k * dt));
}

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
  grounded = true;
  speed = 0;
  /** Surface sous les pieds (pas différenciés en Phase 4). */
  surface: SurfaceType = 'concrete';
  /** Couverture végétale actuelle (0..1). */
  grassCover = 0;

  readonly flashlight: THREE.SpotLight;
  flashlightOn = false;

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
  onFootstep: ((surface: SurfaceType, loudness: number) => void) | null = null;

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
    this.flashlight = new THREE.SpotLight(0xfff1d6, 0, 26, 0.42, 0.55, 1.6);
    this.flashlight.castShadow = settings.values.quality === 'high';
    this.flashlight.shadow.mapSize.set(1024, 1024);
    this.flashlight.shadow.bias = -0.0008;
    this.flashlight.shadow.camera.near = 0.2;
    const socket = rig.sockets.flashlight;
    socket.add(this.flashlight);
    // Cible devant la lampe : suit automatiquement l'orientation du torse.
    const target = new THREE.Object3D();
    target.position.set(0, -0.05, 4);
    socket.add(target);
    this.flashlight.target = target;
    settings.onChange((s, key) => {
      if (key === 'quality') this.flashlight.castShadow = s.quality === 'high';
    });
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
  }

  setFlashlight(on: boolean): void {
    this.flashlightOn = on;
    this.flashlight.intensity = on ? 38 : 0;
    const lens = this.rig.sockets.flashlightLens as THREE.Mesh | undefined;
    if (lens) ((lens.material as THREE.MeshStandardMaterial).emissiveIntensity = on ? 6 : 0);
  }

  update(dt: number): void {
    const inp = this.input;
    const sens = 0.0022 * this.settings.values.mouseSensitivity * (this.aiming ? 0.6 : 1);

    // --- Caméra : rotation souris -----------------------------------------------
    this.camYaw -= inp.mouseDX * sens;
    this.camPitch -= inp.mouseDY * sens * (this.settings.values.invertY ? -1 : 1);
    this.camPitch = THREE.MathUtils.clamp(this.camPitch, -1.1, 0.75);

    // --- États ------------------------------------------------------------------
    if (inp.wasPressed('crouch')) this.crouching = !this.crouching;
    if (inp.wasPressed('flashlight')) this.setFlashlight(!this.flashlightOn);
    this.aiming = inp.aimHeld;

    let fwd = 0;
    let strafe = 0;
    if (inp.isHeld('forward')) fwd += 1;
    if (inp.isHeld('back')) fwd -= 1;
    if (inp.isHeld('left')) strafe -= 1;
    if (inp.isHeld('right')) strafe += 1;
    const moving = fwd !== 0 || strafe !== 0;
    this.sprinting = moving && inp.isHeld('sprint') && !this.aiming && fwd >= 0;
    if (this.sprinting && this.crouching) this.crouching = false;

    const targetSpeed = !moving
      ? 0
      : this.aiming
        ? SPEED_AIM
        : this.crouching
          ? SPEED_CROUCH
          : this.sprinting
            ? SPEED_RUN
            : SPEED_WALK;

    // Direction relative à la caméra
    const sy = Math.sin(this.camYaw);
    const cy = Math.cos(this.camYaw);
    this.move.set(sy * fwd - cy * strafe, 0, cy * fwd + sy * strafe);
    if (moving) this.move.normalize();

    // Accélération douce (inertie légère, pas de glisse)
    const accel = moving ? 12 : 14;
    this.velocity.x = damp(this.velocity.x, this.move.x * targetSpeed, accel, dt);
    this.velocity.z = damp(this.velocity.z, this.move.z * targetSpeed, accel, dt);

    // --- Intégration + collisions ----------------------------------------------
    this.position.x += this.velocity.x * dt;
    this.position.z += this.velocity.z * dt;
    const height = this.crouching ? HEIGHT_CROUCH : HEIGHT_STAND;
    this.physics.resolveCylinder(this.position, RADIUS, height);

    const ground = this.physics.groundHeight(this.position.x, this.position.z, this.position.y, RADIUS);
    if (this.position.y <= ground + 0.001) {
      // Montée de marche lissée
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

    // --- Orientation du corps -----------------------------------------------------
    if (this.aiming) this.bodyYaw = dampAngle(this.bodyYaw, this.camYaw, 18, dt);
    else if (this.speed > 0.2) this.bodyYaw = dampAngle(this.bodyYaw, Math.atan2(this.velocity.x, this.velocity.z), 10, dt);

    // --- Animation -----------------------------------------------------------------
    this.rig.root.position.copy(this.position);
    this.rig.root.rotation.y = this.bodyYaw;
    this.rig.update(dt, { speed: this.speed, crouch: this.crouching, aim: this.aiming });

    // --- Pas (événements pour l'audio / le bruit) ----------------------------------
    if (this.speed > 0.4 && this.grounded) {
      const cadence = this.sprinting ? 0.32 : this.crouching ? 0.62 : 0.46;
      this.stepTimer -= dt;
      if (this.stepTimer <= 0) {
        this.stepTimer = cadence;
        const loud = this.sprinting ? 1 : this.crouching ? 0.15 : 0.45;
        this.onFootstep?.(this.surface, loud);
      }
    } else {
      this.stepTimer = 0.1;
    }

    this.updateCamera(dt);
  }

  private updateCamera(dt: number): void {
    this.crouchHeight = damp(this.crouchHeight, this.crouching ? 1.15 : 1.58, 8, dt);
    this.pivot.copy(this.position);
    this.pivot.y += this.crouchHeight;
    // Suivi amorti (ressort critique) : pas de saccade dans les escaliers.
    this.pivotSmoothed.x = damp(this.pivotSmoothed.x, this.pivot.x, 20, dt);
    this.pivotSmoothed.y = damp(this.pivotSmoothed.y, this.pivot.y, 12, dt);
    this.pivotSmoothed.z = damp(this.pivotSmoothed.z, this.pivot.z, 20, dt);

    const cp = Math.cos(this.camPitch);
    this.camDir.set(Math.sin(this.camYaw) * cp, Math.sin(this.camPitch), Math.cos(this.camYaw) * cp);
    this.right.set(-Math.cos(this.camYaw), 0, Math.sin(this.camYaw));

    const shoulder = this.aiming ? 0.78 : 0.62;
    const wanted = this.aiming ? 1.75 : this.sprinting ? 3.5 : 3.1;

    // Point d'épaule, puis recul vers la caméra : on teste les deux segments.
    const origin = this.tmp.copy(this.pivotSmoothed);
    this.desired.copy(this.right).multiplyScalar(shoulder);
    let shoulderLen = shoulder;
    const hs = this.physics.raycast(origin, this.right, shoulder + 0.2);
    if (hs) shoulderLen = Math.max(0, hs.distance - 0.2);
    origin.addScaledVector(this.right, shoulderLen);

    this.desired.copy(this.camDir).negate();
    const hit = this.physics.raycast(origin, this.desired, wanted + 0.25);
    const allowed = hit ? Math.max(0.35, hit.distance - 0.25) : wanted;
    // Rapproche vite (évite de voir à travers les murs), recule doucement.
    this.camDist = allowed < this.camDist ? allowed : damp(this.camDist, allowed, 4, dt);

    this.camera.position.copy(origin).addScaledVector(this.desired, this.camDist);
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
