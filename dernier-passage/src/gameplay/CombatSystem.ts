/**
 * Combat : pistolet (hitbox tête/corps, critiques, recul, rechargement),
 * tuyau en corps-à-corps, éliminations furtives, briques/bouteilles lancées
 * (diversion sonore), cocktail Molotov (zone de feu lumineuse dynamique).
 *
 * Particules, projectiles et lumières viennent de pools pré-alloués : aucune
 * création d'objet pendant le jeu.
 */
import * as THREE from 'three';
import type { Physics } from '../world/Physics';
import type { AudioEngine } from '../core/AudioEngine';
import type { InputManager } from '../core/InputManager';
import type { TextureFactory } from '../rendering/TextureFactory';
import { buildPickupModel } from '../rendering/ModelBuilders';
import type { PlayerController } from './PlayerController';
import { AIState, type Enemy, type EnemyManager, type NoiseBus } from './EnemyAI';
import type { Inventory } from './InventoryCrafting';

export const COMBAT = {
  pistolDamage: 34,
  headshotMultiplier: 3,
  pistolRange: 70,
  magSize: 8,
  fireInterval: 0.32,
  reloadTime: 1.15,
  hipSpread: 0.045,
  aimSpread: 0.006,
  pipeDamage: 34,
  meleeRange: 1.75,
  gunshotNoise: 38,
  meleeNoise: 7,
  throwNoise: 15,
  glassNoise: 19,
  fireNoise: 12,
  fireRadius: 2.6,
  fireDuration: 7,
} as const;

export type Tool = 'pistol' | 'pipe' | 'molotov';
export const TOOLS: Tool[] = ['pistol', 'pipe', 'molotov'];
export const TOOL_LABELS: Record<Tool, string> = { pistol: 'Pistolet', pipe: 'Tuyau', molotov: 'Cocktail Molotov' };

export interface CombatEvents {
  hitMarker(head: boolean, kill: boolean): void;
  toast(text: string): void;
  kill(enemy: Enemy, stealth: boolean): void;
}

// ---------------------------------------------------------------------------
// Particules
// ---------------------------------------------------------------------------

class ParticlePool {
  readonly points: THREE.Points;
  private readonly pos: Float32Array;
  private readonly col: Float32Array;
  private readonly size: Float32Array;
  private readonly vel: Float32Array;
  private readonly life: Float32Array;
  private readonly maxLife: Float32Array;
  private readonly baseSize: Float32Array;
  private readonly gravity: Float32Array;
  private readonly baseCol: Float32Array;
  private cursor = 0;

