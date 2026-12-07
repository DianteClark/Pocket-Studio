import { newId, VAR_NAME, type ActionData, type ConditionData, type EventBlock, type EventItem, type EventSheetFile } from '@pocket-studio/format';
import { checkEventSheet, type ConditionDef, type EventProblem, type TickTrace } from '@pocket-studio/runtime';
import { openAceDialog } from './ace-dialog.js';
import type { ProjectDoc } from './document.js';
import {
  allIds,
  defOf,
  describeAce,
  eventNumbers,
  findAce,
  findItem,
  moveItem,
  removeItem,
  renameGlobalInSheet,
  subjectOf,
} from './events-model.js';
import { drawThumb } from './panels.js';

/**
 * Where the events being edited live: the scene's event sheet, or the events
 * of one state in a state machine. The view only talks to this.
 */
export interface EventSource {
  /** Heading, e.g. "Events · Level 1" or "While in Run". */
  title(): string;
  /** The list being edited, as a sheet (its `events` array is edited in place). */
  sheet(): EventSheetFile;
  /** Make a change (one undo step). */
  edit(label: string, fn: (sheet: EventSheetFile) => void): void;
  /** Problems in this list (unknown names etc.). */
  problems(): EventProblem[];
  /** Ids already used anywhere these events could clash with. */
  usedIds(): Set<string>;
  /** Shown when there are no events yet. */
  emptyText?: string;
}

/** The current scene's event sheet. */
export function sceneSheetSource(doc: ProjectDoc): EventSource {
  return {
    title: () => `Events · ${doc.scene.name}`,
    sheet: () => doc.ensureSheet(),
    edit: (label, fn) => doc.editSheet(doc.ensureSheet().id, label, fn),
    problems: () => checkEventSheet(doc.bundle, doc.ensureSheet()),
    usedIds: () => allIds(doc.ensureSheet()),
  };
}

const h = <K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> & { className?: string } = {}, ...children: (Node | string)[]) => {
  const el = document.createElement(tag);
  Object.assign(el, props);
  el.append(...children);
  return el;
};

/**
 * The event sheet for the current scene: rules that read like sentences.
 *
 *   [Hero] On collision with Coin   │  [Coin] Destroy
 *                                   │  [System] Add 1 to Coins
 *
 * Click to select, double-click (or Enter) to edit, Delete to remove,
 * Alt+↑/↓ to reorder. Problems are flagged inline as you go.
 */
export class EventsView {
  readonly el = h('div', { className: 'events-view', tabIndex: 0 });
  private list = h('div', { className: 'ev-list' });
  private head = h('div', { className: 'ev-head' });
  selected: string | null = null;
  private problems = new Map<string, EventProblem[]>();
  private unsubscribe: () => void;

  constructor(
    private doc: ProjectDoc,
    private assetUrl: (p: string) => string,
    /** Breakpoints live in the editor session (not saved in the project). */
    private breakpoints: { has(id: string): boolean; toggle(id: string): void } = { has: () => false, toggle: () => {} },
    private source: EventSource = sceneSheetSource(doc),
  ) {
    this.el.append(this.head, this.list);
    this.el.addEventListener('keydown', (e) => this.onKey(e));
    this.el.addEventListener('pointerdown', (e) => {
      if (e.target === this.el || e.target === this.list) this.select(null);
    });
    this.unsubscribe = doc.onChange((kind) => {
      if (kind === 'data' && this.el.isConnected) this.render();
    });
  }

  destroy() {
    this.unsubscribe();
    this.el.remove();
  }

  private get sheet(): EventSheetFile {
    return this.source.sheet();
  }

  /** Edit a different list of events (e.g. another state). */
  setSource(source: EventSource) {
    this.source = source;
    this.selected = null;
    this.render();
  }

  /** Count of problems in the current sheet. */
  get problemCount(): number {
    let n = 0;
    for (const list of this.problems.values()) n += list.length;
    return n;
  }

  private edit(label: string, fn: (sheet: EventSheetFile) => void) {
    this.source.edit(label, fn);
  }

  private uid(): string {
    const used = this.source.usedIds();
    let id: string;
    do id = newId();
    while (used.has(id));
    return id;
  }

