/**
 * Construction procédurale des modèles : personnages articulés (hiérarchie
 * d'os + animation procédurale), infectés, véhicules, bâtiments en ruine,
 * végétation (géométries pour InstancedMesh) et accessoires.
 */
import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import { applyBoxUV, mulberry32, type TextureFactory } from './TextureFactory';

// ===========================================================================
// Utilitaires géométriques
// ===========================================================================

/** Capsule effilée (rayon haut r1, rayon bas r2) qui pend sous son pivot. */
function taperedLimb(r1: number, r2: number, len: number, radial = 14): THREE.LatheGeometry {
  const pts: THREE.Vector2[] = [];
  const seg = 6;
  for (let i = 0; i <= seg; i++) {
    const a = -Math.PI / 2 + (i / seg) * (Math.PI / 2);
    pts.push(new THREE.Vector2(Math.max(0.0001, r2 * Math.cos(a)), -len + r2 * Math.sin(a)));
  }
  for (let i = 1; i <= seg; i++) {
    const a = (i / seg) * (Math.PI / 2);
    pts.push(new THREE.Vector2(Math.max(0.0001, r1 * Math.cos(a)), r1 * Math.sin(a)));
  }
  return new THREE.LatheGeometry(pts, radial);
}

/** Volume de révolution défini par une suite (y, rayon). */
function profileLathe(profile: [number, number][], radial = 20): THREE.LatheGeometry {
  return new THREE.LatheGeometry(
    profile.map(([y, r]) => new THREE.Vector2(Math.max(0.0001, r), y)),
    radial,
  );
}

function mesh(geo: THREE.BufferGeometry, mat: THREE.Material, parent?: THREE.Object3D, shadow = true): THREE.Mesh {
  const m = new THREE.Mesh(geo, mat);
  m.castShadow = shadow;
  m.receiveShadow = true;
  parent?.add(m);
  return m;
}

function joint(parent: THREE.Object3D, x: number, y: number, z: number, name: string): THREE.Group {
  const g = new THREE.Group();
  g.name = name;
  g.position.set(x, y, z);
  parent.add(g);
  return g;
}

const damp = (cur: number, target: number, k: number, dt: number) => cur + (target - cur) * (1 - Math.exp(-k * dt));

// ===========================================================================
// Matériaux des personnages
// ===========================================================================

export interface CharacterMaterials {
  skin: THREE.MeshStandardMaterial;
  jacket: THREE.MeshStandardMaterial;
  shirt: THREE.MeshStandardMaterial;
  jeans: THREE.MeshStandardMaterial;
  leather: THREE.MeshStandardMaterial;
  hair: THREE.MeshStandardMaterial;
  canvas: THREE.MeshStandardMaterial;
  metal: THREE.MeshStandardMaterial;
  gunMetal: THREE.MeshStandardMaterial;
  lens: THREE.MeshStandardMaterial;
  eye: THREE.MeshStandardMaterial;
  infectedSkin: THREE.MeshStandardMaterial;
  fungus: THREE.MeshStandardMaterial;
  fungusDark: THREE.MeshStandardMaterial;
  rags: THREE.MeshStandardMaterial;
  ragsDark: THREE.MeshStandardMaterial;
}

export function createCharacterMaterials(tex: TextureFactory): CharacterMaterials {
  const fabric = tex.get('fabric');
  const bark = tex.get('bark');
  const cloth = (color: number, rough = 0.95) =>
    new THREE.MeshStandardMaterial({ color, map: fabric.map, normalMap: fabric.normalMap, roughness: rough, metalness: 0 });
  return {
    skin: new THREE.MeshStandardMaterial({ color: 0xc89474, roughness: 0.62 }),
    jacket: cloth(0x4e5236),
    shirt: cloth(0x6d5a48),
    jeans: cloth(0x34465c),
    leather: new THREE.MeshStandardMaterial({ color: 0x3f2a1c, roughness: 0.7, metalness: 0.05 }),
    hair: new THREE.MeshStandardMaterial({ color: 0x2a1d14, roughness: 0.85 }),
    canvas: cloth(0x6b5a3d),
    metal: new THREE.MeshStandardMaterial({ color: 0x8a8a85, roughness: 0.35, metalness: 0.9 }),
    gunMetal: new THREE.MeshStandardMaterial({ color: 0x23252a, roughness: 0.4, metalness: 0.8 }),
    lens: new THREE.MeshStandardMaterial({ color: 0x222222, emissive: 0xfff1d0, emissiveIntensity: 0, roughness: 0.1 }),
    eye: new THREE.MeshStandardMaterial({ color: 0x1a1410, roughness: 0.2 }),
    infectedSkin: new THREE.MeshStandardMaterial({ color: 0x9a9479, roughness: 0.7 }),
    fungus: new THREE.MeshStandardMaterial({
      color: 0xb99a6a,
      map: bark.map,
      normalMap: bark.normalMap,
      roughness: 0.8,
    }),
    fungusDark: new THREE.MeshStandardMaterial({ color: 0x6e5236, normalMap: bark.normalMap, roughness: 0.75 }),
    rags: cloth(0x5a5448),
    ragsDark: cloth(0x2f3035),
  };
}

// ===========================================================================
// Squelette humanoïde articulé + animation procédurale
// ===========================================================================

export type RigStyle = 'survivor' | 'runner' | 'stalker';

interface Arm {
  shoulder: THREE.Group;
  upper: THREE.Group;
  fore: THREE.Group;
  hand: THREE.Group;
}
interface Leg {
  thigh: THREE.Group;
  shin: THREE.Group;
  foot: THREE.Group;
}

export interface RigUpdate {
  /** Vitesse horizontale (m/s). */
  speed: number;
  crouch?: boolean;
  aim?: boolean;
  /** Infectés : bras tendus en poursuite. */
  chase?: boolean;
  /** Mode « clic » du traqueur (écholocalisation). */
  clicking?: boolean;
}

const HIP_HEIGHT = 0.96;

export class HumanoidRig {
  readonly root = new THREE.Group();
  readonly hips: THREE.Group;
  readonly spine: THREE.Group;
  readonly chest: THREE.Group;
  readonly neck: THREE.Group;
  readonly head: THREE.Group;
  readonly armL: Arm;
  readonly armR: Arm;
  readonly legL: Leg;
  readonly legR: Leg;

  /** Points d'attache publics (lampe, arme, bouche du canon…). */
  readonly sockets: Record<string, THREE.Object3D> = {};
  /** Maillages ciblables pour les hitbox (tête / corps). */
  readonly headMeshes: THREE.Mesh[] = [];
  readonly bodyMeshes: THREE.Mesh[] = [];

  private phase = 0;
  private t = Math.random() * 10;
  private crouchBlend = 0;
  private aimBlend = 0;
  private runBlend = 0;
  private moveAmp = 0;
  private chaseBlend = 0;
  private recoil = 0;
  private melee = -1;
  private stagger = 0;
  private attack = -1;
  private death = -1;
  private twitch = 0;
  private readonly rnd: () => number;

  constructor(readonly style: RigStyle, seed = 1) {
    this.rnd = mulberry32(seed);
    const r = this.root;
    this.hips = joint(r, 0, HIP_HEIGHT, 0, 'hips');
    this.spine = joint(this.hips, 0, 0.1, 0, 'spine');
    this.chest = joint(this.spine, 0, 0.2, 0, 'chest');
    this.neck = joint(this.chest, 0, 0.36, 0.01, 'neck');
    this.head = joint(this.neck, 0, 0.09, 0.02, 'head');
    const arm = (side: number): Arm => {
      const shoulder = joint(this.chest, side * 0.19, 0.31, 0, side > 0 ? 'shoulderL' : 'shoulderR');
      const upper = joint(shoulder, side * 0.03, 0, 0, 'upper');
      const fore = joint(upper, 0, -0.29, 0, 'fore');
      const hand = joint(fore, 0, -0.26, 0, 'hand');
      return { shoulder, upper, fore, hand };
    };
    const leg = (side: number): Leg => {
      const thigh = joint(this.hips, side * 0.1, -0.04, 0, 'thigh');
      const shin = joint(thigh, 0, -0.44, 0, 'shin');
      const foot = joint(shin, 0, -0.43, 0, 'foot');
      return { thigh, shin, foot };
    };
    // Face à +Z : la gauche du personnage est +X.
    this.armL = arm(1);
    this.armR = arm(-1);
    this.legL = leg(1);
    this.legR = leg(-1);
  }

  // ---------------------------------------------------------------- déclencheurs
  triggerRecoil(strength = 1): void {
    this.recoil = Math.min(1.5, this.recoil + strength);
  }
  triggerMelee(): void {
    this.melee = 0;
  }
  triggerStagger(): void {
    this.stagger = 1;
  }
  triggerAttack(): void {
    this.attack = 0;
  }
  triggerDeath(): void {
    if (this.death < 0) this.death = 0;
  }
  /** Remet le squelette debout (reprise au checkpoint). */
  revive(): void {
    this.death = this.melee = this.attack = -1;
    this.stagger = this.recoil = 0;
    this.hips.position.y = HIP_HEIGHT;
    for (const j of [this.hips, this.spine, this.chest, this.neck, this.head]) j.rotation.set(0, 0, 0);
    for (const a of [this.armL, this.armR]) a.upper.rotation.set(0, 0, 0);
  }
  get isMeleeActive(): boolean {
    return this.melee >= 0;
  }
  get isAttacking(): boolean {
    return this.attack >= 0;
  }
  /** Progression de l'attaque (0..1) ou -1. */
  get attackProgress(): number {
    return this.attack;
  }
  get meleeProgress(): number {
    return this.melee;
  }