  constructor(
    readonly capacity: number,
    tex: THREE.Texture,
    additive: boolean,
  ) {
    this.pos = new Float32Array(capacity * 3);
    this.col = new Float32Array(capacity * 3);
    this.size = new Float32Array(capacity);
    this.vel = new Float32Array(capacity * 3);
    this.life = new Float32Array(capacity);
    this.maxLife = new Float32Array(capacity);
    this.baseSize = new Float32Array(capacity);
    this.gravity = new Float32Array(capacity);
    this.baseCol = new Float32Array(capacity * 3);
    for (let i = 0; i < capacity; i++) this.pos[i * 3 + 1] = -1000;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute('color', new THREE.BufferAttribute(this.col, 3).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute('aSize', new THREE.BufferAttribute(this.size, 1).setUsage(THREE.DynamicDrawUsage));
    const mat = new THREE.ShaderMaterial({
      uniforms: { uMap: { value: tex }, uScale: { value: window.innerHeight * 0.5 } },
      vertexShader: /* glsl */ `
        attribute float aSize;
        attribute vec3 color;
        varying vec3 vColor;
        uniform float uScale;
        void main() {
          vColor = color;
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          gl_Position = projectionMatrix * mv;
          gl_PointSize = aSize * uScale / max(-mv.z, 0.1);
        }`,
      fragmentShader: /* glsl */ `
        uniform sampler2D uMap;
        varying vec3 vColor;
        void main() {
          vec4 t = texture2D(uMap, gl_PointCoord);
          if (t.a < 0.02) discard;
          gl_FragColor = vec4(vColor, t.a);
        }`,
      transparent: true,
      depthWrite: false,
      blending: additive ? THREE.AdditiveBlending : THREE.NormalBlending,
    });
    this.points = new THREE.Points(geo, mat);
    this.points.frustumCulled = false;
    window.addEventListener('resize', () => (mat.uniforms.uScale.value = window.innerHeight * 0.5));
  }

  emit(x: number, y: number, z: number, vx: number, vy: number, vz: number, life: number, size: number, r: number, g: number, b: number, gravity = 0): void {
    const i = this.cursor;
    this.cursor = (this.cursor + 1) % this.capacity;
    this.pos[i * 3] = x;
    this.pos[i * 3 + 1] = y;
    this.pos[i * 3 + 2] = z;
    this.vel[i * 3] = vx;
    this.vel[i * 3 + 1] = vy;
    this.vel[i * 3 + 2] = vz;
    this.life[i] = this.maxLife[i] = life;
    this.baseSize[i] = size;
    this.gravity[i] = gravity;
    this.baseCol[i * 3] = r;
    this.baseCol[i * 3 + 1] = g;
    this.baseCol[i * 3 + 2] = b;
  }

  burst(p: THREE.Vector3, n: number, speed: number, life: number, size: number, r: number, g: number, b: number, gravity: number, up = 0.5): void {
    for (let k = 0; k < n; k++) {
      const a = Math.random() * Math.PI * 2;
      const v = speed * (0.3 + Math.random() * 0.7);
      this.emit(p.x, p.y, p.z, Math.cos(a) * v, (Math.random() * 0.8 + up) * v, Math.sin(a) * v, life * (0.6 + Math.random() * 0.6), size * (0.6 + Math.random() * 0.8), r, g, b, gravity);
    }
  }

  update(dt: number): void {
    for (let i = 0; i < this.capacity; i++) {
      if (this.life[i] <= 0) continue;
      this.life[i] -= dt;
      if (this.life[i] <= 0) {
        this.pos[i * 3 + 1] = -1000;
        this.size[i] = 0;
        continue;
      }
      this.vel[i * 3 + 1] -= this.gravity[i] * dt;
      const drag = Math.exp(-dt * 1.5);
      this.vel[i * 3] *= drag;
      this.vel[i * 3 + 2] *= drag;
      this.pos[i * 3] += this.vel[i * 3] * dt;
      this.pos[i * 3 + 1] += this.vel[i * 3 + 1] * dt;
      this.pos[i * 3 + 2] += this.vel[i * 3 + 2] * dt;
      const k = this.life[i] / this.maxLife[i];
      this.size[i] = this.baseSize[i] * (0.5 + 0.5 * k);
      this.col[i * 3] = this.baseCol[i * 3] * k;
      this.col[i * 3 + 1] = this.baseCol[i * 3 + 1] * k;
      this.col[i * 3 + 2] = this.baseCol[i * 3 + 2] * k;
    }
    const g = this.points.geometry;
    g.attributes.position.needsUpdate = true;
    g.attributes.color.needsUpdate = true;
    g.attributes.aSize.needsUpdate = true;
  }
}

// ---------------------------------------------------------------------------
// Projectiles et feux
// ---------------------------------------------------------------------------

type ThrowKind = 'brick' | 'bottle' | 'molotov';

interface Projectile {
  active: boolean;
  kind: ThrowKind;
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  model: THREE.Object3D;
  spin: THREE.Vector3;
}

interface Fire {
  active: boolean;
  pos: THREE.Vector3;
  time: number;
  light: THREE.PointLight;
  crackle: number;
}

const _o = new THREE.Vector3();
const _d = new THREE.Vector3();
const _p = new THREE.Vector3();
const _q = new THREE.Vector3();

export class CombatSystem {
  tool: Tool = 'pistol';
  mag: number = COMBAT.magSize;
  reloading = 0;
  private fireCooldown = 0;
  private meleePending = false;
  private meleeHit = false;
  private takedownTarget: Enemy | null = null;
  private takedownTimer = 0;

