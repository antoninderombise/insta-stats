/**
 * Textures PBR procédurales haute résolution (CanvasTexture) :
 * albedo + normalMap (dérivée d'une carte de hauteur) + roughnessMap.
 *
 * Toutes les textures sont parfaitement « tileables » (bruit périodique,
 * motifs dessinés avec repliement), utilisées avec des UV en mètres
 * (voir `applyBoxUV`) pour une densité de texels constante sur toute la scène.
 */
import * as THREE from 'three';

// ---------------------------------------------------------------------------
// Outils : PRNG, bruit périodique, conversion en canvas
// ---------------------------------------------------------------------------

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const smooth = (t: number) => t * t * (3 - 2 * t);

/** Bruit de valeur fractal périodique, normalisé dans [0,1]. */
function fbm(size: number, basePeriod: number, octaves: number, seed: number, persistence = 0.5): Float32Array {
  const out = new Float32Array(size * size);
  const rnd = mulberry32(seed);
  let amp = 1;
  let total = 0;
  for (let o = 0; o < octaves; o++) {
    const period = Math.min(size, basePeriod << o);
    const lat = new Float32Array(period * period);
    for (let i = 0; i < lat.length; i++) lat[i] = rnd();
    const cell = size / period;
    for (let y = 0; y < size; y++) {
      const fy = y / cell;
      const iy = Math.floor(fy);
      const ty = smooth(fy - iy);
      const y0 = (iy % period) * period;
      const y1 = ((iy + 1) % period) * period;
      for (let x = 0; x < size; x++) {
        const fx = x / cell;
        const ix = Math.floor(fx);
        const tx = smooth(fx - ix);
        const x0 = ix % period;
        const x1 = (ix + 1) % period;
        const a = lat[y0 + x0] + (lat[y0 + x1] - lat[y0 + x0]) * tx;
        const b = lat[y1 + x0] + (lat[y1 + x1] - lat[y1 + x0]) * tx;
        out[y * size + x] += amp * (a + (b - a) * ty);
      }
    }
    total += amp;
    amp *= persistence;
  }
  for (let i = 0; i < out.length; i++) out[i] /= total;
  return out;
}

function makeCanvas(size: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Canvas 2D indisponible');
  return [c, ctx];
}

/**
 * Dessine `draw` 9 fois (décalages ±size) pour obtenir un motif qui se raccorde
 * sur les bords, puis renvoie le canal rouge sous forme de masque [0,1].
 */
function tiledMask(size: number, draw: (ctx: CanvasRenderingContext2D) => void, blurPx = 0): Float32Array {
  const [c, ctx] = makeCanvas(size);
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, size, size);
  if (blurPx > 0) ctx.filter = `blur(${blurPx}px)`;
  for (let oy = -1; oy <= 1; oy++) {
    for (let ox = -1; ox <= 1; ox++) {
      ctx.save();
      ctx.translate(ox * size, oy * size);
      draw(ctx);
      ctx.restore();
    }
  }
  const data = ctx.getImageData(0, 0, size, size).data;
  const out = new Float32Array(size * size);
  for (let i = 0; i < out.length; i++) out[i] = data[i * 4] / 255;
  c.width = c.height = 0;
  return out;
}

/** Fissures : marches aléatoires ramifiées dessinées en blanc. */
function crackMask(size: number, seed: number, count: number, width: number): Float32Array {
  const rnd = mulberry32(seed);
  const paths: { pts: [number, number][]; w: number }[] = [];
  const walk = (x: number, y: number, angle: number, len: number, w: number, depth: number) => {
    const pts: [number, number][] = [[x, y]];
    const step = size / 90;
    for (let i = 0; i < len; i++) {
      angle += (rnd() - 0.5) * 0.9;
      x += Math.cos(angle) * step;
      y += Math.sin(angle) * step;
      pts.push([x, y]);
      if (depth < 2 && rnd() < 0.05) walk(x, y, angle + (rnd() < 0.5 ? 1 : -1) * (0.6 + rnd()), len * 0.45, w * 0.6, depth + 1);
    }
    paths.push({ pts, w });
  };
  for (let i = 0; i < count; i++) walk(rnd() * size, rnd() * size, rnd() * Math.PI * 2, 25 + rnd() * 50, width * (0.6 + rnd() * 0.8), 0);
  return tiledMask(
    size,
    (ctx) => {
      ctx.strokeStyle = '#fff';
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      for (const p of paths) {
        ctx.lineWidth = p.w * (size / 1024);
        ctx.beginPath();
        ctx.moveTo(p.pts[0][0], p.pts[0][1]);
        for (let i = 1; i < p.pts.length; i++) ctx.lineTo(p.pts[i][0], p.pts[i][1]);
        ctx.stroke();
      }
    },
    0.6,
  );
}

interface Layers {
  r: Float32Array;
  g: Float32Array;
  b: Float32Array;
  height: Float32Array;
  rough: Float32Array;
  alpha?: Float32Array;
}

function newLayers(size: number): Layers {
  const n = size * size;
  return {
    r: new Float32Array(n),
    g: new Float32Array(n),
    b: new Float32Array(n),
    height: new Float32Array(n),
    rough: new Float32Array(n),
  };
}

export interface PBRSet {
  map: THREE.Texture;
  normalMap: THREE.Texture;
  roughnessMap: THREE.Texture;
}