  update(dt: number, u: RigUpdate): void {
    this.t += dt;
    const infected = this.style !== 'survivor';
    const speed = u.speed;
    this.crouchBlend = damp(this.crouchBlend, u.crouch ? 1 : 0, 9, dt);
    this.aimBlend = damp(this.aimBlend, u.aim ? 1 : 0, 14, dt);
    this.runBlend = damp(this.runBlend, THREE.MathUtils.clamp((speed - 2.4) / 2.2, 0, 1), 6, dt);
    this.moveAmp = damp(this.moveAmp, Math.min(1, speed / 1.6), 8, dt);
    this.chaseBlend = damp(this.chaseBlend, u.chase ? 1 : 0, 5, dt);
    this.recoil = damp(this.recoil, 0, 14, dt);
    this.stagger = damp(this.stagger, 0, 3.5, dt);
    if (this.melee >= 0) {
      this.melee += dt / 0.42;
      if (this.melee >= 1) this.melee = -1;
    }
    if (this.attack >= 0) {
      this.attack += dt / 0.7;
      if (this.attack >= 1) this.attack = -1;
    }

    const crouch = this.crouchBlend;
    const run = this.runBlend;
    const aim = this.aimBlend;
    const amp = this.moveAmp * (0.55 + run * 0.35) * (1 - crouch * 0.35);

    // Longueur de foulée ~1.4 m (marche) à 2.2 m (course) : cadence liée à la vitesse.
    const stride = 1.35 + run * 0.9 - crouch * 0.35;
    this.phase += (speed / stride) * Math.PI * 2 * dt * 0.5;
    if (speed < 0.05) this.phase = damp(this.phase, Math.round(this.phase / Math.PI) * Math.PI, 4, dt);
    const s = Math.sin(this.phase);
    const c = Math.cos(this.phase);

    // --- Mort : effondrement procédural ------------------------------------
    if (this.death >= 0) {
      this.death = Math.min(1, this.death + dt * 1.6);
      const d = this.death;
      const e = 1 - (1 - d) * (1 - d);
      this.hips.position.y = HIP_HEIGHT - e * (HIP_HEIGHT - 0.18);
      this.hips.rotation.x = -e * 1.35;
      this.spine.rotation.x = e * 0.2;
      this.legL.thigh.rotation.x = e * 1.2;
      this.legR.thigh.rotation.x = e * 1.0;
      this.legL.shin.rotation.x = e * 0.4;
      this.legR.shin.rotation.x = e * 0.8;
      this.armL.upper.rotation.set(-e * 2.6, 0, e * 0.5);
      this.armR.upper.rotation.set(-e * 2.4, 0, -e * 0.6);
      this.head.rotation.set(e * 0.3, e * 0.5, 0);
      return;
    }

    // --- Jambes --------------------------------------------------------------
    const legSwing = 0.5 + run * 0.25;
    const kneeLift = 0.75 + run * 0.6;
    const thighBase = -crouch * 1.05;
    const shinBase = crouch * 1.75;
    const legPose = (leg: Leg, ph: number) => {
      const ls = Math.sin(ph);
      const lc = Math.cos(ph);
      leg.thigh.rotation.x = thighBase - ls * legSwing * amp;
      leg.shin.rotation.x = shinBase + Math.max(0, lc) * kneeLift * amp + 0.05;
      // Pied à plat (compense cuisse + tibia).
      leg.foot.rotation.x = -(leg.thigh.rotation.x + leg.shin.rotation.x) * 0.85;
    };
    legPose(this.legL, this.phase);
    legPose(this.legR, this.phase + Math.PI);
    this.legL.thigh.rotation.z = 0.03;
    this.legR.thigh.rotation.z = -0.03;

    // --- Bassin et colonne ------------------------------------------------------
    const breath = Math.sin(this.t * (1.7 + run * 1.5)) * (0.012 + run * 0.01);
    this.hips.position.y = HIP_HEIGHT - crouch * 0.4 - Math.abs(c) * 0.035 * amp + (1 - this.moveAmp) * breath * 0.3;
    this.hips.rotation.y = s * 0.1 * amp * (1 - aim);
    this.hips.rotation.z = c * 0.04 * amp;

    let hunch = run * 0.22 + crouch * 0.32;
    if (this.style === 'runner') hunch += 0.38 + this.chaseBlend * 0.15;
    if (this.style === 'stalker') hunch += 0.3;
    this.spine.rotation.x = hunch * 0.55 - this.stagger * 0.45;
    this.chest.rotation.x = hunch * 0.45 + breath - this.recoil * 0.05;
    this.chest.rotation.y = -s * 0.16 * amp * (1 - aim) + (this.melee >= 0 ? this.meleeTwist() : 0);
    this.chest.scale.setScalar(1 + breath * 0.6);

    // --- Tête -------------------------------------------------------------------
    this.head.rotation.x = -hunch * 0.6 + Math.sin(this.t * 0.6) * 0.03;
    this.head.rotation.y = Math.sin(this.t * 0.35) * 0.08 * (1 - aim);
    this.head.rotation.z = 0;
    if (infected) {
      // Tics nerveux irréguliers.
      if (this.rnd() < dt * (this.style === 'stalker' ? 1.8 : 1.1)) this.twitch = 1;
      this.twitch = damp(this.twitch, 0, 7, dt);
      const tw = this.twitch;
      this.head.rotation.z = Math.sin(this.t * 31) * 0.25 * tw + Math.sin(this.t * 2.3) * 0.08;
      this.head.rotation.y += Math.sin(this.t * 23) * 0.2 * tw;
      if (this.style === 'stalker' && u.clicking) {
        this.head.rotation.y += Math.sin(this.t * 38) * 0.07;
        this.head.rotation.x += Math.sin(this.t * 19) * 0.05;
      }
    }
    if (this.stagger > 0.01) {
      this.head.rotation.x -= this.stagger * 0.4;
      this.head.rotation.z += Math.sin(this.t * 15) * this.stagger * 0.3;
    }

    // --- Bras ---------------------------------------------------------------------
    const armSwing = (0.45 + run * 0.55) * amp;
    const elbowBase = -0.18 - run * 1.05 - crouch * 0.3;
    // Bras gauche
    let lx = s * armSwing - crouch * 0.25;
    let lz = 0.1 + run * 0.05;
    let lfx = elbowBase - Math.max(0, s) * 0.3 * amp;
    // Bras droit
    let rx = -s * armSwing - crouch * 0.25;
    let rz = -0.1 - run * 0.05;
    let rfx = elbowBase - Math.max(0, -s) * 0.3 * amp;
    let rUpperY = 0;

    if (infected) {
      const reach = this.chaseBlend;
      const sway = Math.sin(this.t * 1.3);
      lx = THREE.MathUtils.lerp(lx * 0.6 - 0.25 + sway * 0.05, -1.1 + s * 0.35, reach);
      rx = THREE.MathUtils.lerp(rx * 0.6 - 0.2 - sway * 0.05, -1.05 - s * 0.35, reach);
      lfx = THREE.MathUtils.lerp(-0.5, -0.25, reach);
      rfx = THREE.MathUtils.lerp(-0.6, -0.25, reach);
      lz = 0.18;
      rz = -0.18;
      if (this.attack >= 0) {
        // Bond en avant : armé puis saisie.
        const a = this.attack;
        const k = a < 0.4 ? a / 0.4 : 1 - (a - 0.4) / 0.6;
        lx = THREE.MathUtils.lerp(lx, -1.9, k);
        rx = THREE.MathUtils.lerp(rx, -1.9, k);
        lfx = THREE.MathUtils.lerp(lfx, -0.1, k);
        rfx = THREE.MathUtils.lerp(rfx, -0.1, k);
        this.spine.rotation.x += k * 0.35;
      }
    } else {
      // Visée : bras droit tendu, bras gauche en soutien.
      rx = THREE.MathUtils.lerp(rx, -1.5 - this.recoil * 0.3, aim);
      rz = THREE.MathUtils.lerp(rz, 0.12, aim);
      rfx = THREE.MathUtils.lerp(rfx, -0.08, aim);
      rUpperY = THREE.MathUtils.lerp(0, 0.1, aim);
      lx = THREE.MathUtils.lerp(lx, -1.35, aim);
      lz = THREE.MathUtils.lerp(lz, -0.55, aim);
      lfx = THREE.MathUtils.lerp(lfx, -0.45, aim);
      if (this.melee >= 0) {
        const m = this.melee;
        const wind = m < 0.35 ? m / 0.35 : 1;
        const strike = m < 0.35 ? 0 : Math.min(1, (m - 0.35) / 0.25);
        const back = m < 0.7 ? 0 : (m - 0.7) / 0.3;
        const target = -2.5 * wind + 1.9 * strike;
        rx = THREE.MathUtils.lerp(target, rx, back);
        rz = THREE.MathUtils.lerp(-0.5 * wind + 0.6 * strike, rz, back);
        rfx = THREE.MathUtils.lerp(-1.2 * wind + 1.0 * strike, rfx, back);
      }
    }
    this.armL.upper.rotation.set(lx, 0, lz);
    this.armL.fore.rotation.set(lfx, 0, 0);
    this.armR.upper.rotation.set(rx, rUpperY, rz);
    this.armR.fore.rotation.set(rfx, 0, 0);
    this.armL.hand.rotation.x = -0.1;
    this.armR.hand.rotation.x = THREE.MathUtils.lerp(-0.1, 0.1, aim);
  }

  private meleeTwist(): number {
    const m = this.melee;
    return m < 0.35 ? (m / 0.35) * 0.5 : 0.5 - Math.min(1, (m - 0.35) / 0.3) * 1.0;
  }
}

// ===========================================================================
// Construction des personnages
// ===========================================================================

interface BodyOptions {
  torsoMat: THREE.Material;
  pelvisMat: THREE.Material;
  upperArmMat: THREE.Material;
  foreArmMat: THREE.Material;
  handMat: THREE.Material;
  legMat: THREE.Material;
  footMat: THREE.Material;
  skinMat: THREE.Material;
  bulk?: number;
}

/** Corps commun : bassin, torse, membres effilés, tête. */
function buildBody(rig: HumanoidRig, o: BodyOptions): void {
  const b = o.bulk ?? 1;
  // Bassin
  const pelvis = mesh(profileLathe([[-0.1, 0.0], [-0.08, 0.12], [0.0, 0.16], [0.12, 0.145], [0.16, 0.135]]), o.pelvisMat, rig.hips);
  pelvis.scale.set(b, 1, 0.72);
  rig.bodyMeshes.push(pelvis);
  // Torse : taille fine, poitrine large, épaules arrondies
  const torso = mesh(
    profileLathe([
      [-0.12, 0.13],
      [0.0, 0.145],
      [0.12, 0.165],
      [0.24, 0.185],
      [0.32, 0.18],
      [0.37, 0.13],
      [0.4, 0.06],
      [0.41, 0.0],
    ]),
    o.torsoMat,
    rig.chest,
  );
  torso.scale.set(1.08 * b, 1, 0.68 * b);
  rig.bodyMeshes.push(torso);
  // Cou
  mesh(taperedLimb(0.048, 0.055, 0.07, 10), o.skinMat, rig.neck).position.y = 0.06;
  // Bras
  for (const arm of [rig.armL, rig.armR]) {
    mesh(new THREE.SphereGeometry(0.062 * b, 14, 10), o.upperArmMat, arm.shoulder);
    rig.bodyMeshes.push(mesh(taperedLimb(0.058 * b, 0.047 * b, 0.25), o.upperArmMat, arm.upper));
    rig.bodyMeshes.push(mesh(taperedLimb(0.047 * b, 0.037, 0.22), o.foreArmMat, arm.fore));
    buildHand(arm.hand, o.handMat, arm === rig.armL);
  }
  // Jambes
  for (const leg of [rig.legL, rig.legR]) {
    rig.bodyMeshes.push(mesh(taperedLimb(0.085 * b, 0.06 * b, 0.38), o.legMat, leg.thigh));
    rig.bodyMeshes.push(mesh(taperedLimb(0.06 * b, 0.045, 0.37), o.legMat, leg.shin));
    const foot = mesh(new RoundedBoxGeometry(0.1, 0.08, 0.25, 2, 0.03), o.footMat, leg.foot);
    foot.position.set(0, -0.02, 0.05);
  }
}

/** Gaussienne anisotrope autour de c (rayons rx, ry, rz). */
function bump(x: number, y: number, z: number, cx: number, cy: number, cz: number, rx: number, ry: number, rz: number): number {
  const dx = (x - cx) / rx;
  const dy = (y - cy) / ry;
  const dz = (z - cz) / rz;
  return Math.exp(-(dx * dx + dy * dy + dz * dz));
}

const headGeoCache = new Map<string, THREE.BufferGeometry>();

/** Tête sculptée d'un seul tenant : crâne, arcades, orbites, nez, pommettes, lèvres, mâchoire, menton. */
function sculptedHeadGeometry(gaunt = 0): THREE.BufferGeometry {
  const key = 'h' + gaunt;
  const hit = headGeoCache.get(key);
  if (hit) return hit;
  const geo = new THREE.SphereGeometry(1, 64, 48);
  const p = geo.getAttribute('position');
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i);
    const y = p.getY(i);
    const z = p.getZ(i);
    const ax = Math.abs(x);
    let r = 1;
    if (z > 0) {
      r += 0.09 * bump(ax, y, z, 0.33, 0.3, 0.9, 0.22, 0.1, 0.3); // arcades
      r -= (0.14 + gaunt * 0.04) * bump(ax, y, z, 0.33, 0.13, 0.92, 0.15, 0.1, 0.3); // orbites
      r += 0.28 * bump(x, y, z, 0, 0.02, 1, 0.075, 0.2, 0.3); // arête du nez
      r += 0.2 * bump(x, y, z, 0, -0.1, 1, 0.1, 0.08, 0.3); // bout du nez
      r += 0.05 * bump(ax, y, z, 0.1, -0.14, 0.95, 0.06, 0.05, 0.3); // ailes du nez
      r += (0.06 - gaunt * 0.05) * bump(ax, y, z, 0.6, 0.0, 0.75, 0.22, 0.14, 0.3); // pommettes
      r -= gaunt * 0.08 * bump(ax, y, z, 0.6, -0.25, 0.7, 0.18, 0.15, 0.3); // joues creuses
      r += 0.045 * bump(x, y, z, 0, -0.29, 0.97, 0.2, 0.045, 0.3); // lèvre sup.
      r -= 0.035 * bump(x, y, z, 0, -0.35, 0.97, 0.24, 0.025, 0.3); // commissure
      r += 0.04 * bump(x, y, z, 0, -0.41, 0.95, 0.17, 0.045, 0.3); // lèvre inf.
      r += 0.07 * bump(x, y, z, 0, -0.66, 0.78, 0.2, 0.12, 0.3); // menton
    }
    r -= 0.04 * bump(ax, y, z, 0.88, 0.3, 0.25, 0.15, 0.2, 0.3); // tempes
    if (z < 0) r += 0.05 * Math.min(1, -z) * Math.max(0, y + 0.3); // occiput
    let nx = x * r;
    let ny = y * r;
    let nz = z * r;
    if (y < -0.1) {
      const t = -y - 0.1;
      nx *= 1 - 0.3 * t; // mâchoire qui s'affine vers le menton
      ny -= t * 0.18; // visage plus long
      if (z > 0.2) nz += t * 0.12;
    }
    p.setXYZ(i, nx * 0.094, ny * 0.112, nz * 0.104);
  }
  geo.computeVertexNormals();
  headGeoCache.set(key, geo);
  return geo;
}