  private readonly additive: ParticlePool;
  private readonly smoke: ParticlePool;
  private readonly projectiles: Projectile[] = [];
  private readonly fires: Fire[] = [];
  private readonly muzzleLight: THREE.PointLight;
  private muzzleTimer = 0;

  constructor(
    scene: THREE.Scene,
    private readonly camera: THREE.PerspectiveCamera,
    private readonly player: PlayerController,
    private readonly enemies: EnemyManager,
    private readonly physics: Physics,
    private readonly inventory: Inventory,
    private readonly audio: AudioEngine,
    private readonly noise: NoiseBus,
    private readonly input: InputManager,
    tex: TextureFactory,
    private readonly events: CombatEvents,
  ) {
    this.additive = new ParticlePool(700, tex.softDot(), true);
    this.smoke = new ParticlePool(500, tex.softDot(), false);
    scene.add(this.additive.points, this.smoke.points);

    // Projectiles : 3 modèles par type, réutilisés.
    for (const kind of ['brick', 'bottle', 'molotov'] as ThrowKind[]) {
      for (let i = 0; i < 3; i++) {
        const model = buildPickupModel(kind, tex);
        model.visible = false;
        scene.add(model);
        this.projectiles.push({ active: false, kind, pos: new THREE.Vector3(), vel: new THREE.Vector3(), model, spin: new THREE.Vector3() });
      }
    }
    // Lumières de feu permanentes (intensité 0 au repos : pas de recompilation de shaders).
    for (let i = 0; i < 2; i++) {
      const light = new THREE.PointLight(0xff8a3a, 0, 14, 1.6);
      light.position.set(0, -50, 0);
      scene.add(light);
      this.fires.push({ active: false, pos: new THREE.Vector3(), time: 0, light, crackle: 0 });
    }
    this.muzzleLight = new THREE.PointLight(0xffc27a, 0, 9, 1.8);
    player.rig.sockets.muzzle.add(this.muzzleLight);
    this.updateToolVisual();
  }

  get busy(): boolean {
    return this.takedownTarget !== null;
  }

  reset(): void {
    this.mag = COMBAT.magSize;
    this.reloading = 0;
    this.tool = 'pistol';
    this.takedownTarget = null;
    for (const p of this.projectiles) {
      p.active = false;
      p.model.visible = false;
    }
    for (const f of this.fires) {
      f.active = false;
      f.light.intensity = 0;
    }
    this.updateToolVisual();
  }

  // ------------------------------------------------------------------ entrées

  update(dt: number): void {
    const inp = this.input;
    this.fireCooldown -= dt;
    this.updateTakedown(dt);

    if (this.player.alive && !this.busy) {
      // Changement d'outil
      if (inp.wasPressed('tool1')) this.setTool('pistol');
      if (inp.wasPressed('tool2')) this.setTool('pipe');
      if (inp.wasPressed('tool3')) this.setTool('molotov');
      if (inp.wasPressed('switchTool') || inp.wheel !== 0) {
        const dir = inp.wheel < 0 ? -1 : 1;
        this.setTool(TOOLS[(TOOLS.indexOf(this.tool) + dir + TOOLS.length) % TOOLS.length]);
      }
      if (inp.wasPressed('reload')) this.startReload();
      if (inp.firePressed) this.primary();
      if (inp.wasPressed('throw')) this.throwDistraction();
    }

    // Rechargement
    if (this.reloading > 0) {
      this.reloading -= dt;
      if (this.reloading <= 0) {
        const need = COMBAT.magSize - this.mag;
        const take = Math.min(need, this.inventory.resources.ammo);
        this.inventory.resources.ammo -= take;
        this.mag += take;
      }
    }

    // Coup de tuyau : l'impact tombe au milieu de l'animation
    if (this.meleePending) {
      const prog = this.player.rig.meleeProgress;
      if (prog >= 0.5 && !this.meleeHit) {
        this.meleeHit = true;
        this.resolveMelee();
      }
      if (prog < 0) this.meleePending = false;
    }

    // Lueur de bouche
    if (this.muzzleTimer > 0) {
      this.muzzleTimer -= dt;
      this.muzzleLight.intensity = this.muzzleTimer > 0 ? 25 : 0;
    }

    this.updateProjectiles(dt);
    this.updateFires(dt);
    this.additive.update(dt);
    this.smoke.update(dt);
  }

