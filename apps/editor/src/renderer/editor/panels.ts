import { VAR_NAME, type ObjectFile, type VarValue } from '@pocket-studio/format';
import { behaviorTypes, loadImage, restingFrame } from '@pocket-studio/runtime';
import type { ProjectDoc } from './document.js';
import type { SceneView } from './scene-view.js';

const h = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> & { className?: string } = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] => {
  const el = document.createElement(tag);
  Object.assign(el, props);
  el.append(...children);
  return el;
};

// ======================================================================
// Objects palette
// ======================================================================

/** Lists every object type with a thumbnail. Click one to paint it into the scene. */
export class ObjectPalette {
  readonly el = h('div', { className: 'palette' });
  private items = new Map<string, HTMLButtonElement>();

  constructor(
    private doc: ProjectDoc,
    private view: SceneView,
    private assetUrl: (p: string) => string,
  ) {
    const objects = Object.values(doc.bundle.objects).sort((a, b) => a.name.localeCompare(b.name));
    for (const o of objects) {
      const thumb = h('canvas', { className: 'thumb', width: 64, height: 64 });
      void drawThumb(thumb, o, assetUrl);
      const btn = h('button', { className: 'palette-item', title: `${o.name}: click, then click or drag in the scene to place` }, thumb, h('span', {}, o.name));
      btn.dataset.objectId = o.id;
      btn.onclick = () => {
        const current = this.view.tool;
        this.view.setTool(current.kind === 'paint' && current.objectId === o.id ? { kind: 'select' } : { kind: 'paint', objectId: o.id });
        this.view.el.focus();
      };
      this.items.set(o.id, btn);
      this.el.append(btn);
    }
    this.el.append(h('p', { className: 'panel-hint' }, 'Pick an object, then click or drag to paint. Right-drag erases. Esc to stop.'));
  }

  sync() {
    const t = this.view.tool;
    for (const [id, btn] of this.items) btn.classList.toggle('active', t.kind === 'paint' && t.objectId === id);
  }
}

export async function drawThumb(c: HTMLCanvasElement, o: ObjectFile, assetUrl: (p: string) => string) {
  const ctx = c.getContext('2d')!;
  ctx.imageSmoothingEnabled = false;
  const S = c.width;
  if (o.kind === 'text') {
    ctx.fillStyle = o.color.slice(0, 7);
    ctx.font = `bold ${Math.round(S * 0.42)}px ui-monospace, monospace`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('Aa', S / 2, S / 2 + 1);
    return;
  }
  if (o.kind === 'box') {
    const k = Math.min((S - 12) / o.width, (S - 12) / o.height, 4);
    const w = Math.max(4, o.width * k);
    const hgt = Math.max(4, o.height * k);
    ctx.fillStyle = o.color;
    ctx.fillRect((S - w) / 2, (S - hgt) / 2, w, hgt);
    return;
  }
  try {
    const img = await loadImage(assetUrl(o.image));
    const cols = Math.max(1, Math.floor(img.width / o.frameWidth));
    const f = restingFrame(o);
    const sx = (f % cols) * o.frameWidth;
    const sy = Math.floor(f / cols) * o.frameHeight;
    let k = Math.min((S - 8) / o.frameWidth, (S - 8) / o.frameHeight);
    if (k >= 1) k = Math.floor(k);
    const w = o.frameWidth * k;
    const hgt = o.frameHeight * k;
    ctx.drawImage(img, sx, sy, o.frameWidth, o.frameHeight, Math.round((S - w) / 2), Math.round((S - hgt) / 2), w, hgt);
  } catch {
    ctx.fillStyle = '#ff6b7a';
    ctx.fillText('?', S / 2 - 3, S / 2 + 4);
  }
}

// ======================================================================
// Layers
// ======================================================================

export class LayersPanel {
  readonly el = h('div', { className: 'layers' });
  /** Called when a different layer becomes the one being painted. */
  onActiveChange: () => void = () => {};

  constructor(
    private doc: ProjectDoc,
    private view: SceneView,
  ) {
    this.render();
  }