const eyeWhite = () => cachedMat('eyeWhite', () => new THREE.MeshStandardMaterial({ color: 0xcfc6b8, roughness: 0.3 }));

function buildHead(rig: HumanoidRig, skin: THREE.Material, eye: THREE.Material | null, gaunt = 0): THREE.Mesh {
  const skull = mesh(sculptedHeadGeometry(gaunt), skin, rig.head);
  skull.position.set(0, 0.105, -0.005);
  rig.headMeshes.push(skull);
  // Oreilles (coquille aplatie)
  for (const sx of [-1, 1]) {
    const ear = mesh(new THREE.SphereGeometry(0.026, 12, 10), skin, rig.head, false);
    ear.scale.set(0.35, 1.05, 0.75);
    ear.position.set(sx * 0.09, 0.1, -0.012);
    ear.rotation.y = sx * 0.35;
  }
  if (eye) {
    for (const sx of [-1, 1]) {
      const white = mesh(new THREE.SphereGeometry(0.0088, 12, 10), eyeWhite(), rig.head, false);
      white.position.set(sx * 0.031, 0.118, 0.0765);
      const iris = mesh(new THREE.SphereGeometry(0.0042, 10, 8), eye, rig.head, false);
      iris.position.set(sx * 0.031, 0.118, 0.0838);
    }
  }
  return skull;
}

/** Main : paume, quatre doigts légèrement repliés et pouce. */
function buildHand(parent: THREE.Object3D, mat: THREE.Material, left: boolean): void {
  const palm = mesh(new RoundedBoxGeometry(0.068, 0.08, 0.03, 2, 0.012), mat, parent);
  palm.position.y = -0.045;
  for (let f = 0; f < 4; f++) {
    const len = [0.068, 0.076, 0.072, 0.058][f];
    const fg = new THREE.Group();
    fg.position.set((f - 1.5) * 0.017, -0.083, 0.002);
    fg.rotation.x = 0.35 + f * 0.05;
    parent.add(fg);
    mesh(taperedLimb(0.0085, 0.0072, len, 7), mat, fg, false);
  }
  const thumb = new THREE.Group();
  thumb.position.set(left ? -0.03 : 0.03, -0.035, 0.012);
  thumb.rotation.set(0.5, 0, left ? 0.7 : -0.7);
  parent.add(thumb);
  mesh(taperedLimb(0.01, 0.0085, 0.055, 7), mat, thumb, false);
}

/** Chevelure : calotte déformée par un bruit pour des mèches irrégulières. */
function hairGeometry(seed: number): THREE.BufferGeometry {
  const rnd = mulberry32(seed);
  const geo = new THREE.SphereGeometry(0.108, 40, 24, 0, Math.PI * 2, 0, Math.PI * 0.6);
  const p = geo.getAttribute('position');
  const ph = [rnd() * 6, rnd() * 6, rnd() * 6];
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i);
    const y = p.getY(i);
    const z = p.getZ(i);
    const n = 1 + 0.06 * Math.sin(x * 90 + ph[0]) * Math.sin(z * 70 + ph[1]) + 0.04 * Math.sin((x + y) * 160 + ph[2]);
    p.setXYZ(i, x * n, y * (0.98 + (n - 1) * 0.5), z * n);
  }
  geo.computeVertexNormals();
  return geo;
}

/** Le survivant jouable : veste, jean, bottes, sac à dos détaillé, lampe, pistolet. */
export function buildSurvivor(mats: CharacterMaterials): HumanoidRig {
  const rig = new HumanoidRig('survivor', 7);
  buildBody(rig, {
    torsoMat: mats.jacket,
    pelvisMat: mats.jeans,
    upperArmMat: mats.jacket,
    foreArmMat: mats.jacket,
    handMat: mats.skin,
    legMat: mats.jeans,
    footMat: mats.leather,
    skinMat: mats.skin,
  });
  buildHead(rig, mats.skin, mats.eye);
  // Cheveux en mèches irrégulières + barbe de quelques jours (coquille sur le bas du visage)
  const hair = mesh(hairGeometry(7), mats.hair, rig.head);
  hair.scale.set(0.93, 1.05, 1.04);
  hair.position.set(0, 0.118, -0.018);
  hair.rotation.x = -0.5;

  // Col de veste + écharpe
  const collar = mesh(new THREE.TorusGeometry(0.075, 0.03, 10, 22), mats.canvas, rig.chest);
  collar.rotation.x = Math.PI / 2;
  collar.position.y = 0.38;
  collar.scale.set(1.15, 1, 0.9);
  // Poches de poitrine
  for (const sx of [-1, 1]) {
    const pocket = mesh(new RoundedBoxGeometry(0.09, 0.09, 0.025, 2, 0.01), mats.jacket, rig.chest);
    pocket.position.set(sx * 0.08, 0.2, 0.125);
  }
  // Ceinture + boucle
  const belt = mesh(new THREE.TorusGeometry(0.15, 0.018, 6, 28), mats.leather, rig.hips);
  belt.rotation.x = Math.PI / 2;
  belt.scale.set(1, 0.72, 1);
  belt.position.y = 0.1;
  const buckle = mesh(new THREE.BoxGeometry(0.04, 0.03, 0.01), mats.metal, rig.hips);
  buckle.position.set(0, 0.1, 0.112);
  // Holster sur la cuisse droite
  const holster = mesh(new RoundedBoxGeometry(0.06, 0.14, 0.04, 2, 0.01), mats.leather, rig.legR.thigh);
  holster.position.set(-0.08, -0.12, 0);

  // Sac à dos détaillé
  const pack = new THREE.Group();
  pack.position.set(0, 0.2, -0.17);
  rig.chest.add(pack);
  mesh(new RoundedBoxGeometry(0.32, 0.42, 0.17, 3, 0.04), mats.canvas, pack);
  const flap = mesh(new RoundedBoxGeometry(0.3, 0.14, 0.18, 3, 0.04), mats.jacket, pack);
  flap.position.set(0, 0.16, -0.01);
  const front = mesh(new RoundedBoxGeometry(0.22, 0.16, 0.06, 2, 0.02), mats.canvas, pack);
  front.position.set(0, -0.08, -0.11);
  for (const sx of [-1, 1]) {
    const side = mesh(new RoundedBoxGeometry(0.06, 0.18, 0.1, 2, 0.02), mats.jacket, pack);
    side.position.set(sx * 0.19, -0.06, 0);
    const strapBuckle = mesh(new THREE.BoxGeometry(0.025, 0.02, 0.01), mats.metal, pack);
    strapBuckle.position.set(sx * 0.07, 0.07, -0.096);
    // Bretelles passant sur les épaules
    const strap = mesh(new THREE.BoxGeometry(0.045, 0.42, 0.012), mats.leather, rig.chest);
    strap.position.set(sx * 0.09, 0.2, 0.13);
    strap.rotation.x = -0.08;
    const over = mesh(new THREE.TorusGeometry(0.11, 0.008, 4, 12, Math.PI), mats.leather, rig.chest);
    over.position.set(sx * 0.09, 0.36, -0.01);
    over.rotation.y = Math.PI / 2;
  }
  // Sac de couchage roulé
  const roll = mesh(new THREE.CylinderGeometry(0.06, 0.06, 0.36, 16), mats.shirt, pack);
  roll.rotation.z = Math.PI / 2;
  roll.position.set(0, 0.27, -0.02);
  for (const sx of [-1, 1]) {
    const tie = mesh(new THREE.TorusGeometry(0.062, 0.006, 4, 16), mats.leather, pack);
    tie.rotation.y = Math.PI / 2;
    tie.position.set(sx * 0.1, 0.27, -0.02);
  }
  // Bouteille d'eau sur le côté
  const bottle = mesh(new THREE.CylinderGeometry(0.03, 0.03, 0.15, 12), mats.metal, pack);
  bottle.position.set(-0.2, 0.06, 0.02);

  // Lampe torche fixée à la bretelle gauche
  const torch = new THREE.Group();
  torch.position.set(0.1, 0.27, 0.15);
  rig.chest.add(torch);
  const body = mesh(new THREE.CylinderGeometry(0.018, 0.016, 0.11, 12), mats.gunMetal, torch);
  body.rotation.x = Math.PI / 2;
  const head = mesh(new THREE.CylinderGeometry(0.026, 0.02, 0.035, 14), mats.gunMetal, torch);
  head.rotation.x = Math.PI / 2;
  head.position.z = 0.06;
  const lens = mesh(new THREE.CircleGeometry(0.022, 16), mats.lens, torch, false);
  lens.position.z = 0.078;
  const lensSocket = new THREE.Object3D();
  lensSocket.position.z = 0.09;
  torch.add(lensSocket);
  rig.sockets.flashlight = lensSocket;
  rig.sockets.flashlightLens = lens;

  // Pistolet dans la main droite
  const gun = new THREE.Group();
  gun.position.set(0, -0.08, 0.03);
  gun.rotation.x = Math.PI / 2;
  rig.armR.hand.add(gun);
  const slide = mesh(new RoundedBoxGeometry(0.03, 0.035, 0.18, 2, 0.006), mats.gunMetal, gun);
  slide.position.set(0, 0.03, 0.04);
  const frame = mesh(new THREE.BoxGeometry(0.026, 0.02, 0.13), mats.gunMetal, gun);
  frame.position.set(0, 0.006, 0.03);
  const grip = mesh(new RoundedBoxGeometry(0.028, 0.1, 0.045, 2, 0.008), mats.leather, gun);
  grip.position.set(0, -0.045, -0.02);
  grip.rotation.x = -0.25;
  const guard = mesh(new THREE.TorusGeometry(0.018, 0.004, 4, 12, Math.PI), mats.gunMetal, gun);
  guard.position.set(0, -0.006, 0.02);
  guard.rotation.set(0, Math.PI / 2, Math.PI);
  const muzzle = new THREE.Object3D();
  muzzle.position.set(0, 0.03, 0.14);
  gun.add(muzzle);
  rig.sockets.gun = gun;
  rig.sockets.muzzle = muzzle;
  // Ancre pour objets tenus (brique, bouteille, surin) dans la main gauche
  const leftHold = new THREE.Object3D();
  leftHold.position.set(0, -0.09, 0.02);
  rig.armL.hand.add(leftHold);
  rig.sockets.leftHold = leftHold;

  return rig;
}

/** Excroissances fongiques sur un os (grappe de lames et bulbes). */
function addFungalGrowth(parent: THREE.Object3D, mats: CharacterMaterials, count: number, radius: number, seed: number, y = 0.1): void {
  const rnd = mulberry32(seed);
  const plate = new THREE.CylinderGeometry(1, 0.85, 1, 14, 1);
  const bulb = new THREE.SphereGeometry(1, 12, 10);
  for (let i = 0; i < count; i++) {
    const theta = rnd() * Math.PI * 2;
    const phi = rnd() * Math.PI * 0.55;
    const dir = new THREE.Vector3(Math.sin(phi) * Math.cos(theta), Math.cos(phi), Math.sin(phi) * Math.sin(theta));
    const isPlate = rnd() < 0.6;
    const m = mesh(isPlate ? plate : bulb, rnd() < 0.3 ? mats.fungusDark : mats.fungus, parent);
    const sz = radius * (0.25 + rnd() * 0.35);
    m.position.copy(dir).multiplyScalar(radius * 0.9);
    m.position.y += y;
    if (isPlate) {
      m.scale.set(sz, sz * 0.12, sz * (0.7 + rnd() * 0.4));
      m.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir);
      m.rotateX((rnd() - 0.5) * 0.8);
    } else {
      m.scale.set(sz * 0.6, sz * 0.5, sz * 0.6);
    }
  }
}

