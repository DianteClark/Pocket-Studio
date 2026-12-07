import { newId, VAR_NAME, type ActionData, type ConditionData, type ObjectFile, type ParamValue } from '@pocket-studio/format';
import {
  ACTIONS,
  appliesTo,
  COMPARISONS,
  compileExpr,
  CONDITIONS,
  exprEnv,
  ExprError,
  INPUT_ACTIONS,
  PROPERTIES,
  type ActionDef,
  type ConditionDef,
  type ParamDef,
} from '@pocket-studio/runtime';
import type { ProjectDoc } from './document.js';
import { defOf, normaliseParam } from './events-model.js';
import { drawThumb } from './panels.js';

type Def = ConditionDef | ActionDef;
type Data = ConditionData | ActionData;

export interface AceDialogOptions {
  doc: ProjectDoc;
  kind: 'condition' | 'action';
  assetUrl: (p: string) => string;
  /** Editing an existing condition/action (opens straight on its settings). */
  initial?: Data;
  onSave(data: Data): void;
}

const h = <K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> & { className?: string } = {}, ...children: (Node | string)[]) => {
  const el = document.createElement(tag);
  Object.assign(el, props);
  el.append(...children);
  return el;
};

/** Subject = what a condition/action is about: System, Controls, or an object type. */
type Subject = { kind: 'system' } | { kind: 'input' } | { kind: 'object'; object: ObjectFile };

const subjectKey = (s: Subject) => (s.kind === 'object' ? `o:${s.object.id}` : s.kind);
const subjectName = (s: Subject) => (s.kind === 'object' ? s.object.name : s.kind === 'system' ? 'System' : 'Controls');

function defsFor(kind: 'condition' | 'action', s: Subject): Def[] {
  const all: Def[] = kind === 'condition' ? CONDITIONS : ACTIONS;
  if (s.kind === 'object') return all.filter((d) => d.category === 'object' && appliesTo(d, s.object));
  return all.filter((d) => d.category === s.kind);
}

/**
 * The "add condition / action" window. Step 1: pick what it's about and what
 * it does (with search). Step 2: fill in its settings, with expressions
 * checked as you type.
 */
