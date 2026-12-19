/**
 * Combat : tir (hitbox tête/corps, critiques), corps-à-corps, éliminations
 * furtives, objets lancés (brique/bouteille), cocktail Molotov.
 * Phase 3 — ce fichier définit les constantes d'équilibrage partagées.
 */

export const COMBAT = {
  pistolDamage: 34,
  headshotMultiplier: 3,
  pistolRange: 60,
  pistolSpread: 0.012,
  meleeDamage: 25,
  meleeRange: 1.6,
  /** Rayon (m) auquel un coup de feu alerte les ennemis. */
  gunshotNoise: 38,
  throwNoise: 14,
} as const;