  setTool(t: Tool): void {
    if (this.tool === t) return;
    this.tool = t;
    this.reloading = 0;
    this.updateToolVisual();
  }

  private updateToolVisual(): void {
    const gun = this.player.rig.sockets.gun;
    if (gun) gun.visible = this.tool === 'pistol';
  }

  get toolStatus(): string {
    if (this.tool === 'pistol') return `${this.mag} | ${this.inventory.resources.ammo}`;
    if (this.tool === 'molotov') return `×${this.inventory.items.molotov}`;
    return '';
  }

  private primary(): void {
    if (this.tool === 'pistol') this.firePistol();
    else if (this.tool === 'pipe') this.swing();
    else this.throwMolotov();
  }

  // ------------------------------------------------------------------ pistolet

  startReload(): void {
    if (this.tool !== 'pistol' || this.reloading > 0 || this.mag >= COMBAT.magSize || this.inventory.resources.ammo <= 0) return;
    this.reloading = COMBAT.reloadTime;
    this.audio.reload();
  }

  private firePistol(): void {
    if (this.fireCooldown > 0 || this.reloading > 0) return;
    if (this.mag <= 0) {
      this.audio.dryFire();
      this.fireCooldown = 0.25;
      this.startReload();
      return;
    }
    this.mag--;
    this.fireCooldown = COMBAT.fireInterval;
    this.player.rig.triggerRecoil(1);
    this.player.kick(0.035);
    this.muzzleTimer = 0.05;
    this.audio.gunshot();
    this.noise.emit(this.player.position, COMBAT.gunshotNoise, 'gun', true);

    // Rayon depuis la caméra, au travers du réticule, avec dispersion.
    const spread = this.player.aiming ? COMBAT.aimSpread : COMBAT.hipSpread * (this.player.speed > 0.5 ? 1.5 : 1);
    this.camera.getWorldDirection(_d);
    _d.x += (Math.random() - 0.5) * spread * 2;
    _d.y += (Math.random() - 0.5) * spread * 2;
    _d.z += (Math.random() - 0.5) * spread * 2;
    _d.normalize();
    _o.copy(this.camera.position);
    // On ignore ce qui est entre la caméra et le joueur.
    const skip = Math.max(0, _o.distanceTo(this.player.position) - 1.2);
    _o.addScaledVector(_d, skip);

    const worldHit = this.physics.raycast(_o, _d, COMBAT.pistolRange);
    const worldDist = worldHit ? worldHit.distance : COMBAT.pistolRange;
    const enemyHit = this.enemies.raycast(_o, _d, worldDist);

    // Étincelles de bouche
    this.player.rig.sockets.muzzle.getWorldPosition(_p);
    this.additive.burst(_p, 6, 2.5, 0.06, 0.09, 1, 0.75, 0.4, 0, 0);
    this.smoke.burst(_p, 3, 0.6, 0.6, 0.12, 0.25, 0.24, 0.22, -0.3, 0.6);

    if (enemyHit) {
      const e = enemyHit.enemy;
      const dmg = COMBAT.pistolDamage * (enemyHit.head ? COMBAT.headshotMultiplier : 1);
      const killed = e.damage(dmg, this.player.position);
      this.smoke.burst(enemyHit.point, 10, 2.2, 0.5, 0.07, 0.22, 0.06, 0.04, 6, 0.2);
      this.audio.thud(enemyHit.point, 0.6);
      this.events.hitMarker(enemyHit.head, killed);
      if (killed) this.events.kill(e, false);
    } else if (worldHit) {
      _p.copy(_o).addScaledVector(_d, worldHit.distance);
      _q.copy(worldHit.normal);
      _p.addScaledVector(_q, 0.02);
      this.additive.burst(_p, 8, 3, 0.18, 0.05, 1, 0.8, 0.5, 9, 0.3);
      this.smoke.burst(_p, 6, 0.8, 0.9, 0.18, 0.45, 0.42, 0.38, -0.2, 0.4);
      this.audio.ricochet(_p);
      // Le bruit de l'impact attire l'attention près du point touché.
      this.noise.emit(_p, 6, 'impact', false);
    }
  }