  render() {
    const rows = [...this.doc.scene.layers].reverse().map((layer) => {
      const hidden = this.view.hiddenLayers.has(layer.id);
      const eye = h('button', { className: `eye${hidden ? ' off' : ''}`, title: hidden ? 'Show in editor' : 'Hide in editor', textContent: hidden ? '◌' : '●' });
      eye.onclick = (e) => {
        e.stopPropagation();
        if (hidden) this.view.hiddenLayers.delete(layer.id);
        else this.view.hiddenLayers.add(layer.id);
        this.render();
        this.view.requestDraw();
      };
      const count = layer.tiles
        ? h('span', { className: 'count tiles', title: 'Tile layer' }, `▦ ${layer.instances.length || ''}`.trim())
        : h('span', { className: 'count' }, String(layer.instances.length));
      const row = h('div', { className: `layer-row${this.view.activeLayer === layer.id ? ' active' : ''}`, title: 'Click to paint on this layer' }, eye, h('span', { className: 'name' }, layer.name), count);
      row.dataset.layerId = layer.id;
      row.onclick = () => {
        this.view.activeLayer = layer.id;
        // Painting tiles follows the chosen layer if it's a tile layer.
        const t = this.view.tool;
        if (t.kind === 'tiles' && layer.tiles) this.view.setTool({ ...t, layerId: layer.id });
        else if (t.kind === 'tiles') this.view.setTool({ kind: 'select' });
        this.render();
        this.onActiveChange();
      };
      return row;
    });
    this.el.replaceChildren(...rows);
  }
}

// ======================================================================
// Inspector
// ======================================================================

interface Field {
  input: HTMLInputElement | HTMLSelectElement;
  read: () => string;
}

/**
 * Properties of the selection, or of the scene when nothing is selected.
 * Rebuilt only when what's selected changes; otherwise values update in place
 * so typing and tabbing between fields isn't interrupted.
 */
export class Inspector {
  readonly el = h('div', { className: 'inspector' });
  private signature = '';
  private fields: Field[] = [];
  private syncs: (() => void)[] = [];

  constructor(
    private doc: ProjectDoc,
    private view: SceneView,
    private onLayersChanged: () => void,
  ) {
    this.render();
  }

  render() {
    const sel = this.doc.selectedInstances();
    const types = new Set(sel.map((s) => s.inst.object));
    const objectShape = types.size === 1 ? (() => {
      const t = this.doc.bundle.objects[[...types][0]!];
      return t ? `|${t.behaviors.map((b) => b.type).join(',')}|${Object.keys(t.variables ?? {}).join(',')}` : '';
    })() : '';
    const sig = sel.length === 0 ? `scene:${this.doc.sceneId}` : sel.map((s) => s.inst.id).join(',') + objectShape;
    if (sig === this.signature) {
      for (const f of this.fields) if (document.activeElement !== f.input && f.input.type !== 'checkbox') f.input.value = f.read();
      for (const s of this.syncs) s();
      return;
    }
    this.signature = sig;
    this.fields = [];
    this.syncs = [];
    if (sel.length === 0) this.renderScene();
    else this.renderSelection();
  }

  private renderScene() {
    const s = () => this.doc.scene;
    this.el.replaceChildren(
      h('h3', {}, 'Scene'),
      this.text('Name', () => s().name, (v) => this.doc.edit('Rename scene', (sc) => (sc.name = v || sc.name))),
      this.row(
        this.number('Width', () => s().width, (v) => this.doc.edit('Resize scene', (sc) => (sc.width = Math.max(16, Math.round(v))))),
        this.number('Height', () => s().height, (v) => this.doc.edit('Resize scene', (sc) => (sc.height = Math.max(16, Math.round(v))))),
      ),
      this.color('Background', () => s().backgroundColor, (v) => this.doc.edit('Scene colour', (sc) => (sc.backgroundColor = v))),
      h('p', { className: 'panel-hint' }, 'Click an object in the scene to edit it. Drag on empty space to select several.'),
    );
  }

