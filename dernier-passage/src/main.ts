/**
 * Point d'entrée : construit le moteur, la scène et gère le cycle de vie
 * (chargement → menu panoramique → jeu ⇄ pause, mort → reprise).
 *
 * Trois zones reliées (avenue, parking, cour de l'hôpital), objectifs,
 * points de passage, siège final et extraction. Outils de debug :
 *   F8  : cycle des atmosphères (avenue / souterrain / hôpital)
 *   F9  : affichage des volumes de collision
 *   F10 : panneau d'informations techniques
 */
import * as THREE from 'three';
import { Engine } from './core/Engine';
import { Settings } from './core/Settings';
import { InputManager, actionLabel } from './core/InputManager';
import { AudioEngine } from './core/AudioEngine';
import { TextureFactory } from './rendering/TextureFactory';
import { Environment, type AtmosphereName } from './rendering/Environment';
import { buildSurvivor, createCharacterMaterials, optimizeRig, windUniforms } from './rendering/ModelBuilders';
import { Physics } from './world/Physics';
import { LevelBuilder, zoneAt } from './world/LevelBuilder';
import { PlayerController } from './gameplay/PlayerController';
import { EnemyManager, NoiseBus } from './gameplay/EnemyAI';
import { CombatSystem, TOOL_LABELS } from './gameplay/CombatSystem';
import { Inventory, LootManager, RECIPES } from './gameplay/InventoryCrafting';
import { newRunStats, ObjectiveManager } from './gameplay/ObjectiveManager';
import { UIManager } from './ui/UIManager';
import type { StealthState } from './ui/HUD';

type GameState = 'loading' | 'menu' | 'playing' | 'paused' | 'ended';