/** Rôdeur : infecté rapide, vêtements déchirés, excroissances sur une moitié du visage. */
export function buildRunner(mats: CharacterMaterials, seed = 1): HumanoidRig {
  const rig = new HumanoidRig('runner', seed);
  const rnd = mulberry32(seed * 13);
  const shirt = rnd() < 0.5 ? mats.rags : mats.shirt;
  buildBody(rig, {
    torsoMat: shirt,
    pelvisMat: mats.ragsDark,
    upperArmMat: shirt,
    foreArmMat: mats.infectedSkin,
    handMat: mats.infectedSkin,
    legMat: mats.ragsDark,
    footMat: mats.leather,
    skinMat: mats.infectedSkin,
    bulk: 0.92,
  });
  buildHead(rig, mats.infectedSkin, null, 0.8);
  // Cheveux clairsemés
  const hair = mesh(new THREE.SphereGeometry(0.11, 18, 10, 0, Math.PI, 0, Math.PI * 0.5), mats.hair, rig.head);
  hair.position.y = 0.11;
  hair.rotation.y = Math.PI * 0.6;
  // Fongus côté droit du visage
  const growth = new THREE.Group();
  growth.position.set(-0.05, 0.1, 0.03);
  rig.head.add(growth);
  addFungalGrowth(growth, mats, 9, 0.08, seed + 3, 0);
  // Lambeaux de tissu
  const ragMat = cachedMat('ragDouble', () => {
    const m = mats.rags.clone();
    m.side = THREE.DoubleSide;
    return m;
  });
  for (let i = 0; i < 4; i++) {
    const rag = mesh(new THREE.PlaneGeometry(0.06, 0.14), ragMat, rig.chest);
    rag.position.set((rnd() - 0.5) * 0.25, -0.1, 0.11 + rnd() * 0.02);
    rag.rotation.set(0.1, 0, (rnd() - 0.5) * 0.4);
  }
  return rig;
}

/** Traqueur aveugle : tête entièrement fendue par les lames fongiques, plus massif. */
export function buildStalker(mats: CharacterMaterials, seed = 1): HumanoidRig {
  const rig = new HumanoidRig('stalker', seed);
  buildBody(rig, {
    torsoMat: mats.ragsDark,
    pelvisMat: mats.ragsDark,
    upperArmMat: mats.infectedSkin,
    foreArmMat: mats.infectedSkin,
    handMat: mats.fungusDark,
    legMat: mats.rags,
    footMat: mats.fungusDark,
    skinMat: mats.infectedSkin,
    bulk: 1.12,
  });
  buildHead(rig, mats.infectedSkin, null, 1);
  // Tête éclatée : couronne de lames fongiques
  addFungalGrowth(rig.head, mats, 22, 0.13, seed + 5, 0.12);
  // Plaques sur les épaules et le dos
  addFungalGrowth(rig.armL.shoulder, mats, 5, 0.08, seed + 7, 0);
  addFungalGrowth(rig.armR.shoulder, mats, 4, 0.08, seed + 9, 0);
  const back = new THREE.Group();
  back.position.set(0, 0.25, -0.09);
  back.rotation.x = -Math.PI / 2;
  rig.chest.add(back);
  addFungalGrowth(back, mats, 8, 0.12, seed + 11, 0);
  for (const mesh0 of rig.headMeshes) mesh0.scale.multiplyScalar(1.05);
  return rig;
}

// ===========================================================================
// Véhicules
// ===========================================================================

const vehicleCache = new Map<string, THREE.Material>();
function cachedMat(key: string, make: () => THREE.Material): THREE.Material {
  let m = vehicleCache.get(key);
  if (!m) {
    m = make();
    vehicleCache.set(key, m);
  }
  return m;
}

function glassMat(): THREE.Material {
  return cachedMat('glass', () => new THREE.MeshStandardMaterial({ color: 0x1b2024, roughness: 0.08, metalness: 0.2, envMapIntensity: 1.4 }));
}
function rubberMat(): THREE.Material {
  return cachedMat('rubber', () => new THREE.MeshStandardMaterial({ color: 0x1a1a1a, roughness: 0.92 }));
}
function chromeMat(): THREE.Material {
  return cachedMat('chrome', () => new THREE.MeshStandardMaterial({ color: 0x6c625a, roughness: 0.55, metalness: 0.85 }));
}

export interface PropResult {
  group: THREE.Group;
  /** Demi-dimensions locales du volume de collision (x, y, z). */
  half: THREE.Vector3;
}

/** Berline rouillée (carrosserie extrudée + habitacle vitré + roues détaillées). */
export function buildCar(tex: TextureFactory, paint: THREE.ColorRepresentation, seed = 1): PropResult {
  const rnd = mulberry32(seed);
  const g = new THREE.Group();
  const body = tex.rustMaterial(paint);
  const L = 4.4;
  const W = 1.78;
  // Profil latéral de la carrosserie (x = longueur, y = hauteur).
  const shape = new THREE.Shape();
  shape.moveTo(-L / 2, 0.32);
  shape.lineTo(-L / 2 + 0.05, 0.78);
  shape.quadraticCurveTo(-L / 2 + 0.2, 0.9, -L / 2 + 0.9, 0.92);
  shape.lineTo(L / 2 - 0.85, 0.94);
  shape.quadraticCurveTo(L / 2 - 0.1, 0.92, L / 2, 0.72);
  shape.lineTo(L / 2, 0.32);
  // Passages de roues
  for (const wx of [L / 2 - 0.78, -L / 2 + 0.82]) {
    shape.lineTo(wx + 0.42, 0.32);
    shape.absarc(wx, 0.32, 0.4, 0, Math.PI, false);
  }
  shape.lineTo(-L / 2, 0.32);
  const lower = new THREE.ExtrudeGeometry(shape, { depth: W, bevelEnabled: true, bevelThickness: 0.05, bevelSize: 0.05, bevelSegments: 3, curveSegments: 12 });
  lower.translate(0, 0, -W / 2);
  applyBoxUV(lower, 1.5);
  mesh(lower, body, g);
  // Habitacle
  const cab = new THREE.Shape();
  cab.moveTo(-L / 2 + 0.95, 0.93);
  cab.lineTo(-L / 2 + 1.45, 1.4);
  cab.lineTo(L / 2 - 1.6, 1.42);
  cab.lineTo(L / 2 - 0.95, 0.93);
  const cabGeo = new THREE.ExtrudeGeometry(cab, { depth: W - 0.22, bevelEnabled: true, bevelThickness: 0.04, bevelSize: 0.04, bevelSegments: 2 });
  cabGeo.translate(0, 0, -(W - 0.22) / 2);
  mesh(cabGeo, glassMat(), g);
  // Toit et montants peints
  const roof = mesh(applyBoxUV(new RoundedBoxGeometry(L - 3.0, 0.05, W - 0.18, 2, 0.02), 1.5), body, g);
  roof.position.set(-0.08, 1.44, 0);
  for (const x of [-L / 2 + 1.2, -0.08, L / 2 - 1.28]) {
    for (const z of [-1, 1]) {
      const pillar = mesh(new THREE.BoxGeometry(0.07, 0.48, 0.05), body, g);
      pillar.position.set(x, 1.18, z * (W / 2 - 0.1));
      if (x < -1) pillar.rotation.z = -0.7;
      else if (x > 0.5) pillar.rotation.z = 0.75;
    }
  }
  // Roues (une crevée)
  const flat = Math.floor(rnd() * 4);
  let k = 0;
  for (const wx of [L / 2 - 0.78, -L / 2 + 0.82]) {
    for (const wz of [-1, 1]) {
      const wheel = new THREE.Group();
      wheel.position.set(wx, 0.34, wz * (W / 2 - 0.05));
      const tyre = mesh(new THREE.TorusGeometry(0.25, 0.1, 12, 24), rubberMat(), wheel);
      tyre.scale.z = 1.6;
      const hub = mesh(new THREE.CylinderGeometry(0.2, 0.2, 0.16, 18), chromeMat(), wheel);
      hub.rotation.x = Math.PI / 2;
      if (k === flat) {
        tyre.scale.y = 0.7;
        wheel.position.y = 0.26;
      }
      g.add(wheel);
      k++;
    }
  }
  // Pare-chocs, phares, plaques
  for (const sx of [-1, 1]) {
    const bumper = mesh(new RoundedBoxGeometry(0.16, 0.18, W + 0.04, 2, 0.05), chromeMat(), g);
    bumper.position.set(sx * (L / 2 + 0.02), 0.4, 0);
    for (const sz of [-1, 1]) {
      const lamp = mesh(new THREE.CircleGeometry(0.09, 14), glassMat(), g, false);
      lamp.position.set(sx * (L / 2 + 0.045), 0.66, sz * 0.6);
      lamp.rotation.y = (sx * Math.PI) / 2;
    }
  }
  // Rétroviseurs
  for (const sz of [-1, 1]) {
    const mirror = mesh(new RoundedBoxGeometry(0.12, 0.08, 0.05, 2, 0.015), body, g);
    mirror.position.set(L / 2 - 1.55, 1.0, sz * (W / 2 + 0.07));
  }
  // Légère inclinaison si roue crevée
  if (flat >= 0) {
    g.rotation.z = flat < 2 ? 0.025 : -0.025;
    g.rotation.x = flat % 2 ? 0.02 : -0.02;
  }
  g.traverse((o) => {
    if ((o as THREE.Mesh).isMesh) o.castShadow = o.receiveShadow = true;
  });
  return { group: g, half: new THREE.Vector3(L / 2 + 0.1, 0.75, W / 2 + 0.08) };
}

/** Bus urbain (à renverser via la rotation du groupe). */
export function buildBus(tex: TextureFactory): PropResult {
  const g = new THREE.Group();
  const L = 11;
  const W = 2.5;
  const H = 3;
  const paint = tex.rustMaterial(0xc4a23c, 0.3);
  const body = mesh(applyBoxUV(new RoundedBoxGeometry(L, H - 0.5, W, 3, 0.18), 2), paint, g);
  body.position.y = 0.4 + (H - 0.5) / 2;
  // Bandeau de fenêtres
  const win = mesh(new RoundedBoxGeometry(L - 1.2, 0.9, W + 0.02, 2, 0.05), glassMat(), g);
  win.position.set(-0.3, H - 0.75, 0);
  for (let i = 0; i < 9; i++) {
    const post = mesh(new THREE.BoxGeometry(0.1, 0.92, W + 0.05), paint, g);
    post.position.set(-L / 2 + 0.9 + i * 1.15, H - 0.75, 0);
  }
  // Pare-brise
  const ws = mesh(new THREE.BoxGeometry(0.06, 1.3, W - 0.3), glassMat(), g);
  ws.position.set(L / 2 + 0.01, H - 1.0, 0);
  // Bande rouille / publicité délavée
  const stripe = mesh(new THREE.BoxGeometry(L - 0.4, 0.22, W + 0.03), tex.rustMaterial(0x355c6b, 0.25), g);
  stripe.position.set(0, 1.25, 0);
  // Roues
  for (const wx of [L / 2 - 2, -L / 2 + 2.3]) {
    for (const wz of [-1, 1]) {
      const tyre = mesh(new THREE.TorusGeometry(0.36, 0.15, 12, 24), rubberMat(), g);
      tyre.scale.z = 1.7;
      tyre.position.set(wx, 0.5, wz * (W / 2 - 0.1));
      const hub = mesh(new THREE.CylinderGeometry(0.27, 0.27, 0.24, 18), chromeMat(), g);
      hub.rotation.x = Math.PI / 2;
      hub.position.copy(tyre.position);
    }
  }
  return { group: g, half: new THREE.Vector3(L / 2, H / 2, W / 2) };
}

