/**
 * HUD minimaliste : réticule SVG dynamique, compteur FPS, panneau de test.
 * (Vie, munitions, indicateur de discrétion et invites contextuelles : Phase 3.)
 */

const SVG_NS = 'http://www.w3.org/2000/svg';

export class HUD {
  readonly root: HTMLDivElement;
  private readonly fpsEl: HTMLDivElement;
  private readonly debugEl: HTMLDivElement;
  private readonly crosshair: SVGSVGElement;
  private readonly arms: SVGGElement[] = [];
  private spread = 0;
  private fpsAccum = 0;

  constructor(parent: HTMLElement) {
    this.root = document.createElement('div');
    this.root.className = 'hud hidden';
    parent.appendChild(this.root);

    this.crosshair = document.createElementNS(SVG_NS, 'svg');
    this.crosshair.setAttribute('class', 'crosshair');
    this.crosshair.setAttribute('viewBox', '0 0 44 44');
    const dot = document.createElementNS(SVG_NS, 'circle');
    dot.setAttribute('cx', '22');
    dot.setAttribute('cy', '22');
    dot.setAttribute('r', '1.6');
    dot.setAttribute('fill', '#f3ead8');
    this.crosshair.appendChild(dot);
    // Quatre branches qui s'écartent selon le mouvement / la visée.
    for (let i = 0; i < 4; i++) {
      const g = document.createElementNS(SVG_NS, 'g');
      g.setAttribute('class', 'arm');
      const line = document.createElementNS(SVG_NS, 'line');
      line.setAttribute('x1', '22');
      line.setAttribute('y1', '9');
      line.setAttribute('x2', '22');
      line.setAttribute('y2', '15');
      line.setAttribute('stroke', '#f3ead8');
      line.setAttribute('stroke-width', '1.6');
      line.setAttribute('stroke-linecap', 'round');
      g.appendChild(line);
      g.style.transform = `rotate(${i * 90}deg)`;
      this.crosshair.appendChild(g);
      this.arms.push(g);
    }
    this.root.appendChild(this.crosshair);

    this.fpsEl = document.createElement('div');
    this.fpsEl.className = 'fps hidden';
    this.root.appendChild(this.fpsEl);

    this.debugEl = document.createElement('div');
    this.debugEl.className = 'debug';
    this.root.appendChild(this.debugEl);
  }

  show(v: boolean): void {
    this.root.classList.toggle('hidden', !v);
  }

  showFps(v: boolean): void {
    this.fpsEl.classList.toggle('hidden', !v);
  }

  /** Écart du réticule : 0 (visée précise) .. 1 (course). */
  setSpread(target: number, aiming: boolean, dt: number): void {
    this.spread += (target - this.spread) * (1 - Math.exp(-12 * dt));
    const px = 8 * this.spread;
    for (let i = 0; i < 4; i++) this.arms[i].style.transform = `rotate(${i * 90}deg) translateY(${-px}px)`;
    this.crosshair.style.opacity = aiming ? '1' : '0.7';
  }

  updateFps(fps: number, dt: number): void {
    this.fpsAccum += dt;
    if (this.fpsAccum < 0.25) return;
    this.fpsAccum = 0;
    this.fpsEl.textContent = `${Math.round(fps)} FPS`;
  }

  setDebug(html: string): void {
    this.debugEl.innerHTML = html;
  }
}
