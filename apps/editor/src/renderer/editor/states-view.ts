import { newId, type ConditionData, type EventSheetFile, type ObjectFile, type StateMachineData } from '@pocket-studio/format';
import { checkStateMachine, type EventProblem, type Game } from '@pocket-studio/runtime';
import { openAceDialog } from './ace-dialog.js';
import type { ProjectDoc } from './document.js';
import { allIds, describeAce } from './events-model.js';
import { EventsView, type EventSource } from './events-view.js';

const h = <K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> & { className?: string } = {}, ...children: (Node | string)[]) => {
  const el = document.createElement(tag);
  Object.assign(el, props);
  el.append(...children);
  return el;
};
const svg = <K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number> = {}) => {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return el;
};

const W = 168;
const H = 64;
const ANY = { x: 16, y: 16, w: 96, h: 28 };

type Selection = { kind: 'state' | 'transition'; id: string } | null;

/** Every id used in a machine (states, transitions, and everything inside them). */
function machineIds(sm: StateMachineData): Set<string> {
  const ids = new Set<string>();
  for (const st of sm.states) {
    ids.add(st.id);
    for (const id of allIds({ id: '', name: '', events: st.events })) ids.add(id);
  }
  for (const t of sm.transitions) {
    ids.add(t.id);
    for (const c of t.conditions) ids.add(c.id);
  }
  return ids;
}

/**
 * A visual state machine for one object type: boxes are states, arrows are
 * transitions. Drag boxes to arrange them. Select a state to edit what happens
 * while in it (a small event sheet); select an arrow to edit when it's taken.
 * While playing, the current state lights up and arrows flash when taken.
 */
export class StatesView {
  readonly el = h('div', { className: 'states-view', tabIndex: 0 });
  objectId: string | null = null;
  private selected: Selection = null;
  private toolbar = h('div', { className: 'sm-toolbar' });
  private diagram = h('div', { className: 'sm-diagram' });
  private canvas = h('div', { className: 'sm-canvas' });
  private arrows = svg('svg', { class: 'sm-arrows' });
  private detail = h('div', { className: 'sm-detail' });
  private stateEvents: EventsView;
  private problems: EventProblem[] = [];
  private unsubscribe: () => void;
  private dragging = false;

  constructor(
    private doc: ProjectDoc,
    private assetUrl: (p: string) => string,
    breakpoints: { has(id: string): boolean; toggle(id: string): void },
  ) {
    this.diagram.append(this.canvas);
    this.canvas.append(this.arrows);
    this.el.append(this.toolbar, this.diagram, this.detail);
    this.stateEvents = new EventsView(doc, assetUrl, breakpoints, this.emptySource());
    this.unsubscribe = doc.onChange((kind) => {
      if (kind === 'data' && this.el.isConnected && !this.dragging) this.render();
    });
    this.el.addEventListener('keydown', (e) => {
      if ((e.target as HTMLElement).closest('input, select, textarea, .events-view')) return;
      if ((e.key === 'Delete' || e.key === 'Backspace') && this.selected) {
        e.preventDefault();
        this.deleteSelected();
      }
    });
    this.diagram.addEventListener('pointerdown', (e) => {
      if (e.target === this.diagram || e.target === this.canvas || e.target === this.arrows) this.select(null);
    });
  }

  destroy() {
    this.unsubscribe();
    this.stateEvents.destroy();
    this.el.remove();
  }

  private get type(): ObjectFile | undefined {
    return this.objectId ? this.doc.bundle.objects[this.objectId] : undefined;
  }

  private get sm(): StateMachineData | undefined {
    return this.type?.stateMachine;
  }

  /** Pick which object's machine to show: given one, else one that has a machine, else the selection's. */
  setObject(id: string | null) {
    this.objectId = id;
    this.selected = null;
    this.render();
  }

  private ensureObject() {
    const objects = this.doc.bundle.objects;
    if (this.objectId && objects[this.objectId]) return;
    const fromSelection = this.doc.selectedInstances()[0]?.inst.object;
    this.objectId =
      Object.values(objects).find((o) => o.stateMachine)?.id ?? fromSelection ?? Object.values(objects).find((o) => o.kind === 'sprite')?.id ?? Object.keys(objects)[0] ?? null;
  }