  // ------------------------------------------------------------------ mêlée

  private swing(): void {
    if (this.player.rig.isMeleeActive || this.fireCooldown > 0) return;
    this.player.rig.triggerMelee();
    this.audio.swing();
    this.meleePending = true;
    this.meleeHit = false;
    this.fireCooldown = 0.5;
  }

  private resolveMelee(): void {
    const p = this.player.position;
    const fx = Math.sin(this.player.bodyYaw);
    const fz = Math.cos(this.player.bodyYaw);
    let target: Enemy | null = null;
    let best: number = COMBAT.meleeRange;
    for (const e of this.enemies.enemies) {
      if (!e.alive) continue;
      const dx = e.position.x - p.x;
      const dz = e.position.z - p.z;
      const d = Math.hypot(dx, dz);
      if (d > best || (dx * fx + dz * fz) / (d || 1) < 0.35) continue;
      best = d;
      target = e;
    }
    this.noise.emit(p, COMBAT.meleeNoise, 'melee', true);
    if (!target) return;
    _p.copy(target.position).y += 1.4;
    const dmg = target.type === 'stalker' ? COMBAT.pipeDamage * 0.6 : COMBAT.pipeDamage;
    const killed = target.damage(dmg, p);
    if (!killed) target.stun(target.type === 'stalker' ? 0.4 : 0.9);
    this.audio.thud(_p, 1.2);
    this.smoke.burst(_p, 8, 1.8, 0.45, 0.06, 0.2, 0.06, 0.04, 6, 0.2);
    this.player.kick(0.02);
    this.events.hitMarker(false, killed);
    if (killed) this.events.kill(target, false);
  }

  // ------------------------------------------------------------------ furtivité

  /** Cible d'élimination furtive possible (prompt) ou null. */
  takedownCandidate(): { enemy: Enemy; possible: boolean } | null {
    if (!this.player.alive || this.busy) return null;
    const p = this.player.position;
    for (const e of this.enemies.enemies) {
      if (!e.alive || e.aware) continue;
      const d = Math.hypot(e.position.x - p.x, e.position.z - p.z);
      if (d > 1.45 || Math.abs(e.position.y - p.y) > 0.6) continue;
      if (!e.isBehind(p) && e.state !== AIState.Stunned) continue;
      const possible = e.type === 'runner' || this.inventory.items.shiv > 0;
      return { enemy: e, possible };
    }
    return null;
  }

  startTakedown(e: Enemy): void {
    const shiv = e.type === 'stalker';
    if (shiv) this.inventory.items.shiv--;
    this.takedownTarget = e;
    this.takedownTimer = shiv ? 0.9 : 1.4;
    e.stun(this.takedownTimer + 0.2);
    this.player.lock(this.takedownTimer);
    this.player.faceTowards(e.position);
    this.player.rig.triggerMelee();
  }

  private updateTakedown(dt: number): void {
    const e = this.takedownTarget;
    if (!e) return;
    this.takedownTimer -= dt;
    // Colle le joueur derrière la victime.
    const back = 0.55;
    _p.set(e.position.x - Math.sin(e.yaw) * back, this.player.position.y, e.position.z - Math.cos(e.yaw) * back);
    this.player.position.lerp(_p, 1 - Math.exp(-dt * 10));
    if (this.takedownTimer <= 0) {
      e.die();
      this.audio.thud(e.position, 0.5);
      this.noise.emit(e.position, 2, 'melee', true);
      this.events.kill(e, true);
      this.takedownTarget = null;
    }
  }

