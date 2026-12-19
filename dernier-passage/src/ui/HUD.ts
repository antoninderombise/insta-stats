/**
 * HUD minimaliste en SVG/HTML :
 *  - réticule dynamique, marqueur d'impact ;
 *  - vie, outil actif + munitions, ressources ;
 *  - indicateur de discrétion (œil + halo : caché / exposé / suspect / repéré) ;
 *  - invites contextuelles ([E] Ramasser…), messages éphémères ;
 *  - sac de craft (Tab), écran de défaite.
 */
import { RECIPES, RESOURCE_LABELS, type Inventory, type Resource } from '../gameplay/InventoryCrafting';

const SVG_NS = 'http://www.w3.org/2000/svg';

export type StealthState = 'hidden' | 'exposed' | 'suspect' | 'detected';

export interface HudStatus {
  health: number;
  toolLabel: string;
  toolStatus: string;
  reloading: boolean;
  stealth: StealthState;
  threat: number;
  listening: boolean;
}

export class HUD {
  readonly root: HTMLDivElement;
  private readonly fpsEl: HTMLDivElement;
  private readonly debugEl: HTMLDivElement;
  private readonly crosshair: SVGSVGElement;
  private readonly arms: SVGGElement[] = [];
  private readonly hitEl: SVGSVGElement;
  private readonly healthFill: HTMLElement;
  private readonly healthWrap: HTMLElement;
  private readonly toolName: HTMLElement;
  private readonly toolAmmo: HTMLElement;
  private readonly resEl: HTMLElement;
  private readonly eye: SVGSVGElement;
  private readonly eyeRing: SVGCircleElement;
  private readonly eyeLid: SVGPathElement;
  private readonly eyeLabel: HTMLElement;
  private readonly promptEl: HTMLDivElement;
  private readonly toastEl: HTMLDivElement;
  private readonly objectiveEl: HTMLDivElement;
  private readonly listenEl: HTMLDivElement;
  private readonly bagEl: HTMLDivElement;
  private readonly deathEl: HTMLDivElement;
  private readonly zoneEl: HTMLDivElement;
  private readonly checkpointEl: HTMLDivElement;
  private readonly victoryEl: HTMLDivElement;
  private zoneTimer = 0;
  private checkpointTimer = 0;
  private spread = 0;
  private fpsAccum = 0;
  private hitTimer = 0;
  private toastTimer = 0;
  private lastPrompt = '';
  private lastRes = '';
  private lastTool = '';

