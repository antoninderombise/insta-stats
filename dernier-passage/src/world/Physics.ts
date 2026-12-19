/**
 * Monde de collision statique, sans dépendance externe :
 *  - boîtes orientées (lacet) et cylindres verticaux, indexés dans une grille
 *    spatiale (requêtes en O(voisinage)) ;
 *  - résolution « cylindre contre monde » pour le joueur et les ennemis
 *    (aucune traversée de murs, voitures, sol) avec montée de marches ;
 *  - raycasts analytiques (caméra anti-collision, ligne de vue, tirs) ;
 *  - zones de hautes herbes et types de surface (bruits de pas).
 *
 * Aucune allocation dans les requêtes chaudes : objets temporaires réutilisés.
 */
import * as THREE from 'three';

export type SurfaceType = 'concrete' | 'grass' | 'water' | 'metal' | 'dirt';

export interface BoxCollider {
  kind: 'box';
  cx: number;
  cz: number;
  hx: number;
  hz: number;
  cos: number;
  sin: number;
  minY: number;
  maxY: number;
  /** Peut-on marcher dessus (marches, trottoirs, plateformes) ? */
  walkable: boolean;
  /** Bloque la vue des ennemis (murs, véhicules hauts) ? */
  blocksSight: boolean;
  surface: SurfaceType;
  id: number;
}

export interface CylCollider {
  kind: 'cyl';
  x: number;
  z: number;
  r: number;
  minY: number;
  maxY: number;
  walkable: boolean;
  blocksSight: boolean;
  surface: SurfaceType;
  id: number;
}

export type Collider = BoxCollider | CylCollider;

export interface RayHit {
  distance: number;
  normal: THREE.Vector3;
  collider: Collider | null;
}

interface Zone {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  /** Rayon pour les zones circulaires (0 = rectangle). */
  r: number;
  cx: number;
  cz: number;
}

const CELL = 4;
const STEP_UP = 0.42;

export class Physics {
  private colliders: Collider[] = [];
  private grid = new Map<number, number[]>();
  private queryStamp = 0;
  private stamps: number[] = [];
  private grassZones: Zone[] = [];
  private surfaceZones: (Zone & { type: SurfaceType })[] = [];
  /** Limites jouables (en plus des colliders). */
  bounds = { minX: -1e4, maxX: 1e4, minZ: -1e4, maxZ: 1e4 };

  private readonly hit: RayHit = { distance: 0, normal: new THREE.Vector3(), collider: null };
  private readonly nearby: number[] = [];

  // ------------------------------------------------------------------ création

  addBox(
    cx: number,
    cz: number,
    hx: number,
    hz: number,
    minY: number,
    maxY: number,
    yaw = 0,
    opts: { walkable?: boolean; blocksSight?: boolean; surface?: SurfaceType } = {},
  ): BoxCollider {
    const c: BoxCollider = {
      kind: 'box',
      cx,
      cz,
      hx,
      hz,
      cos: Math.cos(yaw),
      sin: Math.sin(yaw),
      minY,
      maxY,
      walkable: opts.walkable ?? maxY - minY < 0.6,
      blocksSight: opts.blocksSight ?? maxY > 1.3,
      surface: opts.surface ?? 'concrete',
      id: this.colliders.length,
    };
    this.insert(c, Math.hypot(hx, hz), cx, cz);
    return c;
  }

  addCylinder(x: number, z: number, r: number, minY: number, maxY: number, opts: { blocksSight?: boolean; surface?: SurfaceType } = {}): CylCollider {
    const c: CylCollider = {
      kind: 'cyl',
      x,
      z,
      r,
      minY,
      maxY,
      walkable: false,
      blocksSight: opts.blocksSight ?? maxY > 1.3,
      surface: opts.surface ?? 'concrete',
      id: this.colliders.length,
    };
    this.insert(c, r, x, z);
    return c;
  }

  /** Collider boîte depuis un objet posé dans la scène (lacet seulement). */
  addBoxFromObject(obj: THREE.Object3D, half: THREE.Vector3, opts?: { walkable?: boolean; blocksSight?: boolean; surface?: SurfaceType }, centerY = half.y): BoxCollider {
    const yaw = obj.rotation.y;
    return this.addBox(obj.position.x, obj.position.z, half.x, half.z, obj.position.y + centerY - half.y, obj.position.y + centerY + half.y, yaw, opts);
  }

  addGrassRect(minX: number, maxX: number, minZ: number, maxZ: number): void {
    this.grassZones.push({ minX, maxX, minZ, maxZ, r: 0, cx: 0, cz: 0 });
    this.addSurfaceRect('grass', minX, maxX, minZ, maxZ);
  }

