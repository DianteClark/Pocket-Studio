import {
  newId,
  type EventSheetFile,
  type InstanceData,
  type LayerData,
  type ObjectFile,
  type ProjectBundle,
  type ProjectFile,
  type SceneFile,
  type TilesetFile,
} from '@pocket-studio/format';

export interface ProjectFiles {
  scenes: Record<string, string>;
  objects: Record<string, string>;
  events: Record<string, string>;
  tilesets: Record<string, string>;
}

/** Which file an edit changes. Each is snapshotted whole for undo. */
export type Target =
  | { kind: 'scene'; id: string }
  | { kind: 'events'; id: string }
  | { kind: 'object'; id: string }
  | { kind: 'tileset'; id: string }
  | { kind: 'project' };

interface HistoryEntry {
  label: string;
  target: Target;
  /** Scene that was open, so undo returns you to it. */
  sceneId: string;
  before: string;
  after: string;
  selectionBefore: string[];
  selectionAfter: string[];
}

const MAX_HISTORY = 300;

/**
 * The open project as the editor sees it: the data, which scene is being
 * edited, what's selected, undo/redo history and which files need saving.
 *
 * Every change goes through `edit()` (or `begin()`/`commit()` for drags), which
 * snapshots the scene before and after. Undo restores the snapshot. Scenes are
 * small JSON, so whole-scene snapshots are simple and can't drift out of sync.
 */
export class ProjectDoc {
  sceneId: string;
  readonly selection = new Set<string>();
  /** Project-relative paths with unsaved changes. */
  readonly dirty = new Set<string>();

  private undoStack: HistoryEntry[] = [];
  private redoStack: HistoryEntry[] = [];
  private pending: { label: string; target: Target; before: string; selectionBefore: string[] } | null = null;
  private listeners = new Set<(kind: ChangeKind) => void>();

  constructor(
    readonly bundle: ProjectBundle,
    readonly files: ProjectFiles,
  ) {
    this.sceneId = bundle.project.startScene;
  }

  get scene(): SceneFile {
    const s = this.bundle.scenes[this.sceneId];
    if (!s) throw new Error(`No scene "${this.sceneId}"`);
    return s;
  }

  scenePath(sceneId = this.sceneId): string {
    return this.files.scenes[sceneId] ?? `scenes/${sceneId}.json`;
  }

  /** The event sheet of the current scene, if it has one. */
  get sheet(): EventSheetFile | undefined {
    const id = this.scene.eventSheet;
    return id ? this.bundle.events[id] : undefined;
  }

  /** Make sure the current scene has an event sheet (created empty, saved with the scene). */
  ensureSheet(): EventSheetFile {
    const existing = this.sheet;
    if (existing) return existing;
    let id = `${this.scene.id}-events`;
    while (this.bundle.events[id]) id = `${this.scene.id}-events-${newId(4)}`;
    const sheet: EventSheetFile = { id, name: `${this.scene.name} events`, events: [] };
    this.bundle.events[id] = sheet;
    this.files.events[id] = `events/${id}.json`;
    this.scene.eventSheet = id;
    this.dirty.add(this.pathOf({ kind: 'events', id }));
    this.dirty.add(this.scenePath());
    this.emit('data');
    return sheet;
  }

  pathOf(t: Target): string {
    switch (t.kind) {
      case 'scene':
        return this.scenePath(t.id);
      case 'events':
        return this.files.events[t.id] ?? `events/${t.id}.json`;
      case 'object':
        return this.files.objects[t.id] ?? `objects/${t.id}.json`;
      case 'tileset':
        return this.files.tilesets[t.id] ?? `tilesets/${t.id}.json`;
      case 'project':
        return 'project.json';
    }
  }

  private read(t: Target): unknown {
    switch (t.kind) {
      case 'scene':
        return this.bundle.scenes[t.id];
      case 'events':
        return this.bundle.events[t.id];
      case 'object':
        return this.bundle.objects[t.id];
      case 'tileset':
        return this.bundle.tilesets[t.id];
      case 'project':
        return this.bundle.project;
    }
  }

  private write(t: Target, json: string) {
    const v = JSON.parse(json);
    switch (t.kind) {
      case 'scene':
        this.bundle.scenes[t.id] = v;
        break;
      case 'events':
        this.bundle.events[t.id] = v;
        break;
      case 'object':
        this.bundle.objects[t.id] = v;
        break;
      case 'tileset':
        this.bundle.tilesets[t.id] = v;
        break;
      case 'project':
        // Replace in place: other code holds a reference to bundle.project.
        for (const k of Object.keys(this.bundle.project)) delete (this.bundle.project as unknown as Record<string, unknown>)[k];
        Object.assign(this.bundle.project, v);
        break;
    }
  }

