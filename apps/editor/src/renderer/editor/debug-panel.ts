import type { Game, Instance, PlatformerBehavior } from '@pocket-studio/runtime';
import { toText } from '@pocket-studio/runtime';
import type { ProjectDoc } from './document.js';
import { explainMachine, explainObject, type WhyRow } from './debug-model.js';
import { drawThumb } from './panels.js';

const h = <K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> & { className?: string } = {}, ...children: (Node | string)[]) => {
  const el = document.createElement(tag);
  Object.assign(el, props);
  el.append(...children);
  return el;
};

const MARK: Record<string, string> = { pass: '✓', fail: '✗', skipped: '–', none: '·' };
const ARROW_WORD: Partial<Record<WhyRow['status'], string>> = { ran: 'taken', blocked: 'not taken' };
const STATUS: Record<WhyRow['status'], { icon: string; word: string }> = {
  ran: { icon: '✓', word: 'ran' },
  blocked: { icon: '✗', word: 'didn’t run' },
  'not-checked': { icon: '○', word: 'not checked' },
  off: { icon: '⏻', word: 'switched off' },
  broken: { icon: '⚠', word: 'has a problem' },
};
const HISTORY = 300;

/**
 * The debugger, shown beside the game while playing. Click an object in the
 * game and it lists every event that's about that object, whether it ran
 * this frame, and, for each condition, whether it was true for this object
 * and why (with the actual values). Works on rewound frames too.
 */
export class DebugPanel {
  readonly el = h('div', { className: 'debug' });
  target: string | null = null;
  private history = new Map<string, number[]>();
  private lastSampleTick = -1;

  constructor(
    private doc: ProjectDoc,
    private assetUrl: (p: string) => string,
    private actions: { jumpToEvent(eventId: string, aceId?: string): void; continue(): void },
  ) {}

  setTarget(id: string | null) {
    this.target = id;
  }

  reset() {
    this.target = null;
    this.history.clear();
    this.lastSampleTick = -1;
  }

  /** Refresh from the game's current moment. */
  update(game: Game) {
    const world = game.world;
    this.sample(game);
    const inst = this.target ? world.getInstance(this.target) : undefined;
    if (this.target && (!inst || inst.destroyed)) this.target = null;

    const parts: Node[] = [h('div', { className: 'debug-head' }, h('h3', {}, 'Debugger'), h('span', { className: 'mono subtle-inline' }, `frame ${world.tick}`))];

    const hit = game.breakpointHit;
    if (hit && game.paused) {
      const num = this.eventNumber(hit.eventId);
      const go = h('button', { className: 'btn small', textContent: 'Continue (F8)' });
      go.onclick = () => this.actions.continue();
      parts.push(h('div', { className: 'debug-break' }, h('span', {}, `⏸ Paused: event ${num} ran (breakpoint)`), go));
    }

    if (!inst) {
      parts.push(h('p', { className: 'panel-hint' }, 'Click an object in the game to see which events looked at it this frame, and why they did or didn’t run.'));
    } else {
      parts.push(this.targetCard(inst));
      parts.push(...this.whyList(game, inst));
    }
    parts.push(this.watch(game));
    this.el.replaceChildren(...parts);
  }

  private eventNumber(eventId: string): number {
    const sheet = this.doc.sheet;
    if (!sheet) return 0;
    let n = 0;
    let found = 0;
    const walk = (items: typeof sheet.events) => {
      for (const it of items) {
        if (it.kind === 'event') {
          n++;
          if (it.id === eventId) found = n;
        }
        if (it.kind !== 'comment') walk(it.children);
      }
    };
    walk(sheet.events);
    return found;
  }

  private targetCard(inst: Instance): HTMLElement {
    const thumb = h('canvas', { className: 'thumb', width: 48, height: 48 });
    void drawThumb(thumb, inst.type, this.assetUrl);
    const clear = h('button', { className: 'btn icon small', title: 'Stop inspecting', textContent: '✕' });
    clear.onclick = () => {
      this.target = null;
    };
    const facts: [string, string][] = [
      ['X', toText(Math.round(inst.x * 10) / 10)],
      ['Y', toText(Math.round(inst.y * 10) / 10)],
    ];
    const plat = inst.behaviors.find((b) => b.type === 'platformer') as PlatformerBehavior | undefined;
    if (plat) {
      facts.push(['Ground', plat.onGround ? 'on the ground' : 'in the air']);
      facts.push(['Speed', `${toText(Math.round(plat.vx))}, ${toText(Math.round(plat.vy))} px/s`]);
    }
    if (inst.type.kind === 'sprite') facts.push(['Animation', inst.animation]);
    if (inst.type.kind === 'text') facts.push(['Text', inst.text]);
    for (const [k, v] of inst.variables) facts.push([k, toText(typeof v === 'boolean' ? (v ? 1 : 0) : v)]);
    return h(
      'div',
      { className: 'debug-target' },
      h('div', { className: 'debug-target-head' }, thumb, h('div', {}, h('b', {}, inst.type.name), h('div', { className: 'mono subtle-inline' }, inst.id)), clear),
      h('div', { className: 'debug-facts' }, ...facts.flatMap(([k, v]) => [h('span', {}, k), h('span', { className: 'mono' }, v)])),
    );
  }