// ---------------------------------------------------------------------------
// Fabrique
// ---------------------------------------------------------------------------

export type SurfaceName =
  | 'concrete'
  | 'asphalt'
  | 'brickMoss'
  | 'wood'
  | 'tiles'
  | 'dirt'
  | 'plaster'
  | 'bark'
  | 'fabric';

export class TextureFactory {
  private readonly anisotropy: number;
  private cache = new Map<string, PBRSet>();
  private alphaCache = new Map<string, THREE.Texture>();

  constructor(
    renderer: THREE.WebGLRenderer,
    private readonly size: number,
  ) {
    this.anisotropy = renderer.capabilities.getMaxAnisotropy();
  }

  private toTexture(canvas: HTMLCanvasElement, srgb: boolean): THREE.CanvasTexture {
    const t = new THREE.CanvasTexture(canvas);
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.anisotropy = this.anisotropy;
    t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    t.generateMipmaps = true;
    t.minFilter = THREE.LinearMipmapLinearFilter;
    t.magFilter = THREE.LinearFilter;
    t.needsUpdate = true;
    return t;
  }

  /** Assemble albedo / normal / roughness à partir des couches flottantes. */
  private pack(size: number, L: Layers, normalStrength: number): PBRSet {
    const [ca, xa] = makeCanvas(size);
    const [cn, xn] = makeCanvas(size);
    const [cr, xr] = makeCanvas(size);
    const ia = xa.createImageData(size, size);
    const inn = xn.createImageData(size, size);
    const ir = xr.createImageData(size, size);
    const H = L.height;
    const s = normalStrength * (size / 512);
    for (let y = 0; y < size; y++) {
      const yu = ((y - 1 + size) % size) * size;
      const yd = ((y + 1) % size) * size;
      const row = y * size;
      for (let x = 0; x < size; x++) {
        const i = row + x;
        const p = i * 4;
        ia.data[p] = Math.max(0, Math.min(255, L.r[i] * 255));
        ia.data[p + 1] = Math.max(0, Math.min(255, L.g[i] * 255));
        ia.data[p + 2] = Math.max(0, Math.min(255, L.b[i] * 255));
        ia.data[p + 3] = L.alpha ? L.alpha[i] * 255 : 255;
        const xl = row + ((x - 1 + size) % size);
        const xr2 = row + ((x + 1) % size);
        // Convention OpenGL (+Y vers le haut de la texture, la ligne 0 du canvas = v=1).
        const nx = -(H[xr2] - H[xl]) * s;
        const ny = -(H[yu + x] - H[yd + x]) * s;
        const inv = 1 / Math.sqrt(nx * nx + ny * ny + 1);
        inn.data[p] = (nx * inv * 0.5 + 0.5) * 255;
        inn.data[p + 1] = (ny * inv * 0.5 + 0.5) * 255;
        inn.data[p + 2] = (inv * 0.5 + 0.5) * 255;
        inn.data[p + 3] = 255;
        const rv = Math.max(0.02, Math.min(1, L.rough[i])) * 255;
        // roughnessMap lit le canal G (metalnessMap lirait B).
        ir.data[p] = ir.data[p + 1] = ir.data[p + 2] = rv;
        ir.data[p + 3] = 255;
      }
    }
    xa.putImageData(ia, 0, 0);
    xn.putImageData(inn, 0, 0);
    xr.putImageData(ir, 0, 0);
    return { map: this.toTexture(ca, true), normalMap: this.toTexture(cn, false), roughnessMap: this.toTexture(cr, false) };
  }

  get(name: SurfaceName): PBRSet {
    const hit = this.cache.get(name);
    if (hit) return hit;
    const set = this.build(name);
    this.cache.set(name, set);
    return set;
  }

  /** Métal peint rouillé, décliné par couleur de peinture. */
  rustedPaint(color: THREE.ColorRepresentation): PBRSet {
    const c = new THREE.Color(color);
    const key = 'rust:' + c.getHexString();
    const hit = this.cache.get(key);
    if (hit) return hit;
    const set = this.buildRust(c);
    this.cache.set(key, set);
    return set;
  }

  private build(name: SurfaceName): PBRSet {
    const big = this.size;
    switch (name) {
      case 'concrete':
        return this.buildConcrete(big);
      case 'asphalt':
        return this.buildAsphalt(big);
      case 'brickMoss':
        return this.buildBrick(big);
      case 'wood':
        return this.buildWood(Math.min(big, 512));
      case 'tiles':
        return this.buildTiles(big);
      case 'dirt':
        return this.buildDirt(big);
      case 'plaster':
        return this.buildPlaster(Math.min(big, 512));
      case 'bark':
        return this.buildBark(512);
      case 'fabric':
        return this.buildFabric(256);
    }
  }

  // ------------------------------------------------------------- surfaces