// ===========================================================================
// Bâtiments en ruine
// ===========================================================================

export interface BuildingOptions {
  width: number; // le long de la façade (x local)
  depth: number; // profondeur (z local)
  floors: number;
  floorHeight?: number;
  wall: 'brickMoss' | 'plaster' | 'concrete';
  seed: number;
  /** Façade principale côté +z ou -z local. */
  ruined?: boolean;
}

/**
 * Bâtiment en ruine : façades percées de fenêtres (trumeaux, allèges, linteaux),
 * dalles visibles, sommet effondré irrégulier, intérieur sombre.
 * Le groupe est centré au sol ; son volume plein sert de collider.
 */
export function buildBuilding(tex: TextureFactory, o: BuildingOptions): PropResult {
  const rnd = mulberry32(o.seed);
  const g = new THREE.Group();
  const fh = o.floorHeight ?? 3.2;
  const wallMat = tex.material(o.wall, { normalScale: 1.2 });
  const trimMat = tex.material('concrete', { color: 0xb8b0a4 });
  const darkMat = cachedMat('interior', () => new THREE.MeshStandardMaterial({ color: 0x0c0b0a, roughness: 1 }));
  const frameMat = cachedMat('frame', () => tex.material('wood', { color: 0x6d6a66 }));

  const t = 0.3; // épaisseur des murs
  const winW = 1.3;
  const winH = 1.7;
  const sill = 0.9;
  const bay = 3.0;

  const box = (w: number, h: number, d: number, x: number, y: number, z: number, mat: THREE.Material, tile = 2.5) => {
    const geo = new THREE.BoxGeometry(w, h, d);
    geo.translate(x, y, z);
    applyBoxUV(geo, tile, o.seed * 3.1, o.seed * 1.7);
    return mesh(geo, mat, g);
  };

  // Hauteur par travée pour le dernier étage (effondrement irrégulier).
  const topFloors = o.floors;
  const wallFace = (length: number, along: 'x' | 'z', offset: number) => {
    const bays = Math.max(1, Math.floor(length / bay));
    const realBay = length / bays;
    for (let b = 0; b < bays; b++) {
      const c = -length / 2 + realBay * (b + 0.5);
      const collapse = o.ruined && rnd() < 0.35 ? 1 + Math.floor(rnd() * 2) : 0;
      const floorsHere = Math.max(1, topFloors - collapse);
      for (let f = 0; f < floorsHere; f++) {
        const y0 = f * fh;
        const pierW = (realBay - winW) / 2;
        const isTop = f === floorsHere - 1;
        const jag = isTop && o.ruined ? rnd() * 1.2 : 0;
        const pieces: [number, number, number, number][] = [
          // [centreLocal, largeur, yCentre, hauteur]
          [c - realBay / 2 + pierW / 2, pierW, y0 + (fh - jag * 0.5) / 2, fh - jag * 0.5],
          [c + realBay / 2 - pierW / 2, pierW, y0 + (fh - jag) / 2, fh - jag],
          [c, winW, y0 + sill / 2, sill],
        ];
        const lintelH = fh - sill - winH - jag;
        if (lintelH > 0.05) pieces.push([c, winW, y0 + sill + winH + lintelH / 2, lintelH]);
        for (const [pc, pw, py, ph] of pieces) {
          if (along === 'x') box(pw, ph, t, pc, py, offset, wallMat);
          else box(t, ph, pw, offset, py, pc, wallMat);
        }
        // Rebord de fenêtre + intérieur sombre (certaines fenêtres conservent leur cadre)
        if (along === 'x') {
          box(winW + 0.15, 0.08, t + 0.12, c, y0 + sill, offset, trimMat);
          if (rnd() < 0.45) box(0.06, winH, 0.08, c, y0 + sill + winH / 2, offset, frameMat);
        } else {
          box(t + 0.12, 0.08, winW + 0.15, offset, y0 + sill, c, trimMat);
          if (rnd() < 0.45) box(0.08, winH, 0.06, offset, y0 + sill + winH / 2, c, frameMat);
        }
      }
    }
    // Corniches d'étage
    for (let f = 1; f < topFloors; f++) {
      if (along === 'x') box(length + 0.1, 0.18, t + 0.16, 0, f * fh, offset, trimMat);
      else box(t + 0.16, 0.18, length + 0.1, offset, f * fh, 0, trimMat);
    }
  };
  wallFace(o.width, 'x', o.depth / 2 - t / 2);
  wallFace(o.width, 'x', -o.depth / 2 + t / 2);
  wallFace(o.depth - t * 2, 'z', o.width / 2 - t / 2);
  wallFace(o.depth - t * 2, 'z', -o.width / 2 + t / 2);
  // Noyau intérieur sombre (empêche de voir à travers le bâtiment)
  box(o.width - 1.4, topFloors * fh - 0.5, o.depth - 1.4, 0, (topFloors * fh - 0.5) / 2, 0, darkMat);
  // Socle
  box(o.width + 0.2, 0.35, o.depth + 0.2, 0, 0.175, 0, trimMat);
  // Dalles saillantes au sommet (béton cassé, armatures)
  if (o.ruined) {
    for (let i = 0; i < 4; i++) {
      const slab = box(1 + rnd() * 2, 0.22, 0.8 + rnd(), (rnd() - 0.5) * (o.width - 2), (topFloors - 1) * fh + 0.1, (rnd() < 0.5 ? 1 : -1) * (o.depth / 2 + 0.2), trimMat);
      slab.rotation.z = (rnd() - 0.5) * 0.3;
    }
  }
  return { group: g, half: new THREE.Vector3(o.width / 2, (topFloors * fh) / 2, o.depth / 2) };
}

// ===========================================================================
// Végétation (géométries destinées aux InstancedMesh)
// ===========================================================================

/** Uniformes partagés pour l'animation du vent. */
export const windUniforms = { uTime: { value: 0 }, uStrength: { value: 1 } };

/**
 * Ajoute un balancement au vent dans le vertex shader (pondéré par la hauteur
 * locale du sommet, déphasé par la position de l'instance).
 */
export function addWind(mat: THREE.Material, amount: number, heightRef: number): void {
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uTime = windUniforms.uTime;
    shader.uniforms.uWind = windUniforms.uStrength;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nuniform float uTime;\nuniform float uWind;')
      .replace(
        '#include <begin_vertex>',
        /* glsl */ `#include <begin_vertex>
        {
          vec3 ip = vec3(0.0);
          #ifdef USE_INSTANCING
            ip = instanceMatrix[3].xyz;
          #endif
          float hw = clamp(position.y / ${heightRef.toFixed(3)}, 0.0, 1.0);
          hw *= hw;
          float ph = ip.x * 0.37 + ip.z * 0.29;
          float gust = sin(uTime * 0.6 + ip.x * 0.05) * 0.5 + 0.5;
          transformed.x += (sin(uTime * 1.9 + ph) * 0.6 + sin(uTime * 3.7 + ph * 2.1) * 0.25) * hw * ${amount.toFixed(3)} * (0.6 + gust) * uWind;
          transformed.z += cos(uTime * 1.5 + ph * 1.3) * 0.5 * hw * ${amount.toFixed(3)} * (0.6 + gust) * uWind;
        }`,
      );
    // Feuillage : on garde la normale « volumique » des deux côtés (pas de face arrière noire).
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <normal_fragment_begin>',
      THREE.ShaderChunk.normal_fragment_begin.replace('normal *= faceDirection;', ''),
    ).replace(
      '#include <clipping_planes_fragment>',
      `#include <clipping_planes_fragment>
      {
        // Fondu tramé du feuillage trop proche de la caméra (ne masque plus le personnage).
        float camD = length(vViewPosition);
        if (camD < 1.8) {
          float dith = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453);
          if (dith > (camD - 0.8)) discard;
        }
      }`,
    );
  };
  mat.customProgramCacheKey = () => 'wind' + amount + '_' + heightRef;
}

/** Touffe d'herbes hautes : brins effilés incurvés, couleur par sommet (base sombre → pointe claire). */
export function makeGrassClumpGeometry(blades = 14, height = 1.0, seed = 3): THREE.BufferGeometry {
  const rnd = mulberry32(seed);
  const segs = 4;
  const positions: number[] = [];
  const colors: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];
  const base = new THREE.Color(0x2f3a17);
  const mid = new THREE.Color(0x6b7a2c);
  const tipA = new THREE.Color(0xc2b25a);
  const tipB = new THREE.Color(0x9fae4a);
  const tmp = new THREE.Color();
  let v0 = 0;
  for (let b = 0; b < blades; b++) {
    const ang = rnd() * Math.PI * 2;
    const r = Math.sqrt(rnd()) * 0.22;
    const bx = Math.cos(ang) * r;
    const bz = Math.sin(ang) * r;
    const h = height * (0.55 + rnd() * 0.6);
    const w = 0.035 + rnd() * 0.025;
    const face = rnd() * Math.PI;
    const fx = Math.cos(face);
    const fz = Math.sin(face);
    const bendDir = rnd() * Math.PI * 2;
    const bend = 0.15 + rnd() * 0.35;
    const tip = rnd() < 0.5 ? tipA : tipB;
    for (let s = 0; s <= segs; s++) {
      const t = s / segs;
      const y = t * h;
      const off = bend * t * t * h;
      const cx = bx + Math.cos(bendDir) * off;
      const cz = bz + Math.sin(bendDir) * off;
      const ww = w * (1 - t * 0.92);
      positions.push(cx - fx * ww, y, cz - fz * ww, cx + fx * ww, y, cz + fz * ww);
      const nx = -fz;
      const nz = fx;
      normals.push(nx, 0.6, nz, nx, 0.6, nz);
      if (t < 0.5) tmp.copy(base).lerp(mid, t * 2);
      else tmp.copy(mid).lerp(tip, (t - 0.5) * 2);
      colors.push(tmp.r, tmp.g, tmp.b, tmp.r, tmp.g, tmp.b);
      if (s < segs) {
        const a = v0 + s * 2;
        indices.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
      }
    }
    v0 += (segs + 1) * 2;
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geo.setIndex(indices);
  geo.normalizeNormals();
  geo.computeBoundingSphere();
  return geo;
}

export function makeGrassMaterial(): THREE.MeshStandardMaterial {
  const m = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85, side: THREE.DoubleSide });
  addWind(m, 0.16, 1.2);
  return m;
}

/** Fougère : frondes courbées texturées (alpha), en rosette. */
export function makeFernGeometry(fronds = 7, seed = 5): THREE.BufferGeometry {
  const rnd = mulberry32(seed);
  const parts: THREE.BufferGeometry[] = [];
  for (let i = 0; i < fronds; i++) {
    const len = 0.7 + rnd() * 0.4;
    const geo = new THREE.PlaneGeometry(0.42, len, 1, 5);
    geo.translate(0, len / 2, 0);
    // Courbure de la fronde vers l'extérieur.
    const pos = geo.getAttribute('position');
    for (let v = 0; v < pos.count; v++) {
      const y = pos.getY(v);
      const t = y / len;
      pos.setZ(v, t * t * len * 0.7);
      pos.setY(v, y * (1 - t * 0.35));
    }
    geo.computeVertexNormals();
    geo.rotateX(-0.35 - rnd() * 0.25);
    geo.rotateY((i / fronds) * Math.PI * 2 + rnd() * 0.4);
    parts.push(geo);
  }
  return mergeSimple(parts);
}

export function makeFernMaterial(tex: TextureFactory): THREE.MeshStandardMaterial {
  const m = new THREE.MeshStandardMaterial({ map: tex.fern(), alphaTest: 0.45, side: THREE.DoubleSide, roughness: 0.8 });
  addWind(m, 0.1, 1);
  return m;
}