  // ------------------------------------------------------------------ rendering

  render() {
    const sheet = this.sheet;
    this.problems.clear();
    for (const p of this.source.problems()) {
      const list = this.problems.get(p.id) ?? [];
      list.push(p);
      this.problems.set(p.id, list);
    }
    const numbers = eventNumbers(sheet);
    const scroll = this.el.scrollTop;

    const count = this.problemCount;
    const addEvent = button('+ Event', () => this.addEvent(), 'primary small', 'Add an event (E)');
    const addComment = button('+ Comment', () => this.addComment(), 'small', 'Add a note (C)');
    const addGroup = button('+ Group', () => this.addGroup(), 'small', 'Add a group of events you can switch off together (G)');
    this.head.replaceChildren(
      h('div', { className: 'ev-title' }, h('h2', {}, this.source.title()), count ? h('span', { className: 'badge error', title: 'Events with problems are skipped when playing' }, `${count} problem${count === 1 ? '' : 's'}`) : ''),
      h('div', { className: 'ev-tools' }, addEvent, addComment, addGroup),
    );

    if (!sheet.events.length) {
      this.list.replaceChildren(
        h(
          'div',
          { className: 'ev-empty' },
          h('h3', {}, 'No events yet'),
          h('p', {}, this.source.emptyText ?? 'Events are the rules of your game: when something happens, do something. For example, when the Hero touches a Coin, destroy the Coin and add 1 to the score.'),
          button('+ Add your first event', () => this.addEvent(), 'primary'),
        ),
      );
      return;
    }
    this.list.replaceChildren(...sheet.events.map((item) => this.renderItem(item, numbers)));
    this.el.scrollTop = scroll;
  }

  private renderItem(item: EventItem, numbers: Map<string, number>): HTMLElement {
    if (item.kind === 'comment') {
      const text = h('div', { className: 'ev-comment-text', textContent: item.text || 'Comment', title: 'Double-click to edit' });
      const el = h('div', { className: 'ev-item ev-comment' }, text);
      this.bindSelect(el, item.id);
      text.ondblclick = () => this.editComment(item.id, text);
      return el;
    }
    if (item.kind === 'group') {
      const name = h('span', { className: 'ev-group-name', textContent: item.name, title: 'Double-click to rename' });
      name.ondblclick = () => this.renameGroup(item.id, name);
      const toggle = button(item.disabled ? 'Off' : 'On', () => this.toggleDisabled(item.id), `small toggle${item.disabled ? '' : ' on'}`, item.disabled ? 'Group is switched off: click to switch on' : 'Click to switch the whole group off');
      const headRow = h('div', { className: 'ev-group-head' }, h('span', { className: 'ev-group-icon' }, '▾'), name, h('span', { className: 'spacer' }), toggle, this.itemTools(item.id, false));
      const children = h('div', { className: 'ev-children' }, ...item.children.map((c) => this.renderItem(c, numbers)));
      children.append(button('+ Event in this group', () => this.addEvent(item.id, 'inside'), 'small ghost'));
      const el = h('div', { className: `ev-item ev-group${item.disabled ? ' disabled' : ''}` }, headRow, children);
      this.bindSelect(headRow, item.id, el);
      return el;
    }
    return this.renderEvent(item, numbers);
  }

  private renderEvent(ev: EventBlock, numbers: Map<string, number>): HTMLElement {
    const conds = h('div', { className: 'ev-conds' });
    if (!ev.conditions.length) conds.append(h('div', { className: 'ev-placeholder' }, 'No conditions: runs every tick'));
    for (const c of ev.conditions) conds.append(this.renderAce(ev, 'condition', c));
    conds.append(button('+ Add condition', () => this.addAce(ev.id, 'condition'), 'add-ace'));

    const acts = h('div', { className: 'ev-acts' });
    for (const a of ev.actions) acts.append(this.renderAce(ev, 'action', a));
    acts.append(button('+ Add action', () => this.addAce(ev.id, 'action'), 'add-ace'));

    const bp = this.breakpoints.has(ev.id);
    const gutter = h(
      'div',
      { className: `ev-gutter${bp ? ' bp' : ''}` },
      h('span', { className: 'ev-num' }, String(numbers.get(ev.id) ?? '')),
      h('span', { className: 'ev-bp', title: 'Breakpoint: the game pauses when this event runs' }),
      h('span', { className: 'ev-runs', title: 'Times this event has run since Play' }),
      this.itemTools(ev.id, true),
    );
    const row = h('div', { className: 'ev-row' }, gutter, conds, acts);
    const children = ev.children.length ? h('div', { className: 'ev-children' }, ...ev.children.map((c) => this.renderItem(c, numbers))) : '';
    const el = h('div', { className: `ev-item ev-event${ev.disabled ? ' disabled' : ''}` }, row, children);
    el.dataset.id = ev.id;
    this.bindSelect(gutter, ev.id, el);
    return el;
  }

