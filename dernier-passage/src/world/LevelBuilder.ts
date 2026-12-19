/**
 * Construction des niveaux.
 *
 * Trois zones reliées, construites dans un seul monde continu (du nord au sud) :
 *  1. « Avenue envahie » : rue, immeubles éventrés, voitures, bus renversé,
 *     terrains vagues aux hautes herbes, flaques, débris ;
 *  2. « Le parking » : niveau couvert plongé dans le noir, piliers, plafond
 *     effondré par endroits, local technique et groupe électrogène, rideau
 *     métallique vers la sortie sud ;
 *  3. « La cour de l'hôpital » : poste de triage militaire abandonné (tentes,
 *     sacs de sable, ambulances), radio, portail d'extraction et camion.
 *
 * Chaque zone a son propre groupe (masquable selon la position du joueur) et
 * ses propres lots fusionnés, pour que le frustum culling reste efficace.
 *
 * Les décors statiques sont fusionnés par matériau (StaticBatcher) pour
 * réduire les draw calls ; la végétation et les débris passent par des
 * InstancedMesh.
 */
import * as THREE from 'three';
import type { BoxCollider, Physics } from './Physics';
import type { Environment } from '../rendering/Environment';
import { applyBoxUV, mulberry32, type TextureFactory } from '../rendering/TextureFactory';
import type { SpawnDef } from '../gameplay/EnemyAI';
import type { LootSpawn } from '../gameplay/InventoryCrafting';
import {
  buildBarrier,
  buildBuilding,
  buildBus,
  buildCanopy,
  buildCar,
  buildCrate,
  buildGate,
  buildGenerator,
  buildGurney,
  buildRadioTable,
  buildSandbags,
  buildShutter,
  buildTent,
  buildTruck,
  buildVan,
  buildTreeTrunk,
  makeGrassCardGeometry,
  makeGrassCardMaterial,
  makeLitterGeometry,
  makeLitterMaterial,
  makeVineGeometry,
  makeVineMaterial,
  makeBushGeometry,
  makeBrickGeometry,
  makeFernGeometry,
  makeFernMaterial,
  makeLeafCardGeometry,
  makeLeafMaterial,
  makeRubbleGeometry,
  mergeSimple,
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

  /**
   * Construit un InstancedMesh par cellule de 20 m : le frustum culling écarte ce qui est hors champ,
   * et `chunks` (si fourni) permet de masquer les cellules lointaines.
   */
  build(geo: THREE.BufferGeometry, mat: THREE.Material, cast: boolean, parent: THREE.Object3D, chunks?: FoliageChunk[], maxDist = 0): number {
    if (this.matrices.length === 0) return 0;
    const cells = new Map<string, number[]>();
    const v = new THREE.Vector3();
    for (let i = 0; i < this.matrices.length; i++) {
      v.setFromMatrixPosition(this.matrices[i]);
      const k = Math.floor(v.x / 20) + ',' + Math.floor(v.z / 20);
      const list = cells.get(k);
      if (list) list.push(i);
      else cells.set(k, [i]);
    }
    const withColor = this.colors.length === this.matrices.length;
    for (const idx of cells.values()) {
      const im = new THREE.InstancedMesh(geo, mat, idx.length);
      idx.forEach((src, j) => {
        im.setMatrixAt(j, this.matrices[src]);
        if (withColor) im.setColorAt(j, this.colors[src]);
      });
      im.castShadow = cast;
      im.receiveShadow = true;
      im.instanceMatrix.needsUpdate = true;
      im.computeBoundingSphere();
      parent.add(im);
      if (chunks && maxDist > 0 && im.boundingSphere) {
        chunks.push({ mesh: im, center: im.boundingSphere.center.clone(), radius: im.boundingSphere.radius, maxDist });
      }
    }
    return this.matrices.length;
  }
}

export interface FoliageChunk {
  mesh: THREE.InstancedMesh;
  center: THREE.Vector3;
  radius: number;
  maxDist: number;
}

// ---------------------------------------------------------------------------

export interface LevelInfo {
  root: THREE.Group;
  spawn: THREE.Vector3;
  spawnYaw: number;
  /** Points d'intérêt pour la caméra panoramique du menu. */
  menuPath: THREE.Vector3[];
  /** Infectés placés au départ, par zone (0 avenue, 1 parking, 2 hôpital). */
  zoneEnemies: SpawnDef[][];
  loot: LootSpawn[];
  zones: THREE.Group[];
  checkpoints: { pos: THREE.Vector3; yaw: number }[];
  parking: {
    generator: { pos: THREE.Vector3; body: THREE.Group; light: THREE.Mesh };
    shutter: { mesh: THREE.Object3D; collider: BoxCollider; height: number };
    neon: THREE.MeshStandardMaterial;
    emergency: THREE.MeshStandardMaterial;
    pools: THREE.Mesh;
    drips: THREE.Vector3[];
  };
  hospital: {
    radio: { pos: THREE.Vector3; led: THREE.Mesh };
    gate: { leaves: THREE.Group[]; collider: BoxCollider };
    truck: { pos: THREE.Vector3; lamps: THREE.Mesh[] };
    extraction: { minX: number; maxX: number; minZ: number; maxZ: number };
    hordeSpawns: THREE.Vector3[];
  };
  chunks: FoliageChunk[];
  stats: { drawCalls: number; grass: number; colliders: number };
}

/** Zone (0, 1, 2) contenant un point. */
export function zoneAt(x: number, z: number): number {
  if (z > -68.5) return 0;
  if (z > -118.6 && Math.abs(x) < 23) return 1;
  return 2;
}

export class LevelBuilder {
  private readonly rnd = mulberry32(2024);
  private batch = new StaticBatcher();
  private grass = new InstanceSet();
  private ferns = new InstanceSet();
  private leaves = new InstanceSet();
  private ivy = new InstanceSet();
  private litter = new InstanceSet();
  private vines = new InstanceSet();
  private bushes = new InstanceSet();
  private bricks = new InstanceSet();
  private rubble = new InstanceSet();
  private fungus = new InstanceSet();
  private zoneRoot = new THREE.Group();
  private readonly zones: THREE.Group[] = [];
  private readonly root = new THREE.Group();
  private readonly loot: LootSpawn[] = [];
  private readonly totals = { drawCalls: 0, grass: 0 };
  treeCount = 0;
  private readonly chunks: FoliageChunk[] = [];

  constructor(
    private readonly scene: THREE.Scene,
    private readonly physics: Physics,
    private readonly tex: TextureFactory,
    private readonly env: Environment,
    private readonly density: number,
  ) {
    this.root.name = 'level';
  }