  addGrassCircle(cx: number, cz: number, r: number): void {
    this.grassZones.push({ minX: cx - r, maxX: cx + r, minZ: cz - r, maxZ: cz + r, r, cx, cz });
  }

  addSurfaceRect(type: SurfaceType, minX: number, maxX: number, minZ: number, maxZ: number): void {
    this.surfaceZones.push({ type, minX, maxX, minZ, maxZ, r: 0, cx: 0, cz: 0 });
  }

  addSurfaceCircle(type: SurfaceType, cx: number, cz: number, r: number): void {
    this.surfaceZones.push({ type, minX: cx - r, maxX: cx + r, minZ: cz - r, maxZ: cz + r, r, cx, cz });
  }

  get count(): number {
    return this.colliders.length;
  }

  private insert(c: Collider, radius: number, x: number, z: number): void {
    this.colliders.push(c);
    this.stamps.push(0);
    const x0 = Math.floor((x - radius) / CELL);
    const x1 = Math.floor((x + radius) / CELL);
    const z0 = Math.floor((z - radius) / CELL);
    const z1 = Math.floor((z + radius) / CELL);
    for (let gx = x0; gx <= x1; gx++) {
      for (let gz = z0; gz <= z1; gz++) {
        const k = key(gx, gz);
        let list = this.grid.get(k);
        if (!list) {
          list = [];
          this.grid.set(k, list);
        }
        list.push(c.id);
      }
    }
  }

  /** Remplit `this.nearby` avec les colliders (uniques) d'un rectangle. */
  private gather(minX: number, maxX: number, minZ: number, maxZ: number): number[] {
    const out = this.nearby;
    out.length = 0;
    const stamp = ++this.queryStamp;
    const x0 = Math.floor(minX / CELL);
    const x1 = Math.floor(maxX / CELL);
    const z0 = Math.floor(minZ / CELL);
    const z1 = Math.floor(maxZ / CELL);
    for (let gx = x0; gx <= x1; gx++) {
      for (let gz = z0; gz <= z1; gz++) {
        const list = this.grid.get(key(gx, gz));
        if (!list) continue;
        for (let i = 0; i < list.length; i++) {
          const id = list[i];
          if (this.stamps[id] === stamp) continue;
          this.stamps[id] = stamp;
          out.push(id);
        }
      }
    }
    return out;
  }

  // ------------------------------------------------------------------ résolution

  /**
   * Repousse un cylindre vertical (pieds en `pos`) hors des colliders.
   * @returns true si une collision a eu lieu.
   */
  resolveCylinder(pos: THREE.Vector3, radius: number, height: number): boolean {
    let collided = false;
    const feet = pos.y + STEP_UP;
    const head = pos.y + height;
    for (let iter = 0; iter < 3; iter++) {
      let moved = false;
      const ids = this.gather(pos.x - radius - 1, pos.x + radius + 1, pos.z - radius - 1, pos.z + radius + 1);
      for (let i = 0; i < ids.length; i++) {
        const c = this.colliders[ids[i]];
        if (c.maxY <= feet || c.minY >= head) continue;
        if (c.kind === 'cyl') {
          const dx = pos.x - c.x;
          const dz = pos.z - c.z;
          const rr = radius + c.r;
          const d2 = dx * dx + dz * dz;
          if (d2 < rr * rr) {
            const d = Math.sqrt(d2) || 0.0001;
            const push = rr - d;
            pos.x += (dx / d) * push;
            pos.z += (dz / d) * push;
            moved = collided = true;
          }
        } else {
          // Repère local de la boîte.
          const dx = pos.x - c.cx;
          const dz = pos.z - c.cz;
          const lx = dx * c.cos - dz * c.sin;
          const lz = dx * c.sin + dz * c.cos;
          const qx = Math.max(-c.hx, Math.min(c.hx, lx));
          const qz = Math.max(-c.hz, Math.min(c.hz, lz));
          let ox = lx - qx;
          let oz = lz - qz;
          const d2 = ox * ox + oz * oz;
          if (d2 >= radius * radius) continue;
          let nx: number;
          let nz: number;
          let push: number;
          if (d2 > 1e-8) {
            const d = Math.sqrt(d2);
            nx = ox / d;
            nz = oz / d;
            push = radius - d;
          } else {
            // Centre à l'intérieur : sortie par l'axe le plus proche.
            const px = c.hx - Math.abs(lx);
            const pz = c.hz - Math.abs(lz);
            if (px < pz) {
              nx = Math.sign(lx) || 1;
              nz = 0;
              push = px + radius;
            } else {
              nx = 0;
              nz = Math.sign(lz) || 1;
              push = pz + radius;
            }
          }
          ox = nx * push;
          oz = nz * push;
          // Retour au repère monde (rotation inverse).
          pos.x += ox * c.cos + oz * c.sin;
          pos.z += -ox * c.sin + oz * c.cos;
          moved = collided = true;
        }
      }
      if (!moved) break;
    }
    const b = this.bounds;
    if (pos.x < b.minX + radius) (pos.x = b.minX + radius), (collided = true);
    if (pos.x > b.maxX - radius) (pos.x = b.maxX - radius), (collided = true);
    if (pos.z < b.minZ + radius) (pos.z = b.minZ + radius), (collided = true);
    if (pos.z > b.maxZ - radius) (pos.z = b.maxZ - radius), (collided = true);
    return collided;
  }