  private renderAce(ev: EventBlock, kind: 'condition' | 'action', data: ConditionData | ActionData): HTMLElement {
    const bundle = this.doc.bundle;
    const def = defOf(kind, data.type);
    const object = data.object ? bundle.objects[data.object] : undefined;
    const thumb = h('canvas', { className: 'ace-thumb', width: 32, height: 32 });
    if (object) void drawThumb(thumb, object, this.assetUrl);
    const trigger = kind === 'condition' && (def as ConditionDef | undefined)?.trigger ? h('span', { className: 'trigger', title: 'Happens at a moment' }, '⚡') : '';
    const negated = (data as ConditionData).negated ? h('span', { className: 'not' }, 'NOT') : '';
    const problems = this.problems.get(data.id) ?? [];
    const warn = problems.length ? h('span', { className: 'ace-warn', title: problems.map((p) => p.message).join('\n') }, '⚠') : '';
    const el = h(
      'div',
      { className: `ace ${kind}${problems.length ? ' broken' : ''}`, title: problems.length ? problems.map((p) => p.message).join('\n') : 'Double-click to edit' },
      object ? thumb : h('span', { className: 'ace-sys' }, subjectOf(bundle, kind, data) === 'Controls' ? '⌨' : '⚙'),
      h('span', { className: 'ace-subject' }, subjectOf(bundle, kind, data)),
      trigger,
      negated,
      h('span', { className: 'ace-text' }, describeAce(bundle, kind, data)),
      warn,
    );
    el.dataset.ace = data.id;
    this.bindSelect(el, data.id);
    el.ondblclick = (e) => {
      e.stopPropagation();
      this.editAce(data.id);
    };
    void ev;
    return el;
  }

  /** Hover tools for an event or group: sub-event, move, disable, delete. */
  private itemTools(id: string, isEvent: boolean): HTMLElement {
    const tools = h('div', { className: 'ev-item-tools' });
    if (isEvent) tools.append(button('⤷', () => this.addEvent(id, 'sub'), 'tool', 'Add a sub-event: runs only when this event does'));
    tools.append(
      button('↑', () => this.move(id, -1), 'tool', 'Move up (Alt+↑)'),
      button('↓', () => this.move(id, 1), 'tool', 'Move down (Alt+↓)'),
    );
    if (isEvent) tools.append(button('⊘', () => this.toggleDisabled(id), 'tool', 'Switch this event off / on'));
    if (isEvent)
      tools.append(
        button('●', () => {
          this.breakpoints.toggle(id);
          this.render();
        }, 'tool bp-tool', 'Breakpoint: pause the game when this event runs'),
      );
    tools.append(button('✕', () => this.remove(id), 'tool danger', 'Delete (Del)'));
    return tools;
  }

  private bindSelect(el: HTMLElement, id: string, highlight: HTMLElement = el) {
    highlight.dataset.sel = id;
    if (this.selected === id) highlight.classList.add('selected');
    el.addEventListener('pointerdown', (e) => {
      if ((e.target as HTMLElement).closest('button')) return;
      e.stopPropagation();
      this.select(id);
    });
  }

  // ------------------------------------------------------------------ live activity (while playing)