  // ======================================================== Monde complet
  buildWorld(): LevelInfo {
    const P = this.physics;
    P.bounds = { minX: -26, maxX: 37.5, minZ: -176, maxZ: 70 };
    this.beginZone('avenue');
    this.avenue();
    this.overgrow(-23.5, 23.5, -68, 69, 1);
    this.endZone();
    this.beginZone('parking');
    const parking = this.parkingZone();
    this.overgrow(-14, -6, -87, -80, 0.9);
    this.hangVines(-86.9, -14, -6, 3.0, 1, 0.9);
    this.hangVines(-80.1, -14, -6, 3.0, -1, 0.9);
    this.hangVines(-107.9, 4, 11, 3.0, 1, 0.9);
    this.hangVines(-102.1, 4, 11, 3.0, -1, 0.9);
    this.overgrow(4, 11, -108, -102, 0.9);
    this.overgrow(-21.5, 21.5, -117.5, -69, 0.12);
    this.overgrow(-21, 21, -68.4, -66, 1);
    this.overgrow(-21, 21, -121, -118.2, 1);
    this.endZone();
    this.beginZone('hospital');
    const hospital = this.hospitalZone();
    this.overgrow(-25.5, 25.5, -175.5, -119, 0.85);
    this.endZone();
    this.scene.add(this.root);
    return {
      root: this.root,
      spawn: new THREE.Vector3(0, 0, 63),
      spawnYaw: Math.PI, // regarde vers -Z (le long de l'avenue)
      menuPath: [new THREE.Vector3(-4, 3.2, 40), new THREE.Vector3(3, 4.5, 12), new THREE.Vector3(-2, 3.8, -18)],
      zoneEnemies: [avenueEnemies(), parkingEnemies(), hospitalEnemies()],
      loot: this.loot,
      zones: this.zones,
      checkpoints: [
        { pos: new THREE.Vector3(0, 0, 63), yaw: Math.PI },
        { pos: new THREE.Vector3(0, 0, -71.5), yaw: Math.PI },
        { pos: new THREE.Vector3(0, 0, -122.5), yaw: Math.PI },
        { pos: new THREE.Vector3(6, 0, -153.6), yaw: Math.PI },
      ],
      parking,
      hospital,
      chunks: this.chunks,
      stats: { drawCalls: this.totals.drawCalls, grass: this.totals.grass, colliders: P.count },
    };
  }

  private beginZone(name: string): void {
    this.batch = new StaticBatcher();
    this.grass = new InstanceSet();
    this.ferns = new InstanceSet();
    this.leaves = new InstanceSet();
    this.ivy = new InstanceSet();
    this.litter = new InstanceSet();
    this.vines = new InstanceSet();
    this.bushes = new InstanceSet();
    this.bricks = new InstanceSet();
    this.rubble = new InstanceSet();
    this.fungus = new InstanceSet();
    this.zoneRoot = new THREE.Group();
    this.zoneRoot.name = name;
    this.root.add(this.zoneRoot);
    this.zones.push(this.zoneRoot);
  }

