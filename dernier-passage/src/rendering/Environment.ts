/**
 * Ambiance : ciel procédural (shader), soleil de fin d'après-midi, lumière
 * hémisphérique, brouillard exponentiel coloré, env map PMREM pour les reflets,
 * spores/poussières animées entièrement sur GPU, rais de lumière additifs.
 *
 * Trois « atmosphères » (avenue dorée, souterrain, cour brumeuse) avec
 * transition douce via `setAtmosphere`.
 */
import * as THREE from 'three';
import type { TextureFactory } from './TextureFactory';

export type AtmosphereName = 'avenue' | 'underground' | 'parkingLit' | 'hospital' | 'menu';

interface AtmosphereDef {
  fogColor: THREE.Color;
  fogDensity: number;
  sunIntensity: number;
  sunColor: THREE.Color;
  hemiIntensity: number;
  envIntensity: number;
  exposure: number;
  sporeOpacity: number;
  shaftOpacity: number;
}

const ATMOSPHERES: Record<AtmosphereName, AtmosphereDef> = {
  avenue: {
    fogColor: new THREE.Color(0xc9a77a),
    fogDensity: 0.0125,
    sunIntensity: 3.4,
    sunColor: new THREE.Color(0xffc98a),
    hemiIntensity: 1.05,
    envIntensity: 0.55,
    exposure: 1.0,
    sporeOpacity: 0.55,
    shaftOpacity: 0.22,
  },
  menu: {
    fogColor: new THREE.Color(0xc59f73),
    fogDensity: 0.014,
    sunIntensity: 3.2,
    sunColor: new THREE.Color(0xffc283),
    hemiIntensity: 0.95,
    envIntensity: 0.5,
    exposure: 1.0,
    sporeOpacity: 0.75,
    shaftOpacity: 0.28,
  },
  underground: {
    fogColor: new THREE.Color(0x10161a),
    fogDensity: 0.05,
    sunIntensity: 0.0,
    sunColor: new THREE.Color(0xffc98a),
    hemiIntensity: 0.32,
    envIntensity: 0.1,
    exposure: 1.45,
    sporeOpacity: 0.45,
    shaftOpacity: 0.1,
  },
  parkingLit: {
    fogColor: new THREE.Color(0x26251f),
    fogDensity: 0.028,
    sunIntensity: 0.0,
    sunColor: new THREE.Color(0xffc98a),
    hemiIntensity: 1.0,
    envIntensity: 0.22,
    exposure: 1.3,
    sporeOpacity: 0.5,
    shaftOpacity: 0.16,
  },
  hospital: {
    fogColor: new THREE.Color(0x9fa7a6),
    fogDensity: 0.03,
    sunIntensity: 1.3,
    sunColor: new THREE.Color(0xe8d6bc),
    hemiIntensity: 0.9,
    envIntensity: 0.45,
    exposure: 1.05,
    sporeOpacity: 0.8,
    shaftOpacity: 0.08,
  },
};

const SUN_DIR = new THREE.Vector3(-0.62, 0.42, -0.66).normalize();

export class Environment {
  readonly sun: THREE.DirectionalLight;
  readonly hemi: THREE.HemisphereLight;
  readonly fog: THREE.FogExp2;
  readonly sky: THREE.Mesh;
  private readonly spores: THREE.Points;
  private readonly sporeMat: THREE.ShaderMaterial;
  private readonly shaftMat: THREE.MeshBasicMaterial;
  private readonly shadowExtent = 24;

  private current: AtmosphereDef;
  private target: AtmosphereDef;
  private readonly tmp = new THREE.Vector3();

