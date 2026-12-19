# Dernier Passage

Jeu 3D de survie et d'infiltration à la 3e personne, dans une ville abandonnée que la nature a reprise.
Rendu HD en temps réel avec Three.js (WebGL2). Tout est procédural : textures, modèles, animations et sons. Aucun asset externe.

> État : **Phases 1 à 5 terminées**. La partie se joue du début à la fin : trois zones, des objectifs, des points de passage, un siège final, l'extraction et l'écran de victoire. Le décor est envahi par une végétation dense (herbes peintes, fougères, buissons, lianes, grands arbres) dans une ambiance de forêt verte et brumeuse.
> Reste la Phase 5 : polish, performances et tests.

### Déroulement d'une partie

1. **L'avenue envahie** (zone 1) : traverser la rue jusqu'au parking, au sud, entre 8 infectés.
2. **Le parking** (zone 2) : un niveau couvert plongé dans le noir, avec la lampe torche et le plafond effondré par endroits. Le rideau de la sortie est fermé : il faut trouver le local technique et démarrer le groupe électrogène. Les néons se rallument, le rideau se lève lentement, et le bruit du moteur attire les infectés vers le local. C'est le moment de filer vers la sortie.
3. **La cour de l'hôpital** (zone 3) : un poste de triage militaire abandonné dans la brume, avec tentes, sacs de sable, ambulances et fontaine envahie d'herbes. À la radio du poste de commandement, on appelle les secours. Il faut ensuite tenir 45 secondes pendant que trois vagues sortent de l'hôpital. Le portail est s'ouvre alors sur le camion d'extraction.

Il y a quatre points de passage : le départ, l'entrée du parking, la cour et la radio. À la reprise, l'inventaire, l'état de la mission et les infectés des zones restantes sont restaurés.

### Systèmes de jeu

- **IA** : patrouille, suspicion, investigation, poursuite, attaque, plus un état « étourdi ». Les rôdeurs voient (cône de vision bloqué par les murs, réduit par l'accroupissement, les hautes herbes et l'obscurité) et entendent. Les traqueurs ne font qu'entendre, mais de loin, et tuent presque d'un coup. Les infectés éloignés du joueur sont mis en veille (ni IA ni rendu).
- **Bruit** : pas selon la surface (verre, flaques, gravats), tirs, impacts et objets lancés. Le tout passe par un bus de bruit commun, que le groupe électrogène utilise aussi.
- **Combat** : pistolet avec visée, dispersion et tir à la tête ×3 ; tuyau au corps à corps ; Molotov qui enflamme une zone ; bouteille ou brique pour faire diversion ; élimination furtive par derrière (le traqueur demande un surin).
- **Fouille et craft** : une quarantaine d'objets et 10 caisses sur les trois zones. Tab ouvre le sac et ralentit le temps ; les touches 1 à 5 fabriquent ou utilisent un objet.
- **Mode écoute** (V) : l'image passe en monochrome et les infectés proches apparaissent à travers les murs.
- **Son** (Web Audio, 100 % synthétisé) :
  - Ambiances par zone : vent, feuillage, oiseaux et corbeaux dehors ; bourdon grave et gouttes d'eau réverbérées dans le parking.
  - Battements de cœur quand la menace monte ou que la vie baisse, et accord dissonant quand on est repéré.
  - Guitare au menu et à la victoire : cordes pincées (Karplus-Strong), arpège original en la mineur.
  - Bruits de mission : groupe électrogène et moteur du camion spatialisés, rideau métallique, radio, portail, klaxon.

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
| *Debug* | F8 : forcer une atmosphère (puis retour à l'automatique) · F9 : voir les collisions · F10 : panneau de stats |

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
    AudioEngine.ts           Web Audio procédural : réverbération, spatialisation, ambiances, cœur, guitare, armes, voix
    Settings.ts              réglages persistants + préréglages de qualité
  rendering/
    TextureFactory.ts        textures PBR procédurales (albedo + normal + roughness), UV en mètres
    Environment.ts           ciel en shader, soleil doré, brouillard, env map PMREM, spores GPU, rais de lumière, 5 atmosphères
    ModelBuilders.ts         squelette humanoïde articulé + animation procédurale, survivant, rôdeur, traqueur,
                             voitures, bus, immeubles en ruine, herbes/fougères/arbres/lierre (vent dans le shader)
  world/
    LevelBuilder.ts          3 zones (avenue, parking, hôpital) ; décor fusionné par matériau et par zone, végétation en InstancedMesh
    Physics.ts               boîtes orientées + cylindres, grille spatiale, résolution de collisions, raycasts, hautes herbes, surfaces
  gameplay/
    PlayerController.ts      contrôleur 3e personne, caméra à ressort anti-collision, zoom de visée, lampe
    EnemyAI.ts               machine à états, perception, archétypes, hitbox
    CombatSystem.ts          armes, projectiles, feu, éliminations, particules
    InventoryCrafting.ts     inventaire, recettes, objets au sol
    ObjectiveManager.ts      mission : objectifs, groupe électrogène, radio, siège, extraction, statistiques
  ui/
    UIManager.ts, HUD.ts, Menus.ts, styles.css   (SVG + polices système, aucune police bitmap)
```

## Choix techniques

- **Netteté** : `antialias` + render target HalfFloat multi-échantillonné. Le MSAA reste donc actif malgré le post-processing. Anisotropie maximale et mipmaps sur toutes les textures.
- **Textures** : bruit fractal périodique, donc raccord parfait. La normal map est dérivée de la carte de hauteur, et la projection « box » en mètres garde une densité de texels constante.
- **Ombres** : le frustum (48 m) suit le joueur et se cale sur la grille de texels, ce qui supprime le scintillement.
- **Performance** : le décor statique est fusionné par matériau. Herbes, fougères, feuillage, lierre, briques et gravats passent par `InstancedMesh`. Les spores et le vent sont animés entièrement sur GPU. Aucune allocation dans les requêtes physiques.