  private renderSelection() {
    const sel = () => this.doc.selectedInstances();
    const first = sel()[0]!;
    const type = this.doc.bundle.objects[first.inst.object];
    const many = sel().length > 1;
    const all = <T>(get: (i: (typeof first)['inst']) => T, fallback: T): string => {
      const vals = sel().map((s) => get(s.inst) ?? fallback);
      return vals.every((v) => v === vals[0]) ? String(vals[0]) : '';
    };
    const setAll = (label: string, apply: (i: (typeof first)['inst'], v: number) => void) => (v: number) =>
      this.doc.edit(label, () => {
        for (const s of sel()) apply(s.inst, v);
      });
    const clean = (v: number) => Math.round(v * 1000) / 1000;

    const layerSelect = h('select', { className: 'field-input' }) as HTMLSelectElement;
    for (const l of this.doc.scene.layers) layerSelect.append(h('option', { value: l.id, textContent: l.name }));
    const readLayer = () => {
      const ids = new Set(sel().map((s) => s.layer.id));
      return ids.size === 1 ? [...ids][0]! : '';
    };
    layerSelect.value = readLayer();
    layerSelect.onchange = () => {
      this.doc.edit('Change layer', () => this.doc.moveToLayer(sel().map((s) => s.inst.id), layerSelect.value));
      this.onLayersChanged();
    };
    this.fields.push({ input: layerSelect, read: readLayer });

    const btn = (label: string, title: string, fn: () => void) => {
      const b = h('button', { className: 'btn small', textContent: label, title });
      b.onclick = fn;
      return b;
    };

    this.el.replaceChildren(
      h('h3', {}, many ? `${sel().length} objects` : (type?.name ?? first.inst.object)),
      many ? h('div', { className: 'subtle' }, 'Changes apply to all selected') : h('div', { className: 'subtle mono' }, `id ${first.inst.id}`),
      this.row(
        this.number('X', () => all((i) => i.x, 0), setAll('Move', (i, v) => (i.x = clean(v)))),
        this.number('Y', () => all((i) => i.y, 0), setAll('Move', (i, v) => (i.y = clean(v)))),
      ),
      this.row(
        this.number('Angle°', () => all((i) => i.angle, 0), setAll('Rotate', (i, v) => (i.angle = clean(((v % 360) + 360) % 360) || undefined))),
        h('div'),
      ),
      this.row(
        this.number('Scale X', () => all((i) => i.scaleX, 1), setAll('Scale', (i, v) => (i.scaleX = v === 1 ? undefined : clean(v)))),
        this.number('Scale Y', () => all((i) => i.scaleY, 1), setAll('Scale', (i, v) => (i.scaleY = v === 1 ? undefined : clean(v)))),
      ),
      ...(type?.kind === 'text' && !many
        ? [
            this.text('Text (every copy)', () => {
              const t = this.doc.bundle.objects[type.id];
              return t?.kind === 'text' ? t.text : '';
            }, (v) => this.doc.editObject(type.id, 'Edit text', (o) => {
              if (o.kind === 'text') o.text = v;
            })),
          ]
        : []),
      h('label', { className: 'field' }, h('span', {}, 'Layer'), layerSelect),
      h(
        'div',
        { className: 'button-row' },
        btn('To front', 'Draw on top of others in its layer', () => this.doc.edit('Bring to front', () => this.doc.reorder(this.doc.selection, true))),
        btn('To back', 'Draw behind others in its layer', () => this.doc.edit('Send to back', () => this.doc.reorder(this.doc.selection, false))),
      ),
      h(
        'div',
        { className: 'button-row' },
        btn('Duplicate', 'Ctrl+D', () => this.doc.edit('Duplicate', () => this.doc.duplicateSelection(this.view.grid, 0))),
        btn('Delete', 'Delete', () => this.doc.edit('Delete', () => this.doc.removeInstances([...this.doc.selection]))),
      ),
    );
    const sameType = new Set(sel().map((s) => s.inst.object)).size === 1;
    if (type && sameType) this.el.append(this.objectSection(type.id));
  }

  /** Settings shared by every copy of an object type: behaviors (tunable while playing) and variables. */
  private objectSection(objectId: string): HTMLElement {
    const obj = () => this.doc.bundle.objects[objectId]!;
    const t = obj();
    const types = behaviorTypes();
    const section = h('div', { className: 'object-section' });
    section.append(
      h('h3', {}, `${t.name} (every copy)`),
      h('p', { className: 'panel-hint tight' }, 'Changes here apply to all of them, even while the game is running.'),
    );

    // Behaviors
    section.append(h('h4', {}, 'Behaviors'));
    t.behaviors.forEach((b, bi) => {
      const bt = types.get(b.type);
      const remove = h('button', { className: 'btn icon small', title: `Remove ${bt?.name ?? b.type}`, textContent: '✕' });
      remove.onclick = () => this.doc.editObject(objectId, `Remove ${bt?.name ?? b.type}`, (o) => o.behaviors.splice(bi, 1));
      const box = h('div', { className: 'behavior' }, h('div', { className: 'behavior-head' }, h('span', { title: bt?.description ?? '' }, bt?.name ?? b.type), remove));
      const settings = { ...(bt?.defaults ?? {}), ...b.props };
      for (const key of Object.keys(settings)) {
        const read = () => {
          const cur = obj().behaviors[bi];
          return (cur?.props[key] ?? bt?.defaults[key] ?? '') as VarValue;
        };
        const commit = (v: VarValue) =>
          this.doc.editObject(objectId, `Set ${label(key)}`, (o) => {
            const target = o.behaviors[bi];
            if (target) target.props = { ...target.props, [key]: v };
          });
        box.append(this.valueField(label(key), read, commit));
      }
      section.append(box);
    });
    const add = h('select', { className: 'field-input' }) as HTMLSelectElement;
    add.append(h('option', { value: '', textContent: '+ Add behavior…' }));
    for (const [id, bt] of types) {
      if (t.behaviors.some((b) => b.type === id)) continue;
      add.append(h('option', { value: id, textContent: bt.name, title: bt.description }));
    }
    add.onchange = () => {
      const id = add.value;
      if (!id) return;
      this.doc.editObject(objectId, `Add ${types.get(id)?.name ?? id}`, (o) => o.behaviors.push({ type: id, props: {} }));
    };
    section.append(add);

    // Variables
    section.append(h('h4', {}, 'Variables'));
    for (const name of Object.keys(t.variables ?? {})) {
      const remove = h('button', { className: 'btn icon small', title: `Remove ${name}`, textContent: '✕' });
      remove.onclick = () => this.doc.editObject(objectId, `Remove variable ${name}`, (o) => {
        const v = { ...(o.variables ?? {}) };
        delete v[name];
        o.variables = v;
      });
      const field = this.valueField(name, () => obj().variables?.[name] ?? 0, (v) =>
        this.doc.editObject(objectId, `Set ${name}`, (o) => (o.variables = { ...(o.variables ?? {}), [name]: v })),
      );
      section.append(h('div', { className: 'var-row' }, field, remove));
    }
    const newName = h('input', { className: 'field-input', placeholder: 'New variable, e.g. Health', spellcheck: false }) as HTMLInputElement;
    newName.onkeydown = (e) => {
      if (e.key !== 'Enter') return;
      const n = newName.value.trim();
      if (!VAR_NAME.test(n) || n in (obj().variables ?? {})) {
        newName.classList.add('invalid');
        newName.title = 'Use letters, digits and _, starting with a letter (and a name not already used)';
        return;
      }
      this.doc.editObject(objectId, `Add variable ${n}`, (o) => (o.variables = { ...(o.variables ?? {}), [n]: 0 }));
    };
    newName.oninput = () => newName.classList.remove('invalid');
    section.append(newName);
    return section;
  }

