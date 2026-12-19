/**
 * Menus superposés à la scène 3D : principal / pause, Options, Contrôles.
 */
import type { Settings, QualityLevel, KeyboardLayout } from '../core/Settings';
import { actionLabel, type Action } from '../core/InputManager';

type Screen = 'main' | 'options' | 'controls';

export interface MenuCallbacks {
  onPlay: () => void;
}

export class Menus {
  readonly root: HTMLDivElement;
  private screen: Screen = 'main';
  private paused = false;

  constructor(
    parent: HTMLElement,
    private readonly settings: Settings,
    private readonly cb: MenuCallbacks,
  ) {
    this.root = document.createElement('div');
    this.root.className = 'menu hidden';
    parent.appendChild(this.root);
    this.render();
  }

  show(paused: boolean): void {
    this.paused = paused;
    this.screen = 'main';
    this.render();
    this.root.classList.remove('hidden');
  }

  hide(): void {
    this.root.classList.add('hidden');
  }

  get visible(): boolean {
    return !this.root.classList.contains('hidden');
  }

  private go(s: Screen): void {
    this.screen = s;
    this.render();
  }

  private render(): void {
    this.root.innerHTML = '';
    const col = document.createElement('div');
    col.className = 'col';
    this.root.appendChild(col);
    if (this.screen === 'main') this.renderMain(col);
    else if (this.screen === 'options') this.renderOptions(col);
    else this.renderControls(col);
  }

  private button(parent: HTMLElement, label: string, onClick: () => void, cls = 'item'): HTMLButtonElement {
    const b = document.createElement('button');
    b.className = cls;
    b.textContent = label;
    b.addEventListener('click', onClick);
    parent.appendChild(b);
    return b;
  }

  private renderMain(col: HTMLElement): void {
    col.insertAdjacentHTML(
      'beforeend',
      `<h1 class="title">Dernier<br/>Passage</h1><div class="subtitle">${this.paused ? 'Pause' : 'Une traversée, trois zones'}</div>`,
    );
    this.button(col, this.paused ? 'Reprendre' : 'Jouer', () => this.cb.onPlay());
    this.button(col, 'Options', () => this.go('options'));
    this.button(col, 'Contrôles', () => this.go('controls'));
    col.insertAdjacentHTML(
      'beforeend',
      `<div class="hint">Traversez l’avenue, le parking et la cour de l’hôpital jusqu’au camion.<br/>Accroupissez-vous dans les herbes, écoutez (V), évitez les cris.</div>`,
    );
  }

  private renderOptions(col: HTMLElement): void {
    const s = this.settings.values;
    const panel = document.createElement('div');
    panel.className = 'panel';
    panel.innerHTML = '<h2>Options</h2>';
    col.appendChild(panel);

    const row = (label: string, control: HTMLElement) => {
      const r = document.createElement('div');
      r.className = 'row';
      const l = document.createElement('label');
      l.textContent = label;
      r.append(l, control);
      panel.appendChild(r);
    };
    const seg = <T extends string>(options: [T, string][], current: T, set: (v: T) => void) => {
      const wrap = document.createElement('div');
      wrap.className = 'seg';
      for (const [v, label] of options) {
        const b = document.createElement('button');
        b.textContent = label;
        if (v === current) b.className = 'on';
        b.addEventListener('click', () => {
          set(v);
          this.render();
        });
        wrap.appendChild(b);
      }
      return wrap;
    };
    const range = (min: number, max: number, step: number, value: number, set: (v: number) => void) => {
      const i = document.createElement('input');
      i.type = 'range';
      i.min = String(min);
      i.max = String(max);
      i.step = String(step);
      i.value = String(value);
      i.addEventListener('input', () => set(Number(i.value)));
      return i;
    };

    row(
      'Qualité graphique',
      seg<QualityLevel>(
        [
          ['high', 'Élevée'],
          ['medium', 'Moyenne'],
          ['performance', 'Performance'],
        ],
        s.quality,
        (v) => this.settings.set('quality', v),
      ),
    );
    row('Sensibilité souris', range(0.2, 3, 0.05, s.mouseSensitivity, (v) => this.settings.set('mouseSensitivity', v)));
    row('Volume', range(0, 1, 0.01, s.masterVolume, (v) => this.settings.set('masterVolume', v)));
    const fps = document.createElement('input');
    fps.type = 'checkbox';
    fps.checked = s.showFps;
    fps.addEventListener('change', () => this.settings.set('showFps', fps.checked));
    row('Afficher les FPS', fps);
    const inv = document.createElement('input');
    inv.type = 'checkbox';
    inv.checked = s.invertY;
    inv.addEventListener('change', () => this.settings.set('invertY', inv.checked));
    row('Inverser l’axe vertical', inv);
    row(
      'Clavier',
      seg<KeyboardLayout>(
        [
          ['azerty', 'AZERTY'],
          ['qwerty', 'QWERTY'],
        ],
        s.layout,
        (v) => this.settings.set('layout', v),
      ),
    );
    panel.insertAdjacentHTML(
      'beforeend',
      '<div class="note">La densité de végétation et la résolution des textures s’appliquent au prochain chargement de la page.</div>',
    );
    this.button(panel, '← Retour', () => this.go('main'), 'back');
  }

  private renderControls(col: HTMLElement): void {
    const layout = this.settings.values.layout;
    const k = (a: Action) => actionLabel(a, layout);
    const move = `${k('forward')} ${k('left')} ${k('back')} ${k('right')}`;
    const rows: [string, string][] = [
      [move, 'Se déplacer (ou flèches)'],
      ['Maj', 'Sprinter'],
      [`${k('crouch')} / Ctrl`, 'S’accroupir (furtivité)'],
      ['Espace', 'Franchir / esquiver'],
      ['Clic gauche', 'Tirer / frapper'],
      ['Clic droit', 'Viser'],
      [k('interact'), 'Ramasser / interagir / neutraliser'],
      [k('reload'), 'Recharger'],
      [k('flashlight'), 'Lampe torche'],
      [k('throw'), 'Lancer brique / bouteille'],
      [`${k('switchTool')} / molette / 1-2-3`, 'Changer d’outil'],
      ['Tab', 'Sac de craft'],
      [k('listen'), 'Mode écoute (maintenir)'],
      ['Échap', 'Pause'],
    ];
    const panel = document.createElement('div');
    panel.className = 'panel';
    panel.innerHTML =
      `<h2>Contrôles (${layout.toUpperCase()})</h2><div class="keys">` +
      rows.map(([key, desc]) => `<kbd>${key}</kbd><span>${desc}</span>`).join('') +
      '</div>';
    col.appendChild(panel);
    this.button(panel, '← Retour', () => this.go('main'), 'back');
  }
}
