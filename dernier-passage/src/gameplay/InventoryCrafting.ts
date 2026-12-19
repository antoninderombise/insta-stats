/**
 * Inventaire, fabrication rapide et objets à ramasser.
 *
 * Ressources : chiffons, alcool, pièces métalliques, munitions, bouteilles,
 * briques. Fabrication : kit de soin, cocktail Molotov, munitions, surin.
 * Les caisses se fouillent avec [E] et les objets au sol se ramassent.
 */
import * as THREE from 'three';
import { buildPickupModel, type PickupKind } from '../rendering/ModelBuilders';
import { mulberry32, type TextureFactory } from '../rendering/TextureFactory';

export type Resource = PickupKind;
export type Craftable = 'medkit' | 'molotov' | 'ammo' | 'shiv';

export interface Recipe {
  id: Craftable;
  label: string;
  cost: Partial<Record<Resource, number>>;
  yields: number;
}

export const RECIPES: Recipe[] = [
  { id: 'medkit', label: 'Kit de soin', cost: { rag: 1, alcohol: 1 }, yields: 1 },
  { id: 'molotov', label: 'Cocktail Molotov', cost: { rag: 1, alcohol: 1, bottle: 1 }, yields: 1 },
  { id: 'ammo', label: 'Munitions (×4)', cost: { scrap: 2 }, yields: 4 },
  { id: 'shiv', label: 'Surin', cost: { scrap: 1, rag: 1 }, yields: 1 },
];

export const RESOURCE_LABELS: Record<Resource, string> = {
  rag: 'Chiffon',
  alcohol: 'Alcool',
  scrap: 'Pièces métalliques',
  ammo: 'Munitions',
  bottle: 'Bouteille',
  brick: 'Brique',
};

export const MAX_STACK: Record<Resource, number> = { rag: 6, alcohol: 6, scrap: 8, ammo: 36, bottle: 3, brick: 3 };

export class Inventory {
  readonly resources: Record<Resource, number> = { rag: 0, alcohol: 0, scrap: 0, ammo: 0, bottle: 0, brick: 0 };
  readonly items: Record<Exclude<Craftable, 'ammo'>, number> = { medkit: 0, molotov: 0, shiv: 0 };

  reset(): void {
    for (const k of Object.keys(this.resources) as Resource[]) this.resources[k] = 0;
    this.items.medkit = this.items.molotov = this.items.shiv = 0;
    this.resources.ammo = 6;
    this.resources.brick = 1;
  }

  /** Ajoute en respectant la limite ; renvoie la quantité réellement prise. */
  add(r: Resource, n: number): number {
    const before = this.resources[r];
    this.resources[r] = Math.min(MAX_STACK[r], before + n);
    return this.resources[r] - before;
  }

  canCraft(r: Recipe): boolean {
    if (r.id === 'ammo' && this.resources.ammo >= MAX_STACK.ammo) return false;
    return (Object.entries(r.cost) as [Resource, number][]).every(([k, n]) => this.resources[k] >= n);
  }

  craft(r: Recipe): boolean {
    if (!this.canCraft(r)) return false;
    for (const [k, n] of Object.entries(r.cost) as [Resource, number][]) this.resources[k] -= n;
    if (r.id === 'ammo') this.add('ammo', r.yields);
    else this.items[r.id] += r.yields;
    return true;
  }
}

// ---------------------------------------------------------------------------
// Objets du monde
// ---------------------------------------------------------------------------

export interface LootSpawn {
  pos: THREE.Vector3;
  kind: PickupKind | 'crate';
  amount?: number;
}

export interface LootEntry {
  pos: THREE.Vector3;
  kind: PickupKind | 'crate';
  amount: number;
  taken: boolean;
  model: THREE.Object3D | null;
  glint: THREE.Sprite;
}

export class LootManager {
  readonly entries: LootEntry[] = [];
  private readonly glintMat: THREE.SpriteMaterial;
  private readonly rnd = mulberry32(77);
  private t = 0;

