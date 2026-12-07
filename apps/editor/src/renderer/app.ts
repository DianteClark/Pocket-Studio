import { Game } from '@pocket-studio/runtime';
import type { FileWrite, LoadResponse } from '../shared/api.js';
import { DebugPanel } from './editor/debug-panel.js';
import { ProjectDoc } from './editor/document.js';
import { EventsView, GlobalsPanel } from './editor/events-view.js';
import { StatesView, locateInMachines } from './editor/states-view.js';
import { TilePalette } from './editor/tile-palette.js';
import { Inspector, LayersPanel, ObjectPalette } from './editor/panels.js';
import { SceneView, type Tool } from './editor/scene-view.js';

export interface Host {
  assetUrl(path: string): string;
  writeFiles(writes: FileWrite[]): Promise<void>;
}

type LoadedProject = Extract<LoadResponse, { ok: true }>;

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

/**
 * The editor for one open project: scene view, panels, toolbar, shortcuts,
 * autosave, and Play mode (which runs the in-memory project, unsaved edits
 * included, with the real engine).
 */
type Mode = 'scene' | 'events' | 'states';

/** "Ground", "tile 17" or "eraser", for the status bar. */
function tileBrushName(bundle: LoadedProject['bundle'], t: Extract<Tool, { kind: 'tiles' }>): string {
  const b = t.brush;
  if (b.kind === 'erase') return 'eraser';
  if (b.kind === 'tile') return `tile ${b.tile}`;
  const layer = Object.values(bundle.scenes).flatMap((s) => s.layers).find((l) => l.id === t.layerId);
  const ts = layer?.tiles && bundle.tilesets[layer.tiles.tileset];
  return ts?.terrains?.find((x) => x.id === b.terrain)?.name ?? 'terrain';
}

export class App {
  readonly doc: ProjectDoc;
  readonly view: SceneView;
  private palette: ObjectPalette;
  private layers: LayersPanel;
  private inspector: Inspector;
  readonly events: EventsView;
  private globals: GlobalsPanel;
  readonly states: StatesView;
  private tilePalette: TilePalette;
  /** Image files in the project (for "New tileset"). */
  private images: string[] = [];
  readonly debug: DebugPanel;
  /** Events that pause the game when they run. Kept for this editing session, not saved. */
  readonly breakpoints = new Set<string>();
  private lastDebugRefresh = 0;
  private lastDebugTick = -1;
  private handledHit: object | null = null;
  /** Which editor is showing in the middle. */
  mode: Mode = 'scene';
  private game: Game | null = null;
  /** Editor shown next to the running game, with edits applied live. */
  private split = false;
  private hotReloadQueued = false;
  private saveTimer = 0;
  private saving: Promise<void> | null = null;
  private saveError: string | null = null;
  private statsVisible = false;
  private statsTimer = 0;
  private disposers: (() => void)[] = [];

