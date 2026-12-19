/**
 * Orchestration de l'interface : écran de chargement, menus, HUD.
 */
import './styles.css';
import { HUD } from './HUD';
import { Menus, type MenuCallbacks } from './Menus';
import type { Settings } from '../core/Settings';

export class UIManager {
  readonly layer: HTMLDivElement;
  readonly hud: HUD;
  readonly menus: Menus;
  private readonly loading: HTMLDivElement;
  private readonly loadingBar: HTMLElement;
  private readonly loadingStep: HTMLElement;

  constructor(settings: Settings, cb: MenuCallbacks) {
    this.layer = document.createElement('div');
    this.layer.className = 'ui-layer';
    document.body.appendChild(this.layer);

    this.loading = document.createElement('div');
    this.loading.className = 'loading';
    this.loading.innerHTML = '<h1>Dernier Passage</h1><div class="bar"><i></i></div><div class="step">Initialisation…</div>';
    document.body.appendChild(this.loading);
    this.loadingBar = this.loading.querySelector('.bar > i') as HTMLElement;
    this.loadingStep = this.loading.querySelector('.step') as HTMLElement;

    this.hud = new HUD(this.layer);
    this.menus = new Menus(this.layer, settings, cb);
    this.hud.showFps(settings.values.showFps);
    settings.onChange((s, key) => {
      if (key === 'showFps') this.hud.showFps(s.showFps);
    });
  }

  /** Met à jour l'écran de chargement et laisse le navigateur peindre. */
  async progress(ratio: number, label: string): Promise<void> {
    this.loadingBar.style.width = `${Math.round(ratio * 100)}%`;
    this.loadingStep.textContent = label;
    await new Promise<void>((r) => requestAnimationFrame(() => setTimeout(r, 0)));
  }

  finishLoading(): void {
    this.loading.classList.add('fade');
    setTimeout(() => this.loading.remove(), 900);
  }
}