  private edit(label: string, fn: (sm: StateMachineData, type: ObjectFile) => void) {
    const id = this.objectId;
    if (!id) return;
    this.doc.editObject(id, label, (o) => {
      if (o.stateMachine) fn(o.stateMachine, o);
    });
  }

  private uid(): string {
    const used = this.sm ? machineIds(this.sm) : new Set<string>();
    let id: string;
    do id = newId();
    while (used.has(id));
    return id;
  }

  // ------------------------------------------------------------------ rendering

  render() {
    this.ensureObject();
    const type = this.type;
    this.problems = type ? checkStateMachine(this.doc.bundle, type.id) : [];
    this.renderToolbar();
    if (!type) {
      this.canvas.replaceChildren();
      this.detail.replaceChildren(h('p', { className: 'panel-hint' }, 'Add an object to the project first.'));
      return;
    }
    if (!type.stateMachine) {
      this.canvas.replaceChildren();
      const create = h('button', { className: 'btn primary', textContent: `Create a state machine for ${type.name}` });
      create.onclick = () => this.createMachine();
      this.detail.replaceChildren(
        h(
          'div',
          { className: 'ev-empty' },
          h('h3', {}, `${type.name} has no state machine`),
          h('p', {}, 'A state machine splits behavior into states (Idle, Run, Jump, Hurt…) with arrows saying when to move between them. Each copy of the object is always in exactly one state, and only that state’s events run.'),
          create,
        ),
      );
      return;
    }
    if (this.selected && !this.exists(this.selected)) this.selected = null;
    this.renderDiagram();
    this.renderDetail();
  }

  private exists(sel: NonNullable<Selection>): boolean {
    const sm = this.sm;
    if (!sm) return false;
    return sel.kind === 'state' ? sm.states.some((s) => s.id === sel.id) : sm.transitions.some((t) => t.id === sel.id);
  }

  private renderToolbar() {
    const select = h('select', { className: 'field-input sm-object' }) as HTMLSelectElement;
    for (const o of Object.values(this.doc.bundle.objects).sort((a, b) => a.name.localeCompare(b.name))) {
      select.append(h('option', { value: o.id, textContent: `${o.name}${o.stateMachine ? '  ●' : ''}` }));
    }
    select.value = this.objectId ?? '';
    select.onchange = () => this.setObject(select.value);
    const parts: Node[] = [h('span', { className: 'sm-label-text' }, 'State machine for'), select];
    const sm = this.sm;
    if (sm) {
      const addState = h('button', { className: 'btn small primary', textContent: '+ State', title: 'Add a state' });
      addState.onclick = () => this.addState();
      parts.push(addState);
      const sel = this.selected;
      if (sel?.kind === 'state') {
        const to = h('select', { className: 'field-input sm-to', title: 'Add an arrow from the selected state' }) as HTMLSelectElement;
        to.append(h('option', { value: '', textContent: '+ Transition to…' }));
        for (const st of sm.states) if (st.id !== sel.id) to.append(h('option', { value: st.id, textContent: st.name }));
        to.onchange = () => to.value && this.addTransition(sel.id, to.value);
        parts.push(to);
        if (sm.initial !== sel.id) {
          const start = h('button', { className: 'btn small', textContent: '★ Make start state' });
          start.onclick = () => this.edit('Set start state', (m) => (m.initial = sel.id));
          parts.push(start);
        }
      }
      if (sel) {
        const del = h('button', { className: 'btn small', textContent: 'Delete', title: 'Delete (Del)' });
        del.onclick = () => this.deleteSelected();
        parts.push(del);
      }
      const n = this.problems.length;
      if (n) parts.push(h('span', { className: 'badge error', title: this.problems.map((p) => `${p.where ?? ''}: ${p.message}`).join('\n') }, `${n} problem${n === 1 ? '' : 's'}`));
    }
    this.toolbar.replaceChildren(...parts);
  }