  constructor(
    private readonly scene: THREE.Scene,
    private readonly renderer: THREE.WebGLRenderer,
    tex: TextureFactory,
    shadowMapSize: number,
    particleCount: number,
  ) {
    const start = ATMOSPHERES.avenue;
    this.current = cloneAtmo(start);
    this.target = start;

    this.fog = new THREE.FogExp2(start.fogColor.getHex(), start.fogDensity);
    scene.fog = this.fog;
    scene.background = start.fogColor.clone();

    // --- Ciel ---------------------------------------------------------------
    this.sky = new THREE.Mesh(new THREE.SphereGeometry(300, 48, 24), makeSkyMaterial());
    this.sky.frustumCulled = false;
    this.sky.renderOrder = -10;
    scene.add(this.sky);

    // --- Lumières -----------------------------------------------------------
    this.hemi = new THREE.HemisphereLight(0xbcd2e8, 0x4a3b28, start.hemiIntensity);
    scene.add(this.hemi);

    this.sun = new THREE.DirectionalLight(start.sunColor, start.sunIntensity);
    this.sun.castShadow = true;
    const cam = this.sun.shadow.camera;
    cam.left = -this.shadowExtent;
    cam.right = this.shadowExtent;
    cam.top = this.shadowExtent;
    cam.bottom = -this.shadowExtent;
    cam.near = 1;
    cam.far = 140;
    this.sun.shadow.mapSize.set(shadowMapSize, shadowMapSize);
    this.sun.shadow.bias = -0.0004;
    this.sun.shadow.normalBias = 0.035;
    this.sun.shadow.radius = 3;
    scene.add(this.sun, this.sun.target);

    // --- Env map (reflets sur flaques, métal, vitres) ------------------------
    const pmrem = new THREE.PMREMGenerator(renderer);
    const envScene = new THREE.Scene();
    const envSky = new THREE.Mesh(new THREE.SphereGeometry(50, 32, 16), makeSkyMaterial());
    envScene.add(envSky);
    const ground = new THREE.Mesh(
      new THREE.CircleGeometry(49, 32).rotateX(-Math.PI / 2).translate(0, -2, 0),
      new THREE.MeshBasicMaterial({ color: 0x3a3226 }),
    );
    envScene.add(ground);
    const env = pmrem.fromScene(envScene, 0.02).texture;
    scene.environment = env;
    scene.environmentIntensity = start.envIntensity;
    pmrem.dispose();
    envSky.geometry.dispose();

    // --- Spores / poussière (100 % GPU, aucune mise à jour CPU) ---------------
    const n = particleCount;
    const pos = new Float32Array(n * 3);
    const seed = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      pos[i * 3] = Math.random() * 40 - 20;
      pos[i * 3 + 1] = Math.random() * 14;
      pos[i * 3 + 2] = Math.random() * 40 - 20;
      seed[i] = Math.random();
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('aSeed', new THREE.BufferAttribute(seed, 1));
    this.sporeMat = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uCenter: { value: new THREE.Vector3() },
        uMap: { value: tex.softDot() },
        uOpacity: { value: start.sporeOpacity },
        uColor: { value: new THREE.Color(0xfff0c8) },
        uSunDir: { value: SUN_DIR.clone() },
        uPixelRatio: { value: renderer.getPixelRatio() },
      },
      vertexShader: /* glsl */ `
        attribute float aSeed;
        uniform float uTime, uPixelRatio;
        uniform vec3 uCenter;
        varying float vAlpha;
        void main() {
          vec3 p = position;
          float t = uTime * (0.15 + aSeed * 0.2);
          p.x += sin(t + aSeed * 40.0) * 1.3 + uTime * 0.12;
          p.y += sin(t * 0.7 + aSeed * 17.0) * 0.8 + uTime * (0.04 + aSeed * 0.05);
          p.z += cos(t * 0.9 + aSeed * 23.0) * 1.3;
          // Boîte de 40 x 14 x 40 m qui suit la caméra (repliement modulo).
          vec3 rel = mod(p - uCenter + vec3(20.0, 4.0, 20.0), vec3(40.0, 14.0, 40.0)) - vec3(20.0, 4.0, 20.0);
          vec3 world = uCenter + rel;
          vec4 mv = modelViewMatrix * vec4(world, 1.0);
          gl_Position = projectionMatrix * mv;
          float d = -mv.z;
          gl_PointSize = (0.025 + aSeed * 0.035) * 520.0 * uPixelRatio / max(d, 0.5);
          float edge = 1.0 - smoothstep(14.0, 20.0, length(rel.xz));
          vAlpha = edge * smoothstep(0.3, 2.0, d) * (0.5 + 0.5 * sin(uTime * 1.3 + aSeed * 60.0));
        }
      `,
      fragmentShader: /* glsl */ `
        uniform sampler2D uMap;
        uniform vec3 uColor;
        uniform float uOpacity;
        varying float vAlpha;
        void main() {
          vec4 t = texture2D(uMap, gl_PointCoord);
          gl_FragColor = vec4(uColor * 1.6, t.a * vAlpha * uOpacity);
        }
      `,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    this.spores = new THREE.Points(geo, this.sporeMat);
    this.spores.frustumCulled = false;
    scene.add(this.spores);

