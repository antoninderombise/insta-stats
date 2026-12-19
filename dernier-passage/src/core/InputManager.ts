/**
 * Entrées clavier/souris + Pointer Lock.
 *
 * Les liaisons utilisent `KeyboardEvent.code` (position physique de la touche) :
 * sur un clavier AZERTY la touche « Z » renvoie le code `KeyW`, donc ZQSD
 * fonctionne nativement. Le réglage AZERTY/QWERTY sert à afficher le bon libellé
 * dans l'interface ([Z] vs [W]) et à choisir la touche « changer d'outil »
 * (A en AZERTY, car Q sert déjà à aller à gauche ; Q en QWERTY).
 */
import type { KeyboardLayout } from './Settings';

export type Action =
  | 'forward'
  | 'back'
  | 'left'
  | 'right'
  | 'sprint'
  | 'crouch'
  | 'jump'
  | 'interact'
  | 'reload'
  | 'flashlight'
  | 'throw'
  | 'switchTool'
  | 'tool1'
  | 'tool2'
  | 'tool3'
  | 'craft'
  | 'listen'
  | 'pause';

/** Codes physiques par action. Plusieurs codes possibles (flèches, Ctrl…). */
const BINDINGS: Record<Action, string[]> = {
  forward: ['KeyW', 'ArrowUp'],
  back: ['KeyS', 'ArrowDown'],
  left: ['KeyA', 'ArrowLeft'],
  right: ['KeyD', 'ArrowRight'],
  sprint: ['ShiftLeft', 'ShiftRight'],
  crouch: ['KeyC', 'ControlLeft', 'ControlRight'],
  jump: ['Space'],
  interact: ['KeyE'],
  reload: ['KeyR'],
  flashlight: ['KeyF'],
  throw: ['KeyG'],
  // Position physique de « A » sur AZERTY = « Q » sur QWERTY.
  switchTool: ['KeyQ'],
  tool1: ['Digit1', 'Numpad1'],
  tool2: ['Digit2', 'Numpad2'],
  tool3: ['Digit3', 'Numpad3'],
  craft: ['Tab'],
  listen: ['KeyV'],
  pause: ['Escape', 'KeyP'],
};

/** Libellé affiché pour un code physique selon la disposition. */
const AZERTY_LABELS: Record<string, string> = { KeyW: 'Z', KeyA: 'Q', KeyQ: 'A', KeyZ: 'W', Semicolon: 'M' };

export function keyLabel(code: string, layout: KeyboardLayout): string {
  if (layout === 'azerty' && AZERTY_LABELS[code]) return AZERTY_LABELS[code];
  if (code.startsWith('Key')) return code.slice(3);
  if (code.startsWith('Digit')) return code.slice(5);
  const names: Record<string, string> = {
    Space: 'Espace',
    ShiftLeft: 'Maj',
    ShiftRight: 'Maj',
    ControlLeft: 'Ctrl',
    Tab: 'Tab',
    Escape: 'Échap',
  };
  return names[code] ?? code;
}

export function actionLabel(action: Action, layout: KeyboardLayout): string {
  return keyLabel(BINDINGS[action][0], layout);
}

const CODE_TO_ACTIONS = new Map<string, Action[]>();
for (const [action, codes] of Object.entries(BINDINGS) as [Action, string[]][]) {
  for (const c of codes) {
    const list = CODE_TO_ACTIONS.get(c) ?? [];
    list.push(action);
    CODE_TO_ACTIONS.set(c, list);
  }
}

export class InputManager {
  private held = new Set<Action>();
  private pressed = new Set<Action>();
  private released = new Set<Action>();

  /** Appareil tactile (téléphone, tablette) : commandes à l'écran, pas de Pointer Lock. */
  static readonly touch = typeof window !== 'undefined' && (matchMedia('(pointer: coarse)').matches || 'ontouchstart' in window) && !matchMedia('(pointer: fine)').matches;
  /** Déplacement analogique (stick tactile), -1..1. */
  moveX = 0;
  moveY = 0;
  mouseDX = 0;
  mouseDY = 0;
  wheel = 0;
  fireHeld = false;
  firePressed = false;
  aimHeld = false;
  locked = false;
  /** Quand false (menus ouverts), les actions de jeu sont ignorées. */
  enabled = true;

