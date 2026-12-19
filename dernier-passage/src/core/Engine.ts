/**
 * Moteur de rendu : WebGLRenderer HD, EffectComposer pleine résolution
 * (MSAA + bloom subtil + étalonnage/vignette), boucle à pas plafonné.
 */
import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import type { Settings } from './Settings';

export type UpdateFn = (dt: number, elapsed: number) => void;

/** Étalonnage léger (contraste, saturation, teinte chaude/froide) + vignettage, en espace d'affichage. */
const GradeShader = {
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    uContrast: { value: 1.14 },
    uSaturation: { value: 1.12 },
    uLift: { value: new THREE.Vector3(0.004, 0.01, 0.012) },
    uTint: { value: new THREE.Vector3(0.97, 1.03, 0.96) },
    uVignette: { value: 0.32 },
    uDamage: { value: 0 },
    uListen: { value: 0 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform float uContrast, uSaturation, uVignette, uDamage, uListen;
    uniform vec3 uLift, uTint;
    varying vec2 vUv;
    void main() {
      vec4 c = texture2D(tDiffuse, vUv);
      vec3 col = c.rgb * uTint + uLift * (1.0 - c.rgb);
      col = (col - 0.5) * uContrast + 0.5;
      float l = dot(col, vec3(0.2126, 0.7152, 0.0722));
      col = mix(vec3(l), col, uSaturation * (1.0 - uDamage * 0.7));
      vec2 d = vUv - 0.5;
      float v = smoothstep(0.85, 0.2, length(d * vec2(1.15, 1.0)));
      col *= mix(1.0, v, uVignette + uDamage * 0.35);
      col = mix(col, col * vec3(1.25, 0.55, 0.5), uDamage * (1.0 - v) * 0.8);
      // Mode écoute : monochrome froid et assombri.
      float lum = dot(col, vec3(0.2126, 0.7152, 0.0722));
      col = mix(col, vec3(lum * 0.55, lum * 0.6, lum * 0.68), uListen);
      gl_FragColor = vec4(clamp(col, 0.0, 1.0), c.a);
    }
  `,
};

export class Engine {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly camera: THREE.PerspectiveCamera;
  readonly composer: EffectComposer;
  readonly bloom: UnrealBloomPass;
  readonly grade: ShaderPass;

  /** Facteur appliqué au temps de jeu (pause = 0, craft = ralenti). */
  timeScale = 1;
  fps = 60;

  private readonly clock = new THREE.Clock();
  private updates: UpdateFn[] = [];
  private elapsed = 0;
  private fpsFrames = 0;
  private fpsTime = 0;
  private running = false;

  constructor(
    container: HTMLElement,
    private readonly settings: Settings,
  ) {
    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      powerPreference: 'high-performance',
      stencil: false,
    });
    const r = this.renderer;
    r.outputColorSpace = THREE.SRGBColorSpace;
    r.toneMapping = THREE.ACESFilmicToneMapping;
    r.toneMappingExposure = 1.05;
    r.info.autoReset = false; // stats cumulées sur toutes les passes de la frame
    r.shadowMap.enabled = true;
    r.shadowMap.type = THREE.PCFSoftShadowMap;
    r.setPixelRatio(this.pixelRatio());
    r.setSize(window.innerWidth, window.innerHeight);
    r.domElement.id = 'game-canvas';
    container.appendChild(r.domElement);

    this.camera = new THREE.PerspectiveCamera(62, window.innerWidth / window.innerHeight, 0.08, 400);

    // Render target HDR multi-échantillonné : l'anticrénelage reste actif malgré le post-process.
    this.composer = new EffectComposer(r, this.makeTarget());
    this.composer.setPixelRatio(this.pixelRatio());
    this.composer.addPass(new RenderPass(this.scene, this.camera));
    this.bloom = new UnrealBloomPass(new THREE.Vector2(window.innerWidth, window.innerHeight), 0.28, 0.55, 0.92);
    this.bloom.enabled = settings.preset.bloom;
    this.composer.addPass(this.bloom);
    this.composer.addPass(new OutputPass()); // tone mapping ACES + conversion sRGB
    this.grade = new ShaderPass(GradeShader);
    this.composer.addPass(this.grade);

    window.addEventListener('resize', this.onResize);
    settings.onChange((_s, key) => {
      if (key === 'quality') this.applyQuality();
    });
  }

  private pixelRatio(): number {
    return Math.min(window.devicePixelRatio || 1, this.settings.preset.maxPixelRatio) * this.resScale;
  }

  private makeTarget(): THREE.WebGLRenderTarget {
    const pr = this.pixelRatio();
    return new THREE.WebGLRenderTarget(
      Math.floor(window.innerWidth * pr),
      Math.floor(window.innerHeight * pr),
      { type: THREE.HalfFloatType, samples: this.settings.preset.msaaSamples },
    );
  }

  private applyQuality(): void {
    const p = this.settings.preset;
    this.renderer.setPixelRatio(this.pixelRatio());
    this.composer.setPixelRatio(this.pixelRatio());
    for (const rt of [this.composer.renderTarget1, this.composer.renderTarget2]) {
      if (rt.samples !== p.msaaSamples) {
        rt.samples = p.msaaSamples;
        rt.dispose(); // réalloué au prochain rendu avec le nouveau MSAA
      }
    }
    this.bloom.enabled = p.bloom;
    this.onResize();
  }

  private onResize = (): void => {
    const w = window.innerWidth;
    const h = window.innerHeight;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
    this.composer.setSize(w, h);
    this.bloom.resolution.set(w, h);
  };

  addUpdate(fn: UpdateFn): void {
    this.updates.push(fn);
  }

  removeUpdate(fn: UpdateFn): void {
    this.updates = this.updates.filter((u) => u !== fn);
  }

  /** Compile les shaders d'avance pour éviter les saccades au premier affichage. */
  warmup(): void {
    this.renderer.compile(this.scene, this.camera);
  }

  /** Fait avancer la logique sans rendu (tests automatisés). */
  simulate(dt: number, frames: number): void {
    for (let f = 0; f < frames; f++) {
      const d = Math.min(dt, 0.05) * this.timeScale;
      this.elapsed += d;
      for (let i = 0; i < this.updates.length; i++) this.updates[i](d, this.elapsed);
    }
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.clock.start();
    this.renderer.setAnimationLoop(this.frame);
  }

  /** Résolution dynamique : 0.55..1 × la définition du préréglage, selon les FPS mesurés. */
  private resScale = 1;
  private slowTime = 0;
  private fastTime = 0;

  private adaptResolution(): void {
    if (this.timeScale === 0) return;
    if (this.fps < 50) {
      this.slowTime += 0.5;
      this.fastTime = 0;
    } else if (this.fps > 58) {
      this.fastTime += 0.5;
      this.slowTime = 0;
    } else {
      this.slowTime = this.fastTime = 0;
    }
    let next = this.resScale;
    if (this.slowTime >= 1.5) next = Math.max(0.55, this.resScale - 0.1);
    else if (this.fastTime >= 5) next = Math.min(1, this.resScale + 0.05);
    if (next !== this.resScale) {
      this.resScale = next;
      this.slowTime = this.fastTime = 0;
      this.renderer.setPixelRatio(this.pixelRatio());
      this.composer.setPixelRatio(this.pixelRatio());
    }
  }

  private frame = (): void => {
    const raw = this.clock.getDelta();
    // Pas plafonné : une micro-saccade ne fait jamais « sauter » la physique.
    const dt = Math.min(raw, 0.05) * this.timeScale;
    this.elapsed += dt;

    this.fpsFrames++;
    this.fpsTime += raw;
    if (this.fpsTime >= 0.5) {
      this.fps = this.fpsFrames / this.fpsTime;
      this.fpsFrames = 0;
      this.fpsTime = 0;
      this.adaptResolution();
    }

    for (let i = 0; i < this.updates.length; i++) this.updates[i](dt, this.elapsed);
    this.renderer.info.reset();
    this.composer.render();
  };
}