  constructor(parent: HTMLElement) {
    this.root = document.createElement('div');
    this.root.className = 'hud hidden';
    parent.appendChild(this.root);

    // --- Réticule ---------------------------------------------------------------
    this.crosshair = svg('svg', { class: 'crosshair', viewBox: '0 0 44 44' }) as SVGSVGElement;
    this.crosshair.appendChild(svg('circle', { cx: 22, cy: 22, r: 1.6, fill: '#f3ead8' }));
    for (let i = 0; i < 4; i++) {
      const g = svg('g', { class: 'arm' }) as SVGGElement;
      g.appendChild(svg('line', { x1: 22, y1: 9, x2: 22, y2: 15, stroke: '#f3ead8', 'stroke-width': 1.6, 'stroke-linecap': 'round' }));
      g.style.transform = `rotate(${i * 90}deg)`;
      this.crosshair.appendChild(g);
      this.arms.push(g);
    }
    this.root.appendChild(this.crosshair);

    this.hitEl = svg('svg', { class: 'hitmarker', viewBox: '0 0 44 44' }) as SVGSVGElement;
    for (const [x1, y1, x2, y2] of [
      [12, 12, 17, 17],
      [32, 12, 27, 17],
      [12, 32, 17, 27],
      [32, 32, 27, 27],
    ])
      this.hitEl.appendChild(svg('line', { x1, y1, x2, y2, stroke: 'currentColor', 'stroke-width': 2.2, 'stroke-linecap': 'round' }));
    this.root.appendChild(this.hitEl);

    // --- Vie (bas gauche) --------------------------------------------------------
    const vitals = div('vitals', this.root);
    this.healthWrap = div('health', vitals);
    this.healthWrap.innerHTML =
      '<svg viewBox="0 0 24 24" class="heart"><path d="M12 21s-7.5-4.6-9.6-9.3C.9 8.3 3 4.5 6.6 4.5c2.1 0 3.7 1.2 5.4 3.2 1.7-2 3.3-3.2 5.4-3.2 3.6 0 5.7 3.8 4.2 7.2C19.5 16.4 12 21 12 21z" fill="currentColor"/></svg><div class="bar"><i></i></div>';
    this.healthFill = this.healthWrap.querySelector('.bar > i') as HTMLElement;

    // --- Outil (bas droite) -------------------------------------------------------
    const tool = div('tool', this.root);
    this.toolAmmo = div('ammo', tool);
    this.toolName = div('name', tool);
    this.resEl = div('resources', tool);

    // --- Discrétion (haut centre) ----------------------------------------------------
    const stealth = div('stealth', this.root);
    this.eye = svg('svg', { viewBox: '0 0 64 40', class: 'eye' }) as SVGSVGElement;
    this.eyeRing = svg('circle', { cx: 32, cy: 20, r: 17, fill: 'none', 'stroke-width': 2, 'stroke-dasharray': '106.8', 'stroke-dashoffset': '106.8', transform: 'rotate(-90 32 20)' }) as SVGCircleElement;
    this.eye.appendChild(svg('circle', { cx: 32, cy: 20, r: 17, fill: 'none', stroke: 'rgba(243,234,216,0.15)', 'stroke-width': 2 }));
    this.eye.appendChild(this.eyeRing);
    this.eye.appendChild(svg('path', { d: 'M18 20 Q32 8 46 20 Q32 32 18 20 Z', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.8 }));
    this.eye.appendChild(svg('circle', { cx: 32, cy: 20, r: 4, fill: 'currentColor' }));
    this.eyeLid = svg('path', { d: 'M18 20 Q32 8 46 20 Q32 26 18 20 Z', fill: '#14110d', stroke: 'currentColor', 'stroke-width': 1.8 }) as SVGPathElement;
    this.eye.appendChild(this.eyeLid);
    stealth.appendChild(this.eye);
    this.eyeLabel = div('label', stealth);

    this.objectiveEl = div('objective', this.root);
    this.promptEl = div('prompt hidden', this.root);
    this.toastEl = div('toast hidden', this.root);
    this.listenEl = div('listen hidden', this.root);
    this.listenEl.textContent = 'Écoute';

    this.bagEl = div('bag hidden', this.root);
    this.deathEl = div('death hidden', this.root);
    this.deathEl.innerHTML = '<h2>Vous êtes mort</h2><p>Cliquez ou appuyez sur [R] pour reprendre au dernier point de passage</p>';

    this.zoneEl = div('zonecard', this.root);
    this.checkpointEl = div('checkpoint', this.root);
    this.checkpointEl.innerHTML =
      '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="1.6" stroke-dasharray="40 17" stroke-linecap="round"/></svg>Point de passage';
    // L'écran de victoire est hors du HUD (il reste visible hors du jeu).
    this.victoryEl = div('victory', parent);

    this.fpsEl = div('fps hidden', this.root);
    this.debugEl = div('debug hidden', this.root);
  }

  show(v: boolean): void {
    this.root.classList.toggle('hidden', !v);
  }

  showFps(v: boolean): void {
    this.fpsEl.classList.toggle('hidden', !v);
  }

  showDebug(v: boolean): void {
    this.debugEl.classList.toggle('hidden', !v);
  }

  get debugVisible(): boolean {
    return !this.debugEl.classList.contains('hidden');
  }

  setDebug(html: string): void {
    this.debugEl.innerHTML = html;
  }

  setObjective(text: string, flash = false): void {
    this.objectiveEl.textContent = text;
    if (flash) {
      this.objectiveEl.classList.remove('flash');
      void this.objectiveEl.offsetWidth; // relance l'animation CSS
      this.objectiveEl.classList.add('flash');
    }
  }

  /** Carte de titre au passage dans une nouvelle zone. */
  zoneCard(title: string, subtitle: string): void {
    this.zoneEl.innerHTML = `<small>${subtitle}</small><b>${title}</b><i></i>`;
    this.zoneEl.classList.add('on');
    this.zoneTimer = 4;
  }

