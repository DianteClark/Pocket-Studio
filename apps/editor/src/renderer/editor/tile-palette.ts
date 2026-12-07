import { newId, type LayerData, type TilesetFile, type TileSolidity } from '@pocket-studio/format';
import { loadImage } from '@pocket-studio/runtime';
import type { ProjectDoc } from './document.js';
import type { SceneView } from './scene-view.js';
import type { TileBrush, TileMode } from './tiles-model.js';

const h = <K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> & { className?: string } = {}, ...children: (Node | string)[]) => {
  const el = document.createElement(tag);
  Object.assign(el, props);
  el.append(...children);
  return el;
};

const MODES: { mode: TileMode; label: string; key: string; title: string }[] = [
  { mode: 'brush', label: '✎', key: 'B', title: 'Brush (B): click or drag to paint' },
  { mode: 'rect', label: '▭', key: 'R', title: 'Rectangle (R): drag to fill a box' },
  { mode: 'fill', label: '◩', key: 'F', title: 'Fill (F): fill the connected area' },
];

const SOLID_NEXT: Record<string, TileSolidity | undefined> = { none: 'solid', solid: 'oneWay', oneWay: undefined };
const SOLID_LABEL: Record<string, string> = { none: 'not solid', solid: 'solid', oneWay: 'one-way (jump up through)' };

/**
 * The tile side of the Objects panel: pick a terrain or tile and a mode, then
 * paint in the scene. Works on the active layer if it's a tile layer,
 * otherwise the scene's first tile layer. "Collision" mode shows which tiles
 * are solid and lets you change it by clicking.
 */
export class TilePalette {
  readonly el = h('div', { className: 'tile-palette' });
  private image: HTMLImageElement | null = null;
  private imagePath = '';
  private collision = false;
  private mode: TileMode = 'brush';
  private brush: TileBrush | null = null;
  private canvas: HTMLCanvasElement | null = null;
  /** What the panel last showed; render() skips work when nothing it shows changed. */
  private shown = '';

  constructor(
    private doc: ProjectDoc,
    private view: SceneView,
    private assetUrl: (p: string) => string,
    private images: () => string[],
  ) {
    this.render();
  }

  /** The tile layer being painted. */
  private get layer(): LayerData | undefined {
    const active = this.doc.layer(this.view.activeLayer);
    if (active?.tiles) return active;
    return this.doc.scene.layers.find((l) => l.tiles);
  }

  private get tileset(): TilesetFile | undefined {
    const l = this.layer;
    return l?.tiles ? this.doc.bundle.tilesets[l.tiles.tileset] : undefined;
  }

  /** Called when the tool, active layer or project changes. */
  sync() {
    const t = this.view.tool;
    if (t.kind === 'tiles') {
      this.mode = t.mode;
      this.brush = t.brush;
    }
    this.render();
  }

  /** Keyboard shortcuts while painting tiles. Returns true if handled. */
  handleKey(e: KeyboardEvent): boolean {
    if (this.view.tool.kind !== 'tiles' || e.ctrlKey || e.metaKey || e.altKey) return false;
    const m = MODES.find((x) => x.key === e.key.toUpperCase());
    if (!m) return false;
    this.setMode(m.mode);
    return true;
  }

  private setMode(mode: TileMode) {
    this.mode = mode;
    if (this.view.tool.kind === 'tiles') this.view.setTool({ ...this.view.tool, mode });
    else this.render();
  }

  private choose(brush: TileBrush) {
    const layer = this.layer;
    if (!layer) return;
    const t = this.view.tool;
    const same = t.kind === 'tiles' && JSON.stringify(t.brush) === JSON.stringify(brush);
    this.brush = brush;
    this.view.setTool(same ? { kind: 'select' } : { kind: 'tiles', layerId: layer.id, brush, mode: this.mode });
    this.view.el.focus();
  }