  // ======================================================== Zone 1 : Avenue
  private avenue(): void {
    const P = this.physics;
    const rnd = this.rnd;
    // Limites latérales de l'avenue (derrière les immeubles et les terrains vagues).
    for (const sx of [-1, 1]) P.addBox(sx * 23.6, 0, 0.1, 69, 0, 6, 0, { blocksSight: false });

    const asphalt = this.tex.material('asphalt', { normalScale: 0.8, envMapIntensity: 1.2 });
    const concrete = this.tex.material('concrete');
    const dirt = this.tex.material('dirt', { normalScale: 1.2 });
    const brick = this.tex.material('brickMoss', { normalScale: 1.3 });

    // --- Sol ----------------------------------------------------------------
    // L'avenue s'arrête contre la façade du parking (z = -68).
    const L = 139;
    const zc = 0.75;
    const ground = new THREE.PlaneGeometry(60, L).rotateX(-Math.PI / 2);
    applyBoxUV(ground, 4);
    this.batch.add(dirt, ground.translate(0, -0.01, zc), false);
    const road = new THREE.PlaneGeometry(12, L).rotateX(-Math.PI / 2);
    applyBoxUV(road, 5);
    this.batch.add(asphalt, road.translate(0, 0.0, zc), false);
    // Trottoirs (marches franchissables)
    for (const sx of [-1, 1]) {
      const geo = new THREE.BoxGeometry(3.5, 0.16, L);
      geo.translate(sx * 7.75, 0.08, zc);
      applyBoxUV(geo, 2.5);
      this.batch.add(concrete, geo);
      P.addBox(sx * 7.75, zc, 1.75, L / 2, 0, 0.16, 0, { walkable: true, blocksSight: false });
      // Bordure
      const curb = new THREE.BoxGeometry(0.22, 0.2, L);
      curb.translate(sx * 6.1, 0.1, zc);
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
      this.env.addLightShaft(side * 14, 13, (z0 + z1) / 2 - 2, 20, 5, this.zoneRoot);
    }

    // Grilles rouillées dans tous les interstices entre immeubles / terrains
    for (const side of [-1, 1]) {
      const covered: [number, number][] = [
        ...blocks.filter((b) => b[0] === side).map((b) => [b[1], b[2]] as [number, number]),
        ...lots.filter((l) => l[0] === side).map((l) => [l[1] - 0.5, l[2] + 0.5] as [number, number]),
      ].sort((a, b) => a[0] - b[0]);
      let cursor = -68;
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
    const puddleMat = this.puddleMaterial();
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

  }

  // ======================================================== Zone 2 : Parking
  private parkingZone(): LevelInfo['parking'] {
    const P = this.physics;
    const rnd = this.rnd;
    const root = this.zoneRoot;
    const Z0 = -68.6;
    const Z1 = -118;
    const X = 22;
    const wallMat = this.tex.material('concrete', { color: 0xa9a196, normalScale: 1.2 });
    const darkConcrete = this.tex.material('concrete', { color: 0x7d786f, normalScale: 1.1 });
    const floorMat = this.tex.material('concrete', { color: 0x67635c, normalScale: 0.7, roughness: 0.85, envMapIntensity: 0.7 });
    const paint = new THREE.MeshStandardMaterial({ color: 0xd9cf9a, roughness: 0.8, transparent: true, opacity: 0.5, polygonOffset: true, polygonOffsetFactor: -2 });
    const hazard = new THREE.MeshStandardMaterial({ color: 0xc9a227, roughness: 0.7 });

    // --- Sol -----------------------------------------------------------------
    const floor = new THREE.PlaneGeometry(X * 2, Z0 - Z1).rotateX(-Math.PI / 2);
    applyBoxUV(floor, 4);
    this.batch.add(floorMat, floor.translate(0, 0.002, (Z0 + Z1) / 2), false);
    // Lignes des places (épis) le long des murs est et ouest.
    for (let z = Z0 - 3; z > Z1 + 2; z -= 3) {
      for (const sx of [-1, 1]) {
        const g = new THREE.PlaneGeometry(5, 0.12).rotateX(-Math.PI / 2);
        g.translate(sx * 18.5, 0.006, z);
        this.batch.add(paint, g, false);
      }
    }
    for (const sx of [-1, 1]) {
      const g = new THREE.PlaneGeometry(0.15, Z0 - Z1 - 4).rotateX(-Math.PI / 2);
      g.translate(sx * 2.2, 0.006, (Z0 + Z1) / 2);
      this.batch.add(paint, g, false);
    }

    // --- Façade nord (entrée depuis l'avenue) -------------------------------
    this.slab(-23.6, -4, 0, 7.5, Z0, -68, wallMat);
    this.slab(4, 23.6, 0, 7.5, Z0, -68, wallMat);
    this.slab(-4, 4, 3.2, 7.5, Z0, -68, wallMat);
    this.slab(-23.6, 23.6, 3.3, 3.65, -68, -67.8, darkConcrete, false);
    this.slab(-23.6, 23.6, 7.3, 7.6, -68, -67.8, darkConcrete, false);
    // Bandes jaunes et noires autour de l'entrée
    for (const sx of [-1, 1]) this.slab(sx * 4 - 0.15, sx * 4 + 0.15, 0, 3.2, -68.02, -67.95, hazard, false);
    this.addSign('parking', ['P  PARKING'], { bg: '#1f4a6e', fg: '#e9e4d6' }, 0, 4.6, -67.75, 6.5, 1.3, 0);
    this.addSign('niveau', ['HAUTEUR MAX. 2,10 m'], { bg: '#d8d0bc', fg: '#2a2620', w: 1024, h: 136 }, 0, 2.9, -67.95, 3.2, 0.42, 0);
    // Barrière d'entrée cassée
    const pole = this.tex.rustMaterial(0x8c2a22, 0.5);
    const arm = new THREE.Mesh(new THREE.BoxGeometry(3.2, 0.09, 0.09), pole);
    arm.position.set(-2.2, 0.55, -67.4);
    arm.rotation.z = -0.32;
    arm.castShadow = true;
    this.batch.absorb(arm);
    this.slab(-4.2, -3.7, 0, 1.0, -67.6, -67.1, pole);
    // Gravats et herbes qui débordent sur le trottoir
    for (let i = 0; i < 40; i++) this.rubble.push(-9 + rnd() * 18 + (rnd() < 0.5 ? -6 : 6), 0.05, -66.5 + rnd() * 1.5, rnd() * 6.28, 0.6 + rnd());
    this.scatterGrass(-9, 9, -67.6, -64, 1.2, 0.5, 0.9);

    // --- Murs latéraux et mur sud ------------------------------------------------
    for (const sx of [-1, 1]) this.slab(sx > 0 ? X : -X - 0.6, sx > 0 ? X + 0.6 : -X, 0, 7.5, Z1 - 0.6, Z0, wallMat);
    this.slab(-23.6, -3.1, 0, 7.5, Z1 - 0.6, Z1, wallMat);
    this.slab(3.1, 23.6, 0, 7.5, Z1 - 0.6, Z1, wallMat);
    this.slab(-3.1, 3.1, 3.0, 7.5, Z1 - 0.6, Z1, wallMat);
    for (const sx of [-1, 1]) this.slab(sx * 3.1 - 0.15, sx * 3.1 + 0.15, 0, 3.0, Z1 + 0.02, Z1 + 0.06, hazard, false);
    // Végétation qui reprend les murs extérieurs
    this.scatterIvyZ(-67.95, -23, -5, 7, 1);
    this.scatterIvyZ(-67.95, 5, 23, 7, 1);
    this.scatterIvyZ(Z1 - 0.65, -23, -4, 7.2, -1);
    this.scatterIvyZ(Z1 - 0.65, 4, 23, 7.2, -1);
    this.addSign('parking-sud', ['PARKING'], { bg: '#1f4a6e', fg: '#e9e4d6', w: 1024, h: 200 }, 0, 4.6, Z1 - 0.66, 4.5, 0.9, Math.PI);
    for (let i = 0; i < 40; i++) this.ferns.push(-22 + rnd() * 44, 0, Z1 - 0.9 - rnd() * 0.8, rnd() * 6.28, 0.7 + rnd() * 0.6);
    this.scatterGrass(-23, 23, Z1 - 2.2, Z1 - 0.7, 1.6, 0.6, 1.1, 0.001);
    this.addSign('sortie', ['SORTIE  →  HÔPITAL'], { bg: '#2d6b3a', fg: '#f0ece0' }, 0, 3.35, Z1 + 0.08, 3.4, 0.45, 0, 0xbbffcc, 0.25);

    // --- Plafond percé (dalle) ------------------------------------------------
    const holes = [
      [-14, -6, -87, -80],
      [4, 11, -108, -102],
    ];
    const inHole = (x: number, z: number) => holes.some(([a, b, c, d]) => x > a && x < b && z > c && z < d);
    const ceiling = this.tex.material('concrete', { color: 0x5d5952, normalScale: 1.3 });
    for (let z = Z0; z > Z1 + 0.01; z -= 2) {
      const zb = Math.max(Z1, z - 2);
      let runStart: number | null = null;
      for (let x = -X; x <= X; x += 2) {
        const solid = x < X && !inHole(x + 1, (z + zb) / 2);
        if (solid && runStart === null) runStart = x;
        if ((!solid || x >= X) && runStart !== null) {
          this.slab(runStart, x, 3.0, 3.4, zb, z, ceiling, true, { blocksSight: true });
          runStart = null;
        }
      }
    }
    // Poutres transversales (interrompues au-dessus des trous)
    for (let z = Z0 - 6; z > Z1; z -= 8) {
      let runStart: number | null = null;
      for (let x = -X; x <= X; x += 1) {
        const solid = x < X && !inHole(x + 0.5, z);
        if (solid && runStart === null) runStart = x;
        if ((!solid || x >= X) && runStart !== null) {
          this.slab(runStart, x, 2.55, 3.0, z - 0.25, z + 0.25, ceiling, false);
          runStart = null;
        }
      }
    }

    // --- Piliers (moignons sous les trous) --------------------------------------
    const pillarMat = this.tex.material('concrete', { color: 0xb8b2a6 });
    for (const x of [-13.5, -4.5, 4.5, 13.5]) {
      for (const z of [-76, -86, -96, -106, -114]) {
        const broken = inHole(x, z);
        const h = broken ? 1.1 + rnd() * 0.5 : 3.0;
        this.slab(x - 0.35, x + 0.35, 0, h, z - 0.35, z + 0.35, pillarMat, true, { blocksSight: true });
        if (!broken) this.slab(x - 0.37, x + 0.37, 0, 1.1, z - 0.37, z + 0.37, hazard, false);
        // Champignons au pied des piliers
        if (rnd() < 0.45) {
          for (let k = 0; k < 5; k++) {
            const a = rnd() * 6.28;
            this.fungus.push(x + Math.cos(a) * 0.45, 0.05 + rnd() * 0.5, z + Math.sin(a) * 0.45, rnd() * 6.28, new THREE.Vector3(0.35 + rnd() * 0.4, 0.3 + rnd() * 0.3, 0.35 + rnd() * 0.4));
          }
        }
      }
    }

    // --- Murets séparateurs (franchissables) ----------------------------------------
    for (const sx of [-1, 1]) {
      for (const [za, zb] of [
        [-73, -84],
        [-93, -110],
      ]) {
        this.slab(sx * 9 - 0.15, sx * 9 + 0.15, 0, 0.95, zb, za, darkConcrete, true, { blocksSight: false });
      }
    }

    // --- Voitures garées --------------------------------------------------------------
    const dusty = [0x5a5650, 0x3d4652, 0x6a5a48, 0x50584a, 0x6b6b66, 0x4a3a34];
    const cars: [number, number, number][] = [
      [-18.4, -73.5, 0.04],
      [-18.6, -79.5, -0.05],
      [-18.2, -94.5, 0.1],
      [-18.5, -103.5, 0.02],
      [-18.4, -112.5, -0.08],
      [18.4, -73.5, Math.PI + 0.05],
      [18.6, -82.5, Math.PI - 0.06],
      [18.3, -106.5, Math.PI],
      [18.5, -112.5, Math.PI + 0.1],
      [-1.5, -96.5, 0.9], // encastrée dans un pilier
    ];
    cars.forEach(([x, z, yaw], i) => {
      const car = buildCar(this.tex, dusty[i % dusty.length], 300 + i);
      car.group.position.set(x, 0, z);
      car.group.rotation.y = yaw;
      this.batch.absorb(car.group);
      P.addBoxFromObject(car.group, car.half, { walkable: false, blocksSight: false, surface: 'metal' }, car.half.y);
    });

    // --- Local technique (est) et groupe électrogène ---------------------------------
    const roomMat = this.tex.material('plaster', { color: 0xa8a294 });
    this.slab(15.4, 15.6, 0, 3.0, -98, -94.9, roomMat);
    this.slab(15.4, 15.6, 0, 3.0, -93.1, -90, roomMat);
    this.slab(15.4, 15.6, 2.2, 3.0, -94.9, -93.1, roomMat, false);
    this.slab(15.4, X, 0, 3.0, -90.2, -90, roomMat);
    this.slab(15.4, X, 0, 3.0, -98, -97.8, roomMat);
    this.addSign('local', ['LOCAL TECHNIQUE'], { bg: '#d8d0bc', fg: '#3a2a20', w: 512, h: 128 }, 15.35, 2.55, -94, 1.6, 0.4, -Math.PI / 2);
    const shelfMat = this.tex.rustMaterial(0x5e6258, 0.6);
    for (const z of [-91, -97]) {
      for (const y of [0.4, 1.1, 1.8]) this.slab(17, 21, y, y + 0.04, z - 0.3, z + 0.3, shelfMat, false);
      P.addBox(19, z, 2.05, 0.32, 0, 2.0, 0, { blocksSight: false, surface: 'metal' });
    }
    const gen = buildGenerator(this.tex);
    gen.group.position.set(20.2, 0, -94);
    gen.group.rotation.y = Math.PI;
    root.add(gen.group);
    P.addBoxFromObject(gen.group, gen.half, { walkable: false, blocksSight: false, surface: 'metal' });
    this.loot.push({ pos: new THREE.Vector3(17.6, 0, -96.6), kind: 'crate' });
    const crate = buildCrate(this.tex);
    crate.position.set(17.6, 0, -96.6);
    this.batch.absorb(crate);
    P.addBoxFromObject(crate, new THREE.Vector3(0.39, 0.3, 0.28), { walkable: false, blocksSight: false });

    // --- Rideau métallique (sortie sud) -----------------------------------------------
    const shutter = buildShutter(this.tex, 6.2, 3.0);
    shutter.position.set(0, 0, Z1 + 0.12);
    shutter.traverse((o) => (o.castShadow = o.receiveShadow = true));
    root.add(shutter);
    const shutterCol = P.addBox(0, Z1 + 0.1, 3.1, 0.16, 0, 3.0, 0, { blocksSight: true, surface: 'metal' });

    // --- Trous du plafond : éboulis, végétation, lumière -----------------------------
    const slabMat = this.tex.material('concrete', { color: 0x8a857c });
    for (const [a, b, c, d] of holes) {
      const cx = (a + b) / 2;
      const cz = (c + d) / 2;
      for (let i = 0; i < 4; i++) {
        const geo = new THREE.BoxGeometry(2 + rnd() * 2, 0.35, 1.5 + rnd() * 1.5);
        geo.rotateZ((rnd() - 0.5) * 0.7);
        geo.rotateY(rnd() * 3);
        geo.translate(cx + (rnd() - 0.5) * 4, 0.4 + rnd() * 0.5, cz + (rnd() - 0.5) * 3);
        applyBoxUV(geo, 2);
        this.batch.add(slabMat, geo);
      }
      P.addBox(cx, cz, 1.6, 1.2, 0, 0.95, 0.2, { blocksSight: false });
      for (let i = 0; i < 50; i++) this.rubble.push(cx + (rnd() - 0.5) * 6, rnd() * 0.5, cz + (rnd() - 0.5) * 5, rnd() * 6.28, 0.7 + rnd() * 1.2);
      // Herbes hautes et fougères nourries par la lumière
      P.addGrassRect(a + 0.5, b - 0.5, c + 0.5, d - 0.5);
      this.scatterGrass(a, b, c, d, 2.6, 0.8, 1.3, 0.001);
      for (let i = 0; i < 12; i++) this.ferns.push(a + rnd() * (b - a), 0, c + rnd() * (d - c), rnd() * 6.28, 0.8 + rnd() * 0.6);
      this.env.addLightShaft(cx - 2, 3.6, cz - 1.5, 7, 5, root);
      this.env.addLightShaft(cx + 1.5, 3.6, cz + 0.5, 6, 3.5, root);
    }
    this.addTree(-11, -84.5, 6.5);
    // Coulées de lierre qui pendent des bords des trous
    for (const [a, b, c] of holes) {
      for (let x = a; x < b; x += 0.8) {
        if (rnd() < 0.4) continue;
        for (let y = 2.9; y > 1.6 + rnd() * 0.8; y -= 0.45) this.ivy.push(x + (rnd() - 0.5) * 0.3, y, c + 0.05, 0, 0.7 + rnd() * 0.4, 0, (rnd() - 0.5) * 0.5);
      }
    }

    // --- Flaques (gouttes d'eau) ------------------------------------------------------
    const puddleMat = this.puddleMaterial();
    const drips: THREE.Vector3[] = [];
    for (const [x, z, r] of [
      [-9, -91, 1.8],
      [6, -99, 1.4],
      [-4, -76, 1.2],
      [11, -112, 1.6],
      [-15, -108, 1.3],
      [2, -85, 1.0],
    ] as [number, number, number][]) {
      const geo = blobGeometry(r, rnd);
      geo.translate(x, 0.008, z);
      this.batch.add(puddleMat, geo, false);
      P.addSurfaceCircle('water', x, z, r * 0.85);
      drips.push(new THREE.Vector3(x, 1.5, z));
    }

    // --- Éclairage : tubes néon (éteints) et blocs de secours ---------------------------
    const neon = new THREE.MeshStandardMaterial({ color: 0x2a2a28, emissive: 0xfff1d6, emissiveIntensity: 0, roughness: 0.4 });
    const emergency = new THREE.MeshStandardMaterial({ color: 0x220806, emissive: 0xff2a14, emissiveIntensity: 2.2, roughness: 0.4 });
    const housing = this.tex.rustMaterial(0x6a6a62, 0.5);
    const tubes: THREE.BufferGeometry[] = [];
    for (const x of [-9, 0, 9]) {
      for (let z = Z0 - 4; z > Z1 + 2; z -= 7) {
        if (inHole(x, z)) continue;
        this.slab(x - 0.12, x + 0.12, 2.94, 3.0, z - 0.75, z + 0.75, housing, false);
        const t = new THREE.CylinderGeometry(0.035, 0.035, 1.4, 8).rotateX(Math.PI / 2);
        t.translate(x, 2.9, z);
        tubes.push(t);
      }
    }
    const tubeMesh = new THREE.Mesh(mergeSimple(tubes), neon);
    root.add(tubeMesh);
    // Halos de lumière au sol sous les néons (additifs, allumés avec le courant).
    const pools = new THREE.MeshBasicMaterial({
      map: this.tex.softDot(),
      color: 0xffe2b0,
      transparent: true,
      opacity: 0,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      polygonOffset: true,
      polygonOffsetFactor: -6,
    });
    const poolGeos: THREE.BufferGeometry[] = [];
    for (const t of tubes) {
      t.computeBoundingBox();
      const c = t.boundingBox!.getCenter(new THREE.Vector3());
      poolGeos.push(new THREE.PlaneGeometry(5.5, 7).rotateX(-Math.PI / 2).translate(c.x, 0.015, c.z));
    }
    const poolMesh = new THREE.Mesh(mergeSimple(poolGeos), pools);
    poolMesh.visible = false;
    root.add(poolMesh);
    const em: THREE.BufferGeometry[] = [];
    for (const z of [-75, -90, -105]) {
      for (const sx of [-1, 1]) {
        const g = new THREE.BoxGeometry(0.06, 0.12, 0.35);
        g.translate(sx * (X - 0.04), 2.4, z);
        em.push(g);
      }
    }
    em.push(new THREE.BoxGeometry(0.35, 0.12, 0.06).translate(0, 2.8, Z1 + 0.1));
    em.push(new THREE.BoxGeometry(0.06, 0.12, 0.35).translate(15.32, 2.1, -94));
    root.add(new THREE.Mesh(mergeSimple(em), emergency));

    // --- Champignons sur les murs, flaques de spores ------------------------------------
    for (let i = 0; i < 9; i++) {
      const sx = rnd() < 0.5 ? -1 : 1;
      const z = Z0 - 3 - rnd() * 44;
      const y0 = rnd() * 1.5;
      for (let k = 0; k < 9; k++) {
        this.fungus.push(sx * (X - 0.05), y0 + rnd() * 1.4, z + (rnd() - 0.5) * 1.8, rnd() * 6.28, new THREE.Vector3(0.25 + rnd() * 0.5, 0.25 + rnd() * 0.5, 0.25 + rnd() * 0.3));
      }
    }

    // --- Objets à ramasser ----------------------------------------------------------------
    for (const [x, z, kind, amount] of [
      [-16.2, -76.5, 'ammo', 4],
      [-6, -79, 'bottle'],
      [-12.5, -90, 'rag'],
      [7.5, -88, 'scrap'],
      [12, -76, 'brick'],
      [-16, -100, 'alcohol'],
      [19, -91.2, 'rag'],
      [8.5, -110, 'bottle'],
      [-8, -114, 'scrap'],
      [3, -73, 'scrap'],
    ] as [number, number, LootSpawn['kind'], number?][]) {
      this.loot.push({ pos: new THREE.Vector3(x, 0, z), kind, amount });
    }
    for (const [x, z, yaw] of [
      [-20.5, -88, 0.2],
      [7, -116.6, 0.1],
    ] as [number, number, number][]) {
      const c = buildCrate(this.tex);
      c.position.set(x, 0, z);
      c.rotation.y = yaw;
      this.batch.absorb(c);
      P.addBoxFromObject(c, new THREE.Vector3(0.39, 0.3, 0.28), { walkable: false, blocksSight: false });
      this.loot.push({ pos: new THREE.Vector3(x, 0, z), kind: 'crate' });
    }

    return {
      generator: { pos: new THREE.Vector3(19.2, 0, -94), body: gen.body, light: gen.light },
      shutter: { mesh: shutter, collider: shutterCol, height: 3.0 },
      neon,
      emergency,
      pools: poolMesh,
      drips,
    };
  }

  // ======================================================== Zone 3 : Cour de l'hôpital
  private hospitalZone(): LevelInfo['hospital'] {
    const P = this.physics;
    const rnd = this.rnd;
    const root = this.zoneRoot;
    const Z0 = -118.6;
    const Z1 = -176;
    const X = 26;
    const asphalt = this.tex.material('asphalt', { normalScale: 0.8, color: 0xa29d94, envMapIntensity: 1.0 });
    const dirt = this.tex.material('dirt', { normalScale: 1.2 });
    const concrete = this.tex.material('concrete');
    const tiles = this.tex.material('tiles', { color: 0x8c877d, normalScale: 0.8 });
    P.addSurfaceRect('concrete', -40, 40, -200, Z0);

    // --- Sol : asphalte fissuré, allées carrelées, plates-bandes de terre --------------
    const ground = new THREE.PlaneGeometry(X * 2 + 14, Z0 - Z1 + 2).rotateX(-Math.PI / 2);
    applyBoxUV(ground, 5);
    this.batch.add(asphalt, ground.translate(0, 0, (Z0 + Z1) / 2), false);
    const walk = new THREE.PlaneGeometry(6, Z0 - Z1 - 4).rotateX(-Math.PI / 2);
    applyBoxUV(walk, 1.5);
    this.batch.add(tiles, walk.translate(0, 0.004, (Z0 + Z1) / 2 - 1), false);
    // Allée vers le portail d'extraction
    const lane = new THREE.PlaneGeometry(14, 6).rotateX(-Math.PI / 2);
    applyBoxUV(lane, 5);
    this.batch.add(asphalt, lane.translate(X + 6, 0, -149), false);

    const beds: [number, number, number, number][] = [
      [-24, -12, -132, -122],
      [12, 24, -140, -128],
      [-24, -14, -170, -156],
      [14, 25, -172, -160],
    ];
    for (const [a, b, c, d] of beds) {
      const g = new THREE.PlaneGeometry(b - a, d - c).rotateX(-Math.PI / 2);
      applyBoxUV(g, 3);
      this.batch.add(dirt, g.translate((a + b) / 2, 0.006, (c + d) / 2), false);
      // Bordures béton
      this.slab(a - 0.15, b + 0.15, 0, 0.15, d, d + 0.15, concrete, false);
      this.slab(a - 0.15, b + 0.15, 0, 0.15, c - 0.15, c, concrete, false);
      P.addGrassRect(a + 0.6, b - 0.6, c + 0.6, d - 0.6);
      this.scatterGrass(a + 0.2, b - 0.2, c + 0.2, d - 0.2, 3.0, 0.9, 1.4);
      for (let i = 0; i < 2; i++) this.addTree(a + 2 + rnd() * (b - a - 4), c + 2 + rnd() * (d - c - 4), 7 + rnd() * 3);
      for (let i = 0; i < 10; i++) this.ferns.push(a + rnd() * (b - a), 0, c + rnd() * (d - c), rnd() * 6.28, 0.8 + rnd() * 0.6);
    }
    // Herbe dans les fissures
    for (let i = 0; i < 30; i++) {
      const x = (rnd() - 0.5) * 48;
      const z = Z1 + 3 + rnd() * (Z0 - Z1 - 6);
      this.scatterGrass(x - 1, x + 1, z - 1, z + 1, 1.4, 0.35, 0.65, 0.001);
    }

    // --- Ailes est et ouest, bâtiment principal ----------------------------------------
    const wings: [number, number, number, BuildingOptions['wall']][] = [
      [-1, -119, -146.5, 'plaster'],
      [-1, -146.5, -175, 'brickMoss'],
      [1, -119, -145.6, 'plaster'],
      [1, -152.4, -175, 'brickMoss'],
    ];
    let seed = 60;
    for (const [side, za, zb, wall] of wings) {
      const width = za - zb;
      const b = buildBuilding(this.tex, { width, depth: 12, floors: 4, wall, seed: seed++, ruined: true });
      b.group.position.set(side * (X + 6), 0, (za + zb) / 2);
      b.group.rotation.y = Math.PI / 2;
      this.batch.absorb(b.group);
      P.addBoxFromObject(b.group, b.half, { walkable: false, blocksSight: true });
      this.scatterIvy(side * (X - 0.05), zb + 0.5, za - 0.5, 4 * 3.2, -side);
      for (let i = 0; i < 8; i++) this.bricks.push(side * (X - 0.4 - rnd()), 0.04, zb + rnd() * width, rnd() * 6.28, 1, (rnd() - 0.5) * 0.3, 0);
    }
    // Raccords entre le parking et les ailes
    for (const sx of [-1, 1]) this.slab(sx > 0 ? 23.6 : -X - 0.2, sx > 0 ? X + 0.2 : -23.6, 0, 7.5, Z0, Z0 + 0.6, this.tex.material('concrete', { color: 0xa9a196 }));
    const main = buildBuilding(this.tex, { width: 80, depth: 14, floors: 5, wall: 'plaster', seed: 71, ruined: true });
    main.group.position.set(0, 0, Z1 - 7);
    this.batch.absorb(main.group);
    P.addBoxFromObject(main.group, main.half, { walkable: false, blocksSight: true });
    this.scatterIvyZ(Z1 + 0.06, -38, 38, 5 * 3.2, 1);
    this.addSign('hopital', ['CENTRE HOSPITALIER'], { bg: '#e2dccd', fg: '#2c3a46', w: 2048, h: 256 }, 0, 10.6, Z1 + 0.2, 14, 1.75, 0);
    // Les spores ont colonisé la façade principale
    for (let i = 0; i < 14; i++) {
      const x = (rnd() - 0.5) * 70;
      const y0 = rnd() * 5;
      for (let k = 0; k < 10; k++) this.fungus.push(x + (rnd() - 0.5) * 2.2, y0 + rnd() * 2, Z1 + 0.05, rnd() * 6.28, new THREE.Vector3(0.3 + rnd() * 0.6, 0.3 + rnd() * 0.6, 0.3 + rnd() * 0.3));
    }

    // Auvent des urgences, portes condamnées
    const canopyMat = this.tex.material('concrete', { color: 0xc8c2b6 });
    this.slab(-6, 6, 3.3, 3.65, Z1, Z1 + 4.5, canopyMat, false);
    for (const sx of [-1, 1]) this.slab(sx * 5.6 - 0.2, sx * 5.6 + 0.2, 0, 3.3, Z1 + 4.0, Z1 + 4.4, canopyMat, true, { blocksSight: false });
    this.addSign('urgences', ['URGENCES'], { bg: '#a8321e', fg: '#f6efe2' }, 0, 3.47, Z1 + 4.52, 5, 0.32, 0);
    const plank = this.tex.material('wood', { color: 0x8a7458 });
    for (let i = 0; i < 9; i++) {
      const geo = new THREE.BoxGeometry(4.2, 0.22, 0.05);
      geo.rotateZ((rnd() - 0.5) * 0.4);
      geo.translate((rnd() - 0.5) * 0.4, 0.3 + i * 0.28, Z1 + 0.08);
      applyBoxUV(geo, 1);
      this.batch.add(plank, geo);
    }

    // --- Poste de triage : tentes, sacs de sable, ambulances, brancards ---------------
    for (const [x, z, yaw] of [
      [-16, -137.5, 0],
      [-16, -144, 0.05],
      [18, -146, Math.PI / 2],
      [-6.5, -126, 1.5],
    ] as [number, number, number][]) {
      const t = buildTent(this.tex, 5, 4);
      t.group.position.set(x, 0, z);
      t.group.rotation.y = yaw;
      this.batch.absorb(t.group);
      P.addBoxFromObject(t.group, t.half, { walkable: false, blocksSight: true }, t.half.y);
    }
    // Poste de commandement (auvent ouvert + radio)
    const canopy = buildCanopy(this.tex, 5, 4);
    canopy.position.set(6, 0, -156);
    this.batch.absorb(canopy);
    for (const sx of [-1, 1]) for (const sz of [-1, 1]) P.addCylinder(6 + sx * 2.5, -156 + sz * 2, 0.06, 0, 2.45, { blocksSight: false });
    const radio = buildRadioTable(this.tex);
    radio.group.position.set(6, 0, -156.6);
    root.add(radio.group);
    radio.group.traverse((o) => (o.castShadow = true));
    P.addBox(6, -156.6, 0.72, 0.38, 0, 0.8, 0, { walkable: false, blocksSight: false });
    for (const [x, z, len, yaw] of [
      [6, -159.4, 6, 0],
      [2.4, -156.5, 4, Math.PI / 2],
      [-2, -132, 5, 0.1],
      [3.5, -132.5, 3.6, -0.1],
      [10.5, -122.8, 5, 0],
      [22.8, -149, 5, Math.PI / 2],
      [-9, -150, 4.5, Math.PI / 2],
      [13.5, -166, 4.2, 0.3],
    ] as [number, number, number, number][]) {
      const sb = buildSandbags(this.tex, len, 3, Math.floor(x * 10 + z));
      sb.group.position.set(x, 0, z);
      sb.group.rotation.y = yaw;
      this.batch.absorb(sb.group);
      P.addBoxFromObject(sb.group, sb.half, { walkable: false, blocksSight: false }, sb.half.y);
    }
    for (const [x, z, yaw] of [
      [-7, -169, 0.3],
      [15, -170.5, -0.6],
      [-19, -152, 1.4],
    ] as [number, number, number][]) {
      const van = buildVan(this.tex, Math.floor(x * 3 - z));
      van.group.position.set(x, 0, z);
      van.group.rotation.y = yaw;
      this.batch.absorb(van.group);
      P.addBox(x + Math.cos(yaw) * 0.0, z, van.half.x, van.half.z, 0, 2.7, yaw, { blocksSight: true, surface: 'metal' });
    }
    for (let i = 0; i < 7; i++) {
      const g = buildGurney(this.tex);
      g.position.set((rnd() - 0.5) * 36, 0, -125 - rnd() * 45);
      g.rotation.y = rnd() * 6.28;
      if (rnd() < 0.3) {
        g.rotation.z = Math.PI / 2;
        g.position.y = 0.3;
      }
      this.batch.absorb(g);
      P.addBoxFromObject(g, new THREE.Vector3(0.95, 0.45, 0.32), { walkable: false, blocksSight: false }, 0.45);
    }
    for (const [x, z, yaw] of [
      [-3, -147, 0.2],
      [1.5, -147.5, -0.15],
      [-20, -127, 1.57],
    ] as [number, number, number][]) {
      const b = buildBarrier(this.tex);
      b.group.position.set(x, 0, z);
      b.group.rotation.y = yaw;
      this.batch.absorb(b.group);
      P.addBoxFromObject(b.group, b.half, { walkable: false, blocksSight: false });
    }
    // Fontaine asséchée envahie au centre
    const basin = new THREE.TorusGeometry(2.4, 0.25, 10, 36).rotateX(Math.PI / 2).translate(-4, 0.45, -140);
    applyBoxUV(basin, 1.5);
    this.batch.add(concrete, basin);
    const basinFloor = new THREE.CylinderGeometry(2.45, 2.6, 0.45, 36).translate(-4, 0.22, -140);
    applyBoxUV(basinFloor, 1.5);
    this.batch.add(concrete, basinFloor);
    P.addCylinder(-4, -140, 2.65, 0, 0.7, { blocksSight: false });
    this.scatterGrassCircle(-4, -140, 2.2, 2.5, 0.6, 1.0);
    for (let i = 0; i < 20; i++) this.grass.push(-4 + (rnd() - 0.5) * 3.6, 0.45, -140 + (rnd() - 0.5) * 3.6, rnd() * 6.28, 0.7 + rnd() * 0.4);

    // --- Portail d'extraction (est) et camion --------------------------------------------
    const gate = buildGate(this.tex, 6, 2.6);
    gate.group.position.set(X, 0, -149);
    gate.group.rotation.y = Math.PI / 2;
    root.add(gate.group);
    gate.group.traverse((o) => (o.castShadow = true));
    const gateCol = P.addBox(X, -149, 0.12, 3.1, 0, 2.6, 0, { blocksSight: false, surface: 'metal' });
    this.addSign('evac', ['ZONE D’ÉVACUATION'], { bg: '#c9a227', fg: '#1d1a14', w: 1024, h: 192 }, X - 0.1, 3.3, -149, 3.6, 0.6, -Math.PI / 2);
    // Fond de l'allée (mur) et camion
    this.slab(X + 11.5, X + 12, 0, 4, -152.4, -145.6, this.tex.material('brickMoss'));
    const truck = buildTruck(this.tex);
    truck.group.position.set(X + 5.5, 0, -149);
    truck.group.rotation.y = Math.PI;
    root.add(truck.group);
    truck.group.traverse((o) => {
      if ((o as THREE.Mesh).isMesh && !truck.lamps.includes(o as THREE.Mesh)) o.castShadow = o.receiveShadow = true;
    });
    // Le camion est retourné : sa cabine pointe vers -x (vers la cour).
    P.addBox(X + 5.5 - 0.85 * -1, -149, 4.0, 1.2, 0, 3, 0, { blocksSight: true, surface: 'metal' });

    // --- Flaques, débris, rais de lumière -----------------------------------------------
    // Sous la brume, les flaques reflètent un ciel gris : reflet atténué.
    const puddleMat = this.puddleMaterial().clone();
    puddleMat.envMapIntensity = 0.35;
    puddleMat.color.setHex(0x0c0d0e);
    for (let i = 0; i < 10; i++) {
      const x = (rnd() - 0.5) * 30;
      const z = -124 - rnd() * 46;
      const r = 0.8 + rnd() * 1.5;
      const geo = blobGeometry(r, rnd);
      geo.translate(x, 0.01, z);
      this.batch.add(puddleMat, geo, false);
      P.addSurfaceCircle('water', x, z, r * 0.85);
    }
    for (let i = 0; i < 14; i++) {
      const x = (rnd() - 0.5) * 46;
      const z = -122 - rnd() * 50;
      for (let k = 0; k < 6; k++) this.rubble.push(x + (rnd() - 0.5) * 1.6, 0.08, z + (rnd() - 0.5) * 1.6, rnd() * 6.28, 0.6 + rnd() * 0.9);
    }
    this.env.addLightShaft(-12, 16, -150, 22, 6, root);
    this.env.addLightShaft(10, 16, -135, 22, 5, root);

    // --- Objets à ramasser -----------------------------------------------------------------
    for (const [x, z, kind, amount] of [
      [-12.5, -128, 'rag'],
      [-19, -140.5, 'alcohol'],
      [-13, -147.5, 'ammo', 5],
      [8.5, -124.5, 'bottle'],
      [16, -133, 'scrap'],
      [21, -142, 'ammo', 4],
      [4.5, -160.8, 'alcohol'],
      [-9.5, -163, 'rag'],
      [-1, -152, 'brick'],
      [12, -152, 'bottle'],
      [20, -164, 'scrap'],
      [-22, -170, 'ammo', 3],
    ] as [number, number, LootSpawn['kind'], number?][]) {
      this.loot.push({ pos: new THREE.Vector3(x, 0, z), kind, amount });
    }
    for (const [x, z, yaw] of [
      [-13.2, -134.6, 0.4],
      [20.5, -150.5, -0.3],
      [-3.5, -172.5, 0.2],
    ] as [number, number, number][]) {
      const c = buildCrate(this.tex);
      c.position.set(x, 0, z);
      c.rotation.y = yaw;
      this.batch.absorb(c);
      P.addBoxFromObject(c, new THREE.Vector3(0.39, 0.3, 0.28), { walkable: false, blocksSight: false });
      this.loot.push({ pos: new THREE.Vector3(x, 0, z), kind: 'crate' });
    }

    return {
      radio: { pos: new THREE.Vector3(6, 0, -155.9), led: radio.led },
      gate: { leaves: gate.leaves, collider: gateCol },
      truck: { pos: truck.group.position.clone(), lamps: truck.lamps },
      extraction: { minX: X + 1.2, maxX: X + 11, minZ: -152, maxZ: -146 },
      hordeSpawns: [new THREE.Vector3(0, 0, Z1 + 1.5), new THREE.Vector3(-17, 0, Z1 + 1.5), new THREE.Vector3(19, 0, Z1 + 1.5), new THREE.Vector3(-21, 0, -128)],
    };
  }

  // ======================================================== Outils de construction

  /** Bloc de béton axe-aligné (géométrie fusionnée + collider optionnel). */
  private slab(
    x0: number,
    x1: number,
    y0: number,
    y1: number,
    z0: number,
    z1: number,
    mat: THREE.Material,
    collide = true,
    opts: { blocksSight?: boolean; walkable?: boolean } = {},
  ): THREE.Mesh {
    const geo = new THREE.BoxGeometry(x1 - x0, y1 - y0, z1 - z0);
    geo.translate((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2);
    applyBoxUV(geo, 2.5);
    this.batch.add(mat, geo);
    if (collide) {
      this.physics.addBox((x0 + x1) / 2, (z0 + z1) / 2, (x1 - x0) / 2, (z1 - z0) / 2, y0, y1, 0, {
        walkable: opts.walkable ?? false,
        blocksSight: opts.blocksSight ?? y1 - y0 > 1.3,
      });
    }
    // Objet factice renvoyé pour les cas où l'appelant veut un repère.
    return new THREE.Mesh();
  }

  /** Panneau peint (texture canvas HD), émissif optionnel. */
  private addSign(
    key: string,
    lines: string[],
    style: { bg: string; fg: string; w?: number; h?: number },
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    yaw: number,
    emissive = 0x000000,
    emissiveIntensity = 0,
  ): void {
    const map = this.tex.sign(key, lines, style);
    const mat = new THREE.MeshStandardMaterial({ map, roughness: 0.7, metalness: 0.1, emissive, emissiveMap: emissiveIntensity > 0 ? map : null, emissiveIntensity });
    const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h), mat);
    m.position.set(x, y, z);
    m.rotation.y = yaw;
    m.receiveShadow = true;
    this.zoneRoot.add(m);
  }