export function openAceDialog(opts: AceDialogOptions) {
  const { doc, kind } = opts;
  const bundle = doc.bundle;
  const objects = Object.values(bundle.objects).sort((a, b) => a.name.localeCompare(b.name));
  const subjects: Subject[] = [
    { kind: 'system' },
    ...(kind === 'condition' ? [{ kind: 'input' } as Subject] : []),
    ...objects.map((object) => ({ kind: 'object', object }) as Subject),
  ];

  const backdrop = h('div', { className: 'modal-backdrop' });
  const modal = h('div', { className: 'modal ace-dialog', role: 'dialog' });
  modal.setAttribute('aria-modal', 'true');
  backdrop.append(modal);
  document.body.append(backdrop);
  const previouslyFocused = document.activeElement as HTMLElement | null;

  const close = () => {
    backdrop.remove();
    document.removeEventListener('keydown', onKey, true);
    previouslyFocused?.focus();
  };
  let submit: (() => void) | null = null;
  const onKey = (e: KeyboardEvent) => {
    e.stopPropagation();
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
    } else if (e.key === 'Enter' && submit && !(e.target as HTMLElement).matches('textarea, select')) {
      e.preventDefault();
      submit();
    }
  };
  document.addEventListener('keydown', onKey, true);
  backdrop.addEventListener('pointerdown', (e) => {
    if (e.target === backdrop) close();
  });

  const noun = kind === 'condition' ? 'condition' : 'action';

  // ------------------------------------------------------------ step 1: pick
  const showPicker = (selected: Subject = subjects[0]!) => {
    submit = null;
    const search = h('input', { className: 'field-input search', type: 'search', placeholder: `Search ${noun}s…` }) as HTMLInputElement;
    const subjectList = h('div', { className: 'subject-list' });
    const defList = h('div', { className: 'def-list' });
    let current = selected;

    const renderDefs = () => {
      const q = search.value.trim().toLowerCase();
      defList.replaceChildren();
      const rows: { subject: Subject; def: Def }[] = [];
      if (q) {
        for (const s of subjects) for (const d of defsFor(kind, s)) {
          if (`${d.name} ${d.description} ${subjectName(s)}`.toLowerCase().includes(q)) rows.push({ subject: s, def: d });
        }
      } else {
        for (const d of defsFor(kind, current)) rows.push({ subject: current, def: d });
      }
      if (!rows.length) {
        defList.append(
          h('p', { className: 'empty' }, q ? `No ${noun}s match “${search.value}”.` : `${subjectName(current)} has no ${noun}s yet. Some need a behavior, e.g. “Is on the ground” needs Platformer.`),
        );
      }
      for (const { subject, def } of rows) {
        const trigger = (def as ConditionDef).trigger ? h('span', { className: 'trigger', title: 'Happens at a moment' }, '⚡') : '';
        const btn = h(
          'button',
          { className: 'def-item' },
          h('div', { className: 'def-name' }, trigger, q ? `${subjectName(subject)} › ` : '', def.name),
          h('div', { className: 'def-desc' }, def.description),
        );
        btn.onclick = () => showParams(subject, def);
        defList.append(btn);
      }
    };

    for (const s of subjects) {
      const thumb = h('canvas', { className: 'thumb', width: 48, height: 48 });
      if (s.kind === 'object') void drawThumb(thumb, s.object, opts.assetUrl);
      else drawGlyph(thumb, s.kind === 'system' ? '⚙' : '⌨');
      const btn = h('button', { className: `subject${subjectKey(s) === subjectKey(current) ? ' active' : ''}` }, thumb, h('span', {}, subjectName(s)));
      btn.onclick = () => {
        current = s;
        search.value = '';
        for (const b of subjectList.children) b.classList.remove('active');
        btn.classList.add('active');
        renderDefs();
      };
      subjectList.append(btn);
    }
    search.oninput = renderDefs;
    renderDefs();

    modal.replaceChildren(
      header(`Add ${noun}`, kind === 'condition' ? 'When should this event run?' : 'What should happen?'),
      h('div', { className: 'modal-body picker' }, search, h('div', { className: 'picker-columns' }, subjectList, defList)),
      h('div', { className: 'modal-footer' }, button('Cancel', close)),
    );
    search.focus();
  };

  // ------------------------------------------------------------ step 2: params
  const showParams = (subject: Subject, def: Def) => {
    const object = subject.kind === 'object' ? subject.object : undefined;
    const initial = opts.initial && opts.initial.type === def.type ? opts.initial : undefined;
    const fields: { def: ParamDef; read: () => ParamValue; error: () => string | null }[] = [];
    const form = h('div', { className: 'param-form' });
    const okBtn = button('Done', () => submit?.(), 'primary');

    const validate = () => {
      const bad = fields.some((f) => f.error());
      okBtn.disabled = bad;
    };

    for (const p of def.params) {
      const value = initial?.params[p.id] ?? defaultFor(p, object);
      const field = paramField(p, value, object, validate);
      fields.push({ def: p, ...field });
      form.append(field.el);
    }
    let invert: HTMLInputElement | null = null;
    if (kind === 'condition' && (def as ConditionDef).invertible) {
      invert = h('input', { type: 'checkbox', checked: !!(initial as ConditionData | undefined)?.negated }) as HTMLInputElement;
      form.append(h('label', { className: 'check' }, invert, h('span', {}, 'Invert: run when this is NOT true')));
    }
    if (!def.params.length && !invert) form.append(h('p', { className: 'empty' }, 'Nothing to set up. Click Done.'));

    submit = () => {
      if (fields.some((f) => f.error())) return;
      const params: Record<string, ParamValue> = {};
      for (const f of fields) params[f.def.id] = f.read();
      const data: Data = { id: opts.initial?.id ?? newId(), type: def.type, params };
      if (object) data.object = object.id;
      if (invert?.checked) (data as ConditionData).negated = true;
      opts.onSave(data);
      close();
    };

    const title = `${subjectName(subject)}: ${def.name}`;
    modal.replaceChildren(
      header(title, def.description),
      h('div', { className: 'modal-body' }, form),
      h(
        'div',
        { className: 'modal-footer' },
        opts.initial ? '' : button('← Back', () => showPicker(subject)),
        h('div', { className: 'spacer' }),
        button('Cancel', close),
        okBtn,
      ),
    );
    validate();
    (form.querySelector('input, select') as HTMLElement | null)?.focus();
    if (!def.params.length && !invert) okBtn.focus();
  };

  // ------------------------------------------------------------ fields
  function paramField(p: ParamDef, value: ParamValue, object: ObjectFile | undefined, changed: () => void) {
    const label = (control: HTMLElement, extra?: HTMLElement) =>
      h('label', { className: 'field' }, h('span', {}, p.name), control, ...(extra ? [extra] : []));

    if (p.type === 'number' || p.type === 'text' || p.type === 'value') {
      const input = h('input', { className: 'field-input expr', type: 'text', value: String(value), spellcheck: false }) as HTMLInputElement;
      const msg = h('div', { className: 'field-msg' });
      const env = exprEnv(bundle, object);
      let error: string | null = null;
      const check = () => {
        try {
          compileExpr(input.value, env);
          error = null;
          msg.textContent = hintFor(p);
          msg.className = 'field-msg';
        } catch (e) {
          error = e instanceof ExprError ? e.message : (e as Error).message;
          msg.textContent = error;
          msg.className = 'field-msg bad';
        }
        input.classList.toggle('invalid', !!error);
        changed();
      };
      input.oninput = check;
      check();
      return { el: label(input, msg), read: () => normaliseParam(p, input.value), error: () => error };
    }

    if (p.type === 'boolean') {
      const input = h('input', { type: 'checkbox', checked: value === true }) as HTMLInputElement;
      return { el: h('label', { className: 'check' }, input, h('span', {}, p.name)), read: () => input.checked, error: () => null };
    }

    // Choice fields.
    const select = h('select', { className: 'field-input' }) as HTMLSelectElement;
    const add = (v: string, text: string) => select.append(h('option', { value: v, textContent: text }));
    const extra = h('div', { className: 'inline-new' });
    let options: [string, string][] = [];
    let allowNew: 'global' | 'variable' | null = null;
    switch (p.type) {
      case 'comparison':
        options = COMPARISONS.map((c) => [c.id, `${c.label}  ${comparisonWords[c.id] ?? ''}`]);
        break;
      case 'object':
        options = objects.map((o) => [o.id, o.name]);
        break;
      case 'inputAction':
        options = INPUT_ACTIONS.map((a) => [a, a]);
        break;
      case 'property':
        options = PROPERTIES.map((a) => [a, a]);
        break;
      case 'scene':
        options = Object.values(bundle.scenes).map((s) => [s.id, s.name]);
        break;
      case 'animation':
        options = object?.kind === 'sprite' ? Object.keys(object.animations).map((a) => [a, a]) : [];
        break;
      case 'state':
        options = (object?.stateMachine?.states ?? []).map((st) => [st.id, st.name]);
        break;
      case 'layer':
        options = [['', 'Top layer'], ...doc.scene.layers.map((l) => [l.id, l.name] as [string, string])];
        break;
      case 'global':
        options = Object.keys(bundle.project.globals).map((g) => [g, g]);
        allowNew = 'global';
        break;
      case 'variable':
        options = Object.keys(object?.variables ?? {}).map((v) => [v, v]);
        allowNew = 'variable';
        break;
    }
    for (const [v, t] of options) add(v, t);
    if (allowNew) add('__new__', allowNew === 'global' ? '+ New global variable…' : `+ New variable on ${object?.name}…`);
    select.value = options.some(([v]) => v === String(value)) ? String(value) : (options[0]?.[0] ?? (allowNew ? '__new__' : ''));

    const showNew = () => {
      extra.replaceChildren();
      if (select.value !== '__new__') return;
      const name = h('input', { className: 'field-input', type: 'text', placeholder: 'Name, e.g. Coins' }) as HTMLInputElement;
      const start = h('input', { className: 'field-input', type: 'text', value: '0', title: 'Starting value' }) as HTMLInputElement;
      const msg = h('div', { className: 'field-msg' });
      const create = button('Add', () => {
        const n = name.value.trim();
        if (!VAR_NAME.test(n)) {
          msg.textContent = 'Use letters, digits and _, starting with a letter.';
          msg.className = 'field-msg bad';
          return;
        }
        const raw = start.value.trim();
        const initialValue: string | number = /^-?\d+(\.\d+)?$/.test(raw) ? Number(raw) : raw;
        if (allowNew === 'global') {
          if (n in bundle.project.globals) {
            msg.textContent = 'There is already a global with that name.';
            msg.className = 'field-msg bad';
            return;
          }
          doc.editProject(`Add global ${n}`, (proj) => (proj.globals[n] = initialValue));
        } else if (object) {
          doc.editObject(object.id, `Add variable ${n}`, (o) => (o.variables = { ...(o.variables ?? {}), [n]: initialValue }));
          object = bundle.objects[object.id];
        }
        select.insertBefore(h('option', { value: n, textContent: n }), select.lastChild);
        select.value = n;
        showNew();
        changed();
      });
      name.onkeydown = (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          e.stopPropagation();
          create.click();
        }
      };
      extra.append(h('div', { className: 'field-row' }, name, start), create, msg);
      name.focus();
    };
    select.onchange = () => {
      showNew();
      changed();
    };
    showNew();
    const error = () => {
      if (select.value === '__new__') return 'Add the new variable first';
      if (!select.value && p.type !== 'layer') return `Choose ${p.name.toLowerCase()}`;
      return null;
    };
    return { el: label(select, extra), read: () => select.value, error };
  }

  function hintFor(p: ParamDef): string {
    const globals = Object.keys(bundle.project.globals);
    const bits = [p.type === 'text' ? 'Text goes in "quotes"; join with +' : 'A number or a formula'];
    if (globals.length) bits.push(`globals: ${globals.slice(0, 4).join(', ')}`);
    return bits.join(' · ');
  }

  function header(title: string, subtitle: string) {
    const x = h('button', { className: 'btn icon small close', title: 'Close (Esc)', textContent: '✕' });
    x.onclick = close;
    return h('div', { className: 'modal-header' }, h('div', {}, h('h2', {}, title), h('p', {}, subtitle)), x);
  }

  // Open on the right step.
  if (opts.initial) {
    const def = defOf(kind, opts.initial.type);
    const obj = opts.initial.object ? bundle.objects[opts.initial.object] : undefined;
    if (def) {
      const subject: Subject = obj ? { kind: 'object', object: obj } : { kind: def.category === 'input' ? 'input' : 'system' };
      showParams(subject, def);
      return;
    }
  }
  showPicker();
}

const comparisonWords: Record<string, string> = {
  '=': 'equal to',
  '!=': 'not equal to',
  '<': 'less than',
  '<=': 'at most',
  '>': 'greater than',
  '>=': 'at least',
};

function defaultFor(p: ParamDef, object: ObjectFile | undefined): ParamValue {
  if (p.type === 'animation' && object?.kind === 'sprite') return object.defaultAnimation;
  if (p.type === 'state' && object?.stateMachine) return object.stateMachine.states[0]?.id ?? '';
  return p.default;
}

function button(text: string, onClick: () => void, variant = '') {
  const b = document.createElement('button');
  b.className = `btn ${variant}`;
  b.textContent = text;
  b.onclick = onClick;
  return b;
}

function drawGlyph(c: HTMLCanvasElement, glyph: string) {
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#9a9ab0';
  ctx.font = `${Math.round(c.width * 0.55)}px system-ui, sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(glyph, c.width / 2, c.height / 2 + 2);
}
