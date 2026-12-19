/**
 * Inventaire et fabrication rapide.
 * Phase 2 : modèle de données (ressources, objets, recettes).
 * Phase 3 : ramassage, sac de craft (Tab, ralenti), consommation.
 */

export type Resource = 'rag' | 'alcohol' | 'scrap' | 'ammo' | 'brick' | 'bottle';
export type Craftable = 'medkit' | 'molotov' | 'arrows' | 'shiv';

export interface Recipe {
  id: Craftable;
  label: string;
  cost: Partial<Record<Resource, number>>;
  /** Nombre d'unités produites. */
  yields: number;
}

export const RECIPES: Recipe[] = [
  { id: 'medkit', label: 'Kit de soin', cost: { rag: 1, alcohol: 1 }, yields: 1 },
  { id: 'molotov', label: 'Cocktail Molotov', cost: { rag: 1, alcohol: 1, bottle: 1 }, yields: 1 },
  { id: 'arrows', label: 'Munitions', cost: { scrap: 2 }, yields: 4 },
  { id: 'shiv', label: 'Surin', cost: { scrap: 1, rag: 1 }, yields: 1 },
];

export class Inventory {
  readonly resources: Record<Resource, number> = { rag: 0, alcohol: 0, scrap: 0, ammo: 0, brick: 0, bottle: 0 };
  readonly items: Record<Craftable, number> = { medkit: 0, molotov: 0, arrows: 0, shiv: 0 };

  canCraft(r: Recipe): boolean {
    return (Object.entries(r.cost) as [Resource, number][]).every(([k, n]) => this.resources[k] >= n);
  }

  craft(r: Recipe): boolean {
    if (!this.canCraft(r)) return false;
    for (const [k, n] of Object.entries(r.cost) as [Resource, number][]) this.resources[k] -= n;
    this.items[r.id] += r.yields;
    return true;
  }
}