async function boot(): Promise<void> {
  const settings = new Settings();
  const container = document.getElementById('app') as HTMLElement;
  let state: GameState = 'loading';

  const engine = new Engine(container, settings);
  const input = new InputManager(engine.renderer.domElement);
  const audio = new AudioEngine(settings.values.masterVolume);

  const ui = new UIManager(settings, {
    onPlay: () => {
      audio.resume();
      input.requestLock();
    },
  });
  const hud = ui.hud;

  await ui.progress(0.05, 'Génération des textures PBR…');
  const tex = new TextureFactory(engine.renderer, settings.preset.textureSize);
  const surfaces = ['concrete', 'asphalt', 'brickMoss', 'plaster', 'wood', 'dirt', 'bark', 'fabric', 'tiles'] as const;
  for (let i = 0; i < surfaces.length; i++) {
    await ui.progress(0.05 + (i / surfaces.length) * 0.5, `Textures : ${surfaces[i]}…`);
    tex.get(surfaces[i]);
  }

  await ui.progress(0.58, 'Ciel, lumière et atmosphère…');
  const env = new Environment(engine.scene, engine.renderer, tex, settings.preset.shadowMapSize, settings.preset.particles);
  env.setAtmosphere('menu', true);

  await ui.progress(0.66, 'Construction de l’avenue, du parking et de l’hôpital…');
  const physics = new Physics();
  const levelBuilder = new LevelBuilder(engine.scene, physics, tex, env, settings.preset.vegetationDensity);
  const level = levelBuilder.buildWorld();

  await ui.progress(0.8, 'Personnages et infectés…');
  const mats = createCharacterMaterials(tex);
  const survivor = buildSurvivor(mats);
  optimizeRig(survivor);
  engine.scene.add(survivor.root);
  const player = new PlayerController(survivor, input, physics, engine.camera, settings);
  player.spawn(level.spawn, level.spawnYaw);

  const noise = new NoiseBus();
  const enemies = new EnemyManager(engine.scene, mats, tex, physics, audio, player, noise);
  level.zoneEnemies.forEach((defs) => enemies.spawn(defs));
  const inventory = new Inventory();
  inventory.reset();
  const loot = new LootManager(engine.scene, tex);
  loot.add(level.loot);
  const stats = newRunStats();

  const combat = new CombatSystem(engine.scene, engine.camera, player, enemies, physics, inventory, audio, noise, input, tex, {
    hitMarker: (head, kill) => hud.hitMarker(head, kill),
    toast: (t) => hud.toast(t),
    kill: (_e, stealth) => {
      if (stealth) stats.stealthKills++;
      else stats.combatKills++;
    },
  });
  enemies.onKill = (_e, stealth) => {
    if (stealth) stats.stealthKills++;
    else stats.combatKills++;
  };

  player.onFootstep = (surface, loud, radius) => {
    audio.footstep(surface, loud);
    noise.emit(player.position, radius, 'step', true);
  };
  player.onMoveNoise = (r) => noise.emit(player.position, r, 'step', true);
  player.onHurt = () => audio.hurt();

  // Point de passage : position, inventaire et étape de la mission.
  const checkpoint = {
    index: 0,
    resources: { ...inventory.resources },
    items: { ...inventory.items },
  };
  const saveCheckpoint = (index: number) => {
    checkpoint.index = index;
    checkpoint.resources = { ...inventory.resources };
    checkpoint.items = { ...inventory.items };
    hud.checkpoint();
  };
  const mission = new ObjectiveManager({
    level,
    player,
    enemies,
    noise,
    audio,
    setObjective: (t) => hud.setObjective(t, true),
    toast: (t) => hud.toast(t, 4),
    zoneCard: (title, sub) => hud.zoneCard(title, sub),
    checkpoint: saveCheckpoint,
    victory: () => onVictory(),
  });
  let deathTimer = 0;
  player.onDeath = () => {
    deathTimer = 0;
    stats.deaths++;
    setTimeout(() => { if (!player.alive) hud.showDeath(true); }, 1200);
  };
  const respawn = () => {
    hud.showDeath(false);
    Object.assign(inventory.resources, checkpoint.resources);
    Object.assign(inventory.items, checkpoint.items);
    enemies.clear();
    // Infectés des zones restant à traverser (la cour est vidée pendant le siège).
    const cp = level.checkpoints[checkpoint.index];
    const fromZone = zoneAt(cp.pos.x, cp.pos.z);
    level.zoneEnemies.forEach((defs, z) => {
      if (z >= fromZone && checkpoint.index < 3) enemies.spawn(defs);
    });
    combat.reset();
    player.spawn(cp.pos, cp.yaw);
    mission.reset(checkpoint.index);
    closeBag();
  };
  mission.reset(0);

  await ui.progress(0.94, 'Compilation des shaders…');
  engine.warmup();

  // ------------------------------------------------------------------ état
  const debug = { colliders: null as THREE.Object3D | null };
  const atmoCycle: AtmosphereName[] = ['avenue', 'underground', 'parkingLit', 'hospital'];
  const darknessOf: Record<AtmosphereName, number> = { avenue: 0, menu: 0, underground: 0.85, parkingLit: 0.35, hospital: 0.15 };
  let atmoOverride: AtmosphereName | null = null;
  let currentAtmo: AtmosphereName = 'menu';
  let currentZone = -1;
  const zoneNames = ['Avenue', 'Parking', 'Hôpital'];
  /** Atmosphère, obscurité, réverbération et zones visibles selon la position. */
  const updateZone = (force = false) => {
    const p = player.position;
    const zone = zoneAt(p.x, p.z);
    const atmo: AtmosphereName = atmoOverride ?? (zone === 0 ? 'avenue' : zone === 1 ? (mission.power > 0.5 ? 'parkingLit' : 'underground') : 'hospital');
    if (atmo !== currentAtmo || force) {
      currentAtmo = atmo;
      env.setAtmosphere(atmo);
      enemies.darkness = darknessOf[atmo];
    }
    if (zone !== currentZone || force) {
      currentZone = zone;
      audio.setReverb(zone === 1 ? 0.85 : zone === 2 ? 0.35 : 0.25);
      audio.setAmbience(zone === 1 ? 0 : 1);
      // On ne dessine que la zone courante et ses voisines.
      level.zones.forEach((root, i) => (root.visible = Math.abs(i - zone) <= 1));
    }
  };
  let victoryTime = 0;
  const onVictory = () => {
    state = 'ended';
    victoryTime = (performance.now() - stats.startTime) / 1000;
    input.enabled = false;
    hud.show(false);
    audio.setMusic(0.75);
    env.setAtmosphere('menu');
    setTimeout(() => {
      input.exitLock();
      hud.showVictory(
        { time: victoryTime, stealth: stats.stealthKills, combat: stats.combatKills, resources: stats.resourcesFound, deaths: stats.deaths },
        () => location.reload(),
      );
    }, 1800);
  };

  const enterMenu = (paused: boolean) => {
    state = paused ? 'paused' : 'menu';
    ui.menus.show(paused);
    hud.show(false);
    input.enabled = false;
    engine.timeScale = paused ? 0 : 1;
    if (!paused) {
      env.setAtmosphere('menu');
      currentAtmo = 'menu';
      level.zones.forEach((root, i) => (root.visible = i === 0));
      audio.setMusic(0.7);
    } else audio.setMusic(0.35);
  };

  let started = false;
  const enterPlay = () => {
    if (!started) {
      started = true;
      stats.startTime = performance.now();
    }
    state = 'playing';
    ui.menus.hide();
    hud.show(true);
    input.enabled = true;
    engine.timeScale = hud.bagOpen ? 0.35 : 1;
    audio.setMusic(0);
    updateZone(true);
  };

  input.onLockChange((locked) => {
    if (state === 'ended') return;
    if (locked) enterPlay();
    else if (state === 'playing') enterMenu(true);
  });
  input.onPause(() => {
    if (state !== 'playing') return;
    if (hud.bagOpen) closeBag();
    else input.exitLock();
  });

  // ------------------------------------------------------------------ sac de craft
  function closeBag(): void {
    hud.showBag(false, inventory);
    if (state === 'playing') engine.timeScale = 1;
  }
  const toggleBag = () => {
    if (hud.bagOpen) closeBag();
    else if (player.alive) {
      hud.showBag(true, inventory);
      engine.timeScale = 0.35;
    }
  };

  window.addEventListener('keydown', (e) => {
    if (state !== 'playing') return;
    if (hud.bagOpen && /^Digit[1-5]$/.test(e.code)) {
      const i = Number(e.code.slice(5)) - 1;
      if (i < RECIPES.length) {
        if (inventory.craft(RECIPES[i])) {
          audio.craft();
          hud.toast(`Fabriqué : ${RECIPES[i].label}`);
        } else hud.toast('Ressources insuffisantes');
      } else if (inventory.items.medkit > 0 && player.health < 100) {
        inventory.items.medkit--;
        player.heal(50);
        audio.craft();
        hud.toast('Soigné (+50)');
      }
      hud.showBag(true, inventory);
      return;
    }
    if (e.code === 'F8') {
      e.preventDefault();
      // Force une atmosphère (cycle), puis revient à l'automatique.
      const i = atmoOverride ? atmoCycle.indexOf(atmoOverride) + 1 : 0;
      atmoOverride = i < atmoCycle.length ? atmoCycle[i] : null;
      hud.toast(`Atmosphère : ${atmoOverride ?? 'automatique'}`);
      updateZone(true);
    } else if (e.code === 'F9') {
      e.preventDefault();
      if (!debug.colliders) {
        debug.colliders = physics.debugMesh();
        engine.scene.add(debug.colliders);
      } else debug.colliders.visible = !debug.colliders.visible;
    } else if (e.code === 'F10') {
      e.preventDefault();
      hud.showDebug(!hud.debugVisible);
    }
  });

  settings.onChange((s, key) => {
    if (key === 'quality') {
      env.setShadowMapSize(settings.preset.shadowMapSize);
      env.setPixelRatio(engine.renderer.getPixelRatio());
    } else if (key === 'masterVolume') audio.setVolume(s.masterVolume);
  });

  // ------------------------------------------------------------------ caméra du menu
  const menuCam = { t: 0 };
  const menuLook = new THREE.Vector3();
  const menuPos = new THREE.Vector3();
  const updateMenuCamera = (dt: number) => {
    menuCam.t += dt * 0.025;
    const p = level.menuPath;
    const u = (Math.sin(menuCam.t * Math.PI * 2 - Math.PI / 2) + 1) / 2;
    const f = u * (p.length - 1);
    const i = Math.min(p.length - 2, Math.floor(f));
    menuPos.lerpVectors(p[i], p[i + 1], f - i);
    menuPos.x += Math.sin(menuCam.t * 5) * 0.6;
    engine.camera.position.lerp(menuPos, 1 - Math.exp(-dt * 2));
    menuLook.set(Math.sin(menuCam.t * 3) * 3, 2.2, engine.camera.position.z - 14);
    engine.camera.lookAt(menuLook);
    if (Math.abs(engine.camera.fov - 55) > 0.01) {
      engine.camera.fov = 55;
      engine.camera.updateProjectionMatrix();
    }
  };
  engine.camera.position.copy(level.menuPath[0]);

  // ------------------------------------------------------------------ interactions
  const updateInteractions = () => {
    if (!player.alive || player.locked || hud.bagOpen) {
      hud.setPrompt(null);
      return;
    }
    const key = actionLabel('interact', settings.values.layout);
    const act = mission.interaction(player.position);
    if (act) {
      hud.setPrompt(key, act.label);
      if (input.wasPressed('interact')) act.use();
      return;
    }
    const td = combat.takedownCandidate();
    if (td) {
      if (td.possible) {
        hud.setPrompt(key, td.enemy.type === 'stalker' ? 'Neutraliser (surin)' : 'Neutraliser');
        if (input.wasPressed('interact')) combat.startTakedown(td.enemy);
      } else hud.setPrompt(key, 'Neutraliser — surin requis');
      return;
    }
    const item = loot.nearest(player.position, player.bodyYaw);
    if (item) {
      hud.setPrompt(key, loot.label(item));
      if (input.wasPressed('interact')) {
        const got = loot.take(item, inventory);
        if (got) {
          audio.pickup();
          stats.resourcesFound += got.count;
          hud.toast(got.text);
        } else hud.toast('Inventaire plein');
      }
      return;
    }
    hud.setPrompt(null);
  };

  const stealthState = (): { state: StealthState; level: number } => {
    const t = enemies.threat();
    if (t.hunted) return { state: 'detected', level: 1 };
    if (t.level > 0.25) return { state: 'suspect', level: t.level };
    if (player.grassCover > 0.5 && (player.crouching || player.listening)) return { state: 'hidden', level: t.level };
    return { state: 'exposed', level: t.level };
  };

  // ------------------------------------------------------------------ boucle
  const info = engine.renderer.info;
  const grade = engine.grade.uniforms;
  let debugTimer = 0;
  let wasHunted = false;
  // Masque la végétation lointaine (par cellule), quelques fois par seconde.
  let cullTimer = 0;
  const cullDistScale = settings.preset.vegetationDensity < 0.5 ? 0.7 : 1;
  engine.addUpdate((dt) => {
    cullTimer -= dt;
    if (cullTimer > 0) return;
    cullTimer = 0.2;
    const cp = engine.camera.position;
    for (const c of level.chunks) {
      const d = c.maxDist * cullDistScale + c.radius;
      c.mesh.visible = c.center.distanceToSquared(cp) < d * d;
    }
  });

  engine.addUpdate((dt, elapsed) => {
    windUniforms.uTime.value = elapsed;

    if (state === 'playing') {
      if (input.wasPressed('craft')) toggleBag();
      player.update(dt);
      enemies.listening = player.listening;
      enemies.update(dt, engine.camera.position);
      if (!hud.bagOpen) combat.update(dt); // armes inactives pendant que le sac est ouvert
      loot.update(dt);
      mission.update(dt);
      updateZone();
      updateInteractions();

      if (!player.alive) {
        deathTimer += dt;
        if (deathTimer > 1.4 && (input.firePressed || input.wasPressed('reload'))) respawn();
      }

      const st = stealthState();
      if (st.state === 'detected' && !wasHunted) audio.sting();
      wasHunted = st.state === 'detected';
      const lowHp = player.alive ? Math.max(0, 1 - player.health / 40) : 0;
      audio.update(dt, Math.max(st.level * (st.state === 'detected' ? 1 : 0.7), lowHp, mission.holdRemaining > 0 ? 0.55 : 0), currentZone === 1 ? level.parking.drips : null, true);
      hud.update(
        dt,
        {
          health: player.health,
          toolLabel: TOOL_LABELS[combat.tool],
          toolStatus: combat.toolStatus,
          reloading: combat.reloading > 0,
          stealth: st.state,
          threat: st.level,
          listening: player.listening,
        },
        inventory,
      );
      hud.setSpread(player.aiming ? 0.1 : player.sprinting ? 1 : player.speed > 0.3 ? 0.55 : 0.25, player.aiming, dt);
    } else if (state === 'menu') {
      updateMenuCamera(dt);
      enemies.update(dt, engine.camera.position);
      audio.update(dt, 0, null, false);
    } else audio.update(dt, 0, null, false);

    // Post-process : mode écoute, dégâts, vie basse
    const lowHealth = player.alive && player.health < 30 ? (0.25 + 0.15 * Math.sin(elapsed * 5)) * (1 - player.health / 30) : 0;
    grade.uDamage.value = Math.min(1, player.damageFlash * 0.8 + lowHealth);
    grade.uListen.value += ((player.listening && state === 'playing' ? 1 : 0) - grade.uListen.value) * Math.min(1, dt * 8);

    env.update(dt, elapsed, state === 'playing' || state === 'paused' ? player.position : engine.camera.position, engine.camera);
    audio.setListener(engine.camera);

    hud.updateFps(engine.fps, dt);
    debugTimer += dt;
    if (state === 'playing' && hud.debugVisible && debugTimer > 0.25) {
      debugTimer = 0;
      const p = player.position;
      hud.setDebug(
        `<b>${zoneNames[currentZone] ?? '?'}</b> · ${mission.step} · ${p.x.toFixed(1)}, ${p.y.toFixed(2)}, ${p.z.toFixed(1)} · ${player.surface} · herbes ${Math.round(player.grassCover * 100)}%<br/>` +
          `Draw calls ${info.render.calls} · triangles ${(info.render.triangles / 1000).toFixed(0)}k · infectés ${enemies.aliveCount}/${enemies.enemies.length}<br/>` +
          enemies.enemies.map((e) => `${e.arch.name[0]}:${e.state}`).join(' · ') +
          `<br/>Furtif ${stats.stealthKills} · combat ${stats.combatKills} · ressources ${stats.resourcesFound}`,
      );
    }
    input.endFrame();
  });

  // Point d'accès de test automatisé (?test) : contourne le Pointer Lock.
  if (new URLSearchParams(location.search).has('test')) {
    const w = window as unknown as Record<string, unknown>;
    w.__dp = {
      play: () => {
        input.locked = true;
        enterPlay();
      },
      atmosphere: (name: AtmosphereName) => env.setAtmosphere(name, true),
      player,
      input,
      engine,
      enemies,
      combat,
      inventory,
      loot,
      stats,
      hud,
      respawn,
      mission,
      level,
      audio,
      checkpoint: (i: number) => {
        checkpoint.index = i;
        respawn();
      },
      ready: true,
    };
  }

  await ui.progress(1, 'Prêt');
  engine.start();
  enterMenu(false);
  ui.finishLoading();
}

boot().catch((err: unknown) => {
  console.error(err);
  const msg = document.createElement('pre');
  msg.style.cssText = 'position:fixed;inset:20px;color:#f3ead8;font:14px system-ui;white-space:pre-wrap';
  msg.textContent = 'Impossible de démarrer le jeu (WebGL2 requis).\n\n' + String(err);
  document.body.appendChild(msg);
});