  private pauseListeners: (() => void)[] = [];
  private lockListeners: ((locked: boolean) => void)[] = [];

  constructor(private readonly canvas: HTMLCanvasElement) {
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
    window.addEventListener('blur', () => this.reset());
    canvas.addEventListener('mousedown', this.onMouseDown);
    window.addEventListener('mouseup', this.onMouseUp);
    window.addEventListener('mousemove', this.onMouseMove);
    window.addEventListener('wheel', this.onWheel, { passive: true });
    canvas.addEventListener('contextmenu', (e) => e.preventDefault());
    document.addEventListener('pointerlockchange', () => {
      this.locked = document.pointerLockElement === this.canvas;
      if (!this.locked) this.reset();
      for (const l of this.lockListeners) l(this.locked);
    });
  }

  requestLock(): void {
    if (InputManager.touch) {
      this.setTouchLock(true);
      return;
    }
    if (document.pointerLockElement === this.canvas) return;
    const p = this.canvas.requestPointerLock() as unknown as Promise<void> | undefined;
    // Certains navigateurs renvoient une promesse rejetée si le geste n'est pas valide.
    if (p && typeof p.catch === 'function') p.catch(() => undefined);
  }

  exitLock(): void {
    if (InputManager.touch) this.setTouchLock(false);
    else if (document.pointerLockElement) document.exitPointerLock();
  }

  // ------------------------------------------------------------------ tactile

  private touchUI: HTMLElement | null = null;

  private setTouchLock(on: boolean): void {
    if (this.locked === on) return;
    this.locked = on;
    if (!on) this.reset();
    this.buildTouchUI();
    this.touchUI?.classList.toggle('on', on);
    for (const l of this.lockListeners) l(on);
  }

  private press(a: Action, down: boolean): void {
    if (down) {
      this.held.add(a);
      this.pressed.add(a);
    } else {
      this.held.delete(a);
      this.released.add(a);
    }
  }

  /** Stick gauche, glisser à droite pour la caméra, boutons d'action. */
  private buildTouchUI(): void {
    if (this.touchUI) return;
    const ui = document.createElement('div');
    ui.id = 'touch-ui';
    ui.innerHTML =
      '<div class="t-stick"><div class="t-knob"></div></div>' +
      [
        ['fire', 'Tirer'],
        ['aim', 'Viser'],
        ['interact', 'Action'],
        ['crouch', 'Accroupi'],
        ['sprint', 'Courir'],
        ['reload', 'Recharger'],
        ['switchTool', 'Arme'],
        ['flashlight', 'Lampe'],
        ['throw', 'Lancer'],
        ['craft', 'Sac'],
        ['pause', 'II'],
      ]
        .map(([a, l]) => `<button class="t-btn t-${a}" data-a="${a}">${l}</button>`)
        .join('');
    document.body.appendChild(ui);
    this.touchUI = ui;
    const stick = ui.querySelector('.t-stick') as HTMLElement;
    const knob = ui.querySelector('.t-knob') as HTMLElement;
    let stickId = -1;
    let sx = 0;
    let sy = 0;
    let lookId = -1;
    let lx = 0;
    let ly = 0;
    const R = 55;
    this.canvas.addEventListener(
      'touchstart',
      (e) => {
        if (!this.locked) return;
        for (const t of Array.from(e.changedTouches)) {
          if (t.clientX < window.innerWidth * 0.45 && stickId < 0) {
            stickId = t.identifier;
            sx = t.clientX;
            sy = t.clientY;
            stick.style.left = sx - 70 + 'px';
            stick.style.top = sy - 70 + 'px';
            stick.classList.add('active');
          } else if (lookId < 0) {
            lookId = t.identifier;
            lx = t.clientX;
            ly = t.clientY;
          }
        }
        e.preventDefault();
      },
      { passive: false },
    );
    this.canvas.addEventListener(
      'touchmove',
      (e) => {
        for (const t of Array.from(e.changedTouches)) {
          if (t.identifier === stickId) {
            let dx = t.clientX - sx;
            let dy = t.clientY - sy;
            const d = Math.hypot(dx, dy);
            if (d > R) {
              dx *= R / d;
              dy *= R / d;
            }
            knob.style.transform = `translate(${dx}px, ${dy}px)`;
            this.moveX = dx / R;
            this.moveY = -dy / R;
          } else if (t.identifier === lookId) {
            this.mouseDX += (t.clientX - lx) * 1.6;
            this.mouseDY += (t.clientY - ly) * 1.6;
            lx = t.clientX;
            ly = t.clientY;
          }
        }
        e.preventDefault();
      },
      { passive: false },
    );
    const end = (e: TouchEvent) => {
      for (const t of Array.from(e.changedTouches)) {
        if (t.identifier === stickId) {
          stickId = -1;
          this.moveX = this.moveY = 0;
          knob.style.transform = '';
          stick.classList.remove('active');
        } else if (t.identifier === lookId) lookId = -1;
      }
    };
    this.canvas.addEventListener('touchend', end);
    this.canvas.addEventListener('touchcancel', end);
    for (const b of Array.from(ui.querySelectorAll<HTMLButtonElement>('.t-btn'))) {
      const a = b.dataset.a as string;
      const down = (e: Event) => {
        e.preventDefault();
        b.classList.add('down');
        if (a === 'fire') {
          this.fireHeld = true;
          this.firePressed = true;
        } else if (a === 'aim') this.aimHeld = !this.aimHeld;
        else if (a === 'pause') {
          for (const l of this.pauseListeners) l();
        } else this.press(a as Action, true);
      };
      const up = (e: Event) => {
        e.preventDefault();
        b.classList.toggle('down', a === 'aim' && this.aimHeld);
        if (a === 'fire') this.fireHeld = false;
        else if (a !== 'aim' && a !== 'pause') this.press(a as Action, false);
      };
      b.addEventListener('touchstart', down, { passive: false });
      b.addEventListener('touchend', up, { passive: false });
      b.addEventListener('touchcancel', up, { passive: false });
    }
  }