  /** Hauteur du sol sous (x,z) atteignable depuis `feetY` (marches, trottoirs). */
  groundHeight(x: number, z: number, feetY: number, radius = 0.2): number {
    let h = 0;
    const ids = this.gather(x - radius, x + radius, z - radius, z + radius);
    for (let i = 0; i < ids.length; i++) {
      const c = this.colliders[ids[i]];
      if (!c.walkable || c.maxY > feetY + STEP_UP || c.maxY <= h) continue;
      if (this.containsXZ(c, x, z, radius * 0.6)) h = c.maxY;
    }
    return h;
  }

  private containsXZ(c: Collider, x: number, z: number, margin: number): boolean {
    if (c.kind === 'cyl') {
      const dx = x - c.x;
      const dz = z - c.z;
      return dx * dx + dz * dz <= (c.r + margin) ** 2;
    }
    const dx = x - c.cx;
    const dz = z - c.cz;
    const lx = dx * c.cos - dz * c.sin;
    const lz = dx * c.sin + dz * c.cos;
    return Math.abs(lx) <= c.hx + margin && Math.abs(lz) <= c.hz + margin;
  }

  // ------------------------------------------------------------------ raycasts

  /**
   * Lancer de rayon contre les colliders (et le sol y=0).
   * Le résultat est un objet partagé : copiez-le si besoin de le conserver.
   */
  raycast(origin: THREE.Vector3, dir: THREE.Vector3, maxDist: number, sightOnly = false): RayHit | null {
    let best = maxDist;
    let bestC: Collider | null = null;
    const n = this.hit.normal;
    let nx = 0;
    let ny = 0;
    let nz = 0;
    // Sol
    if (dir.y < -1e-6) {
      const t = -origin.y / dir.y;
      if (t >= 0 && t < best) {
        best = t;
        nx = 0;
        ny = 1;
        nz = 0;
      }
    }
    const ex = origin.x + dir.x * maxDist;
    const ez = origin.z + dir.z * maxDist;
    const ids = this.gather(Math.min(origin.x, ex), Math.max(origin.x, ex), Math.min(origin.z, ez), Math.max(origin.z, ez));
    for (let i = 0; i < ids.length; i++) {
      const c = this.colliders[ids[i]];
      if (sightOnly && !c.blocksSight) continue;
      if (c.kind === 'box') {
        // Rayon dans le repère local de la boîte → test des dalles.
        const ox = origin.x - c.cx;
        const oz = origin.z - c.cz;
        const lox = ox * c.cos - oz * c.sin;
        const loz = ox * c.sin + oz * c.cos;
        const ldx = dir.x * c.cos - dir.z * c.sin;
        const ldz = dir.x * c.sin + dir.z * c.cos;
        const cy = (c.minY + c.maxY) / 2;
        const hy = (c.maxY - c.minY) / 2;
        const r = slab3(lox, origin.y - cy, loz, ldx, dir.y, ldz, c.hx, hy, c.hz, best);
        if (r >= 0) {
          best = r;
          bestC = c;
          // Normale locale → monde
          const ax = slabAxis;
          let lnx = 0;
          let lnz = 0;
          ny = 0;
          if (ax === 0) lnx = -Math.sign(ldx);
          else if (ax === 1) ny = -Math.sign(dir.y);
          else lnz = -Math.sign(ldz);
          nx = lnx * c.cos + lnz * c.sin;
          nz = -lnx * c.sin + lnz * c.cos;
        }
      } else {
        const r = rayCylinder(origin, dir, c, best);
        if (r >= 0) {
          best = r;
          bestC = c;
          const hx = origin.x + dir.x * r - c.x;
          const hz = origin.z + dir.z * r - c.z;
          const l = Math.hypot(hx, hz) || 1;
          nx = hx / l;
          ny = 0;
          nz = hz / l;
        }
      }
    }
    if (best >= maxDist) return null;
    this.hit.distance = best;
    this.hit.collider = bestC;
    n.set(nx, ny, nz);
    return this.hit;
  }

