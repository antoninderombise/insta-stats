/**
 * IA des infectés — machine à états finis.
 * Phase 2 : définition des états et des archétypes (perception).
 * Phase 3 : perception (vue/ouïe), patrouille, investigation du bruit,
 * poursuite et attaque.
 */

export enum AIState {
  Patrol = 'patrouille',
  Suspicious = 'suspicion',
  Investigate = 'investigation',
  Chase = 'poursuite',
  Attack = 'attaque',
  Stunned = 'etourdi',
  Dead = 'mort',
}

export interface Archetype {
  name: string;
  /** Portée de vue en mètres (0 = aveugle). */
  sightRange: number;
  /** Demi-angle du cône de vision (radians). */
  sightFov: number;
  /** Multiplicateur de portée auditive. */
  hearing: number;
  walkSpeed: number;
  runSpeed: number;
  health: number;
  damage: number;
}

export const ARCHETYPES = {
  runner: { name: 'Rôdeur', sightRange: 16, sightFov: 1.0, hearing: 1, walkSpeed: 1.1, runSpeed: 5.0, health: 60, damage: 18 },
  stalker: { name: 'Traqueur', sightRange: 0, sightFov: 0, hearing: 2.4, walkSpeed: 0.9, runSpeed: 3.6, health: 140, damage: 100 },
} satisfies Record<string, Archetype>;