  onPause(cb: () => void): void {
    this.pauseListeners.push(cb);
  }

  onLockChange(cb: (locked: boolean) => void): void {
    this.lockListeners.push(cb);
  }

  isHeld(a: Action): boolean {
    return this.enabled && this.held.has(a);
  }

  wasPressed(a: Action): boolean {
    return this.enabled && this.pressed.has(a);
  }

  wasReleased(a: Action): boolean {
    return this.released.has(a);
  }

  /** À appeler en fin de frame : purge les événements ponctuels. */
  endFrame(): void {
    this.pressed.clear();
    this.released.clear();
    this.mouseDX = 0;
    this.mouseDY = 0;
    this.wheel = 0;
    this.firePressed = false;
  }

  private reset(): void {
    this.held.clear();
    this.fireHeld = false;
    this.aimHeld = false;
  }

  private onKeyDown = (e: KeyboardEvent): void => {
    const actions = CODE_TO_ACTIONS.get(e.code);
    if (!actions) return;
    // Empêche Tab de changer le focus, Espace de défiler, etc.
    if (e.code === 'Tab' || e.code === 'Space' || e.code.startsWith('Arrow') || e.ctrlKey) e.preventDefault();
    if (e.repeat) return;
    for (const a of actions) {
      if (a === 'pause') {
        for (const l of this.pauseListeners) l();
        continue;
      }
      this.held.add(a);
      this.pressed.add(a);
    }
  };

  private onKeyUp = (e: KeyboardEvent): void => {
    const actions = CODE_TO_ACTIONS.get(e.code);
    if (!actions) return;
    for (const a of actions) {
      this.held.delete(a);
      this.released.add(a);
    }
  };

  private onMouseDown = (e: MouseEvent): void => {
    if (!this.locked) return;
    if (e.button === 0) {
      this.fireHeld = true;
      this.firePressed = true;
    } else if (e.button === 2) {
      this.aimHeld = true;
    }
  };

  private onMouseUp = (e: MouseEvent): void => {
    if (e.button === 0) this.fireHeld = false;
    else if (e.button === 2) this.aimHeld = false;
  };

  private onMouseMove = (e: MouseEvent): void => {
    if (!this.locked) return;
    // Filtre les sauts aberrants que certains navigateurs envoient au verrouillage.
    if (Math.abs(e.movementX) > 400 || Math.abs(e.movementY) > 400) return;
    this.mouseDX += e.movementX;
    this.mouseDY += e.movementY;
  };

  private onWheel = (e: WheelEvent): void => {
    if (this.locked) this.wheel += Math.sign(e.deltaY);
  };
}