  render(force = false) {
    const layer = this.layer;
    const ts = this.tileset;
    // Switch images first, so the signature below reflects whether the right one is loaded.
    if (ts && this.imagePath !== ts.image) {
      const path = ts.image;
      this.imagePath = path;
      this.image = null;
      void loadImage(this.assetUrl(path)).then((img) => {
        if (this.imagePath !== path) return; // switched again meanwhile
        this.image = img;
        this.render();
      });
    }
    const t0 = this.view.tool;
    const sig = JSON.stringify([layer?.id, layer?.name, ts, Object.keys(this.doc.bundle.tilesets), t0.kind === 'tiles' ? [t0.brush, t0.mode] : null, this.mode, this.collision, this.image ? this.imagePath : null]);
    if (!force && sig === this.shown) return;
    this.shown = sig;
    const head = h('div', { className: 'tile-head' }, h('h3', {}, 'Tiles'));
    if (!layer || !ts) {
      this.el.replaceChildren(head, h('p', { className: 'panel-hint' }, 'Paint levels from a grid of tiles, with auto-tiling edges.'), this.addRow());
      return;
    }
    const t = this.view.tool;
    const active = t.kind === 'tiles' ? t.brush : null;

    const modes = h('div', { className: 'tile-modes' });
    for (const m of MODES) {
      const b = h('button', { className: `btn icon small${this.mode === m.mode ? ' on' : ''}`, title: m.title, textContent: m.label });
      b.dataset.mode = m.mode;
      b.onclick = () => this.setMode(m.mode);
      modes.append(b);
    }
    const coll = h('button', { className: `btn small${this.collision ? ' on' : ''}`, title: 'Show which tiles are solid; click a tile to change it', textContent: 'Collision' });
    coll.onclick = () => {
      this.collision = !this.collision;
      this.render();
    };
    modes.append(coll);
    head.append(h('span', { className: 'tile-layer-name', title: 'Tile layer being painted' }, layer.name));

    const terrains = h('div', { className: 'tile-terrains' });
    for (const tr of ts.terrains ?? []) {
      const c = h('canvas', { className: 'thumb', width: 32, height: 32 });
      this.drawTile(c, ts, tr.tiles[0]!, 0, 0, 32);
      const b = h('button', { className: `terrain-item${active?.kind === 'terrain' && active.terrain === tr.id ? ' active' : ''}`, title: `${tr.name}: paints with matching edges and corners` }, c, h('span', {}, tr.name), h('small', {}, 'auto'));
      b.dataset.terrain = tr.id;
      b.onclick = () => this.choose({ kind: 'terrain', terrain: tr.id });
      terrains.append(b);
    }
    const erase = h('button', { className: `terrain-item eraser${active?.kind === 'erase' ? ' active' : ''}`, title: 'Eraser (right-drag also erases)' }, h('span', { className: 'eraser-icon' }, '⌫'), h('span', {}, 'Erase'));
    erase.onclick = () => this.choose({ kind: 'erase' });
    terrains.append(erase);

    const grid = this.tileGrid(ts, active);
    const hint = this.collision
      ? 'Click a tile: not solid → solid → one-way. Red = solid, yellow line = one-way.'
      : 'Pick a terrain or tile, then paint. Right-drag erases, Alt+click picks up a tile. B / R / F switch tools.';
    this.el.replaceChildren(head, modes, terrains, grid, h('p', { className: 'panel-hint' }, hint), this.addRow());
  }

  /** "+ Tile layer" with a choice of tileset (or a new one). */
  private addRow(): HTMLElement {
    const pick = h('select', { className: 'field-input small', title: 'Tileset for the new layer' }) as HTMLSelectElement;
    for (const t of Object.values(this.doc.bundle.tilesets)) pick.append(h('option', { value: t.id, textContent: t.name }));
    pick.append(h('option', { value: '__new__', textContent: 'New tileset…' }));
    const add = h('button', { className: 'btn small', textContent: '+ Tile layer', title: 'Add a tile layer under the selected layer' });
    add.onclick = () => this.addTileLayer(pick.value);
    return h('div', { className: 'tile-add' }, add, pick);
  }