  constructor(
    private readonly scene: THREE.Scene,
    private readonly tex: TextureFactory,
  ) {
    this.glintMat = new THREE.SpriteMaterial({
      map: tex.softDot(),
      color: 0xffe6b0,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
  }

  add(spawns: LootSpawn[]): void {
    for (const s of spawns) {
      let model: THREE.Object3D | null = null;
      if (s.kind !== 'crate') {
        model = buildPickupModel(s.kind, this.tex);
        model.position.copy(s.pos);
        model.rotation.y = this.rnd() * Math.PI * 2;
        if (s.kind === 'bottle' || s.kind === 'alcohol') {
          // Bouteille couchée
          model.rotation.z = Math.PI / 2;
          model.position.y += 0.035;
        }
        model.traverse((o) => (o.castShadow = true));
        this.scene.add(model);
      }
      const glint = new THREE.Sprite(this.glintMat);
      glint.position.copy(s.pos).y += s.kind === 'crate' ? 0.75 : 0.18;
      glint.scale.setScalar(0.25);
      this.scene.add(glint);
      this.entries.push({ pos: s.pos.clone(), kind: s.kind, amount: s.amount ?? 1, taken: false, model, glint });
    }
  }

  /** Objet le plus proche, à portée et à peu près devant le joueur. */
  nearest(pos: THREE.Vector3, yaw: number): LootEntry | null {
    let best: LootEntry | null = null;
    let bestScore = Infinity;
    const fx = Math.sin(yaw);
    const fz = Math.cos(yaw);
    for (const e of this.entries) {
      if (e.taken) continue;
      const dx = e.pos.x - pos.x;
      const dz = e.pos.z - pos.z;
      const d = Math.hypot(dx, dz);
      const reach = e.kind === 'crate' ? 1.5 : 1.25;
      if (d > reach || Math.abs(e.pos.y - pos.y) > 1.2) continue;
      const facing = d > 0.2 ? (dx * fx + dz * fz) / d : 1;
      if (facing < -0.2) continue;
      const score = d - facing * 0.5;
      if (score < bestScore) {
        bestScore = score;
        best = e;
      }
    }
    return best;
  }

  label(e: LootEntry): string {
    return e.kind === 'crate' ? 'Fouiller la caisse' : `Ramasser : ${RESOURCE_LABELS[e.kind]}`;
  }

  /** Prend l'objet ; renvoie le texte du butin (null si inventaire plein). */
  take(e: LootEntry, inv: Inventory): { text: string; count: number } | null {
    const gained: string[] = [];
    let count = 0;
    if (e.kind === 'crate') {
      const table: [Resource, number, number][] = [
        ['rag', 1, 0.75],
        ['alcohol', 1, 0.6],
        ['scrap', 2, 0.65],
        ['ammo', 4, 0.55],
        ['bottle', 1, 0.35],
      ];
      for (const [r, n, p] of table) {
        if (this.rnd() < p) {
          const got = inv.add(r, n);
          if (got > 0) {
            gained.push(`${RESOURCE_LABELS[r]} ×${got}`);
            count += got;
          }
        }
      }
      if (gained.length === 0) {
        const got = inv.add('rag', 1);
        gained.push(got ? 'Chiffon ×1' : 'Rien d’utile');
        count += got;
      }
    } else {
      const got = inv.add(e.kind, e.amount);
      if (got === 0) return null;
      gained.push(`${RESOURCE_LABELS[e.kind]} ×${got}`);
      count += got;
    }
    e.taken = true;
    e.glint.visible = false;
    if (e.model) this.scene.remove(e.model);
    return { text: gained.join(' · '), count };
  }

  update(dt: number): void {
    this.t += dt;
    const k = 0.18 + 0.12 * Math.sin(this.t * 3);
    for (const e of this.entries) if (!e.taken) e.glint.scale.setScalar(k);
  }
}