  private renderDiagram() {
    const sm = this.sm!;
    const broken = new Set(this.problems.map((p) => p.id));
    const maxX = Math.max(600, ...sm.states.map((s) => s.x + W + 80));
    const maxY = Math.max(300, ...sm.states.map((s) => s.y + H + 80));
    this.canvas.style.width = `${maxX}px`;
    this.canvas.style.height = `${maxY}px`;
    this.arrows.setAttribute('width', String(maxX));
    this.arrows.setAttribute('height', String(maxY));

    const nodes: HTMLElement[] = [];
    if (sm.transitions.some((t) => t.from === '*')) {
      nodes.push(h('div', { className: 'sm-any', title: 'Arrows from here can be taken from any state' }, 'Any state'));
    }
    for (const st of sm.states) {
      const hasProblem = st.events.length > 0 && this.problems.some((p) => p.where?.endsWith(`state ${st.name}`));
      const count = st.events.filter((e) => e.kind !== 'comment').length;
      const box = h(
        'div',
        { className: `sm-state${this.selected?.kind === 'state' && this.selected.id === st.id ? ' selected' : ''}${hasProblem ? ' broken' : ''}` },
        sm.initial === st.id ? h('span', { className: 'sm-start', title: 'Each copy starts in this state' }, 'START') : '',
        h('div', { className: 'sm-name' }, st.name),
        h('div', { className: 'sm-sub' }, [st.animation ? `▶ ${st.animation}` : '', count ? `${count} event${count === 1 ? '' : 's'}` : 'no events'].filter(Boolean).join(' · ')),
      );
      box.dataset.state = st.id;
      box.style.left = `${st.x}px`;
      box.style.top = `${st.y}px`;
      this.bindDrag(box, st.id);
      nodes.push(box);
    }
    this.canvas.replaceChildren(this.arrows, ...nodes);
    this.drawArrows(broken);
  }

  /** Arrows between state boxes, clipped to their edges; opposite pairs curve apart. */
  private drawArrows(broken = new Set(this.problems.map((p) => p.id))) {
    const sm = this.sm;
    if (!sm) return;
    const pos = new Map(sm.states.map((s) => [s.id, { x: s.x, y: s.y, w: W, h: H }]));
    for (const box of this.canvas.querySelectorAll<HTMLElement>('.sm-state')) {
      pos.set(box.dataset.state!, { x: parseFloat(box.style.left), y: parseFloat(box.style.top), w: W, h: H });
    }
    pos.set('*', { ...ANY });
    const defs = svg('defs');
    for (const [id, color] of [['sm-head', '#8a8aa8'], ['sm-head-sel', '#8aa3ff'], ['sm-head-bad', '#ff6b7a'], ['sm-head-fired', '#6be39a']]) {
      const m = svg('marker', { id: id!, viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse' });
      m.append(svg('path', { d: 'M0 0L10 5L0 10z', fill: color! }));
      defs.append(m);
    }
    this.arrows.replaceChildren(defs);
    for (const el of this.canvas.querySelectorAll('.sm-tlabel')) el.remove();

    for (const t of sm.transitions) {
      const a = pos.get(t.from);
      const b = pos.get(t.to);
      if (!a || !b || t.from === t.to) continue;
      const reverse = sm.transitions.some((o) => o.from === t.to && o.to === t.from);
      const ac = { x: a.x + a.w / 2, y: a.y + a.h / 2 };
      const bc = { x: b.x + b.w / 2, y: b.y + b.h / 2 };
      const dx = bc.x - ac.x;
      const dy = bc.y - ac.y;
      const len = Math.hypot(dx, dy) || 1;
      const off = reverse ? 12 : 0;
      const nx = (-dy / len) * off;
      const ny = (dx / len) * off;
      const p1 = edgePoint(a, { x: bc.x + nx, y: bc.y + ny }, nx, ny);
      const p2 = edgePoint(b, { x: ac.x + nx, y: ac.y + ny }, nx, ny);
      const sel = this.selected?.kind === 'transition' && this.selected.id === t.id;
      const bad = t.conditions.some((c) => broken.has(c.id));
      const path = svg('path', {
        d: `M${p1.x} ${p1.y} L${p2.x} ${p2.y}`,
        class: `sm-arrow${sel ? ' selected' : ''}${bad ? ' broken' : ''}`,
        'marker-end': `url(#${bad ? 'sm-head-bad' : sel ? 'sm-head-sel' : 'sm-head'})`,
        'data-transition': t.id,
      });
      const hit = svg('path', { d: `M${p1.x} ${p1.y} L${p2.x} ${p2.y}`, class: 'sm-arrow-hit', 'data-transition': t.id });
      hit.addEventListener('pointerdown', (e) => {
        e.stopPropagation();
        this.select({ kind: 'transition', id: t.id });
      });
      this.arrows.append(path, hit);
      const label = h(
        'button',
        { className: `sm-tlabel${sel ? ' selected' : ''}${bad ? ' broken' : ''}`, title: 'Click to edit when this arrow is taken' },
        this.transitionSummary(t.conditions),
      );
      label.dataset.transition = t.id;
      label.style.left = `${(p1.x + p2.x) / 2}px`;
      label.style.top = `${(p1.y + p2.y) / 2}px`;
      label.onpointerdown = (e) => {
        e.stopPropagation();
        this.select({ kind: 'transition', id: t.id });
      };
      this.canvas.append(label);
    }
  }

  private transitionSummary(conds: ConditionData[]): string {
    if (!conds.length) return 'always';
    const first = describeAce(this.doc.bundle, 'condition', conds[0]!);
    return `${conds[0]!.negated ? 'NOT ' : ''}${first}${conds.length > 1 ? ` +${conds.length - 1}` : ''}`;
  }

  private bindDrag(box: HTMLElement, stateId: string) {
    box.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.stopPropagation();
      this.el.focus({ preventScroll: true });
      const sx = e.clientX;
      const sy = e.clientY;
      const x0 = parseFloat(box.style.left);
      const y0 = parseFloat(box.style.top);
      let moved = false;
      box.setPointerCapture(e.pointerId);
      const move = (ev: PointerEvent) => {
        const dx = ev.clientX - sx;
        const dy = ev.clientY - sy;
        if (!moved && Math.hypot(dx, dy) < 3) return;
        moved = true;
        this.dragging = true;
        box.style.left = `${Math.max(0, Math.round((x0 + dx) / 8) * 8)}px`;
        box.style.top = `${Math.max(0, Math.round((y0 + dy) / 8) * 8)}px`;
        this.drawArrows();
      };
      const up = () => {
        box.removeEventListener('pointermove', move);
        box.removeEventListener('pointerup', up);
        this.dragging = false;
        if (moved) {
          const x = parseFloat(box.style.left);
          const y = parseFloat(box.style.top);
          this.edit('Move state', (m) => {
            const st = m.states.find((s) => s.id === stateId);
            if (st) {
              st.x = x;
              st.y = y;
            }
          });
        }
        if (!moved || this.selected?.id !== stateId) this.select({ kind: 'state', id: stateId });
      };
      box.addEventListener('pointermove', move);
      box.addEventListener('pointerup', up);
    });
  }