  /**
   * Show what happened on the latest frame: events that ran glow, each shows
   * how many times it has run, and each condition is marked ✓ / ✗ / – with
   * the explanation as a tooltip.
   */
  showActivity(trace: TickTrace | undefined, runs: ReadonlyMap<string, number>) {
    this.el.classList.add('live');
    const ran = new Set(trace?.ran ?? []);
    const checks = new Map((trace?.conditions ?? []).map((c) => [c.conditionId, c]));
    for (const el of this.el.querySelectorAll<HTMLElement>('.ev-event[data-id]')) {
      const id = el.dataset.id!;
      el.classList.toggle('ran-now', ran.has(id));
      const n = runs.get(id) ?? 0;
      const badge = el.querySelector(':scope > .ev-row .ev-runs') as HTMLElement | null;
      if (badge) badge.textContent = n ? `×${n > 999 ? `${Math.floor(n / 1000)}k` : n}` : '';
    }
    for (const el of this.el.querySelectorAll<HTMLElement>('.ace.condition[data-ace]')) {
      const c = checks.get(el.dataset.ace!);
      el.classList.remove('cond-true', 'cond-false', 'cond-skipped');
      if (!c) {
        el.removeAttribute('data-why');
        continue;
      }
      el.classList.add(`cond-${c.result}`);
      const why =
        c.result === 'skipped'
          ? 'Not checked: an earlier condition was false'
          : (c.detail ?? c.instances.slice(0, 4).map((i) => `${i.pass ? '✓' : '✗'} ${i.id}: ${i.detail ?? ''}`).join('\n'));
      el.dataset.why = why;
      el.title = `This frame: ${c.result === 'true' ? 'true' : c.result === 'false' ? 'false' : 'not checked'}\n${why}`;
    }
  }

  clearActivity() {
    this.el.classList.remove('live');
    for (const el of this.el.querySelectorAll('.ran-now')) el.classList.remove('ran-now');
    for (const el of this.el.querySelectorAll<HTMLElement>('.ev-runs')) el.textContent = '';
    for (const el of this.el.querySelectorAll('.cond-true, .cond-false, .cond-skipped')) el.classList.remove('cond-true', 'cond-false', 'cond-skipped');
  }

  /** The number shown for an event (0 if not found). */
  numberOf(eventId: string): number {
    return eventNumbers(this.sheet).get(eventId) ?? 0;
  }