  /** A field for a number, text or on/off setting, matching the current value's type. */
  private valueField(text: string, read: () => VarValue, commit: (v: VarValue) => void): HTMLElement {
    const v = read();
    if (typeof v === 'boolean') {
      const input = h('input', { type: 'checkbox', checked: v }) as HTMLInputElement;
      input.onchange = () => commit(input.checked);
      this.fields.push({ input, read: () => String(read()) });
      const wrap = h('label', { className: 'check small' }, input, h('span', {}, text));
      // Keep the checkbox in sync without rebuilding.
      const sync = () => (input.checked = read() === true);
      this.syncs.push(sync);
      return wrap;
    }
    if (typeof v === 'number') return this.number(text, () => read() as number, (n) => commit(n));
    return this.text(text, () => String(read()), (s) => commit(s));
  }

  private row(...children: Node[]) {
    return h('div', { className: 'field-row' }, ...children);
  }

  private number(label: string, read: () => number | string, commit: (v: number) => void) {
    const input = h('input', { className: 'field-input', type: 'number', step: 'any' }) as HTMLInputElement;
    const r = () => {
      const v = read();
      return v === '' ? '' : String(typeof v === 'number' ? Math.round(v * 1000) / 1000 : v);
    };
    input.value = r();
    input.placeholder = '—';
    input.onchange = () => {
      const v = Number(input.value);
      if (input.value.trim() === '' || !Number.isFinite(v)) {
        input.value = r();
        return;
      }
      commit(v);
    };
    input.onkeydown = (e) => {
      if (e.key === 'Enter') input.blur();
      if (e.key === 'Escape') {
        input.value = r();
        input.blur();
      }
    };
    this.fields.push({ input, read: r });
    return h('label', { className: 'field' }, h('span', {}, label), input);
  }

  private text(label: string, read: () => string, commit: (v: string) => void) {
    const input = h('input', { className: 'field-input', type: 'text', value: read() }) as HTMLInputElement;
    input.onchange = () => commit(input.value.trim());
    input.onkeydown = (e) => {
      if (e.key === 'Enter') input.blur();
    };
    this.fields.push({ input, read });
    return h('label', { className: 'field' }, h('span', {}, label), input);
  }

  private color(label: string, read: () => string, commit: (v: string) => void) {
    const toSix = (c: string) => (c.length === 4 ? `#${c[1]}${c[1]}${c[2]}${c[2]}${c[3]}${c[3]}` : c.slice(0, 7));
    const input = h('input', { className: 'field-input color', type: 'color', value: toSix(read()) }) as HTMLInputElement;
    input.onchange = () => commit(input.value);
    this.fields.push({ input, read: () => toSix(read()) });
    return h('label', { className: 'field' }, h('span', {}, label), input);
  }
}

/** "jumpStrength" → "Jump strength". */
function label(key: string): string {
  const words = key.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}