/** Normales « sphériques » depuis un centre : éclairage doux et volumique du feuillage. */
function sphericalNormals(geo: THREE.BufferGeometry, cx = 0, cy = 0, cz = 0, upBias = 0.4): THREE.BufferGeometry {
  const p = geo.getAttribute('position');
  const n = geo.getAttribute('normal') as THREE.BufferAttribute;
  const v = new THREE.Vector3();
  for (let i = 0; i < p.count; i++) {
    v.set(p.getX(i) - cx, p.getY(i) - cy + upBias, p.getZ(i) - cz).normalize();
    n.setXYZ(i, v.x, v.y, v.z);
  }
  n.needsUpdate = true;
  return geo;
}

/** Carte de feuillage (canopée) : trois quads croisés, normales sphériques. */
export function makeLeafCardGeometry(size = 1.6): THREE.BufferGeometry {
  const a = new THREE.PlaneGeometry(size, size);
  const b = new THREE.PlaneGeometry(size, size).rotateY(Math.PI / 2);
  const c = new THREE.PlaneGeometry(size, size).rotateX(Math.PI / 2);
  return sphericalNormals(mergeSimple([a, b, c]), 0, 0, 0, 0.5);
}

export function makeLeafMaterial(tex: TextureFactory, kind: 'tree' | 'ivy' | 'bush'): THREE.MeshStandardMaterial {
  const m = new THREE.MeshStandardMaterial({
    map: tex.leaves(kind),
    alphaTest: 0.5,
    side: THREE.DoubleSide,
    roughness: 0.75,
  });
  addWind(m, kind === 'tree' ? 0.12 : kind === 'bush' ? 0.06 : 0, 1);
  return m;
}

/** Herbes hautes en cartes alpha : trois quads courbés croisés (base à y = 0). */
export function makeGrassCardGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  for (let i = 0; i < 3; i++) {
    const g = new THREE.PlaneGeometry(1.0, 1.1, 1, 3);
    g.translate(0, 0.55, 0);
    const p = g.getAttribute('position');
    for (let v = 0; v < p.count; v++) {
      const t = p.getY(v) / 1.1;
      p.setZ(v, t * t * 0.18);
    }
    g.rotateY((i / 3) * Math.PI + 0.3);
    parts.push(g);
  }
  return sphericalNormals(mergeSimple(parts), 0, -0.6, 0, 0);
}

export function makeGrassCardMaterial(tex: TextureFactory): THREE.MeshStandardMaterial {
  const m = new THREE.MeshStandardMaterial({ map: tex.grassCard(), alphaTest: 0.4, side: THREE.DoubleSide, roughness: 0.85 });
  addWind(m, 0.16, 1.1);
  return m;
}

/** Couvre-sol plat (feuilles mortes, mousse). */
export function makeLitterGeometry(): THREE.BufferGeometry {
  return new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2).translate(0, 0.02, 0);
}

export function makeLitterMaterial(tex: TextureFactory): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({
    map: tex.litter(),
    transparent: true,
    depthWrite: false,
    roughness: 0.95,
    polygonOffset: true,
    polygonOffsetFactor: -2,
  });
}

/** Liane pendante : bande verticale dont le haut est à y = 0. */
export function makeVineGeometry(): THREE.BufferGeometry {
  const g = new THREE.PlaneGeometry(0.7, 1, 1, 6);
  g.translate(0, -0.5, 0);
  const p = g.getAttribute('position');
  for (let v = 0; v < p.count; v++) {
    const t = -p.getY(v);
    p.setZ(v, Math.sin(t * Math.PI) * 0.12);
  }
  g.computeVertexNormals();
  return g;
}

export function makeVineMaterial(tex: TextureFactory): THREE.MeshStandardMaterial {
  const m = new THREE.MeshStandardMaterial({ map: tex.vine(), alphaTest: 0.45, side: THREE.DoubleSide, roughness: 0.8 });
  addWind(m, -0.05, -1);
  return m;
}

/** Buisson : grappe de cartes de feuillage en dôme. */
export function makeBushGeometry(seed = 11): THREE.BufferGeometry {
  const rnd = mulberry32(seed);
  const parts: THREE.BufferGeometry[] = [];
  for (let i = 0; i < 7; i++) {
    const s = 0.7 + rnd() * 0.5;
    const a = new THREE.PlaneGeometry(s, s);
    const b = new THREE.PlaneGeometry(s, s).rotateY(Math.PI / 2);
    const g = mergeSimple([a, b]);
    g.rotateY(rnd() * Math.PI);
    g.rotateX((rnd() - 0.5) * 0.6);
    const ang = (i / 7) * Math.PI * 2;
    const r = i === 0 ? 0 : 0.35 + rnd() * 0.2;
    g.translate(Math.cos(ang) * r, i === 0 ? 0.75 : 0.35 + rnd() * 0.3, Math.sin(ang) * r);
    parts.push(g);
  }
  return sphericalNormals(mergeSimple(parts), 0, 0.2, 0, 0.3);
}

/** Tronc + branches d'un arbre feuillu ; renvoie aussi les positions de grappes de feuilles. */
export function buildTreeTrunk(tex: TextureFactory, seed: number, height = 7): { group: THREE.Group; leafPoints: THREE.Vector3[]; radius: number } {
  const rnd = mulberry32(seed);
  const g = new THREE.Group();
  const barkMat = cachedMat('bark', () => tex.material('bark', { normalScale: 1.5 }));
  const leafPoints: THREE.Vector3[] = [];
  const radius = (0.22 + rnd() * 0.08) * Math.max(1, height / 7.5);
  // Tronc légèrement penché, construit en segments.
  const trunkGeo = new THREE.CylinderGeometry(radius * 0.55, radius, height * 0.62, 12, 4);
  trunkGeo.translate(0, height * 0.31, 0);
  const tp = trunkGeo.getAttribute('position');
  for (let i = 0; i < tp.count; i++) {
    const y = tp.getY(i);
    tp.setX(i, tp.getX(i) + Math.sin(y * 0.8 + seed) * 0.08 * (y / height));
  }
  trunkGeo.computeVertexNormals();
  const uv = trunkGeo.getAttribute('uv');
  for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i) * 2, uv.getY(i) * height * 0.4);
  mesh(trunkGeo, barkMat, g);
  // Branches principales
  const nb = 4 + Math.floor(rnd() * 3);
  for (let i = 0; i < nb; i++) {
    const len = 1.6 + rnd() * 1.8;
    const br = new THREE.CylinderGeometry(radius * 0.18, radius * 0.38, len, 8);
    br.translate(0, len / 2, 0);
    const m = mesh(br, barkMat, g);
    const y = height * (0.42 + rnd() * 0.22);
    m.position.set(0, y, 0);
    const yaw = (i / nb) * Math.PI * 2 + rnd() * 0.5;
    const pitch = 0.6 + rnd() * 0.5;
    m.rotation.set(0, yaw, pitch);
    // Grappes de feuilles le long et au bout de la branche
    const dir = new THREE.Vector3(0, 1, 0).applyEuler(m.rotation);
    for (let k = 0; k < 7; k++) {
      const t = 0.4 + k * 0.12 + rnd() * 0.1;
      leafPoints.push(
        new THREE.Vector3(dir.x * len * t + (rnd() - 0.5) * 1.2, y + dir.y * len * t + (rnd() - 0.2) * 1.0, dir.z * len * t + (rnd() - 0.5) * 1.2),
      );
    }
  }
  // Houppier central
  for (let k = 0; k < 18; k++) {
    leafPoints.push(new THREE.Vector3((rnd() - 0.5) * 3.2, height * 0.68 + rnd() * 2.2, (rnd() - 0.5) * 2.4));
  }
  return { group: g, leafPoints, radius };
}

// ===========================================================================
// Accessoires
// ===========================================================================

export function makeBrickGeometry(): THREE.BufferGeometry {
  return applyBoxUV(new RoundedBoxGeometry(0.22, 0.07, 0.11, 1, 0.012), 0.5);
}

export function makeRubbleGeometry(seed = 9): THREE.BufferGeometry {
  const geo = new THREE.DodecahedronGeometry(0.3, 1);
  const rnd = mulberry32(seed);
  const p = geo.getAttribute('position');
  for (let i = 0; i < p.count; i++) {
    const k = 0.75 + rnd() * 0.45;
    p.setXYZ(i, p.getX(i) * k, p.getY(i) * k * 0.6, p.getZ(i) * k);
  }
  geo.computeVertexNormals();
  return applyBoxUV(geo, 1);
}

/** Caisse en bois fouillable. */
export function buildCrate(tex: TextureFactory): THREE.Group {
  const g = new THREE.Group();
  const wood = cachedMat('crateWood', () => tex.material('wood', { color: 0xb39a7a }));
  const s = 0.75;
  mesh(applyBoxUV(new THREE.BoxGeometry(s, s * 0.8, s * 0.7), 0.8), wood, g).position.y = s * 0.4;
  for (const y of [0.06, s * 0.74]) {
    for (const sz of [-1, 1]) {
      const plank = mesh(applyBoxUV(new THREE.BoxGeometry(s + 0.03, 0.08, 0.04), 0.8), wood, g);
      plank.position.set(0, y, sz * s * 0.36);
    }
  }
  return g;
}