  constructor(
    res: LoadedProject,
    private host: Host,
  ) {
    this.doc = new ProjectDoc(res.bundle, res.files);
    this.view = new SceneView(this.doc, host.assetUrl);
    $('stage').prepend(this.view.el);

    this.palette = new ObjectPalette(this.doc, this.view, host.assetUrl);
    this.layers = new LayersPanel(this.doc, this.view);
    this.inspector = new Inspector(this.doc, this.view, () => this.layers.render());
    this.tilePalette = new TilePalette(this.doc, this.view, host.assetUrl, () => this.images);
    this.images = res.images ?? [];
    $('palette').replaceChildren(this.palette.el, this.tilePalette.el);
    this.layers.onActiveChange = () => this.tilePalette.sync();
    $('layers').replaceChildren(this.layers.el);
    $('inspector').replaceChildren(this.inspector.el);
    const bps = {
      has: (id: string) => this.breakpoints.has(id),
      toggle: (id: string) => {
        if (this.breakpoints.has(id)) this.breakpoints.delete(id);
        else this.breakpoints.add(id);
        const live = this.game?.tracer.breakpoints;
        if (live) {
          live.clear();
          for (const b of this.breakpoints) live.add(b);
        }
      },
    };
    this.events = new EventsView(this.doc, host.assetUrl, bps);
    this.states = new StatesView(this.doc, host.assetUrl, bps);
    $('states-host').replaceChildren(this.states.el);
    this.debug = new DebugPanel(this.doc, host.assetUrl, {
      jumpToEvent: (eventId, aceId) => this.jumpToEvent(eventId, aceId),
      continue: () => this.togglePause(),
    });
    $('debug-host').replaceChildren(this.debug.el);
    this.bindGamePicking();
    this.globals = new GlobalsPanel(this.doc);
    $('events-host').replaceChildren(this.events.el);
    for (const tab of document.querySelectorAll<HTMLButtonElement>('.stage-tabs .tab')) {
      tab.onclick = () => this.setMode(tab.dataset.tab as Mode);
    }

    this.view.onStatus = (s) => {
      $('status-pos').textContent = s.x === null ? '' : `${s.x}, ${s.y}`;
      $('status-zoom').textContent = `${Math.round(s.zoom * 100)}%`;
    };
    this.view.onToolChange = () => {
      this.palette.sync();
      this.tilePalette.sync();
      this.layers.render();
      this.updateStatus();
    };

    this.disposers.push(
      this.doc.onChange((kind) => {
        if (kind !== 'saved') {
          this.inspector.render();
          if (kind === 'data') {
            this.layers.render();
            this.tilePalette.sync();
            this.globals.render();
            this.scheduleSave();
            this.queueHotReload();
          }
        }
        this.updateStatus();
      }),
    );

    const onKey = (e: KeyboardEvent) => this.onKey(e);
    window.addEventListener('keydown', onKey);
    this.disposers.push(() => window.removeEventListener('keydown', onKey));
    const beforeUnload = (e: BeforeUnloadEvent) => {
      if (this.doc.dirty.size) {
        void this.saveNow();
        e.preventDefault();
      }
    };
    window.addEventListener('beforeunload', beforeUnload);
    this.disposers.push(() => window.removeEventListener('beforeunload', beforeUnload));

    this.bindToolbar();
    this.updateStatus();
    // Debug/test hook.
    (window as unknown as { __editor: App }).__editor = this;
  }

  async start() {
    await this.view.load();
    // Wait a frame for layout so the view knows its size before framing the scene.
    await new Promise((r) => requestAnimationFrame(r));
    this.view.frameScene();
    this.view.el.focus();
  }

  async dispose() {
    this.stopPlay();
    await this.saveNow();
    for (const d of this.disposers) d();
    this.view.destroy();
    this.events.destroy();
    this.states.destroy();
  }

  /** Switch between laying out the scene, editing its events, and editing state machines. */
  setMode(mode: Mode) {
    if (this.game && !this.split) this.setSplit(true);
    this.mode = mode;
    document.body.classList.toggle('mode-events', mode !== 'scene');
    document.body.classList.toggle('mode-states', mode === 'states');
    for (const tab of document.querySelectorAll<HTMLButtonElement>('.stage-tabs .tab')) {
      tab.classList.toggle('active', tab.dataset.tab === mode);
      tab.setAttribute('aria-selected', String(tab.dataset.tab === mode));
    }
    $('events-host').hidden = mode !== 'events';
    $('states-host').hidden = mode !== 'states';
    if (mode !== 'states') this.states.clearLive();
    this.view.el.hidden = mode !== 'scene';
    $('inspector').replaceChildren(mode === 'events' ? this.globals.el : this.inspector.el);
    if (mode === 'events') {
      this.events.render();
      this.events.el.focus();
    } else if (mode === 'states') {
      this.states.render();
      this.states.el.focus();
    } else {
      this.view.requestDraw();
      this.view.el.focus();
    }
    this.updateStatus();
  }

  // ------------------------------------------------------------------ toolbar

