# Dernier Passage

Jeu 3D de survie et d'infiltration à la 3e personne, dans une ville abandonnée que la nature a reprise.
Rendu HD en temps réel avec Three.js (WebGL2). Tout est procédural : textures, modèles, animations et sons. Aucun asset externe.

> État : **Phases 1 à 3 terminées**. La zone 1 (avenue) est jouable avec 8 infectés (6 rôdeurs, 2 traqueurs aveugles), l'infiltration, le combat, la fouille et le craft.
> Restent à faire : les zones 2 et 3, les objectifs et la victoire, l'ambiance sonore complète (Phase 4), puis le polish et les performances (Phase 5).

### Ce qui marche en Phase 3

- **IA** : patrouille, suspicion, investigation, poursuite, attaque, plus un état « étourdi ». Les rôdeurs voient (cône de vision bloqué par les murs, réduit par l'accroupissement, les hautes herbes et l'obscurité) et entendent. Les traqueurs ne font qu'entendre, mais de loin, et tuent presque d'un coup.
- **Bruit** : pas selon la surface (verre, flaques, gravats), tirs, impacts et objets lancés. Le tout passe par un bus de bruit commun.
- **Combat** : pistolet avec visée, dispersion et tir à la tête ×3 ; tuyau au corps à corps ; Molotov qui enflamme une zone ; bouteille ou brique pour faire diversion ; élimination furtive par derrière (le traqueur demande un surin).
- **Fouille et craft** : 18 objets et 5 caisses. Tab ouvre le sac et ralentit le temps ; les touches 1 à 5 fabriquent ou utilisent un objet.
- **Mode écoute** (V) : l'image passe en monochrome et les infectés proches apparaissent à travers les murs.
- **Mort et reprise** au dernier point de passage, inventaire compris.

## Lancement rapide (PC)

Prérequis : [Node.js](https://nodejs.org) 18 ou plus récent, et un navigateur récent (Chrome, Edge ou Firefox) avec l'accélération matérielle activée.

```bash
cd dernier-passage
npm install
npm run dev        # http://localhost:5173
```

Version optimisée :

```bash
npm run build      # vérification TypeScript + bundle dans dist/
npm run preview    # http://localhost:4173
```

Cliquer sur **Jouer** verrouille la souris (Pointer Lock). **Échap** met le jeu en pause.

## Contrôles (AZERTY par défaut, QWERTY dans Options)

| Action | Touche |
|---|---|
| Se déplacer | Z Q S D (ou flèches) |
| Sprinter / s'accroupir | Maj / C (ou Ctrl) |
| Viser / tirer | Clic droit / clic gauche |
| Lampe torche | F |
| Ramasser, fouiller, élimination furtive | E |
| Enjamber un obstacle bas / esquiver | Espace |
| Recharger | R |
| Lancer (bouteille, brique) | G |
| Changer d'outil | A en AZERTY (Q en QWERTY), molette, 1 2 3 |
| Sac et fabrication (ralentit le temps) | Tab, puis 1 à 5 |
| Mode écoute | V (maintenir) |
| Pause | Échap |
| *Debug* | F8 : changer d'atmosphère · F9 : voir les collisions · F10 : panneau de stats |

Les touches suivent leur position physique (`KeyboardEvent.code`), donc ZQSD fonctionne directement sur un clavier AZERTY.
Le réglage AZERTY/QWERTY change les lettres affichées dans l'interface. En QWERTY, l'outil se change avec Q ; en AZERTY avec A, puisque Q sert à se déplacer.
Préférez **C** à Ctrl pour vous accroupir : Ctrl+Z, Ctrl+W, etc. restent des raccourcis du navigateur.

## Qualité graphique

| Préréglage | Ratio de pixels | Ombres | Végétation | Bloom | MSAA |
|---|---|---|---|---|---|
| Élevée | ≤ 2 | 4096 | 100 % | oui | 4× |
| Moyenne | ≤ 1,5 | 2048 | 65 % | oui | 4× |
| Performance | 1 | 1024 | 35 % | non | 2× |

La densité de végétation et la résolution des textures s'appliquent au prochain chargement de la page.

## Architecture

```
src/
  main.ts                    cycle de vie : chargement → menu panoramique → jeu ⇄ pause
  core/
    Engine.ts                renderer HD (sRGB, ACES, PCFSoft), EffectComposer MSAA + bloom + étalonnage/vignette, dt plafonné
    InputManager.ts          clavier/souris, Pointer Lock, libellés AZERTY/QWERTY
    AudioEngine.ts           Web Audio procédural : réverbération, spatialisation, pas, armes, voix
    Settings.ts              réglages persistants + préréglages de qualité
  rendering/
    TextureFactory.ts        textures PBR procédurales (albedo + normal + roughness), UV en mètres
    Environment.ts           ciel en shader, soleil doré, brouillard, env map PMREM, spores GPU, rais de lumière, 3 atmosphères
    ModelBuilders.ts         squelette humanoïde articulé + animation procédurale, survivant, rôdeur, traqueur,
                             voitures, bus, immeubles en ruine, herbes/fougères/arbres/lierre (vent dans le shader)
  world/
    LevelBuilder.ts          zone 1 « Avenue » ; décor fusionné par matériau, végétation en InstancedMesh
    Physics.ts               boîtes orientées + cylindres, grille spatiale, résolution de collisions, raycasts, hautes herbes, surfaces
  gameplay/
    PlayerController.ts      contrôleur 3e personne, caméra à ressort anti-collision, zoom de visée, lampe
    EnemyAI.ts               machine à états, perception, archétypes, hitbox
    CombatSystem.ts          armes, projectiles, feu, éliminations, particules
    InventoryCrafting.ts     inventaire, recettes, objets au sol
    ObjectiveManager.ts      statistiques de partie (Phase 4)
  ui/
    UIManager.ts, HUD.ts, Menus.ts, styles.css   (SVG + polices système, aucune police bitmap)
```

## Choix techniques

- **Netteté** : `antialias` + render target HalfFloat multi-échantillonné. Le MSAA reste donc actif malgré le post-processing. Anisotropie maximale et mipmaps sur toutes les textures.
- **Textures** : bruit fractal périodique, donc raccord parfait. La normal map est dérivée de la carte de hauteur, et la projection « box » en mètres garde une densité de texels constante.
- **Ombres** : le frustum (48 m) suit le joueur et se cale sur la grille de texels, ce qui supprime le scintillement.
- **Performance** : le décor statique est fusionné par matériau. Herbes, fougères, feuillage, lierre, briques et gravats passent par `InstancedMesh`. Les spores et le vent sont animés entièrement sur GPU. Aucune allocation dans les requêtes physiques.