  private buildConcrete(size: number): PBRSet {
    const L = newLayers(size);
    const base = fbm(size, 4, 7, 11, 0.55);
    const pores = fbm(size, 64, 3, 12, 0.6);
    const stains = fbm(size, 2, 5, 13, 0.6);
    const cracks = crackMask(size, 14, 5, 3.2);
    const moss = fbm(size, 3, 6, 15, 0.55);
    for (let i = 0; i < size * size; i++) {
      const st = Math.max(0, stains[i] - 0.45) * 1.6;
      const m = Math.max(0, moss[i] - 0.62) * 3.5 * (1 - cracks[i] * 0.5);
      let v = 0.5 + (base[i] - 0.5) * 0.35 + (pores[i] - 0.5) * 0.12 - st * 0.25;
      v *= 1 - cracks[i] * 0.65;
      L.r[i] = v * (1 - m) + m * 0.2;
      L.g[i] = v * 0.98 * (1 - m) + m * 0.3;
      L.b[i] = v * 0.94 * (1 - m) + m * 0.12;
      L.height[i] = base[i] * 0.6 + pores[i] * 0.4 - cracks[i] * 1.2 + m * 0.3;
      L.rough[i] = 0.88 - st * 0.25 + pores[i] * 0.08;
    }
    return this.pack(size, L, 2.2);
  }

  private buildAsphalt(size: number): PBRSet {
    const L = newLayers(size);
    const base = fbm(size, 8, 6, 21, 0.5);
    const grit = fbm(size, 256, 2, 22, 0.5);
    const wet = fbm(size, 2, 5, 23, 0.55);
    const cracks = crackMask(size, 24, 4, 2.6);
    for (let i = 0; i < size * size; i++) {
      // Masque d'humidité : zones sombres et brillantes (flaques peu profondes).
      const w = smooth(Math.min(1, Math.max(0, (wet[i] - 0.5) * 4)));
      const aggregate = grit[i] > 0.72 ? (grit[i] - 0.72) * 2.2 : 0;
      let v = 0.13 + (base[i] - 0.5) * 0.06 + aggregate * 0.35;
      v *= 1 - cracks[i] * 0.5;
      v *= 1 - w * 0.35;
      L.r[i] = v;
      L.g[i] = v * 1.0;
      L.b[i] = v * 1.04;
      L.height[i] = grit[i] * 0.6 + base[i] * 0.3 - cracks[i] - w * 0.25;
      L.rough[i] = 0.82 - w * 0.68 - aggregate * 0.2;
    }
    return this.pack(size, L, 1.6);
  }

  private buildBrick(size: number): PBRSet {
    const L = newLayers(size);
    const rnd = mulberry32(31);
    const rows = 16;
    const cols = 8;
    const bh = size / rows;
    const bw = size / cols;
    const mortar = Math.max(2, size / 200);
    const tint = new Float32Array(rows * cols * 3);
    for (let i = 0; i < rows * cols; i++) {
      const k = rnd();
      tint[i * 3] = 0.42 + k * 0.18 + rnd() * 0.05;
      tint[i * 3 + 1] = 0.2 + k * 0.08;
      tint[i * 3 + 2] = 0.14 + k * 0.06;
    }
    const grain = fbm(size, 32, 4, 32, 0.6);
    const moss = fbm(size, 4, 6, 33, 0.55);
    const dirt = fbm(size, 2, 5, 34, 0.5);
    const chips = fbm(size, 16, 3, 35, 0.5);
    for (let y = 0; y < size; y++) {
      const row = Math.floor(y / bh);
      const ly = y - row * bh;
      const off = row % 2 ? bw / 2 : 0;
      for (let x = 0; x < size; x++) {
        const i = y * size + x;
        const xx = (x + off) % size;
        const col = Math.floor(xx / bw);
        const lx = xx - col * bw;
        const edge = Math.min(lx, bw - lx, ly, bh - ly);
        const inBrick = smooth(Math.min(1, Math.max(0, (edge - mortar) / 2.5)));
        const chipped = chips[i] > 0.7 && edge < mortar * 3 ? 1 : 0;
        const b = inBrick * (1 - chipped * 0.8);
        const id = (row * cols + col) * 3;
        const g = (grain[i] - 0.5) * 0.12;
        // Mousse plus présente dans les joints et le bas du mur.
        const m = Math.min(1, Math.max(0, (moss[i] - 0.56 + (1 - b) * 0.12) * 3.2));
        const d = (dirt[i] - 0.5) * 0.15;
        const mr = 0.4 + d;
        let r = b * (tint[id] + g) + (1 - b) * mr;
        let gg = b * (tint[id + 1] + g * 0.6) + (1 - b) * (mr * 0.96);
        let bb = b * (tint[id + 2] + g * 0.5) + (1 - b) * (mr * 0.9);
        r = r * (1 - m) + m * (0.16 + grain[i] * 0.06);
        gg = gg * (1 - m) + m * (0.27 + grain[i] * 0.1);
        bb = bb * (1 - m) + m * 0.08;
        L.r[i] = r;
        L.g[i] = gg;
        L.b[i] = bb;
        L.height[i] = b * 0.8 + grain[i] * 0.25 + m * 0.35;
        L.rough[i] = 0.86 + (1 - b) * 0.08 - m * 0.1;
      }
    }
    return this.pack(size, L, 3.2);
  }