  /** Icône « sauvegarde » discrète en haut à droite. */
  checkpoint(): void {
    this.checkpointEl.classList.add('on');
    this.checkpointTimer = 2.6;
  }

  showVictory(stats: { time: number; stealth: number; combat: number; resources: number; deaths: number } | null, onReplay?: () => void): void {
    if (!stats) {
      this.victoryEl.classList.remove('on');
      return;
    }
    const m = Math.floor(stats.time / 60);
    const sec = Math.floor(stats.time % 60);
    this.victoryEl.innerHTML =
      `<small>Extraction réussie</small><h2>Dernier passage</h2>` +
      `<p>Le camion s’éloigne de la ville. Derrière la bâche, le soleil couchant allume une dernière fois les façades envahies de lierre.</p>` +
      `<div class="stats">` +
      `<div><b>${m}:${String(sec).padStart(2, '0')}</b><span>Durée</span></div>` +
      `<div><b>${stats.stealth}</b><span>Furtifs</span></div>` +
      `<div><b>${stats.combat}</b><span>Combats</span></div>` +
      `<div><b>${stats.resources}</b><span>Ressources</span></div>` +
      `<div><b>${stats.deaths}</b><span>Morts</span></div>` +
      `</div><button type="button">Rejouer</button>`;
    (this.victoryEl.querySelector('button') as HTMLButtonElement).onclick = () => onReplay?.();
    requestAnimationFrame(() => this.victoryEl.classList.add('on'));
  }

  /** Écart du réticule : 0 (visée précise) .. 1 (course). */
  setSpread(target: number, aiming: boolean, dt: number): void {
    this.spread += (target - this.spread) * (1 - Math.exp(-12 * dt));
    const px = 8 * this.spread;
    for (let i = 0; i < 4; i++) this.arms[i].style.transform = `rotate(${i * 90}deg) translateY(${-px}px)`;
    this.crosshair.style.opacity = aiming ? '1' : '0.7';
  }

  hitMarker(head: boolean, kill: boolean): void {
    this.hitTimer = kill ? 0.35 : 0.2;
    this.hitEl.style.color = kill ? '#d4553f' : head ? '#e2b36a' : '#f3ead8';
    this.hitEl.style.opacity = '1';
  }

  toast(text: string, duration = 2.6): void {
    this.toastEl.textContent = text;
    this.toastEl.classList.remove('hidden');
    this.toastTimer = duration;
  }

  setPrompt(key: string | null, text = ''): void {
    const html = key ? `<kbd>${key}</kbd>${text}` : '';
    if (html === this.lastPrompt) return;
    this.lastPrompt = html;
    this.promptEl.innerHTML = html;
    this.promptEl.classList.toggle('hidden', !key);
  }

  showDeath(v: boolean): void {
    this.deathEl.classList.toggle('hidden', !v);
  }

