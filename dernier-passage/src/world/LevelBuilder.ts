/**
 * Construction des niveaux.
 *
 * Phase 2 : zone 1 « Avenue envahie » (zone de test) — rue, trottoirs,
 * immeubles éventrés, voitures rouillées, bus renversé, terrains vagues aux
 * hautes herbes, arbres, fougères, lierre, flaques, débris — avec toutes ses
 * collisions. Les zones 2 et 3 seront ajoutées en Phase 4.
 *
 * Les décors statiques sont fusionnés par matériau (StaticBatcher) pour
 * réduire les draw calls ; la végétation et les débris passent par des
 * InstancedMesh.
 */
import * as THREE from 'three';
import type { Physics } from './Physics';
import type { Environment } from '../rendering/Environment';
import { applyBoxUV, mulberry32, type TextureFactory } from '../rendering/TextureFactory';
import type { SpawnDef } from '../gameplay/EnemyAI';
import type { LootSpawn } from '../gameplay/InventoryCrafting';
import {
  buildBarrier,
  buildBuilding,
  buildBus,
  buildCar,
  buildCrate,
  buildTreeTrunk,
  makeBrickGeometry,
  makeFernGeometry,
  makeFernMaterial,
  makeGrassClumpGeometry,
  makeGrassMaterial,
  makeLeafCardGeometry,
  makeLeafMaterial,
  makeRubbleGeometry,
  type BuildingOptions,
} from '../rendering/ModelBuilders';

// ---------------------------------------------------------------------------
// Fusion statique par matériau
// ---------------------------------------------------------------------------

class StaticBatcher {
  private buckets = new Map<THREE.Material, { geos: THREE.BufferGeometry[]; cast: boolean }>();

  /** Absorbe tous les maillages d'un objet (transformations monde appliquées). */
  absorb(obj: THREE.Object3D): void {
    obj.updateMatrixWorld(true);
    obj.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh) return;
      const mat = m.material as THREE.Material;
      const geo = m.geometry.clone().applyMatrix4(m.matrixWorld);
      this.add(mat, geo, m.castShadow);
    });
  }

  add(mat: THREE.Material, geo: THREE.BufferGeometry, cast = true): void {
    // Normalise : attributs position/normal/uv, toujours indexé.
    for (const name of Object.keys(geo.attributes)) {
      if (name !== 'position' && name !== 'normal' && name !== 'uv') geo.deleteAttribute(name);
    }
    if (!geo.getAttribute('uv')) {
      geo.setAttribute('uv', new THREE.Float32BufferAttribute(new Float32Array(geo.getAttribute('position').count * 2), 2));
    }
    if (!geo.index) {
      const n = geo.getAttribute('position').count;
      const idx = new (n > 65535 ? Uint32Array : Uint16Array)(n);
      for (let i = 0; i < n; i++) idx[i] = i;
      geo.setIndex(new THREE.BufferAttribute(idx, 1));
    }
    let b = this.buckets.get(mat);
    if (!b) {
      b = { geos: [], cast: false };
      this.buckets.set(mat, b);
    }
    b.geos.push(geo);
    b.cast = b.cast || cast;
  }

  build(parent: THREE.Object3D): number {
    let calls = 0;
    for (const [mat, b] of this.buckets) {
      const merged = mergeIndexed(b.geos);
      const mesh = new THREE.Mesh(merged, mat);
      mesh.castShadow = b.cast;
      mesh.receiveShadow = true;
      mesh.matrixAutoUpdate = false;
      parent.add(mesh);
      calls++;
    }
    this.buckets.clear();
    return calls;
  }
}