  private bindToolbar() {
    const on = (id: string, fn: () => void) => {
      const el = $(id);
      el.onclick = fn;
      this.disposers.push(() => (el.onclick = null));
    };
    on('play', () => (this.game ? this.stopPlay() : void this.startPlay()));
    on('split', () => this.setSplit(!this.split));
    on('tl-toggle', () => this.togglePause());
    on('tl-back', () => this.game?.stepFrame(-1));
    on('tl-fwd', () => this.game?.stepFrame(1));
    on('tl-replay', () => this.game?.replay());
    this.bindTimelineTrack();
    on('undo', () => this.doc.undo());
    on('redo', () => this.doc.redo());
    on('snap', () => this.toggleSnap());
    on('stats-toggle', () => this.setStatsVisible(!this.statsVisible));
    on('zoom-in', () => this.view.zoomBy(1));
    on('zoom-out', () => this.view.zoomBy(-1));
    on('zoom-fit', () => this.view.fitScene());
  }

  private toggleSnap() {
    this.view.snap = !this.view.snap;
    this.updateStatus();
  }

  private updateStatus() {
    const playing = !!this.game;
    const d = this.doc;
    const undo = $<HTMLButtonElement>('undo');
    const redo = $<HTMLButtonElement>('redo');
    // Undo works while playing too (side by side), and the game follows.
    undo.disabled = (playing && !this.split) || !d.canUndo;
    redo.disabled = (playing && !this.split) || !d.canRedo;
    undo.title = d.undoLabel ? `Undo ${d.undoLabel} (Ctrl+Z)` : 'Undo (Ctrl+Z)';
    redo.title = d.redoLabel ? `Redo ${d.redoLabel} (Ctrl+Shift+Z)` : 'Redo (Ctrl+Shift+Z)';
    const snap = $('snap');
    snap.classList.toggle('on', this.view.snap);
    snap.textContent = `Grid ${this.view.grid}`;
    snap.title = this.view.snap ? 'Snapping to grid (G to turn off, hold Alt to ignore)' : 'Not snapping (G to turn on)';

    const t = this.view.tool;
    const layer = d.layer(this.view.activeLayer)?.name ?? '';
    $('status-tool').textContent =
      t.kind === 'paint'
        ? `Painting ${d.bundle.objects[t.objectId]?.name ?? t.objectId} on “${layer}”`
        : t.kind === 'tiles'
          ? `${{ brush: 'Painting', rect: 'Rectangle of', fill: 'Filling with' }[t.mode]} ${tileBrushName(d.bundle, t)} on “${layer}”`
          : 'Select';
    $('status-sel').textContent = d.selection.size ? `${d.selection.size} selected` : '';

    const badge = $('events-badge');
    const problems = this.events?.problemCount ?? 0;
    badge.hidden = problems === 0;
    badge.textContent = String(problems);
    badge.title = `${problems} event problem${problems === 1 ? '' : 's'}`;

    const s = $('save-status');
    if (this.saveError) {
      s.textContent = 'Couldn’t save';
      s.title = this.saveError;
      s.className = 'save-status error';
    } else if (this.saving) {
      s.textContent = 'Saving…';
      s.className = 'save-status';
    } else if (d.dirty.size) {
      s.textContent = 'Unsaved changes';
      s.className = 'save-status';
    } else {
      s.textContent = 'All changes saved';
      s.title = '';
      s.className = 'save-status saved';
    }
  }

  // ------------------------------------------------------------------ saving

  private scheduleSave() {
    clearTimeout(this.saveTimer);
    if (!this.doc.dirty.size || this.doc.inProgress) return;
    this.saveTimer = window.setTimeout(() => void this.saveNow(), 600);
  }

  /** Write every changed file now. Safe to call repeatedly. */
  async saveNow(): Promise<void> {
    clearTimeout(this.saveTimer);
    if (this.saving) await this.saving;
    const writes = this.doc.pendingWrites();
    if (!writes.length) return;
    // Snapshot the data being written, so edits made while saving stay dirty.
    const snapshot = writes.map((w) => ({ path: w.path, data: structuredClone(w.data) }));
    const before = new Map(snapshot.map((w) => [w.path, JSON.stringify(w.data)]));
    this.saving = (async () => {
      try {
        await this.host.writeFiles(snapshot);
        this.saveError = null;
        const unchanged = this.doc.pendingWrites().filter((w) => JSON.stringify(w.data) === before.get(w.path));
        this.doc.markSaved(unchanged.map((w) => w.path));
      } catch (e) {
        this.saveError = (e as Error).message;
      }
    })();
    this.updateStatus();
    await this.saving;
    this.saving = null;
    this.updateStatus();
    if (this.doc.dirty.size && !this.saveError) this.scheduleSave();
  }