  // ------------------------------------------------------------------ lancers

  private throwDistraction(): void {
    const inv = this.inventory.resources;
    const kind: ThrowKind | null = inv.bottle > 0 ? 'bottle' : inv.brick > 0 ? 'brick' : null;
    if (!kind) {
      this.events.toast('Rien à lancer (brique ou bouteille)');
      return;
    }
    if (this.launch(kind)) inv[kind]--;
  }

  private throwMolotov(): void {
    if (this.inventory.items.molotov <= 0) {
      this.events.toast('Aucun cocktail Molotov — à fabriquer [Tab]');
      return;
    }
    if (this.fireCooldown > 0) return;
    if (this.launch('molotov')) {
      this.inventory.items.molotov--;
      this.fireCooldown = 0.8;
    }
  }

  private launch(kind: ThrowKind): boolean {
    const proj = this.projectiles.find((p) => !p.active && p.kind === kind);
    if (!proj) return false;
    this.player.rig.triggerMelee();
    this.audio.swing();
    this.camera.getWorldDirection(_d);
    // Trajectoire : vers le point visé, en cloche.
    this.player.rig.sockets.leftHold.getWorldPosition(proj.pos);
    proj.pos.y = Math.max(proj.pos.y, this.player.position.y + 1.5);
    const speed = kind === 'molotov' ? 15 : 17;
    proj.vel.copy(_d).multiplyScalar(speed);
    proj.vel.y += 3.2;
    proj.spin.set(Math.random() * 10 - 5, Math.random() * 10 - 5, Math.random() * 10 - 5);
    proj.active = true;
    proj.model.visible = true;
    proj.model.position.copy(proj.pos);
    return true;
  }

  private updateProjectiles(dt: number): void {
    for (const p of this.projectiles) {
      if (!p.active) continue;
      p.vel.y -= 16 * dt;
      const step = p.vel.length() * dt;
      _d.copy(p.vel).normalize();
      // Collision décor
      const hit = this.physics.raycast(p.pos, _d, step + 0.05);
      // Collision infecté (impact direct → étourdi)
      const eh = this.enemies.raycast(p.pos, _d, hit ? hit.distance : step + 0.05);
      if (eh || hit) {
        if (eh) {
          _p.copy(eh.point);
          if (p.kind === 'brick') {
            eh.enemy.stun(1.6);
            eh.enemy.damage(10, this.player.position, false);
          } else if (p.kind === 'bottle') {
            eh.enemy.stun(1.2);
            eh.enemy.damage(8, this.player.position, false);
          }
        } else {
          _p.copy(p.pos).addScaledVector(_d, hit!.distance);
          _p.addScaledVector(hit!.normal, 0.05);
        }
        this.impact(p, _p);
        continue;
      }
      p.pos.addScaledVector(p.vel, dt);
      p.model.position.copy(p.pos);
      p.model.rotation.x += p.spin.x * dt;
      p.model.rotation.y += p.spin.y * dt;
      p.model.rotation.z += p.spin.z * dt;
      if (p.pos.y < -2) {
        p.active = false;
        p.model.visible = false;
      }
    }
  }

  private impact(p: Projectile, at: THREE.Vector3): void {
    p.active = false;
    p.model.visible = false;
    if (p.kind === 'brick') {
      this.audio.thud(at, 1);
      this.smoke.burst(at, 10, 1.2, 0.8, 0.12, 0.45, 0.36, 0.3, 3, 0.5);
      this.noise.emit(at, COMBAT.throwNoise, 'impact', false);
    } else if (p.kind === 'bottle') {
      this.audio.glass(at);
      this.additive.burst(at, 14, 2.6, 0.35, 0.035, 0.5, 0.8, 0.6, 9, 0.6);
      this.noise.emit(at, COMBAT.glassNoise, 'glass', false);
    } else {
      this.audio.glass(at);
      this.audio.ignite(at);
      this.ignite(at);
    }
  }

  // ------------------------------------------------------------------ feu