  private select(sel: Selection) {
    const same = sel?.kind === this.selected?.kind && sel?.id === this.selected?.id;
    this.selected = sel;
    if (!same) this.render();
  }

  // ------------------------------------------------------------------ details

  private renderDetail() {
    const sm = this.sm!;
    const sel = this.selected;
    if (!sel) {
      this.detail.replaceChildren(
        h(
          'div',
          { className: 'sm-help' },
          h('h3', {}, 'How it works'),
          h('p', {}, 'Every copy of the object is in one state at a time, starting in the START state. Each frame, the arrows leaving its state are checked in order: the first whose conditions are all true moves it along. Then the events of its state run.'),
          h('p', {}, 'Click a state to set its animation and events (use “On entering state” for one-off actions). Click an arrow to set when it’s taken. Drag states to arrange them.'),
        ),
      );
      return;
    }
    if (sel.kind === 'state') {
      const st = sm.states.find((s) => s.id === sel.id)!;
      const name = h('input', { className: 'field-input', value: st.name, spellcheck: false }) as HTMLInputElement;
      name.onchange = () => {
        const v = name.value.trim();
        if (v) this.edit('Rename state', (m) => (m.states.find((s) => s.id === sel.id)!.name = v));
      };
      const fields: Node[] = [h('label', { className: 'field' }, h('span', {}, 'State name'), name)];
      const type = this.type!;
      if (type.kind === 'sprite') {
        const anim = h('select', { className: 'field-input' }) as HTMLSelectElement;
        anim.append(h('option', { value: '', textContent: '(keep the current animation)' }));
        for (const a of Object.keys(type.animations)) anim.append(h('option', { value: a, textContent: a }));
        anim.value = st.animation ?? '';
        anim.onchange = () =>
          this.edit('State animation', (m) => {
            const s = m.states.find((x) => x.id === sel.id)!;
            if (anim.value) s.animation = anim.value;
            else delete s.animation;
          });
        fields.push(h('label', { className: 'field' }, h('span', {}, 'Animation on entering'), anim));
      }
      this.stateEvents.setSource(this.stateSource(sel.id));
      this.detail.replaceChildren(h('div', { className: 'sm-state-fields' }, ...fields), this.stateEvents.el);
      return;
    }
    const t = sm.transitions.find((x) => x.id === sel.id)!;
    const stateSelect = (value: string, any: boolean, onChange: (v: string) => void) => {
      const s = h('select', { className: 'field-input' }) as HTMLSelectElement;
      if (any) s.append(h('option', { value: '*', textContent: 'Any state' }));
      for (const st of sm.states) s.append(h('option', { value: st.id, textContent: st.name }));
      s.value = value;
      s.onchange = () => onChange(s.value);
      return s;
    };
    const from = stateSelect(t.from, true, (v) => this.edit('Change arrow', (m) => (m.transitions.find((x) => x.id === t.id)!.from = v)));
    const to = stateSelect(t.to, false, (v) => this.edit('Change arrow', (m) => (m.transitions.find((x) => x.id === t.id)!.to = v)));
    const broken = new Map(this.problems.map((p) => [p.id, p.message]));
    const rows = t.conditions.map((c, i) => {
      const edit = h('button', { className: 'btn small', textContent: 'Edit' });
      edit.onclick = () => this.editCondition(t.id, i);
      const del = h('button', { className: 'btn icon small', textContent: '✕', title: 'Remove' });
      del.onclick = () => this.edit('Remove condition', (m) => m.transitions.find((x) => x.id === t.id)!.conditions.splice(i, 1));
      const problem = broken.get(c.id);
      const row = h(
        'div',
        { className: `sm-cond${problem ? ' broken' : ''}`, title: problem ?? 'Double-click to edit' },
        h('span', { className: 'ace-subject' }, c.object ? (this.doc.bundle.objects[c.object]?.name ?? c.object) : 'System'),
        c.negated ? h('span', { className: 'not' }, 'NOT') : '',
        h('span', { className: 'ace-text' }, describeAce(this.doc.bundle, 'condition', c)),
        problem ? h('span', { className: 'ace-warn' }, '⚠') : '',
        h('span', { className: 'spacer' }),
        edit,
        del,
      );
      row.dataset.ace = c.id;
      row.ondblclick = () => this.editCondition(t.id, i);
      return row;
    });
    const add = h('button', { className: 'btn small', textContent: '+ Add condition' });
    add.onclick = () => this.addCondition(t.id);
    const up = h('button', { className: 'btn small', textContent: '↑ Check earlier', title: 'Arrows are checked in order; the first that matches wins' });
    up.onclick = () =>
      this.edit('Reorder arrows', (m) => {
        const i = m.transitions.findIndex((x) => x.id === t.id);
        if (i > 0) [m.transitions[i - 1], m.transitions[i]] = [m.transitions[i]!, m.transitions[i - 1]!];
      });
    this.detail.replaceChildren(
      h(
        'div',
        { className: 'sm-transition' },
        h('div', { className: 'field-row three' }, h('label', { className: 'field' }, h('span', {}, 'From'), from), h('div', { className: 'sm-arrow-glyph' }, '→'), h('label', { className: 'field' }, h('span', {}, 'To'), to)),
        h('h4', {}, 'Taken when all of these are true'),
        ...(rows.length ? rows : [h('p', { className: 'panel-hint' }, 'No conditions: the arrow is taken straight away.')]),
        h('div', { className: 'button-row' }, add, up),
      ),
    );
  }