  private tileGrid(ts: TilesetFile, active: TileBrush | null): HTMLElement {
    const img = this.image;
    const wrap = h('div', { className: 'tile-grid' });
    if (!img) return wrap;
    const perRow = Math.max(1, Math.floor(img.width / ts.tileWidth));
    const count = perRow * Math.max(1, Math.floor(img.height / ts.tileHeight));
    const scale = Math.max(1, Math.min(3, Math.floor(180 / (perRow * ts.tileWidth))));
    const cw = ts.tileWidth * scale;
    const ch = ts.tileHeight * scale;
    const rows = Math.ceil(count / perRow);
    const c = h('canvas', { className: 'tile-sheet', width: perRow * cw, height: rows * ch });
    this.canvas = c;
    const ctx = c.getContext('2d')!;
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(img, 0, 0, perRow * ts.tileWidth, rows * ts.tileHeight, 0, 0, perRow * cw, rows * ch);
    const terrainTiles = new Set((ts.terrains ?? []).flatMap((t) => t.tiles));
    for (let i = 0; i < count; i++) {
      const x = (i % perRow) * cw;
      const y = Math.floor(i / perRow) * ch;
      const solid = ts.tiles?.[String(i)]?.solid;
      if (this.collision && solid === 'solid') {
        ctx.fillStyle = 'rgba(255, 70, 90, 0.4)';
        ctx.fillRect(x, y, cw, ch);
      } else if (this.collision && solid === 'oneWay') {
        ctx.fillStyle = '#ffd447';
        ctx.fillRect(x, y, cw, Math.max(2, scale));
      } else if (!this.collision && terrainTiles.has(i)) {
        ctx.fillStyle = 'rgba(16, 16, 23, 0.35)'; // dim: these are painted via the terrain
        ctx.fillRect(x, y, cw, ch);
      }
      if (!this.collision && active?.kind === 'tile' && active.tile === i) {
        ctx.strokeStyle = '#6c8cff';
        ctx.lineWidth = 2;
        ctx.strokeRect(x + 1, y + 1, cw - 2, ch - 2);
      }
    }
    c.onclick = (e) => {
      const r = c.getBoundingClientRect();
      const col = Math.floor(((e.clientX - r.left) / r.width) * perRow);
      const row = Math.floor(((e.clientY - r.top) / r.height) * rows);
      const tile = row * perRow + col;
      if (tile < 0 || tile >= count) return;
      if (this.collision) this.cycleSolid(ts, tile);
      else this.choose({ kind: 'tile', tile });
    };
    c.title = this.collision ? 'Click to change whether a tile is solid' : 'Click a tile to paint with it';
    wrap.append(c);
    return wrap;
  }

  private cycleSolid(ts: TilesetFile, tile: number) {
    const now = ts.tiles?.[String(tile)]?.solid ?? 'none';
    const next = SOLID_NEXT[now];
    this.doc.editTileset(ts.id, 'Change tile collision', (t) => {
      t.tiles ??= {};
      if (next) t.tiles[String(tile)] = { solid: next };
      else delete t.tiles[String(tile)];
    });
    this.view.el.title = `Tile ${tile}: ${SOLID_LABEL[next ?? 'none']}`;
  }

  private drawTile(c: HTMLCanvasElement, ts: TilesetFile, tile: number, x: number, y: number, size: number) {
    const ctx = c.getContext('2d')!;
    ctx.imageSmoothingEnabled = false;
    const draw = (img: HTMLImageElement) => {
      const perRow = Math.max(1, Math.floor(img.width / ts.tileWidth));
      ctx.drawImage(img, (tile % perRow) * ts.tileWidth, Math.floor(tile / perRow) * ts.tileHeight, ts.tileWidth, ts.tileHeight, x, y, size, size);
    };
    if (this.image && this.imagePath === ts.image) draw(this.image);
    else void loadImage(this.assetUrl(ts.image)).then(draw);
  }

  /** Add a tile layer under the active layer, using an existing tileset or a new one. */
  private addTileLayer(tilesetId: string) {
    const existing = this.doc.bundle.tilesets[tilesetId];
    if (existing) {
      this.createLayer(existing);
      return;
    }
    openNewTilesetDialog(this.doc, this.assetUrl, this.images(), (ts) => this.createLayer(ts));
  }

  private createLayer(ts: TilesetFile) {
    const scene = this.doc.scene;
    let id = 'tiles';
    while (scene.layers.some((l) => l.id === id)) id = `tiles-${newId(4)}`;
    const at = Math.max(0, scene.layers.findIndex((l) => l.id === this.view.activeLayer));
    this.doc.edit('Add tile layer', (s) => {
      s.layers.splice(at, 0, { id, name: 'Tiles', parallaxX: 1, parallaxY: 1, visible: true, instances: [], tiles: { tileset: ts.id, rows: [] } });
    });
    this.view.activeLayer = id;
    void this.view.loadMissingTextures();
    this.render();
  }
}

/**
 * New tileset: pick an image from the project and the tile size; the image is
 * shown with the grid so you can see the tiles line up.
 */