  private buildWood(size: number): PBRSet {
    const L = newLayers(size);
    const planks = 4;
    const pw = size / planks;
    const grain = fbm(size, 4, 5, 41, 0.6);
    const fine = fbm(size, 128, 2, 42, 0.5);
    const rot = fbm(size, 4, 5, 43, 0.55);
    const rnd = mulberry32(44);
    const shade = Array.from({ length: planks }, () => 0.8 + rnd() * 0.35);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const i = y * size + x;
        const p = Math.floor(x / pw);
        const lx = x - p * pw;
        const gap = lx < 2 || lx > pw - 2 ? 1 : 0;
        const ring = 0.5 + 0.5 * Math.sin((lx / pw) * 22 + grain[i] * 14 + p * 3);
        const wet = Math.max(0, rot[i] - 0.55) * 2;
        const v = (0.32 + ring * 0.12 + (fine[i] - 0.5) * 0.08) * shade[p] * (1 - wet * 0.45) * (gap ? 0.25 : 1);
        L.r[i] = v;
        L.g[i] = v * 0.78;
        L.b[i] = v * 0.58;
        L.height[i] = (gap ? 0 : 0.7) + ring * 0.15 + fine[i] * 0.15;
        L.rough[i] = 0.78 - wet * 0.35;
      }
    }
    return this.pack(size, L, 2);
  }

  private buildTiles(size: number): PBRSet {
    const L = newLayers(size);
    const n = 8;
    const ts = size / n;
    const rnd = mulberry32(51);
    const state = Array.from({ length: n * n }, () => {
      const r = rnd();
      return r < 0.1 ? 0 : r < 0.25 ? 2 : 1; // 0 manquant, 2 fissuré, 1 intact
    });
    const shade = Array.from({ length: n * n }, () => 0.85 + rnd() * 0.15);
    const dirt = fbm(size, 4, 6, 52, 0.55);
    const cracks = crackMask(size, 53, 9, 2);
    const under = fbm(size, 16, 4, 54, 0.5);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const i = y * size + x;
        const tx = Math.floor(x / ts);
        const ty = Math.floor(y / ts);
        const id = ty * n + tx;
        const lx = x - tx * ts;
        const ly = y - ty * ts;
        const edge = Math.min(lx, ts - lx, ly, ts - ly);
        const grout = edge < 2.5 ? 1 : 0;
        const st = state[id];
        const dd = Math.max(0, dirt[i] - 0.4) * 1.2;
        if (st === 0) {
          const v = 0.3 + under[i] * 0.12;
          L.r[i] = v;
          L.g[i] = v * 0.95;
          L.b[i] = v * 0.88;
          L.height[i] = 0.1 + under[i] * 0.2;
          L.rough[i] = 0.95;
          continue;
        }
        const crack = st === 2 ? cracks[i] : 0;
        const v = grout ? 0.35 : (0.78 * shade[id] - dd * 0.4) * (1 - crack * 0.6);
        L.r[i] = v * 0.94;
        L.g[i] = v * 0.97;
        L.b[i] = v;
        L.height[i] = grout ? 0.4 : 0.8 - crack * 0.6;
        L.rough[i] = grout ? 0.9 : 0.25 + dd * 0.5;
      }
    }
    return this.pack(size, L, 2.4);
  }

  private buildDirt(size: number): PBRSet {
    const L = newLayers(size);
    const base = fbm(size, 4, 7, 61, 0.55);
    const pebbles = fbm(size, 96, 2, 62, 0.5);
    const grass = fbm(size, 3, 6, 63, 0.55);
    const wet = fbm(size, 2, 4, 64, 0.5);
    for (let i = 0; i < size * size; i++) {
      const g = smooth(Math.min(1, Math.max(0, (grass[i] - 0.45) * 3)));
      const pb = pebbles[i] > 0.75 ? (pebbles[i] - 0.75) * 4 : 0;
      const w = Math.max(0, wet[i] - 0.6) * 2.5;
      const v = 0.24 + (base[i] - 0.5) * 0.15 + pb * 0.15;
      L.r[i] = (v * 1.05 * (1 - g) + g * (0.16 + base[i] * 0.1)) * (1 - w * 0.3);
      L.g[i] = (v * 0.86 * (1 - g) + g * (0.24 + base[i] * 0.12)) * (1 - w * 0.3);
      L.b[i] = (v * 0.66 * (1 - g) + g * 0.07) * (1 - w * 0.3);
      L.height[i] = base[i] * 0.5 + pb * 0.6 + g * 0.2;
      L.rough[i] = 0.92 - w * 0.4;
    }
    return this.pack(size, L, 2.5);
  }

  private buildPlaster(size: number): PBRSet {
    const L = newLayers(size);
    const base = fbm(size, 4, 6, 71, 0.55);
    const peel = fbm(size, 3, 6, 72, 0.6);
    const streak = fbm(size, 16, 3, 73, 0.5);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const i = y * size + x;
        const p = peel[i] > 0.6 ? 1 : 0;
        // Coulures verticales : bruit étiré selon y.
        const s = streak[((y >> 3) * size + x) % (size * size)] * (y / size);
        const v = p ? 0.38 + base[i] * 0.1 : 0.62 + (base[i] - 0.5) * 0.15 - s * 0.18;
        L.r[i] = v * (p ? 0.95 : 0.97);
        L.g[i] = v * (p ? 0.9 : 0.93);
        L.b[i] = v * (p ? 0.82 : 0.84);
        L.height[i] = p ? 0.2 : 0.6 + base[i] * 0.2;
        L.rough[i] = 0.9;
      }
    }
    return this.pack(size, L, 2);
  }

  private buildBark(size: number): PBRSet {
    const L = newLayers(size);
    const ridges = fbm(size, 16, 4, 81, 0.5);
    const lichen = fbm(size, 4, 5, 82, 0.55);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const i = y * size + x;
        // Étirement vertical : on échantillonne le bruit avec un y compressé.
        const j = ((y >> 2) % size) * size + x;
        const r = ridges[j];
        const ridge = Math.abs(Math.sin(x * 0.08 + r * 9));
        const lc = Math.max(0, lichen[i] - 0.62) * 3;
        const v = 0.16 + ridge * 0.14 + r * 0.06;
        L.r[i] = v * (1 - lc) + lc * 0.42;
        L.g[i] = v * 0.82 * (1 - lc) + lc * 0.46;
        L.b[i] = v * 0.66 * (1 - lc) + lc * 0.3;
        L.height[i] = ridge * 0.8 + r * 0.3;
        L.rough[i] = 0.93;
      }
    }
    return this.pack(size, L, 3.5);
  }

  private buildFabric(size: number): PBRSet {
    const L = newLayers(size);
    const dirt = fbm(size, 4, 4, 91, 0.5);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const i = y * size + x;
        const weave = (Math.sin(x * 1.6) * Math.sin(y * 1.6) + 1) * 0.5;
        const v = 0.7 + weave * 0.2 - dirt[i] * 0.2;
        L.r[i] = L.g[i] = L.b[i] = v;
        L.height[i] = weave;
        L.rough[i] = 0.95;
      }
    }
    return this.pack(size, L, 1.2);
  }

  private buildRust(paint: THREE.Color): PBRSet {
    const size = Math.min(this.size, 512);
    const L = newLayers(size);
    const rust = fbm(size, 3, 7, 101, 0.58);
    const pits = fbm(size, 64, 3, 102, 0.5);
    const streak = fbm(size, 8, 4, 103, 0.5);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const i = y * size + x;
        const run = streak[((y >> 2) * size + x) % (size * size)];
        const r = smooth(Math.min(1, Math.max(0, (rust[i] + run * 0.15 - 0.55) * 4)));
        const edge = r > 0.05 && r < 0.4 ? 1 : 0; // peinture écaillée en bordure
        const dull = 0.75 + pits[i] * 0.2;
        const rc = 0.36 + pits[i] * 0.15;
        L.r[i] = paint.r * dull * (1 - r) + r * rc;
        L.g[i] = paint.g * dull * (1 - r) + r * rc * 0.45;
        L.b[i] = paint.b * dull * (1 - r) + r * rc * 0.22;
        if (edge) {
          L.r[i] *= 0.85;
          L.g[i] *= 0.85;
          L.b[i] *= 0.85;
        }
        L.height[i] = (1 - r) * 0.6 + r * pits[i] * 0.4;
        L.rough[i] = 0.45 + r * 0.5;
      }
    }
    return this.pack(size, L, 2.2);
  }

  // ------------------------------------------------------------- alpha (végétation)

  /** Grappe de feuilles avec découpe alpha (cartes de canopée / lierre) : feuilles ombrées, couches sombres au fond. */
  leaves(kind: 'tree' | 'ivy' | 'bush'): THREE.Texture {
    const key = 'leaves:' + kind;
    const hit = this.alphaCache.get(key);
    if (hit) return hit;
    const size = 1024;
    const [c, ctx] = makeCanvas(size);
    const rnd = mulberry32(kind === 'tree' ? 201 : kind === 'ivy' ? 202 : 203);
    ctx.clearRect(0, 0, size, size);
    const count = kind === 'ivy' ? 260 : 420;
    const baseHue = kind === 'tree' ? 78 : kind === 'ivy' ? 92 : 84;
    // Rameaux fins sous les feuilles.
    ctx.strokeStyle = 'hsl(30 25% 16%)';
    for (let i = 0; i < 9; i++) {
      ctx.lineWidth = 2 + rnd() * 3;
      ctx.beginPath();
      ctx.moveTo(size / 2, size / 2);
      const a = rnd() * Math.PI * 2;
      ctx.quadraticCurveTo(size / 2 + Math.cos(a + 0.4) * 200, size / 2 + Math.sin(a + 0.4) * 200, size / 2 + Math.cos(a) * 420, size / 2 + Math.sin(a) * 420);
      ctx.stroke();
    }
    for (let i = 0; i < count; i++) {
      const t = i / count; // fond (sombre) → avant (clair)
      const a = rnd() * Math.PI * 2;
      const d = Math.pow(rnd(), 0.65) * size * 0.44;
      const x = size / 2 + Math.cos(a) * d;
      const y = size / 2 + Math.sin(a) * d;
      const len = (kind === 'ivy' ? 46 : 40) + rnd() * 34;
      const hue = baseHue + (rnd() - 0.5) * 30;
      const light = (10 + t * 22 + rnd() * 10 - (d / size) * 6) * (kind === 'bush' ? 0.72 : 1);
      const sat = 45 + rnd() * 30;
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(a + Math.PI / 2 + (rnd() - 0.5) * 1.4);
      const g = ctx.createLinearGradient(-len * 0.4, 0, len * 0.4, 0);
      g.addColorStop(0, `hsl(${hue} ${sat}% ${light * 0.75}%)`);
      g.addColorStop(0.5, `hsl(${hue} ${sat}% ${light * 1.12}%)`);
      g.addColorStop(1, `hsl(${hue} ${sat}% ${light * 0.85}%)`);
      ctx.fillStyle = g;
      ctx.beginPath();
      if (kind === 'ivy') {
        ctx.moveTo(0, len * 0.5);
        ctx.quadraticCurveTo(-len * 0.7, len * 0.2, -len * 0.45, -len * 0.2);
        ctx.quadraticCurveTo(-len * 0.2, -len * 0.35, 0, -len * 0.55);
        ctx.quadraticCurveTo(len * 0.2, -len * 0.35, len * 0.45, -len * 0.2);
        ctx.quadraticCurveTo(len * 0.7, len * 0.2, 0, len * 0.5);
      } else {
        // Feuille lancéolée dentelée légèrement.
        ctx.moveTo(0, len * 0.55);
        ctx.bezierCurveTo(-len * 0.42, len * 0.25, -len * 0.32, -len * 0.3, 0, -len * 0.6);
        ctx.bezierCurveTo(len * 0.32, -len * 0.3, len * 0.42, len * 0.25, 0, len * 0.55);
      }
      ctx.fill();
      ctx.strokeStyle = `hsla(${hue} 35% ${light + 16}% / 0.55)`;
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.moveTo(0, len * 0.5);
      ctx.lineTo(0, -len * 0.5);
      for (let k = -2; k <= 2; k++) {
        ctx.moveTo(0, k * len * 0.15);
        ctx.lineTo(len * 0.22, k * len * 0.15 - len * 0.12);
        ctx.moveTo(0, k * len * 0.15);
        ctx.lineTo(-len * 0.22, k * len * 0.15 - len * 0.12);
      }
      ctx.stroke();
      // Feuilles mortes / jaunies éparses.
      if (rnd() < 0.05) {
        ctx.fillStyle = 'hsla(40 50% 35% / 0.6)';
        ctx.fill();
      }
      ctx.restore();
    }
    const t = this.toTexture(c, true);
    t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
    this.alphaCache.set(key, t);
    return t;
  }

  /** Carte d'herbes hautes : dizaines de brins fins peints, base sombre, pointes sèches. */
  grassCard(): THREE.Texture {
    const hit = this.alphaCache.get('grassCard');
    if (hit) return hit;
    const w = 512;
    const h = 512;
    const [c, ctx] = makeCanvas(w);
    const rnd = mulberry32(401);
    ctx.clearRect(0, 0, w, h);
    for (let i = 0; i < 150; i++) {
      const x0 = w * 0.1 + rnd() * w * 0.8;
      const len = h * (0.45 + rnd() * 0.53);
      const bend = (rnd() - 0.5) * w * 0.35;
      const bw = 3 + rnd() * 5;
      const dry = rnd();
      const g = ctx.createLinearGradient(0, h, 0, h - len);
      g.addColorStop(0, 'hsl(80 35% 9%)');
      g.addColorStop(0.45, `hsl(${75 + rnd() * 15} ${35 + rnd() * 20}% ${20 + rnd() * 10}%)`);
      g.addColorStop(1, dry < 0.12 ? `hsl(52 45% ${44 + rnd() * 12}%)` : `hsl(${82 + rnd() * 22} ${55 + rnd() * 20}% ${30 + rnd() * 16}%)`);
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.moveTo(x0 - bw, h);
      ctx.quadraticCurveTo(x0 - bw * 0.5 + bend * 0.3, h - len * 0.6, x0 + bend, h - len);
      ctx.quadraticCurveTo(x0 + bw * 0.5 + bend * 0.3, h - len * 0.6, x0 + bw, h);
      ctx.fill();
      // Épis sur certaines tiges.
      if (rnd() < 0.12) {
        ctx.fillStyle = 'hsl(45 40% 52%)';
        ctx.beginPath();
        ctx.ellipse(x0 + bend, h - len + 12, 4, 16, bend * 0.004, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    const t = this.toTexture(c, true);
    t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
    this.alphaCache.set('grassCard', t);
    return t;
  }

  /** Couvre-sol : feuilles mortes, mousse, petites plantes (posé à plat). */
  litter(): THREE.Texture {
    const hit = this.alphaCache.get('litter');
    if (hit) return hit;
    const size = 512;
    const [c, ctx] = makeCanvas(size);
    const rnd = mulberry32(402);
    ctx.clearRect(0, 0, size, size);
    // Halo de mousse/terre diffus
    const rg = ctx.createRadialGradient(size / 2, size / 2, 10, size / 2, size / 2, size / 2);
    rg.addColorStop(0, 'hsla(70 35% 16% / 0.85)');
    rg.addColorStop(0.6, 'hsla(60 30% 14% / 0.5)');
    rg.addColorStop(1, 'hsla(60 30% 14% / 0)');
    ctx.fillStyle = rg;
    ctx.fillRect(0, 0, size, size);
    for (let i = 0; i < 140; i++) {
      const a = rnd() * Math.PI * 2;
      const d = Math.pow(rnd(), 0.8) * size * 0.42;
      ctx.save();
      ctx.translate(size / 2 + Math.cos(a) * d, size / 2 + Math.sin(a) * d);
      ctx.rotate(rnd() * 6.28);
      const len = 10 + rnd() * 20;
      const r = rnd();
      ctx.fillStyle = r < 0.35 ? `hsl(${25 + rnd() * 20} ${35 + rnd() * 25}% ${16 + rnd() * 16}%)` : r < 0.85 ? `hsl(${80 + rnd() * 20} 35% ${16 + rnd() * 12}%)` : 'hsl(45 30% 40%)';
      ctx.beginPath();
      ctx.ellipse(0, 0, len * 0.4, len, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
    const t = this.toTexture(c, true);
    t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
    this.alphaCache.set('litter', t);
    return t;
  }

  /** Liane pendante : tiges + feuilles le long, s'amenuisant vers le bas. */
  vine(): THREE.Texture {
    const hit = this.alphaCache.get('vine');
    if (hit) return hit;
    const w = 256;
    const h = 1024;
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const ctx = c.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D indisponible');
    const rnd = mulberry32(403);
    for (let s = 0; s < 4; s++) {
      const x0 = w * (0.2 + rnd() * 0.6);
      const len = h * (0.55 + rnd() * 0.45);
      ctx.strokeStyle = 'hsl(60 25% 18%)';
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(x0, 0);
      for (let y = 0; y < len; y += 20) ctx.lineTo(x0 + Math.sin(y * 0.02 + s) * 18, y);
      ctx.stroke();
      for (let y = 6; y < len; y += 9 + rnd() * 10) {
        const x = x0 + Math.sin(y * 0.02 + s) * 18;
        const lsz = (14 + rnd() * 12) * (1 - (y / len) * 0.5);
        ctx.save();
        ctx.translate(x, y);
        ctx.rotate((rnd() - 0.5) * 2.4);
        ctx.fillStyle = `hsl(${80 + rnd() * 25} ${35 + rnd() * 20}% ${16 + rnd() * 18}%)`;
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.bezierCurveTo(-lsz * 0.6, lsz * 0.3, -lsz * 0.4, lsz, 0, lsz * 1.2);
        ctx.bezierCurveTo(lsz * 0.4, lsz, lsz * 0.6, lsz * 0.3, 0, 0);
        ctx.fill();
        ctx.restore();
      }
    }
    const t = this.toTexture(c, true);
    t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
    this.alphaCache.set('vine', t);
    return t;
  }

  /** Fronde de fougère (tige centrale + folioles) avec découpe alpha. */
  fern(): THREE.Texture {
    const hit = this.alphaCache.get('fern');
    if (hit) return hit;
    const w = 256;
    const h = 512;
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const ctx = c.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D indisponible');
    const rnd = mulberry32(301);
    ctx.strokeStyle = 'hsl(85 40% 22%)';
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.moveTo(w / 2, h);
    ctx.lineTo(w / 2, 8);
    ctx.stroke();
    for (let y = h - 30; y > 12; y -= 11) {
      const t = 1 - y / h;
      const len = (w * 0.46) * Math.sin(Math.min(1, (1 - t) * 1.25) * Math.PI * 0.95) + 6;
      for (const side of [-1, 1]) {
        ctx.save();
        ctx.translate(w / 2, y);
        ctx.rotate(side * (1.15 - t * 0.3));
        ctx.fillStyle = `hsl(${92 + rnd() * 18} ${55 + rnd() * 18}% ${26 + rnd() * 14}%)`;
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.quadraticCurveTo(len * 0.12 * side, -len * 0.5, 0, -len);
        ctx.quadraticCurveTo(-len * 0.12 * side, -len * 0.5, 0, 0);
        ctx.fill();
        ctx.restore();
      }
    }
    const t = this.toTexture(c, true);
    t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
    this.alphaCache.set('fern', t);
    return t;
  }

  /** Sprite circulaire doux (particules, halos). */
  softDot(): THREE.Texture {
    const hit = this.alphaCache.get('dot');
    if (hit) return hit;
    const s = 64;
    const [c, ctx] = makeCanvas(s);
    const g = ctx.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2);
    g.addColorStop(0, 'rgba(255,255,255,1)');
    g.addColorStop(0.4, 'rgba(255,255,255,0.45)');
    g.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, s, s);
    const t = new THREE.CanvasTexture(c);
    t.colorSpace = THREE.SRGBColorSpace;
    this.alphaCache.set('dot', t);
    return t;
  }

  /** Anneau doux (ondes sonores du mode écoute). */
  ring(): THREE.Texture {
    const hit = this.alphaCache.get('ring');
    if (hit) return hit;
    const s = 128;
    const [c, ctx] = makeCanvas(s);
    const g = ctx.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2);
    g.addColorStop(0, 'rgba(255,255,255,0)');
    g.addColorStop(0.72, 'rgba(255,255,255,0)');
    g.addColorStop(0.86, 'rgba(255,255,255,1)');
    g.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, s, s);
    const t = new THREE.CanvasTexture(c);
    t.colorSpace = THREE.SRGBColorSpace;
    this.alphaCache.set('ring', t);
    return t;
  }

  /** Dégradé vertical doux pour les rais de lumière. */
  shaftGradient(): THREE.Texture {
    const hit = this.alphaCache.get('shaft');
    if (hit) return hit;
    const c = document.createElement('canvas');
    c.width = 64;
    c.height = 256;
    const ctx = c.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D indisponible');
    for (let x = 0; x < 64; x++) {
      const fx = Math.sin((x / 63) * Math.PI);
      const g = ctx.createLinearGradient(0, 0, 0, 256);
      g.addColorStop(0, `rgba(255,255,255,${0.9 * fx})`);
      g.addColorStop(0.6, `rgba(255,255,255,${0.35 * fx})`);
      g.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.fillStyle = g;
      ctx.fillRect(x, 0, 1, 256);
    }
    const t = new THREE.CanvasTexture(c);
    t.colorSpace = THREE.SRGBColorSpace;
    this.alphaCache.set('shaft', t);
    return t;
  }

  /**
   * Panneau peint (texte vectoriel rendu en haute définition dans un canvas),
   * vieilli par des taches et des éclats de peinture.
   */
  sign(key: string, lines: string[], o: { bg: string; fg: string; w?: number; h?: number; weight?: number }): THREE.Texture {
    const hit = this.alphaCache.get('sign:' + key);
    if (hit) return hit;
    const w = o.w ?? 1024;
    const h = o.h ?? 256;
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const ctx = c.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D indisponible');
    ctx.fillStyle = o.bg;
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = o.fg;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    let size = Math.floor((h * 0.62) / lines.length);
    const font = (px: number) => `${o.weight ?? 700} ${px}px "Inter", "Segoe UI", Helvetica, Arial, sans-serif`;
    ctx.font = font(size);
    // Réduit la police jusqu'à ce que la ligne la plus longue tienne (marges de 6 %).
    const widest = () => Math.max(...lines.map((l) => ctx.measureText(l).width));
    while (size > 8 && widest() > w * 0.88) {
      size -= 2;
      ctx.font = font(size);
    }
    lines.forEach((l, i) => ctx.fillText(l, w / 2, (h / lines.length) * (i + 0.5)));
    // Usure : coulures, taches, éclats.
    const rnd = mulberry32(key.length * 97 + w);
    const k = h / 256;
    for (let i = 0; i < 140; i++) {
      ctx.fillStyle = `rgba(${40 + rnd() * 40},${30 + rnd() * 25},${20 + rnd() * 15},${0.03 + rnd() * 0.1})`;
      const r = (2 + rnd() * 14) * k;
      ctx.beginPath();
      ctx.arc(rnd() * w, rnd() * h, r, 0, Math.PI * 2);
      ctx.fill();
    }
    for (let i = 0; i < 24; i++) {
      ctx.fillStyle = 'rgba(60,40,25,0.25)';
      const x = rnd() * w;
      ctx.fillRect(x, rnd() * h * 0.5, 1 + rnd() * 3, h * (0.2 + rnd() * 0.6));
    }
    const t = new THREE.CanvasTexture(c);
    t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = 8;
    this.alphaCache.set('sign:' + key, t);
    return t;
  }

  /** Grillage en losanges (alpha) pour clôtures et portails. */
  chainLink(): THREE.Texture {
    const hit = this.alphaCache.get('chain');
    if (hit) return hit;
    const s = 128;
    const c = document.createElement('canvas');
    c.width = c.height = s;
    const ctx = c.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D indisponible');
    ctx.clearRect(0, 0, s, s);
    ctx.strokeStyle = '#b8b4aa';
    ctx.lineWidth = 5;
    for (let k = -1; k <= 1; k++) {
      ctx.beginPath();
      ctx.moveTo(k * s, 0);
      ctx.lineTo(k * s + s, s);
      ctx.moveTo(k * s + s, 0);
      ctx.lineTo(k * s, s);
      ctx.stroke();
    }
    const t = new THREE.CanvasTexture(c);
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = 8;
    this.alphaCache.set('chain', t);
    return t;
  }

  // ------------------------------------------------------------- matériaux

  /** Matériau standard PBR prêt à l'emploi pour une surface. */
  material(name: SurfaceName, opts: Omit<THREE.MeshStandardMaterialParameters, 'normalScale'> & { normalScale?: number } = {}): THREE.MeshStandardMaterial {
    const set = this.get(name);
    const { normalScale = 1, ...rest } = opts;
    return new THREE.MeshStandardMaterial({
      map: set.map,
      normalMap: set.normalMap,
      roughnessMap: set.roughnessMap,
      normalScale: new THREE.Vector2(normalScale, normalScale),
      roughness: 1,
      metalness: 0,
      ...rest,
    });
  }

  rustMaterial(color: THREE.ColorRepresentation, metalness = 0.35): THREE.MeshStandardMaterial {
    const set = this.rustedPaint(color);
    return new THREE.MeshStandardMaterial({
      map: set.map,
      normalMap: set.normalMap,
      roughnessMap: set.roughnessMap,
      roughness: 1,
      metalness,
    });
  }
}

// ---------------------------------------------------------------------------
// UV en mètres
// ---------------------------------------------------------------------------

/**
 * Projection « box » : chaque face reçoit des UV proportionnelles à sa taille
 * réelle (1 répétition = `tile` mètres). Évite tout étirement de texture.
 */
export function applyBoxUV(geo: THREE.BufferGeometry, tile = 2, offsetX = 0, offsetZ = 0): THREE.BufferGeometry {
  const pos = geo.getAttribute('position');
  const nor = geo.getAttribute('normal');
  const uv = geo.getAttribute('uv') as THREE.BufferAttribute | undefined;
  if (!uv || !nor) return geo;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i) + offsetX;
    const y = pos.getY(i);
    const z = pos.getZ(i) + offsetZ;
    const ax = Math.abs(nor.getX(i));
    const ay = Math.abs(nor.getY(i));
    const az = Math.abs(nor.getZ(i));
    let u: number;
    let v: number;
    if (ay >= ax && ay >= az) {
      u = x;
      v = z;
    } else if (ax >= az) {
      u = z;
      v = y;
    } else {
      u = x;
      v = y;
    }
    uv.setXY(i, u / tile, v / tile);
  }
  uv.needsUpdate = true;
  return geo;
}