  private stateSource(stateId: string): EventSource {
    const objectId = this.objectId!;
    const read = () => this.doc.bundle.objects[objectId]!.stateMachine!.states.find((s) => s.id === stateId)!;
    return {
      title: () => `While in ${read().name}`,
      sheet: (): EventSheetFile => ({ id: stateId, name: read().name, events: read().events }),
      edit: (label, fn) =>
        this.doc.editObject(objectId, label, (o) => {
          const st = o.stateMachine?.states.find((s) => s.id === stateId);
          if (st) fn({ id: stateId, name: st.name, events: st.events });
        }),
      problems: () => checkStateMachine(this.doc.bundle, objectId).filter((p) => p.where?.endsWith(`state ${read().name}`)),
      usedIds: () => machineIds(this.doc.bundle.objects[objectId]!.stateMachine!),
      emptyText: `Nothing happens in this state yet. Add an event, e.g. “On entering state” → play a sound, or “Every tick” → move.`,
    };
  }

  private emptySource(): EventSource {
    return {
      title: () => '',
      sheet: () => ({ id: '', name: '', events: [] }),
      edit: () => {},
      problems: () => [],
      usedIds: () => new Set(),
    };
  }

  // ------------------------------------------------------------------ editing

  private createMachine() {
    const id = this.objectId!;
    const type = this.type!;
    const anims = type.kind === 'sprite' ? Object.keys(type.animations) : [];
    this.doc.editObject(id, 'Create state machine', (o) => {
      o.stateMachine = {
        initial: 'idle',
        states: [{ id: 'idle', name: 'Idle', x: 160, y: 80, ...(anims[0] ? { animation: type.kind === 'sprite' ? type.defaultAnimation : anims[0] } : {}), events: [] }],
        transitions: [],
      };
    });
    this.selected = { kind: 'state', id: 'idle' };
    this.render();
  }