  // ------------------------------------------------------------------ play mode

  /** Show the editor beside the running game; every edit is applied to the game live. */
  setSplit(on: boolean) {
    this.split = on;
    document.body.classList.toggle('split', on);
    this.updateStatus();
    $('split').classList.toggle('on', on);
    $('split').textContent = on ? '⧉ Game only' : '⧉ Edit while playing';
    this.view.requestDraw();
    if (!on) $('game').focus();
  }

  /** Apply the latest edits to the running game, at most once per frame (so dragging updates it live). */
  private queueHotReload() {
    if (!this.game || this.hotReloadQueued) return;
    this.hotReloadQueued = true;
    requestAnimationFrame(() => {
      this.hotReloadQueued = false;
      const g = this.game;
      if (!g) return;
      g.hotReload(this.doc.bundle).then(
        () => this.showPlayProblems(g),
        (e) => console.warn('[pocket-studio] live edit failed', e),
      );
    });
  }

  async startPlay(opts: { at?: { x: number; y: number } } = {}) {
    if (this.game) return;
    if (this.doc.inProgress) this.doc.commit();
    void this.saveNow();
    document.body.classList.add('playing');
    const canvas = $<HTMLCanvasElement>('game');
    canvas.hidden = false;
    $('play').textContent = '■ Stop';
    $('play').classList.add('stop');
    try {
      const game = new Game({
        canvas,
        bundle: structuredClone(this.doc.bundle),
        assetUrl: this.host.assetUrl,
        // Keys go to the game only while it has focus, so the editor can be used next to it.
        inputTarget: canvas,
        scene: this.doc.sceneId,
      });
      if (opts.at) game.placePlayer(opts.at.x, opts.at.y);
      this.game = game;
      (window as unknown as { __game?: Game }).__game = game;
      await game.load();
      if (this.game !== game) return; // stopped while loading
      for (const b of this.breakpoints) game.tracer.breakpoints.add(b);
      this.debug.reset();
      $('debug-host').hidden = false;
      game.start();
      this.showPlayProblems(game);
      cancelAnimationFrame(this.timelineRaf);
      this.timelineRaf = requestAnimationFrame(this.updateTimeline);
      canvas.focus();
      $('hint').classList.remove('gone');
      window.addEventListener('keydown', () => $('hint').classList.add('gone'), { once: true });
      this.setStatsVisible(this.statsVisible);
    } catch (e) {
      this.stopPlay();
      alert(`Couldn't start the game: ${(e as Error).message}`);
    }
    this.updateStatus();
  }

  stopPlay() {
    if (!this.game) return;
    this.game.dispose();
    this.game = null;
    (window as unknown as { __game?: Game }).__game = undefined;
    document.body.classList.remove('playing', 'split');
    this.split = false;
    $('split').classList.remove('on');
    $('split').textContent = '⧉ Edit while playing';
    $('game').hidden = true;
    $('stats').hidden = true;
    $('play-problems').hidden = true;
    $('debug-host').hidden = true;
    $('debug-box').hidden = true;
    this.events.clearActivity();
    this.states.clearLive();
    $('play').textContent = '▶ Play';
    $('play').classList.remove('stop');
    clearTimeout(this.statsTimer);
    cancelAnimationFrame(this.timelineRaf);
    this.view.requestDraw();
    this.view.el.focus();
    this.updateStatus();
  }

  // ------------------------------------------------------------------ rewind timeline

  /** Pause, or continue. Continuing from a rewound moment starts a new future from there. */
  togglePause() {
    const g = this.game;
    if (!g) return;
    if (g.paused || g.replaying) {
      if (g.replaying) g.replaying = false;
      if (g.paused) g.resume();
      else g.paused = true;
    } else g.paused = true;
    $('game').focus();
  }