  private whyList(game: Game, inst: Instance): Node[] {
    const out: Node[] = [];
    const machine = explainMachine(this.doc.bundle, game.lastTrace, game.world.eventProblems, inst, inst.type.id);
    if (machine) {
      out.push(h('h4', { className: 'why-state-head' }, 'State ', h('span', { className: 'why-state' }, machine.state), h('span', { className: 'subtle-inline' }, ` for ${machine.since}`)));
      out.push(...this.whyRows(machine.rows));
    }
    const sheet = this.doc.sheet;
    if (!sheet) return out.length ? out : [h('p', { className: 'panel-hint' }, 'This scene has no events yet.')];
    const rows = explainObject(this.doc.bundle, sheet, game.lastTrace, game.world.eventProblems, inst.id, inst.type.id);
    if (!rows.length) return [...out, h('p', { className: 'panel-hint' }, `No events mention ${inst.type.name}.`)];
    return [...out, h('h4', {}, `Events about this ${inst.type.name}`), ...this.whyRows(rows)];
  }

  private whyRows(rows: WhyRow[]): Node[] {
    return [
      ...rows.map((r) => {
        const s = STATUS[r.status];
        const head = h(
          'button',
          { className: `why-row ${r.status}`, title: 'Show this event' },
          h('span', { className: 'why-icon' }, s.icon),
          h('span', { className: 'why-num' }, r.label ?? `Event ${r.number}`),
          h('span', { className: 'why-word' }, r.label?.startsWith('Arrow') ? (ARROW_WORD[r.status] ?? s.word) : s.word),
        );
        head.onclick = () => this.actions.jumpToEvent(r.eventId);
        const lines = r.lines.map((l) => {
          const line = h(
            'div',
            { className: `why-line ${l.mark}` },
            h('span', { className: 'why-mark' }, MARK[l.mark] ?? '·'),
            h('div', {}, h('div', { className: 'why-text' }, l.text), l.detail ? h('div', { className: 'why-detail' }, l.detail) : ''),
          );
          line.onclick = () => this.actions.jumpToEvent(r.eventId, l.aceId);
          return line;
        });
        return h('div', { className: 'why' }, head, h('div', { className: 'why-summary' }, r.summary), ...lines);
      }),
    ];
  }

  private sample(game: Game) {
    const tick = game.world.tick;
    if (tick === this.lastSampleTick || game.paused) return;
    this.lastSampleTick = tick;
    for (const [k, v] of game.globals) {
      if (typeof v !== 'number') continue;
      const arr = this.history.get(k) ?? [];
      arr.push(v);
      if (arr.length > HISTORY) arr.shift();
      this.history.set(k, arr);
    }
  }

  private watch(game: Game): HTMLElement {
    const box = h('div', { className: 'debug-watch' }, h('h4', {}, 'Global variables'));
    if (!game.globals.size) box.append(h('p', { className: 'panel-hint' }, 'None yet.'));
    for (const [k, v] of game.globals) {
      const spark = h('canvas', { className: 'spark', width: 120, height: 22 });
      drawSpark(spark, this.history.get(k) ?? []);
      box.append(h('div', { className: 'watch-row' }, h('span', { className: 'watch-name' }, k), spark, h('span', { className: 'watch-val mono' }, toText(typeof v === 'boolean' ? (v ? 1 : 0) : v))));
    }
    return box;
  }
}

function drawSpark(c: HTMLCanvasElement, values: number[]) {
  const ctx = c.getContext('2d');
  if (!ctx || values.length < 2) return;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  ctx.clearRect(0, 0, c.width, c.height);
  ctx.strokeStyle = '#8aa3ff';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  values.forEach((v, i) => {
    const x = (i / (HISTORY - 1)) * c.width;
    const y = c.height - 2 - ((v - min) / span) * (c.height - 4);
    if (i) ctx.lineTo(x, y);
    else ctx.moveTo(x, y);
  });
  ctx.stroke();
}