  /** Select something and scroll it into view. */
  reveal(id: string) {
    this.select(id);
    this.el.querySelector(`[data-sel="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }

  select(id: string | null) {
    this.selected = id;
    for (const el of this.el.querySelectorAll('.selected')) el.classList.remove('selected');
    if (id) this.el.querySelector(`[data-sel="${CSS.escape(id)}"]`)?.classList.add('selected');
    this.el.focus({ preventScroll: true });
  }

  // ------------------------------------------------------------------ editing

  /** Add an event at the end, after the selection, inside a group, or as a sub-event. Then ask for its first condition. */
  addEvent(relativeTo?: string, where: 'after' | 'sub' | 'inside' = 'after') {
    const ev: EventBlock = { kind: 'event', id: this.uid(), conditions: [], actions: [], children: [] };
    const anchor = relativeTo ?? this.selectedItemId();
    this.edit('Add event', (sheet) => insert(sheet, ev, anchor, where));
    this.select(ev.id);
    this.addAce(ev.id, 'condition');
  }

  addComment() {
    const c: EventItem = { kind: 'comment', id: this.uid(), text: 'Notes about the events below' };
    this.edit('Add comment', (sheet) => insert(sheet, c, this.selectedItemId(), 'after'));
    this.select(c.id);
    const el = this.el.querySelector(`[data-sel="${c.id}"] .ev-comment-text`) as HTMLElement | null;
    if (el) this.editComment(c.id, el);
  }

  addGroup() {
    const g: EventItem = { kind: 'group', id: this.uid(), name: 'New group', children: [] };
    this.edit('Add group', (sheet) => insert(sheet, g, this.selectedItemId(), 'after'));
    this.select(g.id);
  }

  addAce(eventId: string, kind: 'condition' | 'action') {
    openAceDialog({
      doc: this.doc,
      kind,
      assetUrl: this.assetUrl,
      onSave: (data) => {
        const used = this.source.usedIds();
        while (used.has(data.id)) data.id = newId();
        this.edit(kind === 'condition' ? 'Add condition' : 'Add action', (sheet) => {
          const loc = findItem(sheet.events, eventId);
          if (loc?.item.kind !== 'event') return;
          if (kind === 'condition') loc.item.conditions.push(data as ConditionData);
          else loc.item.actions.push(data as ActionData);
        });
        this.select(data.id);
      },
    });
  }

  editAce(aceId: string) {
    const loc = findAce(this.sheet.events, aceId);
    if (!loc) return;
    openAceDialog({
      doc: this.doc,
      kind: loc.kind,
      assetUrl: this.assetUrl,
      initial: structuredClone(loc.ace),
      onSave: (data) => {
        this.edit(loc.kind === 'condition' ? 'Edit condition' : 'Edit action', (sheet) => {
          const l = findAce(sheet.events, aceId);
          if (l) l.list[l.index] = data;
        });
        this.select(data.id);
      },
    });
  }

  private editComment(id: string, el: HTMLElement) {
    el.contentEditable = 'plaintext-only';
    el.classList.add('editing');
    el.focus();
    document.getSelection()?.selectAllChildren(el);
    const finish = (save: boolean) => {
      el.contentEditable = 'false';
      el.classList.remove('editing');
      el.onblur = null;
      el.onkeydown = null;
      if (save) {
        const text = el.textContent ?? '';
        this.edit('Edit comment', (sheet) => {
          const loc = findItem(sheet.events, id);
          if (loc?.item.kind === 'comment') loc.item.text = text;
        });
      } else this.render();
      this.el.focus();
    };
    el.onblur = () => finish(true);
    el.onkeydown = (e) => {
      e.stopPropagation();
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        finish(true);
      } else if (e.key === 'Escape') finish(false);
    };
  }

  private renameGroup(id: string, el: HTMLElement) {
    el.contentEditable = 'plaintext-only';
    el.focus();
    document.getSelection()?.selectAllChildren(el);
    const finish = () => {
      el.contentEditable = 'false';
      el.onblur = null;
      const name = (el.textContent ?? '').trim() || 'Group';
      this.edit('Rename group', (sheet) => {
        const loc = findItem(sheet.events, id);
        if (loc?.item.kind === 'group') loc.item.name = name;
      });
    };
    el.onblur = finish;
    el.onkeydown = (e) => {
      e.stopPropagation();
      if (e.key === 'Enter' || e.key === 'Escape') {
        e.preventDefault();
        el.blur();
      }
    };
  }

  private move(id: string, delta: -1 | 1) {
    this.edit('Move', (sheet) => moveItem(sheet, id, delta));
    this.select(id);
  }

  private toggleDisabled(id: string) {
    this.edit('Switch on/off', (sheet) => {
      const loc = findItem(sheet.events, id);
      if (loc && loc.item.kind !== 'comment') loc.item.disabled = loc.item.disabled ? undefined : true;
    });
  }

  remove(id: string) {
    this.edit('Delete', (sheet) => removeItem(sheet, id));
    this.selected = null;
  }

  /** The selected event/group/comment, or the event containing a selected condition/action. */
  private selectedItemId(): string | undefined {
    if (!this.selected) return undefined;
    if (findItem(this.sheet.events, this.selected)) return this.selected;
    return findAce(this.sheet.events, this.selected)?.event.id;
  }

  private onKey(e: KeyboardEvent) {
    if ((e.target as HTMLElement).isContentEditable) return;
    const sel = this.selected;
    if ((e.key === 'Delete' || e.key === 'Backspace') && sel) {
      e.preventDefault();
      this.remove(sel);
    } else if (e.key === 'Enter' && sel) {
      e.preventDefault();
      if (findAce(this.sheet.events, sel)) this.editAce(sel);
    } else if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown') && sel) {
      e.preventDefault();
      const item = this.selectedItemId();
      if (item) this.move(item, e.key === 'ArrowUp' ? -1 : 1);
    } else if (!e.ctrlKey && !e.metaKey && !e.altKey) {
      if (e.key === 'e' || e.key === 'E') {
        e.preventDefault();
        this.addEvent();
      } else if (e.key === 'c' || e.key === 'C') {
        e.preventDefault();
        this.addComment();
      } else if (e.key === 'g' || e.key === 'G') {
        e.preventDefault();
        this.addGroup();
      }
    }
  }
}

function insert(sheet: EventSheetFile, item: EventItem, anchor: string | undefined, where: 'after' | 'sub' | 'inside') {
  const loc = anchor ? findItem(sheet.events, anchor) : undefined;
  if (!loc) {
    sheet.events.push(item);
  } else if (where === 'sub' && loc.item.kind === 'event') {
    loc.item.children.push(item);
  } else if (where === 'inside' && loc.item.kind === 'group') {
    loc.item.children.push(item);
  } else {
    loc.list.splice(loc.index + 1, 0, item);
  }
}

function button(text: string, onClick: () => void, variant = '', title = '') {
  const b = document.createElement('button');
  b.className = `btn ${variant}`;
  b.textContent = text;
  b.title = title;
  b.onclick = (e) => {
    e.stopPropagation();
    onClick();
  };
  return b;
}

// ======================================================================
// Global variables panel
// ======================================================================

/** Global variables (score, lives…): shared by every scene and kept when a scene restarts. */
export class GlobalsPanel {
  readonly el = h('div', { className: 'globals' });

  constructor(private doc: ProjectDoc) {
    this.render();
  }

  render() {
    const globals = this.doc.bundle.project.globals;
    const rows = Object.entries(globals).map(([name, value]) => {
      const nameInput = h('input', { className: 'field-input', value: name, spellcheck: false, title: 'Rename: updates every event that uses it' }) as HTMLInputElement;
      const valueInput = h('input', { className: 'field-input', value: String(value), title: 'Starting value' }) as HTMLInputElement;
      nameInput.onchange = () => this.rename(name, nameInput.value.trim(), nameInput);
      valueInput.onchange = () => {
        const raw = valueInput.value.trim();
        const v: string | number = /^-?\d+(\.\d+)?$/.test(raw) ? Number(raw) : raw;
        this.doc.editProject(`Set ${name}`, (p) => (p.globals[name] = v));
      };
      const del = button('✕', () => this.doc.editProject(`Delete ${name}`, (p) => delete p.globals[name]), 'icon small', `Delete ${name}`);
      return h('div', { className: 'global-row' }, nameInput, valueInput, del);
    });
    const add = button('+ Add global variable', () => this.add(), 'small');
    this.el.replaceChildren(
      h('h3', {}, 'Global variables'),
      h('p', { className: 'panel-hint' }, 'Values every scene shares, like Score or Lives. Use them in events by name.'),
      rows.length ? h('div', { className: 'global-head' }, h('span', {}, 'Name'), h('span', {}, 'Starts at')) : '',
      ...rows,
      add,
    );
  }

  private add() {
    const globals = this.doc.bundle.project.globals;
    let n = 1;
    let name = 'Score';
    while (name in globals) name = `Variable${n++}`;
    this.doc.editProject(`Add global ${name}`, (p) => (p.globals[name] = 0));
    const inputs = this.el.querySelectorAll<HTMLInputElement>('.global-row input');
    inputs[inputs.length - 2]?.select();
  }

  private rename(from: string, to: string, input: HTMLInputElement) {
    if (to === from) return;
    const globals = this.doc.bundle.project.globals;
    if (!VAR_NAME.test(to) || to in globals) {
      input.value = from;
      input.classList.add('invalid');
      input.title = !VAR_NAME.test(to) ? 'Use letters, digits and _, starting with a letter' : `There's already a ${to}`;
      setTimeout(() => input.classList.remove('invalid'), 1500);
      return;
    }
    this.doc.editProject(`Rename ${from}`, (p) => {
      // Keep the order of variables.
      p.globals = Object.fromEntries(Object.entries(p.globals).map(([k, v]) => [k === from ? to : k, v]));
    });
    for (const sheet of Object.values(this.doc.bundle.events)) {
      this.doc.editSheet(sheet.id, `Rename ${from}`, (sh) => renameGlobalInSheet(sh, from, to));
    }
  }
}