  private addState() {
    const sm = this.sm!;
    const id = this.uid();
    let n = sm.states.length + 1;
    while (sm.states.some((s) => s.name === `State ${n}`)) n++;
    const last = sm.states.at(-1);
    const x = last ? last.x + W + 64 : 160;
    const y = last ? last.y : 80;
    this.edit('Add state', (m) => m.states.push({ id, name: `State ${n}`, x, y, events: [] }));
    this.selected = { kind: 'state', id };
    this.render();
    (this.detail.querySelector('input') as HTMLInputElement | null)?.select();
  }

  /** Pick the first condition, then add the arrow with it (one undo step; cancelling adds nothing). */
  private addTransition(from: string, to: string) {
    openAceDialog({
      doc: this.doc,
      kind: 'condition',
      assetUrl: this.assetUrl,
      onSave: (data) => {
        const id = this.uid();
        const used = machineIds(this.sm!);
        used.add(id);
        while (used.has(data.id)) data.id = newId();
        this.edit('Add arrow', (m) => m.transitions.push({ id, from, to, conditions: [data as ConditionData] }));
        this.selected = { kind: 'transition', id };
        this.render();
      },
    });
    this.renderToolbar(); // reset the "+ Transition to…" picker
  }

  private addCondition(transitionId: string) {
    openAceDialog({
      doc: this.doc,
      kind: 'condition',
      assetUrl: this.assetUrl,
      onSave: (data) => {
        const used = machineIds(this.sm!);
        while (used.has(data.id)) data.id = newId();
        this.edit('Add condition', (m) => m.transitions.find((t) => t.id === transitionId)?.conditions.push(data as ConditionData));
      },
    });
  }

  private editCondition(transitionId: string, index: number) {
    const c = this.sm!.transitions.find((t) => t.id === transitionId)?.conditions[index];
    if (!c) return;
    openAceDialog({
      doc: this.doc,
      kind: 'condition',
      assetUrl: this.assetUrl,
      initial: structuredClone(c),
      onSave: (data) =>
        this.edit('Edit condition', (m) => {
          const t = m.transitions.find((x) => x.id === transitionId);
          if (t) t.conditions[index] = data as ConditionData;
        }),
    });
  }

  private deleteSelected() {
    const sel = this.selected;
    const sm = this.sm;
    if (!sel || !sm) return;
    if (sel.kind === 'state') {
      if (sm.states.length === 1) return; // a machine needs at least one state
      this.edit('Delete state', (m) => {
        m.states = m.states.filter((s) => s.id !== sel.id);
        m.transitions = m.transitions.filter((t) => t.from !== sel.id && t.to !== sel.id);
        if (m.initial === sel.id) m.initial = m.states[0]!.id;
      });
    } else {
      this.edit('Delete arrow', (m) => (m.transitions = m.transitions.filter((t) => t.id !== sel.id)));
    }
    this.selected = null;
    this.render();
  }

