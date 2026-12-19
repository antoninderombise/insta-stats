/**
 * Point d'entrée : construit le moteur, la scène et gère le cycle de vie
 * (chargement → menu panoramique → jeu ⇄ pause).
 *
 * Phase 2 : zone de test « Avenue » jouable en exploration libre, avec
 * infectés de démonstration (animations procédurales) et outils de debug :
 *   F8 : cycle des atmosphères (avenue / souterrain / hôpital)
 *   F9 : affichage des volumes de collision
 */
import * as THREE from 'three';
import { Engine } from './core/Engine';
import { Settings } from './core/Settings';
import { InputManager } from './core/InputManager';
import { AudioEngine } from './core/AudioEngine';
import { TextureFactory } from './rendering/TextureFactory';
import { Environment, type AtmosphereName } from './rendering/Environment';
import { buildRunner, buildStalker, buildSurvivor, createCharacterMaterials, windUniforms, type HumanoidRig } from './rendering/ModelBuilders';
import { Physics } from './world/Physics';
import { LevelBuilder } from './world/LevelBuilder';
import { PlayerController } from './gameplay/PlayerController';
import { UIManager } from './ui/UIManager';

type GameState = 'loading' | 'menu' | 'playing' | 'paused';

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

  await ui.progress(0.66, 'Construction de l’avenue…');
  const physics = new Physics();
  const level = new LevelBuilder(engine.scene, physics, tex, env, settings.preset.vegetationDensity).buildAvenue();

  await ui.progress(0.82, 'Personnages…');
  const mats = createCharacterMaterials(tex);
  const survivor = buildSurvivor(mats);
  engine.scene.add(survivor.root);
  const player = new PlayerController(survivor, input, physics, engine.camera, settings);
  player.spawn(level.spawn, level.spawnYaw);
  player.onFootstep = (surface, loud) => audio.footstep(surface, loud);

  // Infectés de démonstration (l'IA arrive en Phase 3).
  interface Demo {
    rig: HumanoidRig;
    path?: [THREE.Vector3, THREE.Vector3];
    t: number;
    speed: number;
    clicking?: boolean;
  }
  const demos: Demo[] = [];
  const addDemo = (rig: HumanoidRig, x: number, z: number, yaw: number, extra: Partial<Demo> = {}) => {
    rig.root.position.set(x, 0, z);
    rig.root.rotation.y = yaw;
    engine.scene.add(rig.root);
    demos.push({ rig, t: 0, speed: 0, ...extra });
  };
  addDemo(buildRunner(mats, 3), 2.5, 34, 0.6);
  addDemo(buildRunner(mats, 8), -2, 24, 0, { path: [new THREE.Vector3(-2, 0, 18), new THREE.Vector3(-2, 0, 30)], speed: 1.1 });
  addDemo(buildStalker(mats, 4), -4.2, -4, 2.4, { clicking: true });

  await ui.progress(0.94, 'Compilation des shaders…');
  engine.warmup();

  // ------------------------------------------------------------------ état
  const hudDebug = { colliders: null as THREE.Object3D | null };
  const atmoCycle: AtmosphereName[] = ['avenue', 'underground', 'hospital'];
  let atmoIndex = 0;

  const enterMenu = (paused: boolean) => {
    state = paused ? 'paused' : 'menu';
    ui.menus.show(paused);
    ui.hud.show(false);
    input.enabled = false;
    engine.timeScale = paused ? 0 : 1;
    if (!paused) env.setAtmosphere('menu');
  };

  input.onLockChange((locked) => {
    if (locked) {
      state = 'playing';
      ui.menus.hide();
      ui.hud.show(true);
      input.enabled = true;
      engine.timeScale = 1;
      env.setAtmosphere(atmoCycle[atmoIndex]);
    } else if (state === 'playing') {
      enterMenu(true);
    }
  });
  input.onPause(() => {
    if (state === 'playing') input.exitLock();
  });

  window.addEventListener('keydown', (e) => {
    if (state !== 'playing') return;
    if (e.code === 'F8') {
      e.preventDefault();
      atmoIndex = (atmoIndex + 1) % atmoCycle.length;
      env.setAtmosphere(atmoCycle[atmoIndex]);
    } else if (e.code === 'F9') {
      e.preventDefault();
      if (!hudDebug.colliders) {
        hudDebug.colliders = physics.debugMesh();
        engine.scene.add(hudDebug.colliders);
      } else hudDebug.colliders.visible = !hudDebug.colliders.visible;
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
    const u = (Math.sin(menuCam.t * Math.PI * 2 - Math.PI / 2) + 1) / 2; // aller-retour doux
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

  // ------------------------------------------------------------------ boucle
  const info = engine.renderer.info;
  let debugTimer = 0;
  engine.addUpdate((dt, elapsed) => {
    windUniforms.uTime.value = elapsed;

    if (state === 'playing') {
      player.update(dt);
      ui.hud.setSpread(player.aiming ? 0.1 : player.sprinting ? 1 : player.speed > 0.3 ? 0.55 : 0.25, player.aiming, dt);
    } else if (state === 'menu') {
      updateMenuCamera(dt);
    }

    for (const d of demos) {
      let speed = 0;
      if (d.path) {
        d.t += dt * d.speed;
        const len = d.path[0].distanceTo(d.path[1]);
        const k = (d.t / len) % 2;
        const forward = k < 1;
        const u = forward ? k : 2 - k;
        d.rig.root.position.lerpVectors(d.path[0], d.path[1], u);
        const dir = forward ? 1 : -1;
        const yaw = Math.atan2((d.path[1].x - d.path[0].x) * dir, (d.path[1].z - d.path[0].z) * dir);
        d.rig.root.rotation.y += Math.atan2(Math.sin(yaw - d.rig.root.rotation.y), Math.cos(yaw - d.rig.root.rotation.y)) * Math.min(1, dt * 5);
        speed = d.speed;
      }
      d.rig.update(dt, { speed, clicking: d.clicking });
    }

    env.update(dt, elapsed, state === 'playing' || state === 'paused' ? player.position : engine.camera.position, engine.camera);

    ui.hud.updateFps(engine.fps, dt);
    debugTimer += dt;
    if (state === 'playing' && debugTimer > 0.25) {
      debugTimer = 0;
      const p = player.position;
      ui.hud.setDebug(
        `<b>Zone de test — Avenue</b><br/>` +
          `Position ${p.x.toFixed(1)}, ${p.y.toFixed(2)}, ${p.z.toFixed(1)} · surface <b>${player.surface}</b> · herbes <b>${Math.round(player.grassCover * 100)}%</b><br/>` +
          `Draw calls ${info.render.calls} · triangles ${(info.render.triangles / 1000).toFixed(0)}k · colliders ${level.stats.colliders} · touffes ${level.stats.grass}<br/>` +
          `F lampe · C accroupi · clic droit viser · F8 atmosphère · F9 collisions`,
      );
    }
    input.endFrame();
  });

  // Point d'accès de test automatisé (?test) : contourne le Pointer Lock.
  if (new URLSearchParams(location.search).has('test')) {
    const w = window as unknown as Record<string, unknown>;
    w.__dp = {
      play: () => {
        state = 'playing';
        ui.menus.hide();
        ui.hud.show(true);
        input.enabled = true;
        input.locked = true;
        env.setAtmosphere(atmoCycle[atmoIndex]);
      },
      atmosphere: (name: AtmosphereName) => env.setAtmosphere(name, true),
      player,
      input,
      engine,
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