    this.shaftMat = new THREE.MeshBasicMaterial({
      map: tex.shaftGradient(),
      color: 0xffd9a0,
      transparent: true,
      opacity: start.shaftOpacity,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      fog: false,
    });
  }

  /** Rai de lumière volumétrique factice orienté selon le soleil. */
  addLightShaft(x: number, y: number, z: number, length = 16, width = 3, parent: THREE.Object3D = this.scene): THREE.Mesh {
    const geo = new THREE.PlaneGeometry(width, length, 1, 1);
    geo.translate(0, -length / 2, 0);
    const m = new THREE.Mesh(geo, this.shaftMat);
    m.position.set(x, y, z);
    // Axe du rai = direction de la lumière (du soleil vers le sol).
    const dir = this.tmp.copy(SUN_DIR).negate();
    m.quaternion.setFromUnitVectors(new THREE.Vector3(0, -1, 0), dir);
    m.rotateY(Math.random() * Math.PI);
    const m2 = m.clone();
    m2.rotateY(Math.PI / 2);
    parent.add(m, m2);
    return m;
  }

  setAtmosphere(name: AtmosphereName, instant = false): void {
    this.target = ATMOSPHERES[name];
    if (instant) this.current = cloneAtmo(this.target);
  }

  setPixelRatio(pr: number): void {
    this.sporeMat.uniforms.uPixelRatio.value = pr;
  }

  setShadowMapSize(size: number): void {
    if (this.sun.shadow.mapSize.x === size) return;
    this.sun.shadow.mapSize.set(size, size);
    this.sun.shadow.map?.dispose();
    this.sun.shadow.map = null;
  }

  /**
   * @param focus position suivie (joueur) : l'ombre et les particules sont
   * centrées dessus ; le frustum d'ombre est aligné sur la grille de texels
   * pour supprimer le scintillement des bords d'ombre.
   */
  update(dt: number, elapsed: number, focus: THREE.Vector3, camera: THREE.Camera): void {
    const k = 1 - Math.exp(-dt * 1.6);
    const c = this.current;
    const t = this.target;
    c.fogColor.lerp(t.fogColor, k);
    c.sunColor.lerp(t.sunColor, k);
    c.fogDensity += (t.fogDensity - c.fogDensity) * k;
    c.sunIntensity += (t.sunIntensity - c.sunIntensity) * k;
    c.hemiIntensity += (t.hemiIntensity - c.hemiIntensity) * k;
    c.envIntensity += (t.envIntensity - c.envIntensity) * k;
    c.exposure += (t.exposure - c.exposure) * k;
    c.sporeOpacity += (t.sporeOpacity - c.sporeOpacity) * k;
    c.shaftOpacity += (t.shaftOpacity - c.shaftOpacity) * k;

    this.fog.color.copy(c.fogColor);
    this.fog.density = c.fogDensity;
    (this.scene.background as THREE.Color).copy(c.fogColor);
    this.sun.color.copy(c.sunColor);
    this.sun.intensity = c.sunIntensity;
    this.sun.visible = c.sunIntensity > 0.02;
    this.hemi.intensity = c.hemiIntensity;
    this.scene.environmentIntensity = c.envIntensity;
    this.renderer.toneMappingExposure = c.exposure;
    this.sporeMat.uniforms.uOpacity.value = c.sporeOpacity;
    this.shaftMat.opacity = c.shaftOpacity;
    this.shaftMat.visible = c.shaftOpacity > 0.005;

    const skyU = (this.sky.material as THREE.ShaderMaterial).uniforms;
    skyU.uFogColor.value.copy(c.fogColor);
    skyU.uFogMix.value = Math.min(1, c.fogDensity * 22);
    this.sky.position.copy(camera.position);

    // Ombre : frustum resserré centré sur le joueur, aligné sur les texels.
    const texel = (this.shadowExtent * 2) / this.sun.shadow.mapSize.x;
    const fx = Math.round(focus.x / texel) * texel;
    const fz = Math.round(focus.z / texel) * texel;
    this.sun.target.position.set(fx, 0, fz);
    this.sun.position.set(fx + SUN_DIR.x * 70, SUN_DIR.y * 70, fz + SUN_DIR.z * 70);

    this.sporeMat.uniforms.uTime.value = elapsed;
    this.sporeMat.uniforms.uCenter.value.copy(camera.position);
  }
}