  update(dt: number, s: HudStatus, inv: Inventory): void {
    // Vie
    const h = Math.max(0, s.health) / 100;
    this.healthFill.style.transform = `scaleX(${h})`;
    this.healthWrap.classList.toggle('low', h < 0.3);

    // Outil
    const toolKey = s.toolLabel + s.toolStatus + s.reloading;
    if (toolKey !== this.lastTool) {
      this.lastTool = toolKey;
      this.toolName.textContent = s.toolLabel;
      this.toolAmmo.textContent = s.reloading ? 'Rechargement…' : s.toolStatus;
    }
    const resKey = JSON.stringify(inv.resources) + JSON.stringify(inv.items);
    if (resKey !== this.lastRes) {
      this.lastRes = resKey;
      const r = inv.resources;
      this.resEl.innerHTML =
        `<span title="Briques / bouteilles">${icon('throw')}${r.brick + r.bottle}</span>` +
        `<span title="Kits de soin">${icon('med')}${inv.items.medkit}</span>` +
        `<span title="Surins">${icon('shiv')}${inv.items.shiv}</span>`;
      if (!this.bagEl.classList.contains('hidden')) this.renderBag(inv);
    }

    // Discrétion
    const colors: Record<StealthState, string> = { hidden: '#8fa58a', exposed: '#f3ead8', suspect: '#e2b36a', detected: '#d4553f' };
    const labels: Record<StealthState, string> = { hidden: 'Caché', exposed: '', suspect: 'Suspect', detected: 'Repéré' };
    this.eye.style.color = colors[s.stealth];
    this.eyeRing.setAttribute('stroke', colors[s.stealth]);
    this.eyeRing.setAttribute('stroke-dashoffset', String(106.8 * (1 - s.threat)));
    this.eyeLid.style.opacity = s.stealth === 'hidden' ? '1' : '0';
    this.eyeLabel.textContent = labels[s.stealth];
    this.listenEl.classList.toggle('hidden', !s.listening);

    // Éphémères
    if (this.hitTimer > 0) {
      this.hitTimer -= dt;
      if (this.hitTimer <= 0) this.hitEl.style.opacity = '0';
    }
    if (this.toastTimer > 0) {
      this.toastTimer -= dt;
      if (this.toastTimer <= 0) this.toastEl.classList.add('hidden');
    }
    if (this.zoneTimer > 0) {
      this.zoneTimer -= dt;
      if (this.zoneTimer <= 0) this.zoneEl.classList.remove('on');
    }
    if (this.checkpointTimer > 0) {
      this.checkpointTimer -= dt;
      if (this.checkpointTimer <= 0) this.checkpointEl.classList.remove('on');
    }
  }

  updateFps(fps: number, dt: number): void {
    this.fpsAccum += dt;
    if (this.fpsAccum < 0.25) return;
    this.fpsAccum = 0;
    this.fpsEl.textContent = `${Math.round(fps)} FPS`;
  }

  // ------------------------------------------------------------------ sac de craft

  get bagOpen(): boolean {
    return !this.bagEl.classList.contains('hidden');
  }

  showBag(v: boolean, inv: Inventory): void {
    this.bagEl.classList.toggle('hidden', !v);
    if (v) this.renderBag(inv);
  }

  private renderBag(inv: Inventory): void {
    const res = (Object.keys(RESOURCE_LABELS) as Resource[])
      .map((k) => `<div class="res"><span>${RESOURCE_LABELS[k]}</span><b>${inv.resources[k]}</b></div>`)
      .join('');
    const recipes = RECIPES.map((r, i) => {
      const cost = (Object.entries(r.cost) as [Resource, number][]).map(([k, n]) => `${n} ${RESOURCE_LABELS[k].toLowerCase()}`).join(' + ');
      const owned = r.id === 'ammo' ? inv.resources.ammo : inv.items[r.id];
      return `<div class="recipe ${inv.canCraft(r) ? 'ok' : 'no'}"><kbd>${i + 1}</kbd><div><b>${r.label}</b><small>${cost}</small></div><em>${owned}</em></div>`;
    }).join('');
    const heal = `<div class="recipe ${inv.items.medkit > 0 ? 'ok' : 'no'}"><kbd>5</kbd><div><b>Utiliser un kit de soin</b><small>+50 points de vie</small></div><em>${inv.items.medkit}</em></div>`;
    this.bagEl.innerHTML = `<h2>Sac</h2><div class="cols"><div class="resources-list">${res}</div><div class="recipes">${recipes}${heal}</div></div><p class="hint">Tab pour fermer — le temps est ralenti, pas arrêté.</p>`;
  }
}

// ---------------------------------------------------------------------------

function svg(tag: string, attrs: Record<string, string | number>): SVGElement {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return el;
}

function div(cls: string, parent: HTMLElement): HTMLDivElement {
  const d = document.createElement('div');
  d.className = cls;
  parent.appendChild(d);
  return d;
}

function icon(kind: 'throw' | 'med' | 'shiv'): string {
  const paths = {
    throw: '<rect x="4" y="8" width="16" height="8" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M9 8v8M15 8v8" stroke="currentColor" stroke-width="1.2"/>',
    med: '<rect x="4" y="6" width="16" height="13" rx="2" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M12 9.5v6M9 12.5h6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
    shiv: '<path d="M5 19l3-3M8 16l10-11-2 7z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"/>',
  };
  return `<svg viewBox="0 0 24 24" class="ico">${paths[kind]}</svg>`;
}