export function openNewTilesetDialog(doc: ProjectDoc, assetUrl: (p: string) => string, images: string[], onCreated: (ts: TilesetFile) => void) {
  const backdrop = h('div', { className: 'modal-backdrop' });
  const modal = h('div', { className: 'modal new-tileset', role: 'dialog' });
  backdrop.append(modal);
  document.body.append(backdrop);
  const close = () => {
    backdrop.remove();
    document.removeEventListener('keydown', onKey, true);
  };
  const onKey = (e: KeyboardEvent) => {
    e.stopPropagation();
    if (e.key === 'Escape') close();
  };
  document.addEventListener('keydown', onKey, true);
  backdrop.addEventListener('pointerdown', (e) => {
    if (e.target === backdrop) close();
  });

  const image = h('select', { className: 'field-input' }) as HTMLSelectElement;
  for (const p of images) image.append(h('option', { value: p, textContent: p }));
  const size = (v: number) => h('input', { className: 'field-input', type: 'number', min: '1', value: String(v) }) as HTMLInputElement;
  const tw = size(doc.bundle.project.pixelArt ? 16 : 32);
  const th = size(doc.bundle.project.pixelArt ? 16 : 32);
  const name = h('input', { className: 'field-input', value: 'Tiles', spellcheck: false }) as HTMLInputElement;
  const preview = h('canvas', { className: 'tileset-preview', width: 320, height: 160 });
  const msg = h('div', { className: 'field-msg' });
  const create = h('button', { className: 'btn primary', textContent: 'Create' });
  const cancel = h('button', { className: 'btn', textContent: 'Cancel' });
  cancel.onclick = close;

  const draw = async () => {
    const ctx = preview.getContext('2d')!;
    ctx.clearRect(0, 0, preview.width, preview.height);
    if (!image.value) return;
    const img = await loadImage(assetUrl(image.value)).catch(() => null);
    if (!img) return;
    const k = Math.max(1, Math.min(4, Math.floor(Math.min(320 / img.width, 240 / img.height)))) || 1;
    preview.width = img.width * k;
    preview.height = img.height * k;
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(img, 0, 0, img.width * k, img.height * k);
    const w = Number(tw.value);
    const hh = Number(th.value);
    if (w > 0 && hh > 0) {
      ctx.strokeStyle = 'rgba(108,140,255,0.8)';
      ctx.lineWidth = 1;
      for (let x = 0; x <= img.width; x += w) ctx.strokeRect(x * k + 0.5, 0.5, 0, img.height * k);
      for (let y = 0; y <= img.height; y += hh) ctx.strokeRect(0.5, y * k + 0.5, img.width * k, 0);
    }
    const base = image.value.split('/').pop()!.replace(/\.[^.]+$/, '');
    if (name.dataset.touched !== '1') name.value = base.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
  };
  image.onchange = tw.oninput = th.oninput = () => void draw();
  name.oninput = () => (name.dataset.touched = '1');

  create.onclick = () => {
    const w = Number(tw.value);
    const hh = Number(th.value);
    if (!image.value) return void (msg.textContent = 'Pick an image first.');
    if (!(Number.isInteger(w) && w > 0 && Number.isInteger(hh) && hh > 0)) return void (msg.textContent = 'Tile size must be whole numbers above 0.');
    let id = (name.value.trim() || 'tiles').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'tiles';
    while (doc.bundle.tilesets[id]) id = `${id}-${newId(4)}`;
    const ts: TilesetFile = { id, name: name.value.trim() || 'Tiles', image: image.value, tileWidth: w, tileHeight: hh, tiles: {} };
    doc.addTileset(ts);
    close();
    onCreated(ts);
  };

  modal.append(
    h('div', { className: 'modal-header' }, h('div', {}, h('h2', {}, 'New tileset'), h('p', {}, 'Cut an image from your project into tiles. Mark solid tiles afterwards with “Collision”.'))),
    h(
      'div',
      { className: 'modal-body' },
      images.length
        ? h(
            'div',
            { className: 'tileset-form' },
            h('label', { className: 'field' }, h('span', {}, 'Image'), image),
            h('div', { className: 'field-row' }, h('label', { className: 'field' }, h('span', {}, 'Tile width'), tw), h('label', { className: 'field' }, h('span', {}, 'Tile height'), th)),
            h('label', { className: 'field' }, h('span', {}, 'Name'), name),
            preview,
            msg,
          )
        : h('p', { className: 'panel-hint' }, 'No images in this project yet. Put a PNG in the project folder (e.g. art/tiles.png) and reopen the project.'),
    ),
    h('div', { className: 'modal-footer' }, cancel, create),
  );
  create.disabled = !images.length;
  void draw();
  image.focus();
}