function cloneAtmo(a: AtmosphereDef): AtmosphereDef {
  return { ...a, fogColor: a.fogColor.clone(), sunColor: a.sunColor.clone() };
}

function makeSkyMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
    uniforms: {
      uSunDir: { value: SUN_DIR.clone() },
      uFogColor: { value: new THREE.Color(0xc9a77a) },
      uFogMix: { value: 0.2 },
    },
    vertexShader: /* glsl */ `
      varying vec3 vDir;
      void main() {
        vDir = normalize(position);
        vec4 p = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        gl_Position = p.xyww; // toujours au fond
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uSunDir, uFogColor;
      uniform float uFogMix;
      varying vec3 vDir;
      float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
      float noise(vec2 p) {
        vec2 i = floor(p), f = fract(p);
        vec2 u = f * f * (3.0 - 2.0 * f);
        return mix(mix(hash(i), hash(i + vec2(1, 0)), u.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), u.x), u.y);
      }
      float fbm(vec2 p) { float v = 0.0, a = 0.5; for (int i = 0; i < 5; i++) { v += a * noise(p); p *= 2.03; a *= 0.5; } return v; }
      void main() {
        vec3 d = normalize(vDir);
        float h = clamp(d.y, -1.0, 1.0);
        vec3 zenith = vec3(0.28, 0.42, 0.62);
        vec3 horizon = vec3(1.0, 0.72, 0.45);
        vec3 col = mix(horizon, zenith, pow(max(h, 0.0), 0.55));
        col = mix(col, vec3(0.32, 0.26, 0.2), smoothstep(0.0, -0.25, h));
        float sd = max(dot(d, uSunDir), 0.0);
        col += vec3(1.0, 0.75, 0.45) * pow(sd, 8.0) * 0.55;
        col += vec3(1.0, 0.9, 0.7) * pow(sd, 900.0) * 22.0; // disque solaire (bloom)
        // Nuages fins éclairés par le soleil couchant.
        if (h > 0.0) {
          vec2 uv = d.xz / (h + 0.12) * 1.6;
          float c = smoothstep(0.48, 0.82, fbm(uv));
          vec3 cloudCol = mix(vec3(0.95, 0.75, 0.6), vec3(1.0, 0.85, 0.65), pow(sd, 3.0));
          col = mix(col, cloudCol, c * 0.65 * smoothstep(0.0, 0.18, h));
        }
        col = mix(col, uFogColor, uFogMix * (1.0 - smoothstep(0.0, 0.35, h)));
        gl_FragColor = vec4(col, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `,
  });
}