/** Fusion simple de géométries (mêmes attributs position/normal/uv). */
export function mergeSimple(parts: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const arrays: Record<'position' | 'normal' | 'uv', number[]> = { position: [], normal: [], uv: [] };
  const index: number[] = [];
  let offset = 0;
  for (const p of parts) {
    const pos = p.getAttribute('position');
    const nor = p.getAttribute('normal');
    const uv = p.getAttribute('uv');
    for (let i = 0; i < pos.count; i++) {
      arrays.position.push(pos.getX(i), pos.getY(i), pos.getZ(i));
      arrays.normal.push(nor.getX(i), nor.getY(i), nor.getZ(i));
      arrays.uv.push(uv ? uv.getX(i) : 0, uv ? uv.getY(i) : 0);
    }
    if (p.index) for (let i = 0; i < p.index.count; i++) index.push(p.index.getX(i) + offset);
    else for (let i = 0; i < pos.count; i++) index.push(i + offset);
    offset += pos.count;
    p.dispose();
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(arrays.position, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(arrays.normal, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(arrays.uv, 2));
  g.setIndex(index);
  g.computeBoundingSphere();
  return g;
}

// ===========================================================================
// Optimisation des personnages
// ===========================================================================

/**
 * Fusionne, pour chaque os, les maillages enfants qui partagent un matériau.
 * Un personnage passe d'environ 70 à environ 25 draw calls, sans changer son animation.
 * Les maillages référencés dans `keep` (lentille de lampe…) restent séparés.
 */
export function optimizeRig(rig: HumanoidRig): void {
  const keep = new Set<THREE.Object3D>(Object.values(rig.sockets));
  const units: THREE.Object3D[] = [];
  rig.root.traverse((o) => {
    if (o.children.some((c) => (c as THREE.Mesh).isMesh)) units.push(o);
  });
  for (const unit of units) {
    const byMat = new Map<THREE.Material, THREE.Mesh[]>();
    for (const c of unit.children) {
      const m = c as THREE.Mesh;
      if (!m.isMesh || m.children.length > 0 || keep.has(m)) continue;
      const mat = m.material as THREE.Material;
      const list = byMat.get(mat) ?? [];
      list.push(m);
      byMat.set(mat, list);
    }
    for (const [mat, list] of byMat) {
      if (list.length < 2) continue;
      const parts = list.map((m) => {
        m.updateMatrix();
        return m.geometry.clone().applyMatrix4(m.matrix);
      });
      const merged = new THREE.Mesh(mergeSimple(parts), mat);
      merged.castShadow = list.some((m) => m.castShadow);
      merged.receiveShadow = true;
      for (const m of list) unit.remove(m);
      unit.add(merged);
    }
  }
  rig.headMeshes.length = 0;
  rig.bodyMeshes.length = 0;
}

// ===========================================================================
// Objets lançables et ramassables
// ===========================================================================

export type PickupKind = 'ammo' | 'rag' | 'alcohol' | 'scrap' | 'bottle' | 'brick';

function bottleGeometry(): THREE.LatheGeometry {
  return profileLathe(
    [
      [0, 0.0],
      [0.005, 0.035],
      [0.13, 0.036],
      [0.17, 0.016],
      [0.24, 0.013],
      [0.245, 0.0],
    ],
    14,
  );
}

/** Petit modèle 3D d'un objet ramassable ou lancé. */
export function buildPickupModel(kind: PickupKind | 'molotov', tex: TextureFactory): THREE.Group {
  const g = new THREE.Group();
  const add = (geo: THREE.BufferGeometry, mat: THREE.Material) => mesh(geo, mat, g);
  switch (kind) {
    case 'ammo': {
      const box = cachedMat('ammoBox', () => new THREE.MeshStandardMaterial({ color: 0x3d4a2c, roughness: 0.6, metalness: 0.4 }));
      const band = cachedMat('ammoBand', () => new THREE.MeshStandardMaterial({ color: 0xc9a23a, roughness: 0.5, metalness: 0.5 }));
      add(new RoundedBoxGeometry(0.22, 0.12, 0.12, 2, 0.015), box).position.y = 0.06;
      add(new THREE.BoxGeometry(0.225, 0.025, 0.125), band).position.y = 0.09;
      break;
    }
    case 'rag': {
      const cloth = cachedMat('ragPickup', () => tex.material('fabric', { color: 0xb8ab90 }));
      const r = add(new THREE.TorusGeometry(0.07, 0.04, 8, 16), cloth);
      r.rotation.x = Math.PI / 2;
      r.position.y = 0.04;
      r.scale.z = 0.7;
      break;
    }
    case 'alcohol':
    case 'bottle':
    case 'molotov': {
      const glass = cachedMat(kind === 'alcohol' ? 'glassBrown' : 'glassGreen', () =>
        new THREE.MeshStandardMaterial({
          color: kind === 'alcohol' ? 0x5a3010 : 0x2f5a35,
          roughness: 0.08,
          metalness: 0.1,
          transparent: true,
          opacity: 0.85,
          envMapIntensity: 1.5,
        }),
      );
      add(bottleGeometry(), glass);
      if (kind === 'molotov') {
        const rag = cachedMat('molotovRag', () => tex.material('fabric', { color: 0xc8b896 }));
        const wick = add(new THREE.ConeGeometry(0.02, 0.09, 8), rag);
        wick.position.y = 0.27;
      }
      break;
    }
    case 'brick': {
      const brick = cachedMat('brickPickup', () => tex.material('brickMoss', { color: 0xd0a090 }));
      add(makeBrickGeometry(), brick).position.y = 0.035;
      break;
    }
    case 'scrap': {
      const metal = cachedMat('scrapMetal', () => tex.rustMaterial(0x77736a, 0.8));
      for (let i = 0; i < 3; i++) {
        const p = add(new THREE.BoxGeometry(0.16 - i * 0.03, 0.012, 0.05 + i * 0.02), metal);
        p.position.set((i - 1) * 0.03, 0.01 + i * 0.012, (i - 1) * 0.02);
        p.rotation.y = i * 0.7;
      }
      break;
    }
  }
  return g;
}

/** Glissière en béton basse (franchissable avec Espace). */
export function buildBarrier(tex: TextureFactory): PropResult {
  const g = new THREE.Group();
  const shape = new THREE.Shape();
  shape.moveTo(-0.3, 0);
  shape.lineTo(0.3, 0);
  shape.lineTo(0.22, 0.25);
  shape.lineTo(0.1, 0.82);
  shape.lineTo(-0.1, 0.82);
  shape.lineTo(-0.22, 0.25);
  shape.lineTo(-0.3, 0);
  const geo = new THREE.ExtrudeGeometry(shape, { depth: 2.4, bevelEnabled: true, bevelSize: 0.02, bevelThickness: 0.02, bevelSegments: 1 });
  geo.translate(0, 0, -1.2);
  geo.rotateY(Math.PI / 2);
  applyBoxUV(geo, 1.5);
  mesh(geo, cachedMat('barrier', () => tex.material('concrete', { color: 0xd8d2c6 })), g);
  return { group: g, half: new THREE.Vector3(1.22, 0.42, 0.32) };
}

// ===========================================================================
// Accessoires des zones 2 et 3 (parking, cour de l'hôpital, extraction)
// ===========================================================================

function wheelSet(g: THREE.Group, xs: number[], zHalf: number, r: number, y = r): void {
  for (const x of xs) {
    for (const s of [-1, 1]) {
      const tyre = mesh(new THREE.CylinderGeometry(r, r, 0.26, 20), rubberMat(), g);
      tyre.rotation.x = Math.PI / 2;
      tyre.position.set(x, y, s * zHalf);
      const hub = mesh(new THREE.CylinderGeometry(r * 0.55, r * 0.55, 0.28, 14), chromeMat(), g);
      hub.rotation.x = Math.PI / 2;
      hub.position.copy(tyre.position);
    }
  }
}

/** Ambulance abandonnée (fourgon blanc sale, bande orange, gyrophares éteints). */
export function buildVan(tex: TextureFactory, seed = 1): PropResult {
  const rnd = mulberry32(seed);
  const g = new THREE.Group();
  const L = 5.6;
  const W = 2.1;
  const paint = cachedMat('vanPaint', () => tex.rustMaterial(0xd9d4c6, 0.25));
  const stripe = cachedMat('vanStripe', () => tex.rustMaterial(0xc4602a, 0.3));
  // Caisse arrière (haute) + cabine (plus basse, capot incliné)
  const box = mesh(applyBoxUV(new RoundedBoxGeometry(3.6, 2.15, W, 3, 0.08), 1.5), paint, g);
  box.position.set(-0.95, 1.5, 0);
  const cab = new THREE.Shape();
  cab.moveTo(0.85, 0.45);
  cab.lineTo(0.85, 2.3);
  cab.lineTo(1.55, 2.25);
  cab.lineTo(2.35, 1.35);
  cab.lineTo(2.8, 1.25);
  cab.lineTo(2.8, 0.45);
  cab.lineTo(0.85, 0.45);
  const cabGeo = new THREE.ExtrudeGeometry(cab, { depth: W - 0.04, bevelEnabled: true, bevelSize: 0.05, bevelThickness: 0.05, bevelSegments: 2 });
  cabGeo.translate(0, 0, -(W - 0.04) / 2);
  applyBoxUV(cabGeo, 1.5);
  mesh(cabGeo, paint, g);
  // Pare-brise et vitres latérales
  const ws = mesh(new THREE.PlaneGeometry(1.2, W - 0.3), glassMat(), g, false);
  ws.position.set(1.97, 1.8, 0);
  ws.rotation.set(0, Math.PI / 2, 0);
  ws.rotateX(-0.85);
  ws.rotation.set(0, Math.PI / 2, -0.83);
  for (const s of [-1, 1]) {
    const side = mesh(new THREE.PlaneGeometry(0.8, 0.6), glassMat(), g, false);
    side.position.set(1.35, 1.85, s * (W / 2 + 0.06));
    side.rotation.y = s > 0 ? 0 : Math.PI;
    const band = mesh(new THREE.BoxGeometry(L - 0.1, 0.22, 0.02), stripe, g, false);
    band.position.set(-0.05, 1.05, s * (W / 2 + 0.065));
  }
  // Gyrophares (éteints) et pare-chocs
  const beacon = cachedMat('beacon', () => new THREE.MeshStandardMaterial({ color: 0x7a2a1a, roughness: 0.2, transparent: true, opacity: 0.8 }));
  for (const s of [-1, 1]) {
    const b = mesh(new RoundedBoxGeometry(0.3, 0.16, 0.3, 2, 0.05), beacon, g);
    b.position.set(0.6, 2.65, s * 0.7);
  }
  const bumper = mesh(new RoundedBoxGeometry(0.2, 0.25, W, 2, 0.06), chromeMat(), g);
  bumper.position.set(2.85, 0.55, 0);
  wheelSet(g, [1.9, -1.9], W / 2 - 0.08, 0.42);
  // Portes arrière entrouvertes
  const door = mesh(new THREE.BoxGeometry(0.06, 1.9, W / 2 - 0.05), paint, g);
  door.position.set(-2.8, 1.45, -W / 4 - 0.4);
  door.rotation.y = 0.8 + rnd() * 0.5;
  g.rotation.z = (rnd() - 0.5) * 0.03;
  return { group: g, half: new THREE.Vector3(L / 2, 1.3, W / 2 + 0.05) };
}

/** Tente militaire de triage (toile kaki sur armature), fermée. */
export function buildTent(tex: TextureFactory, w = 5, d = 4): PropResult {
  const g = new THREE.Group();
  const canvas = cachedMat('tentCanvas', () => tex.material('fabric', { color: 0x6f6a4a, side: THREE.DoubleSide, normalScale: 1.4 }));
  const shape = new THREE.Shape();
  shape.moveTo(-d / 2, 0);
  shape.lineTo(-d / 2, 1.6);
  shape.lineTo(0, 2.75);
  shape.lineTo(d / 2, 1.6);
  shape.lineTo(d / 2, 0);
  shape.lineTo(-d / 2, 0);
  const geo = new THREE.ExtrudeGeometry(shape, { depth: w, bevelEnabled: false });
  geo.translate(0, 0, -w / 2);
  geo.rotateY(Math.PI / 2);
  applyBoxUV(geo, 2);
  mesh(geo, canvas, g);
  // Rabats et tendeurs
  const flap = mesh(new THREE.PlaneGeometry(1.2, 1.7), canvas, g);
  flap.position.set(w / 2 + 0.25, 0.85, 0.3);
  flap.rotation.y = Math.PI / 2 + 0.6;
  const rope = cachedMat('rope', () => new THREE.MeshStandardMaterial({ color: 0x8a7d5c, roughness: 0.9 }));
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      const r = mesh(new THREE.CylinderGeometry(0.01, 0.01, 2.2, 4), rope, g, false);
      r.position.set(sx * (w / 2 - 0.3), 1.1, sz * (d / 2 + 0.6));
      r.rotation.x = sz * 0.55;
    }
  }
  return { group: g, half: new THREE.Vector3(w / 2, 1.4, d / 2) };
}

/** Auvent ouvert (toit de toile sur 4 poteaux) : poste de commandement. */
export function buildCanopy(tex: TextureFactory, w = 5, d = 4): THREE.Group {
  const g = new THREE.Group();
  const canvas = cachedMat('canopyCanvas', () => tex.material('fabric', { color: 0x5d5a40, side: THREE.DoubleSide, normalScale: 1.4 }));
  const pole = cachedMat('pole', () => tex.rustMaterial(0x4b4f45, 0.6));
  const roof = new THREE.PlaneGeometry(w + 0.4, d + 0.4, 8, 6);
  const p = roof.getAttribute('position');
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i);
    const y = p.getY(i);
    // Toile qui s'affaisse entre les poteaux.
    p.setZ(i, -Math.sin(((x / (w + 0.4)) + 0.5) * Math.PI) * Math.sin(((y / (d + 0.4)) + 0.5) * Math.PI) * 0.25);
  }
  roof.computeVertexNormals();
  roof.rotateX(-Math.PI / 2);
  roof.translate(0, 2.45, 0);
  applyBoxUV(roof, 2);
  mesh(roof, canvas, g);
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      const c = mesh(new THREE.CylinderGeometry(0.04, 0.04, 2.45, 8), pole, g);
      c.position.set((sx * w) / 2, 1.225, (sz * d) / 2);
    }
  }
  return g;
}

/** Muret de sacs de sable (couverture basse franchissable). */
export function buildSandbags(tex: TextureFactory, length: number, rows = 3, seed = 1): PropResult {
  const rnd = mulberry32(seed);
  const bag = cachedMat('sandbag', () => tex.material('fabric', { color: 0x8f8260, normalScale: 1.6 }));
  const parts: THREE.BufferGeometry[] = [];
  const bw = 0.62;
  for (let r = 0; r < rows; r++) {
    const n = Math.floor(length / bw);
    const off = r % 2 ? bw / 2 : 0;
    for (let i = 0; i < n - (r % 2); i++) {
      const geo = new RoundedBoxGeometry(bw - 0.03, 0.24, 0.42, 2, 0.1);
      geo.rotateY((rnd() - 0.5) * 0.15);
      geo.translate(-length / 2 + off + bw * (i + 0.5), 0.12 + r * 0.22, (rnd() - 0.5) * 0.06);
      applyBoxUV(geo, 0.8, rnd() * 5, rnd() * 5);
      parts.push(geo);
    }
  }
  const g = new THREE.Group();
  mesh(mergeSimple(parts), bag, g);
  return { group: g, half: new THREE.Vector3(length / 2, (rows * 0.22 + 0.04) / 2, 0.24) };
}