  private bindTimelineTrack() {
    const track = $('tl-track');
    let dragging = false;
    const seekTo = (clientX: number) => {
      const g = this.game;
      if (!g) return;
      const r = track.getBoundingClientRect();
      const f = Math.max(0, Math.min(1, (clientX - r.left) / r.width));
      const tl = g.timeline;
      g.replaying = false;
      g.seek(tl.start + f * (tl.end - tl.start));
    };
    track.onpointerdown = (e) => {
      dragging = true;
      track.setPointerCapture(e.pointerId);
      seekTo(e.clientX);
    };
    track.onpointermove = (e) => {
      if (dragging) seekTo(e.clientX);
    };
    track.onpointerup = (e) => {
      dragging = false;
      track.releasePointerCapture(e.pointerId);
      $('game').focus();
    };
  }

  private timelineRaf = 0;
  private updateTimeline = () => {
    const g = this.game;
    if (!g) return;
    const tl = g.timeline;
    const span = Math.max(1, tl.end - tl.start);
    const f = (g.world.tick - tl.start) / span;
    $('tl-fill').style.width = `${Math.max(0, Math.min(1, f)) * 100}%`;
    $('tl-head').style.left = `${Math.max(0, Math.min(1, f)) * 100}%`;
    const past = g.inPast;
    $('timeline').classList.toggle('past', past);
    const secs = (t: number) => `${(t / 60).toFixed(2)} s`;
    const hit = g.paused ? g.breakpointHit : null;
    const label = hit
      ? `Breakpoint: ${this.describeEvent(hit.eventId)} ran · ${secs(g.world.tick)}`
      : g.replaying
      ? `Replaying ${secs(g.world.tick)}`
      : g.paused
        ? past
          ? `Rewound to ${secs(g.world.tick)} of ${secs(tl.end)}`
          : `Paused at ${secs(g.world.tick)}`
        : `Live · ${secs(tl.end - tl.start)} recorded`;
    $('tl-label').textContent = label;
    $('tl-toggle').textContent = g.paused || g.replaying ? '▶' : '⏸';
    $('tl-toggle').title = g.paused && past ? 'Continue playing from here: what happened after this is discarded (F8)' : 'Pause / resume (F8)';
    $('tl-replay').hidden = !(g.paused && past);
    if (g.breakpointHit && g.breakpointHit !== this.handledHit) {
      this.handledHit = g.breakpointHit;
      this.jumpToEvent(g.breakpointHit.eventId);
    }
    this.refreshDebug(g);
    this.timelineRaf = requestAnimationFrame(this.updateTimeline);
  };

  /** Update the debugger, the sheet's live marks and the highlight box (a few times a second, or on every rewind step). */
  private refreshDebug(g: Game) {
    const now = performance.now();
    const moved = g.world.tick !== this.lastDebugTick;
    if (!(moved && (g.paused || now - this.lastDebugRefresh > 120))) {
      this.placeDebugBox(g);
      return;
    }
    this.lastDebugRefresh = now;
    this.lastDebugTick = g.world.tick;
    this.debug.update(g);
    if (this.mode === 'events') this.events.showActivity(g.lastTrace, g.tracer.runs);
    if (this.mode === 'states') this.states.showLive(g, this.debug.target);
    this.placeDebugBox(g);
  }

  private placeDebugBox(g: Game) {
    const box = $('debug-box');
    const inst = this.debug.target ? g.world.getInstance(this.debug.target) : undefined;
    if (!inst) {
      box.hidden = true;
      return;
    }
    const canvas = $('game').getBoundingClientRect();
    const stage = $('stage').getBoundingClientRect();
    const r = g.screenRectOf(inst);
    box.hidden = false;
    box.style.left = `${canvas.left - stage.left + r.left - 2}px`;
    box.style.top = `${canvas.top - stage.top + r.top - 2}px`;
    box.style.width = `${r.width + 4}px`;
    box.style.height = `${r.height + 4}px`;
  }