  /** Show where an id (state event, condition/action inside one, arrow or arrow condition) lives. */
  reveal(id: string): boolean {
    const loc = locateInMachines(this.doc.bundle, id);
    if (!loc) return false;
    this.objectId = loc.objectId;
    this.selected = loc.transitionId ? { kind: 'transition', id: loc.transitionId } : { kind: 'state', id: loc.stateId! };
    this.render();
    if (loc.stateId && !loc.transitionId && id !== loc.stateId) this.stateEvents.reveal(id);
    else this.detail.querySelector(`[data-ace="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'center' });
    return true;
  }

  // ------------------------------------------------------------------ live (while playing)

  /** Light up the current state of the inspected (or first) copy, and flash arrows just taken. */
  showLive(game: Game, targetId: string | null) {
    const id = this.objectId;
    if (!id || !this.sm) return;
    const world = game.world;
    const target = targetId ? world.getInstance(targetId) : undefined;
    const inst = target && target.type.id === id ? target : world.instancesOf(id)[0];
    for (const box of this.canvas.querySelectorAll<HTMLElement>('.sm-state')) {
      const now = !!inst && box.dataset.state === inst.state;
      // Keep the current state in view (e.g. in the narrow split view), once per change.
      if (now && !box.classList.contains('current')) this.scrollToBox(box);
      box.classList.toggle('current', now);
    }
    const ran = new Set(game.lastTrace?.ran ?? []);
    for (const el of this.canvas.querySelectorAll<HTMLElement>('.sm-tlabel')) el.classList.toggle('fired', ran.has(el.dataset.transition!));
    for (const el of this.arrows.querySelectorAll<SVGElement>('.sm-arrow')) el.classList.toggle('fired', ran.has(el.dataset.transition!));
    this.stateEvents.showActivity(game.lastTrace, game.tracer.runs);
  }

  /** Scroll the diagram (only the diagram) so a state box is visible. */
  private scrollToBox(box: HTMLElement) {
    const d = this.diagram;
    const x = parseFloat(box.style.left);
    const y = parseFloat(box.style.top);
    let left = d.scrollLeft;
    let top = d.scrollTop;
    if (x < left || x + W > left + d.clientWidth) left = Math.max(0, x + W / 2 - d.clientWidth / 2);
    if (y < top || y + H > top + d.clientHeight) top = Math.max(0, y + H / 2 - d.clientHeight / 2);
    if (left !== d.scrollLeft || top !== d.scrollTop) d.scrollTo({ left, top, behavior: 'smooth' });
  }

  clearLive() {
    for (const el of this.canvas.querySelectorAll('.current, .fired')) el.classList.remove('current', 'fired');
    this.stateEvents.clearActivity();
  }
}

/** Find which object's machine (and which state or arrow) contains an id. */
export function locateInMachines(bundle: { objects: Record<string, ObjectFile> }, id: string): { objectId: string; stateId?: string; transitionId?: string } | null {
  for (const o of Object.values(bundle.objects)) {
    const sm = o.stateMachine;
    if (!sm) continue;
    for (const t of sm.transitions) if (t.id === id || t.conditions.some((c) => c.id === id)) return { objectId: o.id, transitionId: t.id };
    for (const st of sm.states) if (st.id === id || allIds({ id: '', name: '', events: st.events }).has(id)) return { objectId: o.id, stateId: st.id };
  }
  return null;
}

/** Where the line from a box's centre towards `toward` leaves the box. */
function edgePoint(box: { x: number; y: number; w: number; h: number }, toward: { x: number; y: number }, ox: number, oy: number) {
  const cx = box.x + box.w / 2 + ox;
  const cy = box.y + box.h / 2 + oy;
  const dx = toward.x - cx;
  const dy = toward.y - cy;
  const sx = dx === 0 ? Infinity : box.w / 2 / Math.abs(dx);
  const sy = dy === 0 ? Infinity : box.h / 2 / Math.abs(dy);
  const s = Math.min(sx, sy);
  return { x: cx + dx * s, y: cy + dy * s };
}