  private ignite(at: THREE.Vector3): void {
    let f = this.fires.find((x) => !x.active);
    if (!f) f = this.fires.reduce((a, b) => (a.time > b.time ? a : b));
    f.active = true;
    f.time = 0;
    f.pos.copy(at);
    f.pos.y = this.physics.groundHeight(at.x, at.z, at.y + 0.3) + 0.05;
    f.light.position.copy(f.pos).y += 0.8;
    this.noise.emit(f.pos, COMBAT.fireNoise, 'fire', false);
    // Embrasement immédiat des infectés proches.
    for (const e of this.enemies.enemies) {
      if (e.alive && e.position.distanceTo(f.pos) < COMBAT.fireRadius + 0.6) {
        e.burning = 4;
        if (e.damage(30, this.player.position)) this.events.kill(e, false);
      }
    }
  }

  private updateFires(dt: number): void {
    for (const f of this.fires) {
      if (!f.active) continue;
      f.time += dt;
      const life = 1 - f.time / COMBAT.fireDuration;
      if (life <= 0) {
        f.active = false;
        f.light.intensity = 0;
        continue;
      }
      const flicker = 0.75 + Math.sin(f.time * 23) * 0.12 + Math.sin(f.time * 37) * 0.1 + Math.random() * 0.1;
      f.light.intensity = 32 * Math.min(1, life * 2.5) * flicker;
      // Flammes et fumée
      const r = COMBAT.fireRadius * (0.6 + 0.4 * Math.min(1, f.time * 3));
      const n = Math.ceil(dt * 160 * Math.min(1, life * 2));
      for (let i = 0; i < n; i++) {
        const a = Math.random() * Math.PI * 2;
        const d = Math.sqrt(Math.random()) * r;
        this.additive.emit(
          f.pos.x + Math.cos(a) * d,
          f.pos.y,
          f.pos.z + Math.sin(a) * d,
          (Math.random() - 0.5) * 0.4,
          1.4 + Math.random() * 1.6,
          (Math.random() - 0.5) * 0.4,
          0.4 + Math.random() * 0.5,
          0.28 + Math.random() * 0.3,
          1,
          0.45 + Math.random() * 0.25,
          0.12,
          -1,
        );
      }
      // Cœur jaune vif, plus court, et braises projetées
      if (Math.random() < dt * 60 * life) {
        const a = Math.random() * Math.PI * 2;
        const d = Math.sqrt(Math.random()) * r * 0.6;
        this.additive.emit(f.pos.x + Math.cos(a) * d, f.pos.y, f.pos.z + Math.sin(a) * d, 0, 0.9 + Math.random(), 0, 0.3 + Math.random() * 0.25, 0.2, 1, 0.85, 0.45, -1);
      }
      if (Math.random() < dt * 18 * life) {
        this.additive.emit(f.pos.x + (Math.random() - 0.5) * r, f.pos.y + 0.3, f.pos.z + (Math.random() - 0.5) * r, (Math.random() - 0.5) * 1.5, 2.5 + Math.random() * 2.5, (Math.random() - 0.5) * 1.5, 1.1 + Math.random() * 0.6, 0.06, 1, 0.55, 0.15, 0.4);
      }
      if (Math.random() < dt * 14) {
        this.smoke.emit(f.pos.x + (Math.random() - 0.5) * r, f.pos.y + 1, f.pos.z + (Math.random() - 0.5) * r, 0.2, 1.2, 0.1, 2.5, 0.9, 0.12, 0.11, 0.1, -0.3);
      }
      f.crackle -= dt;
      if (f.crackle <= 0) {
        f.crackle = 0.35;
        this.audio.crackle(f.pos);
      }
      // Dégâts de zone
      for (const e of this.enemies.enemies) {
        if (e.alive && e.position.distanceTo(f.pos) < r) e.burning = Math.max(e.burning, 1.5);
      }
      if (this.player.alive && this.player.position.distanceTo(f.pos) < r * 0.85) this.player.takeDamage(14 * dt, f.pos, true);
    }
  }
}