  /** Click an object in the running game to inspect it in the debugger (and select it in the editor). */
  private bindGamePicking() {
    const canvas = $('game');
    canvas.addEventListener('pointerdown', (e) => {
      const g = this.game;
      if (!g) return;
      const r = canvas.getBoundingClientRect();
      const inst = g.instanceAt(e.clientX - r.left, e.clientY - r.top);
      this.debug.setTarget(inst?.id ?? null);
      if (inst && this.doc.find(inst.id)) this.doc.setSelection([inst.id]);
      this.lastDebugTick = -1; // refresh now
    });
  }

  /** Show an event (and optionally one of its conditions/actions) in the sheet, next to the game. */
  jumpToEvent(eventId: string, aceId?: string) {
    if (this.game && !this.split) this.setSplit(true);
    if (locateInMachines(this.doc.bundle, eventId)) {
      if (this.mode !== 'states') this.setMode('states');
      this.states.reveal(aceId ?? eventId);
    } else {
      if (this.mode !== 'events') this.setMode('events');
      this.events.reveal(aceId ?? eventId);
    }
    this.lastDebugTick = -1;
  }

  /** "event 4", or "Hero › Air event" / "arrow Ground → Air" for state machines. */
  private describeEvent(id: string): string {
    const loc = locateInMachines(this.doc.bundle, id);
    if (!loc) return `event ${this.events.numberOf(id)}`;
    const o = this.doc.bundle.objects[loc.objectId]!;
    const sm = o.stateMachine!;
    const name = (s: string) => (s === '*' ? 'Any state' : (sm.states.find((x) => x.id === s)?.name ?? '?'));
    if (loc.transitionId) {
      const t = sm.transitions.find((x) => x.id === loc.transitionId)!;
      return `${o.name} arrow ${name(t.from)} → ${name(t.to)}`;
    }
    return `${o.name} › ${name(loc.stateId!)} event`;
  }

  /** Tell the player (gently) when some events were skipped because they have problems. */
  private showPlayProblems(game: Game) {
    const el = $('play-problems');
    const problems = game.world.eventProblems;
    if (!problems.length) {
      el.hidden = true;
      return;
    }
    const events = new Set(problems.map((p) => p.eventNumber));
    const show = document.createElement('button');
    show.className = 'btn small';
    show.textContent = 'Show';
    show.onclick = () => this.setMode('events');
    el.replaceChildren(`⚠ ${events.size} event${events.size === 1 ? '' : 's'} skipped: ${problems[0]!.message}${problems.length > 1 ? ' …' : ''} `, show);
    el.hidden = false;
  }

  get playing() {
    return !!this.game;
  }

  private setStatsVisible(v: boolean) {
    this.statsVisible = v;
    $('stats-toggle').classList.toggle('on', v);
    const el = $('stats');
    el.hidden = !(v && this.game);
    clearTimeout(this.statsTimer);
    const tick = () => {
      const g = this.game;
      if (!g || !this.statsVisible) return;
      const s = g.stats;
      const fpsClass = s.fps >= 58 ? 'good' : s.fps >= 45 ? 'warn' : 'bad';
      el.innerHTML =
        `<b class="${fpsClass}">${s.fps}</b> fps<br>` +
        `logic <b>${s.logicMs.toFixed(2)}</b> ms<br>` +
        `render <b>${s.renderMs.toFixed(2)}</b> ms<br>` +
        `objects <b>${s.instances.toLocaleString()}</b><br>` +
        `sprites drawn <b>${s.quads.toLocaleString()}</b><br>` +
        `draw calls <b>${s.drawCalls}</b>`;
      this.statsTimer = window.setTimeout(tick, 250);
    };
    tick();
  }

  // ------------------------------------------------------------------ keyboard