  /** Ligne de vue dégagée entre deux points (murs et obstacles hauts uniquement). */
  lineOfSight(a: THREE.Vector3, b: THREE.Vector3): boolean {
    _dir.subVectors(b, a);
    const d = _dir.length();
    if (d < 1e-4) return true;
    _dir.multiplyScalar(1 / d);
    const h = this.raycast(a, _dir, d - 0.05, true);
    return h === null || h.collider === null;
  }

  // ------------------------------------------------------------------ zones

  /** 0 = à découvert, 1 = entièrement dans les hautes herbes. */
  grassCover(x: number, z: number): number {
    for (const g of this.grassZones) {
      if (x < g.minX || x > g.maxX || z < g.minZ || z > g.maxZ) continue;
      if (g.r > 0) {
        const d = Math.hypot(x - g.cx, z - g.cz);
        if (d < g.r) return Math.min(1, (g.r - d) / 0.8);
      } else {
        const edge = Math.min(x - g.minX, g.maxX - x, z - g.minZ, g.maxZ - z);
        return Math.min(1, edge / 0.8);
      }
    }
    return 0;
  }

  surfaceAt(x: number, z: number): SurfaceType {
    // Les zones ajoutées en dernier sont prioritaires (flaques sur béton…).
    for (let i = this.surfaceZones.length - 1; i >= 0; i--) {
      const s = this.surfaceZones[i];
      if (x < s.minX || x > s.maxX || z < s.minZ || z > s.maxZ) continue;
      if (s.r > 0 && Math.hypot(x - s.cx, z - s.cz) > s.r) continue;
      return s.type;
    }
    return 'concrete';
  }

  /** Visualisation de débogage des colliders (fil de fer). */
  debugMesh(): THREE.Group {
    const g = new THREE.Group();
    const mat = new THREE.LineBasicMaterial({ color: 0x00ff88 });
    for (const c of this.colliders) {
      if (c.kind === 'box') {
        const geo = new THREE.EdgesGeometry(new THREE.BoxGeometry(c.hx * 2, c.maxY - c.minY, c.hz * 2));
        const l = new THREE.LineSegments(geo, mat);
        l.position.set(c.cx, (c.minY + c.maxY) / 2, c.cz);
        l.rotation.y = Math.atan2(c.sin, c.cos);
        g.add(l);
      } else {
        const geo = new THREE.EdgesGeometry(new THREE.CylinderGeometry(c.r, c.r, c.maxY - c.minY, 12));
        const l = new THREE.LineSegments(geo, mat);
        l.position.set(c.x, (c.minY + c.maxY) / 2, c.z);
        g.add(l);
      }
    }
    return g;
  }
}

// ---------------------------------------------------------------------------

const _dir = new THREE.Vector3();
let slabAxis = 0;

function key(gx: number, gz: number): number {
  return (gx + 4096) * 8192 + (gz + 4096);
}

/** Intersection rayon / AABB centrée (méthode des dalles), sans allocation. Renvoie t ou -1. */
let sTmin = 0;
let sTmax = 0;
let sAxis = -1;
function slabAxisTest(o: number, d: number, h: number, axis: number): boolean {
  if (Math.abs(d) < 1e-9) return o >= -h && o <= h;
  const inv = 1 / d;
  let t1 = (-h - o) * inv;
  let t2 = (h - o) * inv;
  if (t1 > t2) {
    const tmp = t1;
    t1 = t2;
    t2 = tmp;
  }
  if (t1 > sTmin) {
    sTmin = t1;
    sAxis = axis;
  }
  if (t2 < sTmax) sTmax = t2;
  return sTmin <= sTmax;
}

function slab3(ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, hx: number, hy: number, hz: number, maxT: number): number {
  sTmin = 0;
  sTmax = maxT;
  sAxis = -1;
  if (!slabAxisTest(ox, dx, hx, 0) || !slabAxisTest(oy, dy, hy, 1) || !slabAxisTest(oz, dz, hz, 2)) return -1;
  if (sAxis < 0) return -1; // origine à l'intérieur : ignoré
  slabAxis = sAxis;
  return sTmin;
}

function rayCylinder(o: THREE.Vector3, d: THREE.Vector3, c: CylCollider, maxT: number): number {
  const ox = o.x - c.x;
  const oz = o.z - c.z;
  const a = d.x * d.x + d.z * d.z;
  if (a < 1e-9) return -1;
  const b = 2 * (ox * d.x + oz * d.z);
  const cc = ox * ox + oz * oz - c.r * c.r;
  const disc = b * b - 4 * a * cc;
  if (disc < 0) return -1;
  const t = (-b - Math.sqrt(disc)) / (2 * a);
  if (t < 0 || t > maxT) return -1;
  const y = o.y + d.y * t;
  if (y < c.minY || y > c.maxY) return -1;
  return t;
}