  // ------------------------------------------------------------------ events

  /** Listen for changes. `kind` says whether scene data or only the selection changed. */
  onChange(fn: (kind: ChangeKind) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(kind: ChangeKind) {
    for (const fn of this.listeners) fn(kind);
  }

  // ------------------------------------------------------------------ editing

  /** Start a change that may span many steps (a drag). Nested calls are ignored. */
  begin(label: string, target: Target = { kind: 'scene', id: this.sceneId }) {
    if (this.pending) return;
    this.pending = { label, target, before: JSON.stringify(this.read(target)), selectionBefore: [...this.selection] };
  }

  /** Notify listeners of a change still in progress (e.g. mid-drag), without recording it yet. */
  preview() {
    this.emit('data');
  }

  /** Finish the change: record it for undo if anything actually changed. */
  commit() {
    const p = this.pending;
    if (!p) return;
    this.pending = null;
    const after = JSON.stringify(this.read(p.target));
    if (after === p.before) {
      this.emit('data');
      return;
    }
    this.undoStack.push({
      label: p.label,
      target: p.target,
      sceneId: this.sceneId,
      before: p.before,
      after,
      selectionBefore: p.selectionBefore,
      selectionAfter: [...this.selection],
    });
    if (this.undoStack.length > MAX_HISTORY) this.undoStack.shift();
    this.redoStack = [];
    this.dirty.add(this.pathOf(p.target));
    this.emit('data');
  }

  /** Abandon a change in progress, restoring the scene. */
  cancel() {
    const p = this.pending;
    if (!p) return;
    this.pending = null;
    this.write(p.target, p.before);
    this.setSelection(p.selectionBefore, false);
    this.emit('data');
  }

  get inProgress(): boolean {
    return this.pending !== null;
  }

  /** Make a one-shot change to the current scene. */
  edit(label: string, fn: (scene: SceneFile) => void) {
    this.begin(label);
    try {
      fn(this.scene);
    } finally {
      this.commit();
    }
  }

  /** Change an event sheet (one undo step). */
  editSheet(sheetId: string, label: string, fn: (sheet: EventSheetFile) => void) {
    this.begin(label, { kind: 'events', id: sheetId });
    try {
      fn(this.bundle.events[sheetId]!);
    } finally {
      this.commit();
    }
  }

  /** Change project settings, e.g. global variables (one undo step). */
  editProject(label: string, fn: (project: ProjectFile) => void) {
    this.begin(label, { kind: 'project' });
    try {
      fn(this.bundle.project);
    } finally {
      this.commit();
    }
  }

  /** Change an object type, e.g. its text (one undo step). */
  editObject(objectId: string, label: string, fn: (object: ObjectFile) => void) {
    this.begin(label, { kind: 'object', id: objectId });
    try {
      fn(this.bundle.objects[objectId]!);
    } finally {
      this.commit();
    }
  }

  /** Change a tileset, e.g. which tiles are solid (one undo step). */
  editTileset(tilesetId: string, label: string, fn: (tileset: TilesetFile) => void) {
    this.begin(label, { kind: 'tileset', id: tilesetId });
    try {
      fn(this.bundle.tilesets[tilesetId]!);
    } finally {
      this.commit();
    }
  }

  /** Add a new tileset file to the project (saved with the next autosave). */
  addTileset(tileset: TilesetFile) {
    this.bundle.tilesets[tileset.id] = tileset;
    this.files.tilesets[tileset.id] = `tilesets/${tileset.id}.json`;
    this.dirty.add(this.pathOf({ kind: 'tileset', id: tileset.id }));
    this.emit('data');
  }

  get canUndo() {
    return this.undoStack.length > 0 && !this.pending;
  }
  get canRedo() {
    return this.redoStack.length > 0 && !this.pending;
  }
  get undoLabel() {
    return this.undoStack.at(-1)?.label;
  }
  get redoLabel() {
    return this.redoStack.at(-1)?.label;
  }

  undo() {
    const e = this.undoStack.pop();
    if (!e || this.pending) return;
    this.redoStack.push(e);
    this.restore(e, e.before, e.selectionBefore);
  }

  redo() {
    const e = this.redoStack.pop();
    if (!e || this.pending) return;
    this.undoStack.push(e);
    this.restore(e, e.after, e.selectionAfter);
  }

  private restore(e: HistoryEntry, json: string, selection: string[]) {
    this.sceneId = e.sceneId;
    this.write(e.target, json);
    this.dirty.add(this.pathOf(e.target));
    this.setSelection(selection, false);
    this.emit('data');
  }

  // ------------------------------------------------------------------ selection

  setSelection(ids: Iterable<string>, notify = true) {
    this.selection.clear();
    for (const id of ids) this.selection.add(id);
    if (notify) this.emit('selection');
  }

  toggleSelected(id: string) {
    if (this.selection.has(id)) this.selection.delete(id);
    else this.selection.add(id);
    this.emit('selection');
  }

  selectedInstances(): { inst: InstanceData; layer: LayerData }[] {
    const out: { inst: InstanceData; layer: LayerData }[] = [];
    for (const layer of this.scene.layers)
      for (const inst of layer.instances) if (this.selection.has(inst.id)) out.push({ inst, layer });
    return out;
  }

  // ------------------------------------------------------------------ lookups

  find(id: string): { inst: InstanceData; layer: LayerData; index: number } | undefined {
    for (const layer of this.scene.layers) {
      const index = layer.instances.findIndex((i) => i.id === id);
      if (index >= 0) return { inst: layer.instances[index]!, layer, index };
    }
    return undefined;
  }

  layer(id: string): LayerData | undefined {
    return this.scene.layers.find((l) => l.id === id);
  }

  /** An instance id not used anywhere in the project. */
  uniqueInstanceId(): string {
    const used = new Set<string>();
    for (const s of Object.values(this.bundle.scenes)) for (const l of s.layers) for (const i of l.instances) used.add(i.id);
    let id: string;
    do id = newId();
    while (used.has(id));
    return id;
  }

  // ------------------------------------------------------------------ operations (call inside edit/begin)

  addInstance(layerId: string, objectId: string, x: number, y: number): InstanceData {
    const layer = this.layer(layerId);
    if (!layer) throw new Error(`No layer "${layerId}"`);
    const inst: InstanceData = { id: this.uniqueInstanceId(), object: objectId, x, y };
    layer.instances.push(inst);
    return inst;
  }

  removeInstances(ids: Iterable<string>) {
    const set = new Set(ids);
    for (const layer of this.scene.layers) layer.instances = layer.instances.filter((i) => !set.has(i.id));
    for (const id of set) this.selection.delete(id);
  }

  /** Copy the selected instances, offset by (dx, dy); the copies become the selection. */
  duplicateSelection(dx: number, dy: number): string[] {
    const copies: string[] = [];
    for (const { inst, layer } of this.selectedInstances()) {
      const copy: InstanceData = { ...structuredClone(inst), id: this.uniqueInstanceId(), x: inst.x + dx, y: inst.y + dy };
      layer.instances.push(copy);
      copies.push(copy.id);
    }
    this.setSelection(copies, false);
    return copies;
  }

  /** Move instances to another layer, keeping their draw order. */
  moveToLayer(ids: Iterable<string>, layerId: string) {
    const target = this.layer(layerId);
    if (!target) return;
    const set = new Set(ids);
    for (const layer of this.scene.layers) {
      if (layer === target) continue;
      const moving = layer.instances.filter((i) => set.has(i.id));
      if (!moving.length) continue;
      layer.instances = layer.instances.filter((i) => !set.has(i.id));
      target.instances.push(...moving);
    }
  }

  /** Bring to front (end of its layer) or send to back (start). */
  reorder(ids: Iterable<string>, toFront: boolean) {
    const set = new Set(ids);
    for (const layer of this.scene.layers) {
      const picked = layer.instances.filter((i) => set.has(i.id));
      if (!picked.length) continue;
      const rest = layer.instances.filter((i) => !set.has(i.id));
      layer.instances = toFront ? [...rest, ...picked] : [...picked, ...rest];
    }
  }

  // ------------------------------------------------------------------ saving

  /** Files to write: path → data. Call markSaved(paths) once written. */
  pendingWrites(): { path: string; data: unknown }[] {
    const targets: Target[] = [
      { kind: 'project' },
      ...Object.keys(this.bundle.scenes).map((id) => ({ kind: 'scene' as const, id })),
      ...Object.keys(this.bundle.events).map((id) => ({ kind: 'events' as const, id })),
      ...Object.keys(this.bundle.objects).map((id) => ({ kind: 'object' as const, id })),
      ...Object.keys(this.bundle.tilesets).map((id) => ({ kind: 'tileset' as const, id })),
    ];
    const out: { path: string; data: unknown }[] = [];
    for (const t of targets) {
      const path = this.pathOf(t);
      if (this.dirty.has(path)) out.push({ path, data: this.read(t) });
    }
    return out;
  }

  markSaved(paths: Iterable<string>) {
    for (const p of paths) this.dirty.delete(p);
    this.emit('saved');
  }
}

export type ChangeKind = 'data' | 'selection' | 'saved';