  private onKey(e: KeyboardEvent) {
    const mod = e.ctrlKey || e.metaKey;
    const target = e.target as HTMLElement;
    const typing = target.matches('input, select, textarea');

    if (mod && e.code === 'KeyS') {
      e.preventDefault();
      void this.saveNow();
      return;
    }
    if (e.code === 'F5') {
      e.preventDefault();
      if (this.game) this.stopPlay();
      else void this.startPlay();
      return;
    }
    if (mod && (e.code === 'Digit1' || e.code === 'Digit2' || e.code === 'Digit3')) {
      e.preventDefault();
      this.setMode(e.code === 'Digit1' ? 'scene' : e.code === 'Digit2' ? 'events' : 'states');
      return;
    }

    if (mod && e.shiftKey && e.code === 'KeyE' && this.game) {
      e.preventDefault();
      this.setSplit(!this.split);
      return;
    }
    // While playing, keys go to the game, unless the editor beside it has focus.
    const inGame = target === $('game') || target === document.body;
    if (this.game && (!this.split || inGame)) {
      if (e.code === 'Escape') this.stopPlay();
      else if (e.code === 'F8') {
        e.preventDefault();
        this.togglePause();
      } else if ((e.code === 'Comma' || e.code === 'Period') && (this.game.paused || this.game.replaying)) {
        e.preventDefault();
        this.game.replaying = false;
        this.game.stepFrame((e.code === 'Comma' ? -1 : 1) * (e.shiftKey ? 10 : 1));
      } else if (e.code === 'F3') {
        e.preventDefault();
        this.setStatsVisible(!this.statsVisible);
      } else if (e.code === 'KeyR' && mod) {
        e.preventDefault();
        this.game.restart();
      }
      return;
    }
    if (typing || (e.target as HTMLElement).isContentEditable) return;
    if (mod && e.code === 'KeyZ') {
      e.preventDefault();
      if (e.shiftKey) this.doc.redo();
      else this.doc.undo();
      return;
    }
    if (mod && e.code === 'KeyY') {
      e.preventDefault();
      this.doc.redo();
      return;
    }
    // Everything below is for the scene editor; the events view handles its own keys.
    if (this.mode !== 'scene' || document.querySelector('.modal-backdrop')) return;

    const d = this.doc;
    const v = this.view;
    const handled = () => e.preventDefault();
    if (this.tilePalette.handleKey(e)) return handled();

    if (mod && e.code === 'KeyD') {
      handled();
      if (d.selection.size) d.edit('Duplicate', () => d.duplicateSelection(v.grid, 0));
    } else if (mod && e.code === 'KeyA') {
      handled();
      const ids = d.scene.layers.filter((l) => !v.hiddenLayers.has(l.id)).flatMap((l) => l.instances.map((i) => i.id));
      d.setSelection(ids);
    } else if (e.code === 'Delete' || e.code === 'Backspace') {
      handled();
      if (d.selection.size) d.edit('Delete', () => d.removeInstances([...d.selection]));
    } else if (e.code === 'Escape') {
      if (v.tool.kind !== 'select') v.setTool({ kind: 'select' });
      else d.setSelection([]);
    } else if (e.code.startsWith('Arrow') && d.selection.size) {
      handled();
      const step = e.shiftKey ? v.grid : 1;
      const dx = e.code === 'ArrowLeft' ? -step : e.code === 'ArrowRight' ? step : 0;
      const dy = e.code === 'ArrowUp' ? -step : e.code === 'ArrowDown' ? step : 0;
      d.edit('Nudge', () => {
        for (const { inst } of d.selectedInstances()) {
          inst.x += dx;
          inst.y += dy;
        }
      });
    } else if (e.code === 'KeyG' && !mod) {
      this.toggleSnap();
    } else if (e.code === 'KeyF' && !mod) {
      v.centerOnSelection();
    } else if ((e.key === '=' || e.key === '+') && !mod) {
      v.zoomBy(1);
    } else if (e.key === '-' && !mod) {
      v.zoomBy(-1);
    } else if (e.key === '0' && !mod) {
      v.fitScene();
    } else if (e.key === '1' && !mod) {
      v.setZoom(1);
    } else if (e.code === 'KeyP' && !mod && !this.game) {
      // Play from here: start with the player at the mouse.
      const at = v.mouseWorld;
      void this.startPlay(at ? { at } : {});
    }
  }
}