  private puddleMat: THREE.MeshStandardMaterial | null = null;
  private puddleMaterial(): THREE.MeshStandardMaterial {
    return (this.puddleMat ??= new THREE.MeshStandardMaterial({
      color: 0x07080a,
      roughness: 0.06,
      metalness: 0.0,
      envMapIntensity: 1.1,
      transparent: true,
      opacity: 0.88,
      polygonOffset: true,
      polygonOffsetFactor: -4,
    }));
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

  /**
   * Passe de végétation : bruit de taches + test de collision, pour envahir sol, trottoirs,
   * fissures et pieds de murs sans traverser bâtiments ou véhicules.
   */
  private overgrow(minX: number, maxX: number, minZ: number, maxZ: number, amount: number): void {
    const rnd = this.rnd;
    const P = this.physics;
    const probe = new THREE.Vector3();
    const noise = (x: number, z: number) =>
      (Math.sin(x * 0.21 + Math.sin(z * 0.13) * 2.1) + Math.sin(z * 0.17 + x * 0.07) + Math.sin((x + z) * 0.53) * 0.5) / 2.5;
    // Arbres : là où le bruit est dense, avec dégagement, hors de l'axe de circulation.
    if (amount >= 0.8) {
      const nt = Math.round((maxX - minX) * (maxZ - minZ) * 0.014);
      for (let i = 0; i < nt; i++) {
        const x = minX + 1.5 + rnd() * (maxX - minX - 3);
        const z = minZ + 1.5 + rnd() * (maxZ - minZ - 3);
        if (Math.abs(x) < 2.8 || x > 21 || noise(x, z) < -0.25) continue;
        probe.set(x, 0, z);
        if (P.resolveCylinder(probe, 0.9, 4) || P.groundHeight(x, z, 0.5) > 0.2) continue;
        this.addTree(x, z, 8 + rnd() * 6);
        this.treeCount++;
      }
    }
    const n = Math.round((maxX - minX) * (maxZ - minZ) * 1.6 * amount * this.density);
    for (let i = 0; i < n; i++) {
      const x = minX + rnd() * (maxX - minX);
      const z = minZ + rnd() * (maxZ - minZ);
      const k = noise(x, z) * 0.5 + 0.5; // 0..1 : densité locale
      if (rnd() > 0.25 + k * 0.75) continue;
      probe.set(x, 0, z);
      if (P.resolveCylinder(probe, 0.3, 1.0)) continue;
      const y = P.groundHeight(x, z, 0.5);
      if (y > 0.4) continue;
      const roll = rnd();
      if (roll < 0.3) this.litter.push(x, y, z, rnd() * 6.28, 0.6 + rnd() * 1.1);
      else if (roll < 0.62 || k < 0.4) this.grass.push(x, y, z, rnd() * 6.28, (0.45 + rnd() * 0.5) * (0.6 + k * 0.7));
      else if (roll < 0.86) this.ferns.push(x, y, z, rnd() * 6.28, (0.8 + rnd() * 0.9) * (0.7 + k * 0.5));
      else if (roll < 0.97) this.bushes.push(x, y, z, rnd() * 6.28, (0.7 + rnd() * 0.9) * (0.7 + k * 0.5));
    }
  }

  /** Lianes pendant d'un bord (plan z constant), le long de x. */
  private hangVines(z: number, x0: number, x1: number, top: number, facing: number, every = 1.6): void {
    const rnd = this.rnd;
    for (let x = x0; x < x1; x += every * (0.5 + rnd())) {
      const len = 1.5 + rnd() * Math.min(5, top * 0.6);
      this.vines.push(x, top, z + facing * 0.08, facing > 0 ? 0 : Math.PI, new THREE.Vector3(0.9 + rnd() * 0.6, len, 1));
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

  /** Lierre sur un mur orienté selon z (plan z = constant), face vers +z ou -z. */
  private scatterIvyZ(z: number, x0: number, x1: number, height: number, facing: number): void {
    const rnd = this.rnd;
    const strands = Math.floor((x1 - x0) / 2.6);
    for (let s = 0; s < strands; s++) {
      if (rnd() < 0.3) continue;
      const x = x0 + rnd() * (x1 - x0);
      const top = height * (0.25 + rnd() * 0.7);
      for (let y = 0.4; y < top; y += 0.55) {
        const xx = x + Math.sin(y * 1.3 + s) * 0.6 + (rnd() - 0.5) * 0.5;
        this.ivy.push(xx, y, z + facing * (0.02 + rnd() * 0.05), facing > 0 ? 0 : Math.PI, 0.9 + rnd() * 0.6, 0, (rnd() - 0.5) * 0.6);
      }
      if (rnd() < 0.6) this.vines.push(x, top + 0.6, z + facing * 0.1, facing > 0 ? 0 : Math.PI, new THREE.Vector3(1, 1.5 + rnd() * 2.5, 1));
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
      if (rnd() < 0.6) this.vines.push(x + facing * 0.1, top + 0.6, z, facing > 0 ? Math.PI / 2 : -Math.PI / 2, new THREE.Vector3(1, 1.5 + rnd() * 2.5, 1));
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

  /** Fusionne les lots de la zone en cours dans son groupe. */
  private endZone(): void {
    const root = this.zoneRoot;
    this.totals.drawCalls += this.batch.build(root);
    const mats = this.sharedMats();
    const C = this.chunks;
    this.totals.grass += this.grass.build(mats.grassGeo, mats.grass, false, root, C, 38);
    this.ferns.build(mats.fernGeo, mats.fern, false, root, C, 40);
    this.leaves.build(mats.leafGeo, mats.leaf, this.density >= 1, root);
    this.ivy.build(mats.ivyGeo, mats.ivy, false, root, C, 60);
    this.litter.build(mats.litterGeo, mats.litter, false, root, C, 30);
    this.vines.build(mats.vineGeo, mats.vine, false, root, C, 50);
    this.bushes.build(mats.bushGeo, mats.bush, false, root, C, 45);
    this.bricks.build(mats.brickGeo, mats.brick, true, root, C, 35);
    this.rubble.build(mats.rubbleGeo, mats.rubble, true, root, C, 50);
    this.fungus.build(mats.fungusGeo, mats.fungus, false, root, C, 40);
  }

  private shared: ReturnType<LevelBuilder['makeSharedMats']> | null = null;
  private sharedMats() {
    return (this.shared ??= this.makeSharedMats());
  }
  private makeSharedMats() {
    const fungusGeo = new THREE.IcosahedronGeometry(0.5, 2);
    const p = fungusGeo.getAttribute('position');
    const rnd = mulberry32(77);
    for (let i = 0; i < p.count; i++) {
      const k = 0.75 + rnd() * 0.35;
      p.setXYZ(i, p.getX(i) * k, p.getY(i) * k * 0.55, p.getZ(i) * k);
    }
    fungusGeo.computeVertexNormals();
    return {
      grassGeo: makeGrassCardGeometry(),
      grass: makeGrassCardMaterial(this.tex),
      litterGeo: makeLitterGeometry(),
      litter: makeLitterMaterial(this.tex),
      vineGeo: makeVineGeometry(),
      vine: makeVineMaterial(this.tex),
      bushGeo: makeBushGeometry(),
      bush: makeLeafMaterial(this.tex, 'bush'),
      fernGeo: makeFernGeometry(),
      fern: makeFernMaterial(this.tex),
      leafGeo: makeLeafCardGeometry(1.7),
      leaf: makeLeafMaterial(this.tex, 'tree'),
      ivyGeo: new THREE.PlaneGeometry(1, 1),
      ivy: makeLeafMaterial(this.tex, 'ivy'),
      brickGeo: makeBrickGeometry(),
      brick: this.tex.material('brickMoss', { color: 0xd0a090 }),
      rubbleGeo: makeRubbleGeometry(),
      rubble: this.tex.material('concrete'),
      fungusGeo,
      // Excroissances fongiques : chair ocre, légèrement translucide et luisante.
      fungus: this.tex.material('plaster', { color: 0x9a7444, roughness: 0.42, normalScale: 2, emissive: 0x2a1406, emissiveIntensity: 0.4 }),
    };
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

/** Parking : peu de rôdeurs, deux traqueurs dans le noir. */
function parkingEnemies(): SpawnDef[] {
  return [
    { type: 'runner', patrol: [v(-15, -74), v(-15, -100), v(-11, -110)] },
    { type: 'runner', patrol: [v(0, -80), v(4.5, -91), v(-3, -104)] },
    { type: 'stalker', patrol: [v(-9, -91), v(-3.5, -84), v(-12, -78)] },
    { type: 'stalker', patrol: [v(11.5, -92), v(12, -101), v(7.5, -96)] },
    { type: 'runner', patrol: [v(-6, -114), v(6, -113.5)], yaw: 0 },
  ];
}

/** Cour de l'hôpital : patrouilles croisées autour du poste de triage. */
function hospitalEnemies(): SpawnDef[] {
  return [
    { type: 'runner', patrol: [v(-8, -128.5), v(8, -129.5), v(0.5, -137)] },
    { type: 'runner', patrol: [v(-21, -148), v(-11, -160), v(-21.5, -162)] },
    { type: 'stalker', patrol: [v(4, -144), v(10, -139), v(2.5, -137)] },
    { type: 'runner', patrol: [v(13, -159), v(22, -155), v(19, -168)] },
    { type: 'stalker', patrol: [v(-5, -164), v(1, -168), v(-10, -158)] },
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
