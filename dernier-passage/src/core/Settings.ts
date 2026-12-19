/**
 * Réglages persistants du jeu (localStorage) + presets de qualité graphique.
 * Les autres modules s'abonnent via `onChange` pour appliquer les réglages à chaud.
 */

export type QualityLevel = 'high' | 'medium' | 'performance';
export type KeyboardLayout = 'azerty' | 'qwerty';

export interface QualityPreset {
  /** Ratio de pixels maximum (plafonné par devicePixelRatio). */
  maxPixelRatio: number;
  shadowMapSize: number;
  /** Multiplicateur appliqué au nombre d'instances de végétation / débris. */
  vegetationDensity: number;
  bloom: boolean;
  /** Échantillons MSAA du render target du composer (WebGL2). */
  msaaSamples: number;
  textureSize: number;
  particles: number;
}

export const QUALITY_PRESETS: Record<QualityLevel, QualityPreset> = {
  high: {
    maxPixelRatio: 1.5,
    shadowMapSize: 4096,
    vegetationDensity: 1,
    bloom: true,
    msaaSamples: 4,
    textureSize: 1024,
    particles: 900,
  },
  medium: {
    maxPixelRatio: 1.25,
    shadowMapSize: 2048,
    vegetationDensity: 0.6,
    bloom: true,
    msaaSamples: 2,
    textureSize: 1024,
    particles: 550,
  },
  performance: {
    maxPixelRatio: 1,
    shadowMapSize: 1024,
    vegetationDensity: 0.3,
    bloom: false,
    msaaSamples: 0,
    textureSize: 512,
    particles: 250,
  },
};

export interface SettingsData {
  quality: QualityLevel;
  mouseSensitivity: number; // 0.2 .. 3
  masterVolume: number; // 0 .. 1
  showFps: boolean;
  layout: KeyboardLayout;
  invertY: boolean;
}

const STORAGE_KEY = 'dernier-passage.settings.v2';

const DEFAULTS: SettingsData = {
  quality: typeof window !== 'undefined' && matchMedia('(pointer: coarse)').matches ? 'performance' : 'medium',
  mouseSensitivity: 1,
  masterVolume: 0.8,
  showFps: false,
  layout: 'azerty',
  invertY: false,
};

type Listener = (s: Readonly<SettingsData>, changed: keyof SettingsData) => void;

export class Settings {
  private data: SettingsData;
  private listeners: Listener[] = [];

  constructor() {
    this.data = { ...DEFAULTS, ...Settings.load() };
  }

  private static load(): Partial<SettingsData> {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw) as Partial<SettingsData>;
      if (parsed.quality && !(parsed.quality in QUALITY_PRESETS)) delete parsed.quality;
      return parsed;
    } catch {
      return {};
    }
  }

  get values(): Readonly<SettingsData> {
    return this.data;
  }

  get preset(): QualityPreset {
    return QUALITY_PRESETS[this.data.quality];
  }

  set<K extends keyof SettingsData>(key: K, value: SettingsData[K]): void {
    if (this.data[key] === value) return;
    this.data[key] = value;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.data));
    } catch {
      /* stockage indisponible (navigation privée) : on garde en mémoire */
    }
    for (const l of this.listeners) l(this.data, key);
  }

  onChange(listener: Listener): () => void {
    this.listeners.push(listener);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== listener);
    };
  }
}