/** Groupe électrogène sur roues. `light` = voyant à allumer, `body` = partie qui vibre. */
export function buildGenerator(tex: TextureFactory): PropResult & { body: THREE.Group; light: THREE.Mesh } {
  const g = new THREE.Group();
  const body = new THREE.Group();
  g.add(body);
  const paint = cachedMat('genPaint', () => tex.rustMaterial(0x9b7a2c, 0.45));
  const dark = cachedMat('genDark', () => new THREE.MeshStandardMaterial({ color: 0x1d1c1a, roughness: 0.7, metalness: 0.6 }));
  mesh(applyBoxUV(new RoundedBoxGeometry(1.8, 1.05, 0.95, 3, 0.06), 1), paint, body).position.y = 0.85;
  for (let i = 0; i < 7; i++) {
    const slat = mesh(new THREE.BoxGeometry(0.03, 0.55, 0.85), dark, body, false);
    slat.position.set(-0.6 + i * 0.07, 0.85, 0.0);
    slat.scale.z = 1.13;
  }
  const exhaust = mesh(new THREE.CylinderGeometry(0.05, 0.05, 0.6, 10), chromeMat(), body);
  exhaust.position.set(0.7, 1.55, -0.25);
  const panel = mesh(new THREE.BoxGeometry(0.02, 0.35, 0.5), dark, body, false);
  panel.position.set(0.91, 0.95, 0);
  const light = new THREE.Mesh(
    new THREE.SphereGeometry(0.035, 10, 8),
    new THREE.MeshStandardMaterial({ color: 0x220000, emissive: 0xff2a10, emissiveIntensity: 0.2 }),
  );
  light.position.set(0.93, 1.05, 0.15);
  body.add(light);
  wheelSet(g, [-0.55, 0.55], 0.5, 0.2, 0.2);
  return { group: g, half: new THREE.Vector3(0.95, 0.75, 0.6), body, light };
}

/** Rideau métallique ondulé (à faire coulisser vers le haut). */
export function buildShutter(tex: TextureFactory, width: number, height: number): THREE.Group {
  const g = new THREE.Group();
  const metal = cachedMat('shutter', () => tex.rustMaterial(0x6c7068, 0.65));
  const parts: THREE.BufferGeometry[] = [];
  const slat = 0.12;
  for (let i = 0; i < Math.ceil(height / slat); i++) {
    const geo = new THREE.CylinderGeometry(0.045, 0.045, width, 6, 1, false, 0, Math.PI);
    geo.rotateZ(Math.PI / 2);
    geo.scale(1, 1.3, 0.6);
    geo.translate(0, slat / 2 + i * slat, 0);
    applyBoxUV(geo, 1.2);
    parts.push(geo);
    const back = new THREE.BoxGeometry(width, slat, 0.02);
    back.translate(0, slat / 2 + i * slat, -0.01);
    applyBoxUV(back, 1.2);
    parts.push(back);
  }
  const bottom = new THREE.BoxGeometry(width, 0.08, 0.1);
  bottom.translate(0, 0.04, 0);
  parts.push(applyBoxUV(bottom, 1));
  mesh(mergeSimple(parts), metal, g);
  return g;
}

/** Portail grillagé à deux vantaux (pivots exposés pour l'animation d'ouverture). */
export function buildGate(tex: TextureFactory, width: number, height = 2.6): { group: THREE.Group; leaves: THREE.Group[] } {
  const g = new THREE.Group();
  const frame = cachedMat('gateFrame', () => tex.rustMaterial(0x50544e, 0.7));
  const chain = cachedMat('chain', () => {
    const t = tex.chainLink().clone();
    t.needsUpdate = true;
    t.repeat.set(width * 4, height * 4);
    return new THREE.MeshStandardMaterial({ map: t, alphaTest: 0.5, side: THREE.DoubleSide, metalness: 0.7, roughness: 0.5, color: 0x9a968c });
  });
  const leaves: THREE.Group[] = [];
  const lw = width / 2;
  for (const s of [-1, 1]) {
    const pivot = new THREE.Group();
    pivot.position.set(s * lw, 0, 0);
    const leaf = new THREE.Group();
    leaf.position.x = -s * lw / 2;
    pivot.add(leaf);
    const tube = (len: number, x: number, y: number, vertical: boolean) => {
      const c = mesh(new THREE.CylinderGeometry(0.035, 0.035, len, 8), frame, leaf);
      c.position.set(x, y, 0);
      if (!vertical) c.rotation.z = Math.PI / 2;
    };
    tube(height, -lw / 2, height / 2, true);
    tube(height, lw / 2, height / 2, true);
    tube(lw, 0, 0.1, false);
    tube(lw, 0, height - 0.05, false);
    tube(Math.hypot(lw, height), 0, height / 2, true);
    (leaf.children[leaf.children.length - 1] as THREE.Mesh).rotation.z = Math.atan2(lw, height) * -s;
    const net = mesh(new THREE.PlaneGeometry(lw, height - 0.15), chain, leaf, true);
    net.position.y = height / 2;
    g.add(pivot);
    leaves.push(pivot);
  }
  // Barbelés au sommet des poteaux
  for (const s of [-1, 1]) {
    const post = mesh(new THREE.CylinderGeometry(0.07, 0.07, height + 0.6, 10), frame, g);
    post.position.set(s * (lw + 0.08), (height + 0.6) / 2, 0);
  }
  return { group: g, leaves };
}

/** Table pliante avec poste radio militaire (voyant `led`). */
export function buildRadioTable(tex: TextureFactory): { group: THREE.Group; led: THREE.Mesh } {
  const g = new THREE.Group();
  const top = cachedMat('tableTop', () => tex.material('wood', { color: 0x8c7a5e }));
  const leg = chromeMat();
  mesh(new THREE.BoxGeometry(1.4, 0.05, 0.7), top, g).position.y = 0.76;
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
    const l = mesh(new THREE.CylinderGeometry(0.02, 0.02, 0.74, 6), leg, g);
    l.position.set(sx * 0.62, 0.37, sz * 0.28);
  }
  const radio = cachedMat('radio', () => new THREE.MeshStandardMaterial({ color: 0x3e4634, roughness: 0.6, metalness: 0.3 }));
  const set = mesh(new RoundedBoxGeometry(0.55, 0.3, 0.32, 2, 0.03), radio, g);
  set.position.set(-0.2, 0.94, 0);
  for (let i = 0; i < 3; i++) {
    const knob = mesh(new THREE.CylinderGeometry(0.025, 0.025, 0.03, 10), leg, g);
    knob.rotation.x = Math.PI / 2;
    knob.position.set(-0.35 + i * 0.1, 0.92, 0.17);
  }
  const ant = mesh(new THREE.CylinderGeometry(0.006, 0.01, 0.9, 5), leg, g);
  ant.position.set(-0.4, 1.5, -0.1);
  ant.rotation.z = 0.15;
  const handset = mesh(new RoundedBoxGeometry(0.2, 0.05, 0.06, 2, 0.02), radio, g);
  handset.position.set(0.25, 0.81, 0.1);
  handset.rotation.y = 0.5;
  // Cartes et papiers
  const paper = cachedMat('paper', () => new THREE.MeshStandardMaterial({ color: 0xd8d0b8, roughness: 0.95 }));
  const map = mesh(new THREE.PlaneGeometry(0.5, 0.35), paper, g, false);
  map.rotation.x = -Math.PI / 2;
  map.rotation.z = 0.2;
  map.position.set(0.3, 0.79, -0.1);
  const led = new THREE.Mesh(
    new THREE.SphereGeometry(0.018, 8, 6),
    new THREE.MeshStandardMaterial({ color: 0x002200, emissive: 0x30ff60, emissiveIntensity: 0.15 }),
  );
  led.position.set(-0.05, 1.0, 0.165);
  g.add(led);
  return { group: g, led };
}

/** Brancard d'hôpital renversé ou abandonné. */
export function buildGurney(tex: TextureFactory): THREE.Group {
  const g = new THREE.Group();
  const frame = chromeMat();
  const pad = cachedMat('gurneyPad', () => tex.material('fabric', { color: 0x4f6a6a }));
  mesh(new RoundedBoxGeometry(1.9, 0.1, 0.62, 2, 0.04), pad, g).position.y = 0.82;
  mesh(new THREE.BoxGeometry(1.9, 0.04, 0.58), frame, g).position.y = 0.75;
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
    const l = mesh(new THREE.CylinderGeometry(0.02, 0.02, 0.7, 6), frame, g);
    l.position.set(sx * 0.85, 0.4, sz * 0.26);
    const w = mesh(new THREE.CylinderGeometry(0.05, 0.05, 0.03, 10), rubberMat(), g);
    w.rotation.x = Math.PI / 2;
    w.position.set(sx * 0.85, 0.05, sz * 0.26);
  }
  return g;
}

/** Camion militaire bâché (point d'extraction) ; `lamps` = phares émissifs. */
export function buildTruck(tex: TextureFactory): PropResult & { lamps: THREE.Mesh[] } {
  const g = new THREE.Group();
  const paint = cachedMat('truckPaint', () => tex.rustMaterial(0x4a5236, 0.35));
  const canvas = cachedMat('truckCanvas', () => tex.material('fabric', { color: 0x5b5a3e, normalScale: 1.4 }));
  mesh(applyBoxUV(new RoundedBoxGeometry(2.0, 1.9, 2.3, 3, 0.1), 1.5), paint, g).position.set(2.7, 1.75, 0);
  mesh(applyBoxUV(new RoundedBoxGeometry(1.3, 0.9, 2.2, 3, 0.1), 1.5), paint, g).position.set(4.15, 1.2, 0);
  const ws = mesh(new THREE.PlaneGeometry(0.8, 1.9), glassMat(), g, false);
  ws.position.set(3.71, 2.2, 0);
  ws.rotation.y = Math.PI / 2;
  mesh(applyBoxUV(new THREE.BoxGeometry(4.6, 0.3, 2.4), 1.5), paint, g).position.set(-0.8, 1.0, 0);
  // Bâche en demi-cylindre sur arceaux
  const tarp = new THREE.CylinderGeometry(1.2, 1.2, 4.6, 18, 1, true, -Math.PI / 2, Math.PI);
  tarp.rotateZ(Math.PI / 2);
  tarp.rotateX(Math.PI / 2);
  tarp.rotateY(Math.PI / 2);
  tarp.scale(1, 1.1, 1);
  tarp.translate(-0.8, 1.6, 0);
  applyBoxUV(tarp, 2);
  mesh(tarp, canvas, g);
  const sideW = new THREE.BoxGeometry(4.6, 0.75, 0.04);
  for (const s of [-1, 1]) {
    const sw = mesh(applyBoxUV(sideW.clone(), 1.5), canvas, g);
    sw.position.set(-0.8, 1.5, s * 1.18);
  }
  wheelSet(g, [3.6, -0.2, -2.0], 1.05, 0.52);
  const lamps: THREE.Mesh[] = [];
  const lampMat = new THREE.MeshStandardMaterial({ color: 0x332e22, emissive: 0xffe2a8, emissiveIntensity: 0 });
  for (const s of [-1, 1]) {
    const l = new THREE.Mesh(new THREE.CircleGeometry(0.14, 16), lampMat);
    l.position.set(4.81, 1.15, s * 0.8);
    l.rotation.y = Math.PI / 2;
    g.add(l);
    lamps.push(l);
  }
  return { group: g, half: new THREE.Vector3(2.75, 1.5, 1.25), lamps };
}
