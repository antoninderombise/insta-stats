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
    if (document.pointerLockElement === this.canvas) return;
    const p = this.canvas.requestPointerLock() as unknown as Promise<void> | undefined;
    // Certains navigateurs renvoient une promesse rejetée si le geste n'est pas valide.
    if (p && typeof p.catch === 'function') p.catch(() => undefined);
  }

  exitLock(): void {
    if (document.pointerLockElement) document.exitPointerLock();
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