function mergeIndexed(geos: THREE.BufferGeometry[]): THREE.BufferGeometry {
  let vCount = 0;
  let iCount = 0;
  for (const g of geos) {
    vCount += g.getAttribute('position').count;
    iCount += g.index!.count;
  }
  const pos = new Float32Array(vCount * 3);
  const nor = new Float32Array(vCount * 3);
  const uv = new Float32Array(vCount * 2);
  const idx = new Uint32Array(iCount);
  let vo = 0;
  let io = 0;
  for (const g of geos) {
    const p = g.getAttribute('position');
    const n = g.getAttribute('normal');
    const u = g.getAttribute('uv');
    for (let i = 0; i < p.count; i++) {
      pos[(vo + i) * 3] = p.getX(i);
      pos[(vo + i) * 3 + 1] = p.getY(i);
      pos[(vo + i) * 3 + 2] = p.getZ(i);
      nor[(vo + i) * 3] = n.getX(i);
      nor[(vo + i) * 3 + 1] = n.getY(i);
      nor[(vo + i) * 3 + 2] = n.getZ(i);
      uv[(vo + i) * 2] = u.getX(i);
      uv[(vo + i) * 2 + 1] = u.getY(i);
    }
    const index = g.index!;
    for (let i = 0; i < index.count; i++) idx[io + i] = index.getX(i) + vo;
    vo += p.count;
    io += index.count;
    g.dispose();
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  out.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  out.setIndex(new THREE.BufferAttribute(idx, 1));
  out.computeBoundingSphere();
  out.computeBoundingBox();
  return out;
}

// ---------------------------------------------------------------------------
// Accumulateur d'instances (une InstancedMesh par type)
// ---------------------------------------------------------------------------

class InstanceSet {
  readonly matrices: THREE.Matrix4[] = [];
  readonly colors: THREE.Color[] = [];
  private readonly m = new THREE.Matrix4();
  private readonly q = new THREE.Quaternion();
  private readonly e = new THREE.Euler();
  private readonly s = new THREE.Vector3();
  private readonly p = new THREE.Vector3();

  push(x: number, y: number, z: number, yaw: number, scale: number | THREE.Vector3, pitch = 0, roll = 0, color?: THREE.Color): void {
    this.e.set(pitch, yaw, roll);
    this.q.setFromEuler(this.e);
    if (typeof scale === 'number') this.s.setScalar(scale);
    else this.s.copy(scale);
    this.p.set(x, y, z);
    this.matrices.push(this.m.compose(this.p, this.q, this.s).clone());
    if (color) this.colors.push(color);
  }

  build(geo: THREE.BufferGeometry, mat: THREE.Material, cast: boolean, parent: THREE.Object3D): THREE.InstancedMesh | null {
    if (this.matrices.length === 0) return null;
    const im = new THREE.InstancedMesh(geo, mat, this.matrices.length);
    for (let i = 0; i < this.matrices.length; i++) im.setMatrixAt(i, this.matrices[i]);
    if (this.colors.length === this.matrices.length) {
      for (let i = 0; i < this.colors.length; i++) im.setColorAt(i, this.colors[i]);
    }
    im.castShadow = cast;
    im.receiveShadow = true;
    im.instanceMatrix.needsUpdate = true;
    im.computeBoundingSphere();
    parent.add(im);
    return im;
  }
}

// ---------------------------------------------------------------------------

export interface LevelInfo {
  root: THREE.Group;
  spawn: THREE.Vector3;
  spawnYaw: number;
  /** Points d'intérêt pour la caméra panoramique du menu. */
  menuPath: THREE.Vector3[];
  enemies: SpawnDef[];
  loot: LootSpawn[];
  stats: { drawCalls: number; grass: number; colliders: number };
}

export class LevelBuilder {
  private readonly rnd = mulberry32(2024);
  private readonly batch = new StaticBatcher();
  private readonly grass = new InstanceSet();
  private readonly ferns = new InstanceSet();
  private readonly leaves = new InstanceSet();
  private readonly ivy = new InstanceSet();
  private readonly bricks = new InstanceSet();
  private readonly rubble = new InstanceSet();
  private readonly root = new THREE.Group();
  private readonly loot: LootSpawn[] = [];

  constructor(
    private readonly scene: THREE.Scene,
    private readonly physics: Physics,
    private readonly tex: TextureFactory,
    private readonly env: Environment,
    private readonly density: number,
  ) {
    this.root.name = 'level';
  }

  // ======================================================== Zone 1 : Avenue
  buildAvenue(): LevelInfo {
    const P = this.physics;
    const rnd = this.rnd;
    P.bounds = { minX: -23.5, maxX: 23.5, minZ: -69, maxZ: 70 };

    const asphalt = this.tex.material('asphalt', { normalScale: 0.8, envMapIntensity: 1.2 });
    const concrete = this.tex.material('concrete');
    const dirt = this.tex.material('dirt', { normalScale: 1.2 });
    const brick = this.tex.material('brickMoss', { normalScale: 1.3 });

    // --- Sol ----------------------------------------------------------------
    const ground = new THREE.PlaneGeometry(60, 150).rotateX(-Math.PI / 2);
    applyBoxUV(ground, 4);
    this.batch.add(dirt, ground.translate(0, -0.01, 0), false);
    const road = new THREE.PlaneGeometry(12, 150).rotateX(-Math.PI / 2);
    applyBoxUV(road, 5);
    this.batch.add(asphalt, road.translate(0, 0.0, 0), false);
    // Trottoirs (marches franchissables)
    for (const sx of [-1, 1]) {
      const geo = new THREE.BoxGeometry(3.5, 0.16, 150);
      geo.translate(sx * 7.75, 0.08, 0);
      applyBoxUV(geo, 2.5);
      this.batch.add(concrete, geo);
      P.addBox(sx * 7.75, 0, 1.75, 75, 0, 0.16, 0, { walkable: true, blocksSight: false });
      // Bordure
      const curb = new THREE.BoxGeometry(0.22, 0.2, 150);
      curb.translate(sx * 6.1, 0.1, 0);
      applyBoxUV(curb, 1);
      this.batch.add(concrete, curb);
    }
    P.addSurfaceRect('concrete', -24, 24, -70, 70);

    // Marquage au sol délavé
    const paint = new THREE.MeshStandardMaterial({ color: 0xcfc6a8, roughness: 0.75, transparent: true, opacity: 0.55, polygonOffset: true, polygonOffsetFactor: -2 });
    for (let z = -66; z < 66; z += 6) {
      if (rnd() < 0.25) continue;
      const d = new THREE.PlaneGeometry(0.16, 2.6).rotateX(-Math.PI / 2);
      d.translate(0, 0.006, z);
      this.batch.add(paint, d, false);
    }

    // --- Immeubles ------------------------------------------------------------
    // [côté, zMin, zMax, étages, matériau, ruine]
    const blocks: [number, number, number, number, BuildingOptions['wall'], boolean][] = [
      [1, 44, 62, 4, 'brickMoss', true],
      [1, 12, 30, 5, 'plaster', true],
      [1, -12, 8, 3, 'concrete', true],
      [1, -44, -24, 4, 'brickMoss', false],
      [1, -66, -46, 5, 'plaster', true],
      [-1, 50, 68, 3, 'plaster', false],
      [-1, 32, 48, 4, 'concrete', true],
      [-1, -2, 18, 5, 'brickMoss', true],
      [-1, -22, -4, 3, 'plaster', true],
      [-1, -42, -24, 4, 'concrete', true],
      [-1, -66, -44, 5, 'brickMoss', true],
    ];
    let seed = 10;
    for (const [side, z0, z1, floors, wall, ruined] of blocks) {
      const width = z1 - z0;
      const depth = 12;
      const b = buildBuilding(this.tex, { width, depth, floors, wall, seed: seed++, ruined });
      b.group.position.set(side * (9.6 + depth / 2), 0, (z0 + z1) / 2);
      b.group.rotation.y = Math.PI / 2;
      this.batch.absorb(b.group);
      P.addBoxFromObject(b.group, b.half, { walkable: false, blocksSight: true });
      // Lierre sur la façade côté rue
      this.scatterIvy(side * 9.55, z0 + 0.5, z1 - 0.5, floors * 3.2, -side);
      // Débris au pied
      for (let i = 0; i < 10 * this.density + 4; i++) {
        const z = z0 + rnd() * width;
        const x = side * (9.2 - rnd() * 1.2);
        this.bricks.push(x, 0.19, z, rnd() * 6.28, 1, (rnd() - 0.5) * 0.3, (rnd() - 0.5) * 0.3);
      }
      for (let i = 0; i < 5; i++) {
        this.ferns.push(side * (9.3 - rnd() * 0.5), 0.16, z0 + rnd() * width, rnd() * 6.28, 0.7 + rnd() * 0.5);
      }
    }

    // --- Terrains vagues aux hautes herbes ---------------------------------------
    // (côté, zMin, zMax)
    const lots: [number, number, number][] = [
      [1, 30.5, 43.5],
      [-1, 18.5, 31.5],
      [1, -23.5, -12.5],
    ];
    for (const [side, z0, z1] of lots) {
      const xa = side * 9.6;
      const xb = side * 23.5;
      const minX = Math.min(xa, xb);
      const maxX = Math.max(xa, xb);
      // Mur de fond en briques (limite du niveau)
      const wallGeo = new THREE.BoxGeometry(0.4, 2.6, z1 - z0 + 1);
      wallGeo.translate(side * 23.3, 1.3, (z0 + z1) / 2);
      applyBoxUV(wallGeo, 2.5);
      this.batch.add(brick, wallGeo);
      P.addBox(side * 23.3, (z0 + z1) / 2, 0.2, (z1 - z0) / 2 + 0.5, 0, 2.6);
      // Hautes herbes (cachette)
      P.addGrassRect(minX + 0.8, maxX - 0.8, z0 + 0.6, z1 - 0.6);
      this.scatterGrass(minX + 0.3, maxX - 0.3, z0 + 0.3, z1 - 0.3, 3.2, 0.9, 1.35);
      // Arbres
      for (let i = 0; i < 2; i++) {
        this.addTree(minX + 3 + rnd() * (maxX - minX - 6), z0 + 3 + rnd() * (z1 - z0 - 6), 7 + rnd() * 3);
      }
      // Rayons de lumière filtrant entre les immeubles
      this.env.addLightShaft(side * 14, 13, (z0 + z1) / 2 - 2, 20, 5);
    }

    // Grilles rouillées dans tous les interstices entre immeubles / terrains
    for (const side of [-1, 1]) {
      const covered: [number, number][] = [
        ...blocks.filter((b) => b[0] === side).map((b) => [b[1], b[2]] as [number, number]),
        ...lots.filter((l) => l[0] === side).map((l) => [l[1] - 0.5, l[2] + 0.5] as [number, number]),
      ].sort((a, b) => a[0] - b[0]);
      let cursor = -70;
      for (const [a, b] of covered) {
        if (a - cursor > 0.05) this.addFence(side, cursor, a);
        cursor = Math.max(cursor, b);
      }
      if (70 - cursor > 0.05) this.addFence(side, cursor, 70);
    }

    // Herbe dans les fissures de la chaussée et sur les trottoirs (rase, non cachante)
    for (let i = 0; i < 26; i++) {
      const x = (rnd() - 0.5) * 18;
      const z = -64 + rnd() * 128;
      this.scatterGrass(x - 1, x + 1, z - 1.2, z + 1.2, 1.4, 0.35, 0.6, Math.abs(x) > 6 ? 0.16 : 0);
    }
    // Îlots de hautes herbes au milieu de la rue (cachettes ponctuelles)
    for (const [x, z, r] of [
      [-2.5, 38, 2.6],
      [3, -4, 2.4],
      [-3, -30, 2.8],
      [2, 52, 2],
    ] as [number, number, number][]) {
      P.addGrassCircle(x, z, r);
      P.addSurfaceCircle('grass', x, z, r);
      this.scatterGrassCircle(x, z, r + 0.3, 3.4, 0.85, 1.3);
    }

    // Arbres ayant percé l'asphalte / plantés sur les trottoirs
    for (const [x, z] of [
      [7.6, 58],
      [-7.8, 42],
      [7.7, 0],
      [-7.6, -16],
      [4.5, -52],
      [-8, 60],
    ] as [number, number][]) {
      this.addTree(x, z, 6 + rnd() * 3);
    }

    // --- Véhicules ---------------------------------------------------------------
    const paints = [0x6b2a22, 0x2f4a5c, 0x8c8a7a, 0x3e5a3a, 0x7a6a3a, 0x4a4a52, 0x9a4a2a];
    const cars: [number, number, number][] = [
      [-3.4, 55, 0.15],
      [3.2, 44, -0.4],
      [-3.8, 24, 0.05],
      [2.8, 16, 2.9],
      [-1.2, -14, 1.2],
      [3.6, -22, -0.1],
      [-3.4, -38, 3.0],
      [1.0, -46, 0.6],
      [-3.0, -58, -0.2],
      [3.8, 30, 0.1],
    ];
    cars.forEach(([x, z, yaw], i) => {
      const car = buildCar(this.tex, paints[i % paints.length], 100 + i);
      car.group.position.set(x, 0, z);
      car.group.rotation.y = yaw + Math.PI / 2;
      this.batch.absorb(car.group);
      P.addBoxFromObject(car.group, car.half, { walkable: false, blocksSight: false, surface: 'metal' }, car.half.y);
      // Mousse / herbes poussant autour
      this.scatterGrass(x - 2.2, x + 2.2, z - 2.2, z + 2.2, 0.8, 0.4, 0.7);
    });

    // Bus renversé sur le flanc, en travers de l'avenue (obstacle majeur + couverture)
    const bus = buildBus(this.tex);
    const busYaw = 0.35 + Math.PI / 2;
    bus.group.position.set(-1.2, 1.25, 6);
    bus.group.rotation.order = 'YXZ'; // roulis d'abord (autour de la longueur), puis lacet
    bus.group.rotation.set(Math.PI / 2, busYaw, 0);
    this.batch.absorb(bus.group);
    // Sur le flanc : la largeur (2.5 m) devient la hauteur, le toit pointe sur le côté.
    P.addBox(-1.2 + Math.sin(busYaw) * 1.65, 6 + Math.cos(busYaw) * 1.65, 5.6, 1.55, 0, 2.6, busYaw, {
      walkable: false,
      blocksSight: true,
      surface: 'metal',
    });
    this.scatterGrass(-6, 4, 1, 11, 1.2, 0.5, 1.0);

    // --- Barricades aux extrémités -----------------------------------------------
    this.addRubbleWall(68, 'n');
    this.addRubbleWall(-67.5, 's');

    // --- Caisses fouillables (le loot sera branché en Phase 3) -----------------
    for (const [x, z, yaw] of [
      [8.2, 47, 0.3],
      [-8.4, 20.5, -0.2],
      [16, 36, 0.9],
      [-1.5, 9.2, 0.4],
      [8.3, -30, 0],
    ] as [number, number, number][]) {
      const c = buildCrate(this.tex);
      const y = Math.abs(x) > 6.1 && Math.abs(x) < 9.5 ? 0.16 : 0;
      c.position.set(x, y, z);
      c.rotation.y = yaw;
      this.batch.absorb(c);
      P.addBoxFromObject(c, new THREE.Vector3(0.39, 0.3, 0.28), { walkable: false, blocksSight: false });
      this.loot.push({ pos: new THREE.Vector3(x, y, z), kind: 'crate' });
    }

    // --- Glissières en béton (franchissables avec Espace) -----------------------
    for (const [x, z, yaw] of [
      [-2.6, 47.5, 0.1],
      [1.6, 47.2, -0.05],
      [4.2, 13.5, 0.3],
      [-3.8, -27, -0.15],
      [0.2, -26.6, 0.05],
      [3.6, -50, 0.2],
    ] as [number, number, number][]) {
      const b = buildBarrier(this.tex);
      b.group.position.set(x, 0, z);
      b.group.rotation.y = yaw;
      this.batch.absorb(b.group);
      P.addBoxFromObject(b.group, b.half, { walkable: false, blocksSight: false });
    }

    // --- Objets à ramasser -------------------------------------------------------
    const pickups: [number, number, LootSpawn['kind'], number?][] = [
      [-1.2, 58, 'brick'],
      [7.2, 52, 'rag'],
      [-7.4, 45, 'bottle'],
      [14.5, 33, 'alcohol'],
      [18, 40.5, 'scrap'],
      [-15, 24, 'ammo', 4],
      [-19, 29, 'rag'],
      [-12, 21, 'scrap'],
      [2.2, 9.4, 'bottle'],
      [-6.8, 2, 'alcohol'],
      [7.3, -6, 'brick'],
      [16, -18, 'ammo', 5],
      [20, -21, 'scrap'],
      [12, -14, 'rag'],
      [-7.2, -33, 'bottle'],
      [2, -40, 'brick'],
      [-1.8, -55, 'ammo', 3],
      [7.4, -60, 'alcohol'],
    ];
    for (const [x, z, kind, amount] of pickups) {
      const y = Math.abs(x) > 6.1 && Math.abs(x) < 9.5 ? 0.16 : 0;
      this.loot.push({ pos: new THREE.Vector3(x, y, z), kind, amount });
    }

    // --- Flaques réfléchissantes -------------------------------------------------
    const puddleMat = new THREE.MeshStandardMaterial({
      color: 0x07080a,
      roughness: 0.06,
      metalness: 0.0,
      envMapIntensity: 1.1,
      transparent: true,
      opacity: 0.88,
      polygonOffset: true,
      polygonOffsetFactor: -4,
    });
    for (let i = 0; i < 14; i++) {
      const x = (rnd() - 0.5) * 10;
      const z = -62 + rnd() * 124;
      const r = 0.8 + rnd() * 1.6;
      const geo = blobGeometry(r, rnd);
      geo.translate(x, 0.012, z);
      this.batch.add(puddleMat, geo, false);
      P.addSurfaceCircle('water', x, z, r * 0.85);
    }

    // --- Tas de gravats ------------------------------------------------------------
    for (let i = 0; i < 18; i++) {
      const x = (rnd() < 0.5 ? -1 : 1) * (5 + rnd() * 4);
      const z = -62 + rnd() * 124;
      for (let k = 0; k < 6; k++) {
        this.rubble.push(x + (rnd() - 0.5) * 1.6, 0.08, z + (rnd() - 0.5) * 1.6, rnd() * 6.28, 0.6 + rnd() * 0.9);
      }
    }

    // --- Lampadaires tordus -------------------------------------------------------
    const pole = this.tex.rustMaterial(0x3b4a44, 0.6);
    for (let z = -60; z <= 60; z += 24) {
      for (const sx of [-1, 1]) {
        if (rnd() < 0.3) continue;
        const g = new THREE.Group();
        const shaft = new THREE.Mesh(applyBoxUV(new THREE.CylinderGeometry(0.07, 0.1, 6, 10), 1), pole);
        shaft.position.y = 3;
        const arm = new THREE.Mesh(applyBoxUV(new THREE.CylinderGeometry(0.05, 0.05, 1.6, 8), 1), pole);
        arm.rotation.z = Math.PI / 2;
        arm.position.set(-sx * 0.75, 5.9, 0);
        const head = new THREE.Mesh(applyBoxUV(new THREE.BoxGeometry(0.6, 0.15, 0.3), 1), pole);
        head.position.set(-sx * 1.5, 5.85, 0);
        g.add(shaft, arm, head);
        g.traverse((o) => (o.castShadow = true));
        g.position.set(sx * 6.6, 0.16, z + (rnd() - 0.5) * 6);
        g.rotation.z = (rnd() - 0.5) * 0.15;
        this.batch.absorb(g);
        P.addCylinder(g.position.x, g.position.z, 0.12, 0, 6);
      }
    }

    // --- Finalisation -------------------------------------------------------------
    const stats = this.finalize();
    return {
      root: this.root,
      spawn: new THREE.Vector3(0, 0, 63),
      spawnYaw: Math.PI, // regarde vers -Z (le long de l'avenue)
      menuPath: [new THREE.Vector3(-4, 3.2, 40), new THREE.Vector3(3, 4.5, 12), new THREE.Vector3(-2, 3.8, -18)],
      enemies: avenueEnemies(),
      loot: this.loot,
      stats,
    };
  }

  // ======================================================== Helpers de décor

  private addTree(x: number, z: number, height: number): void {
    const rnd = this.rnd;
    const t = buildTreeTrunk(this.tex, Math.floor(rnd() * 1e6), height);
    t.group.position.set(x, 0, z);
    t.group.rotation.y = rnd() * Math.PI * 2;
    this.batch.absorb(t.group);
    this.physics.addCylinder(x, z, t.radius + 0.05, 0, height, { blocksSight: false });
    const rot = t.group.rotation.y;
    const c = Math.cos(rot);
    const s = Math.sin(rot);
    for (const p of t.leafPoints) {
      const wx = x + p.x * c + p.z * s;
      const wz = z - p.x * s + p.z * c;
      const tint = new THREE.Color().setHSL(0.22 + rnd() * 0.06, 0.35 + rnd() * 0.2, 0.42 + rnd() * 0.18);
      this.leaves.push(wx, p.y, wz, rnd() * 6.28, 1.1 + rnd() * 0.9, (rnd() - 0.5) * 0.6, (rnd() - 0.5) * 0.6, tint);
    }
    // Fougères au pied
    for (let i = 0; i < 4; i++) {
      const a = rnd() * 6.28;
      this.ferns.push(x + Math.cos(a) * (0.7 + rnd()), Math.abs(x) > 6.1 && Math.abs(x) < 9.5 ? 0.16 : 0, z + Math.sin(a) * (0.7 + rnd()), rnd() * 6.28, 0.8 + rnd() * 0.5);
    }
  }

  /** Remplit un rectangle de touffes d'herbe (densité par m², échelle min/max). */
  private scatterGrass(minX: number, maxX: number, minZ: number, maxZ: number, perM2: number, sMin: number, sMax: number, y = 0): void {
    const n = Math.round((maxX - minX) * (maxZ - minZ) * perM2 * this.density);
    for (let i = 0; i < n; i++) {
      const x = minX + this.rnd() * (maxX - minX);
      const z = minZ + this.rnd() * (maxZ - minZ);
      const yy = y || (Math.abs(x) > 6.1 && Math.abs(x) < 9.5 ? 0.16 : 0);
      const s = sMin + this.rnd() * (sMax - sMin);
      this.grass.push(x, yy, z, this.rnd() * 6.28, s);
    }
  }

  private scatterGrassCircle(cx: number, cz: number, r: number, perM2: number, sMin: number, sMax: number): void {
    const n = Math.round(Math.PI * r * r * perM2 * this.density);
    for (let i = 0; i < n; i++) {
      const a = this.rnd() * 6.28;
      const d = Math.sqrt(this.rnd()) * r;
      const edge = 1 - (d / r) * 0.5;
      this.grass.push(cx + Math.cos(a) * d, 0, cz + Math.sin(a) * d, this.rnd() * 6.28, (sMin + this.rnd() * (sMax - sMin)) * edge);
    }
  }

  /** Grappes de lierre plaquées sur une façade (plan x = constant). */
  private scatterIvy(x: number, z0: number, z1: number, height: number, facing: number): void {
    const rnd = this.rnd;
    const strands = Math.floor((z1 - z0) / 3);
    for (let s = 0; s < strands; s++) {
      if (rnd() < 0.35) continue;
      const z = z0 + rnd() * (z1 - z0);
      const top = height * (0.3 + rnd() * 0.65);
      for (let y = 0.4; y < top; y += 0.55) {
        const zz = z + Math.sin(y * 1.3 + s) * 0.6 + (rnd() - 0.5) * 0.5;
        // Quad vertical orienté vers la rue
        this.ivy.push(x + facing * (0.02 + rnd() * 0.05), y, zz, facing > 0 ? Math.PI / 2 : -Math.PI / 2, 0.9 + rnd() * 0.6, 0, (rnd() - 0.5) * 0.6);
      }
    }
  }

  private addFence(side: number, z0: number, z1: number): void {
    const metal = this.tex.rustMaterial(0x4a4f4a, 0.7);
    const g = new THREE.Group();
    const len = z1 - z0;
    const x = side * 9.7;
    for (let i = 0; i <= Math.ceil(len / 0.15); i++) {
      const bar = new THREE.Mesh(new THREE.CylinderGeometry(0.015, 0.015, 2.2, 6), metal);
      bar.position.set(x, 1.1, z0 + i * 0.15);
      bar.castShadow = true;
      g.add(bar);
    }
    for (const y of [0.2, 2.1]) {
      const rail = new THREE.Mesh(applyBoxUV(new THREE.BoxGeometry(0.06, 0.06, len), 1), metal);
      rail.position.set(x, y, (z0 + z1) / 2);
      g.add(rail);
    }
    this.batch.absorb(g);
    this.physics.addBox(x, (z0 + z1) / 2, 0.08, len / 2 + 0.2, 0, 2.2, 0, { blocksSight: false, surface: 'metal' });
  }

  /** Barricade de gravats + voiture bloquant une extrémité de l'avenue. */
  private addRubbleWall(z: number, side: 'n' | 's'): void {
    const rnd = this.rnd;
    for (let i = 0; i < 60; i++) {
      const x = -9 + rnd() * 18;
      this.rubble.push(x, rnd() * 1.4, z + (rnd() - 0.5) * 2.2, rnd() * 6.28, 1.2 + rnd() * 1.6);
    }
    const concrete = this.tex.material('concrete');
    for (let i = 0; i < 5; i++) {
      const slab = new THREE.BoxGeometry(2.5 + rnd() * 2, 0.3, 1.5 + rnd());
      slab.rotateZ((rnd() - 0.5) * 0.9);
      slab.rotateY((rnd() - 0.5) * 0.6);
      slab.translate(-7 + i * 3.5, 0.9 + rnd() * 0.8, z);
      applyBoxUV(slab, 2);
      this.batch.add(concrete, slab);
    }
    this.physics.addBox(0, z, 12, 1.4, 0, 3, 0, { blocksSight: true });
    void side;
  }

  private finalize(): LevelInfo['stats'] {
    const drawCalls = this.batch.build(this.root);

    const grassMesh = this.grass.build(makeGrassClumpGeometry(), makeGrassMaterial(), false, this.root);
    this.ferns.build(makeFernGeometry(), makeFernMaterial(this.tex), false, this.root);
    this.leaves.build(makeLeafCardGeometry(1.7), makeLeafMaterial(this.tex, 'tree'), true, this.root);
    const ivyGeo = new THREE.PlaneGeometry(1, 1);
    this.ivy.build(ivyGeo, makeLeafMaterial(this.tex, 'ivy'), false, this.root);
    const brickMat = this.tex.material('brickMoss', { color: 0xd0a090 });
    this.bricks.build(makeBrickGeometry(), brickMat, true, this.root);
    this.rubble.build(makeRubbleGeometry(), this.tex.material('concrete'), true, this.root);

    this.scene.add(this.root);
    return { drawCalls, grass: grassMesh ? grassMesh.count : 0, colliders: this.physics.count };
  }
}

const v = (x: number, z: number, y = 0) => new THREE.Vector3(x, y, z);

/**
 * Infectés de l'avenue : difficulté croissante du nord au sud.
 * Les premiers rôdeurs enseignent la furtivité (hautes herbes, contournement),
 * les traqueurs gardent les zones bruyantes (verre, flaques, métal).
 */
function avenueEnemies(): SpawnDef[] {
  return [
    // Rôdeur isolé, patrouille lente devant l'îlot d'herbes : contourner ou éliminer par derrière.
    { type: 'runner', patrol: [v(1.5, 44), v(-3, 40), v(0.5, 34), v(4, 38)], yaw: 3 },
    // Terrain vague droit : un rôdeur qui fouille les herbes.
    { type: 'runner', patrol: [v(12, 33), v(19, 36), v(15, 42), v(11, 39)] },
    // Traqueur dans le terrain vague gauche (zone de verre et de bouteilles).
    { type: 'stalker', patrol: [v(-14, 22), v(-20, 26), v(-15, 30)] },
    // Duo autour du bus renversé.
    { type: 'runner', patrol: [v(3.5, 2), v(4.5, 10)], yaw: 0 },
    { type: 'runner', patrol: [v(-5, 14), v(-4.5, 20), v(-2, 16)] },
    // Rôdeur sur le trottoir sud.
    { type: 'runner', patrol: [v(-7.5, -10, 0.16), v(-7.5, -22, 0.16)] },
    // Traqueur au milieu de la rue, près des flaques.
    { type: 'stalker', patrol: [v(1, -34), v(-2, -42), v(2.5, -46)] },
    // Dernier rôdeur devant la barricade sud.
    { type: 'runner', patrol: [v(-4, -58), v(4.5, -60), v(0, -63)] },
  ];
}

/** Forme de flaque irrégulière (disque bruité). */
function blobGeometry(r: number, rnd: () => number): THREE.BufferGeometry {
  const shape = new THREE.Shape();
  const n = 18;
  const k1 = rnd() * 6;
  const k2 = rnd() * 6;
  for (let i = 0; i <= n; i++) {
    const a = (i / n) * Math.PI * 2;
    const rr = r * (0.75 + 0.18 * Math.sin(a * 2 + k1) + 0.1 * Math.sin(a * 3 + k2));
    const x = Math.cos(a) * rr;
    const y = Math.sin(a) * rr * 0.7;
    if (i === 0) shape.moveTo(x, y);
    else shape.lineTo(x, y);
  }
  const geo = new THREE.ShapeGeometry(shape, 4);
  geo.rotateX(-Math.PI / 2);
  return geo;
}
