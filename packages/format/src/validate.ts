import { isValidId } from './ids.js';
import type { ProjectBundle } from './types.js';

export interface Issue {
  /** Project-relative file, e.g. "scenes/level1.json". */
  file: string;
  /** Path inside the file, e.g. "layers[0].instances[3].object". */
  path: string;
  message: string;
}

const HEX = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

/** Small structural checker that collects every problem instead of stopping at the first. */
class Checker {
  readonly issues: Issue[] = [];
  constructor(private file: string) {}

  fail(path: string, message: string) {
    this.issues.push({ file: this.file, path, message });
  }
  obj(v: unknown, path: string): v is Record<string, unknown> {
    if (v === null || typeof v !== 'object' || Array.isArray(v)) {
      this.fail(path, 'should be an object');
      return false;
    }
    return true;
  }
  arr(v: unknown, path: string): v is unknown[] {
    if (!Array.isArray(v)) {
      this.fail(path, 'should be a list');
      return false;
    }
    return true;
  }
  str(v: unknown, path: string): v is string {
    if (typeof v !== 'string' || v.length === 0) {
      this.fail(path, 'should be non-empty text');
      return false;
    }
    return true;
  }
  num(v: unknown, path: string, opts: { min?: number; int?: boolean } = {}): v is number {
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      this.fail(path, 'should be a number');
      return false;
    }
    if (opts.int && !Number.isInteger(v)) this.fail(path, 'should be a whole number');
    if (opts.min !== undefined && v < opts.min) this.fail(path, `should be at least ${opts.min}`);
    return true;
  }
  optNum(v: unknown, path: string) {
    if (v !== undefined) this.num(v, path);
  }
  bool(v: unknown, path: string) {
    if (typeof v !== 'boolean') this.fail(path, 'should be true or false');
  }
  color(v: unknown, path: string) {
    if (typeof v !== 'string' || !HEX.test(v)) this.fail(path, 'should be a hex colour like #3a7bd5');
  }
  id(v: unknown, path: string) {
    if (!isValidId(v)) this.fail(path, 'should be an id (letters, digits, - and _)');
  }
  vars(v: unknown, path: string) {
    if (v === undefined) return;
    if (!this.obj(v, path)) return;
    for (const [k, val] of Object.entries(v)) {
      const t = typeof val;
      if (t !== 'number' && t !== 'string' && t !== 'boolean') {
        this.fail(`${path}.${k}`, 'should be a number, text or true/false');
      }
    }
  }
}

/**
 * Validate a loaded project: structure of every file plus cross-file references
 * (start scene exists, instances point at real objects, ids are unique).
 * `files` maps each scene/object id to the file it came from, for error messages.
 */
export function validateBundle(
  bundle: ProjectBundle,
  files: { scenes: Record<string, string>; objects: Record<string, string>; events?: Record<string, string>; tilesets?: Record<string, string> } = {
    scenes: {},
    objects: {},
  },
): Issue[] {
  const issues: Issue[] = [];

  // project.json
  {
    const c = new Checker('project.json');
    const p = bundle.project as unknown;
    if (c.obj(p, '')) {
      c.num(p.formatVersion, 'formatVersion', { int: true, min: 1 });
      c.str(p.name, 'name');
      if (c.obj(p.resolution, 'resolution')) {
        c.num(p.resolution.width, 'resolution.width', { int: true, min: 1 });
        c.num(p.resolution.height, 'resolution.height', { int: true, min: 1 });
      }
      c.id(p.startScene, 'startScene');
      if (typeof p.startScene === 'string' && !bundle.scenes[p.startScene]) {
        c.fail('startScene', `no scene has id "${p.startScene}"`);
      }
      c.bool(p.pixelArt, 'pixelArt');
      c.color(p.backgroundColor, 'backgroundColor');
      if (c.obj(p.globals, 'globals')) {
        c.vars(p.globals, 'globals');
        for (const name of Object.keys(p.globals)) {
          if (!VAR_NAME.test(name)) c.fail(`globals.${name}`, 'variable names use letters, digits and _ and start with a letter');
        }
      }
    }
    issues.push(...c.issues);
  }

  // objects/*.json
  for (const [key, o] of Object.entries(bundle.objects)) {
    const c = new Checker(files.objects[key] ?? `objects/${key}.json`);
    const obj = o as unknown;
    if (!c.obj(obj, '')) {
      issues.push(...c.issues);
      continue;
    }
    c.id(obj.id, 'id');
    c.str(obj.name, 'name');
    c.num(obj.originX, 'originX');
    c.num(obj.originY, 'originY');
    c.vars(obj.variables, 'variables');
    if (c.arr(obj.behaviors, 'behaviors')) {
      obj.behaviors.forEach((b, i) => {
        if (c.obj(b, `behaviors[${i}]`)) {
          c.str(b.type, `behaviors[${i}].type`);
          if (c.obj(b.props, `behaviors[${i}].props`)) c.vars(b.props, `behaviors[${i}].props`);
        }
      });
    }
    if (obj.kind === 'box') {
      c.num(obj.width, 'width', { min: 0 });
      c.num(obj.height, 'height', { min: 0 });
      c.color(obj.color, 'color');
    } else if (obj.kind === 'sprite') {
      c.str(obj.image, 'image');
      c.num(obj.frameWidth, 'frameWidth', { int: true, min: 1 });
      c.num(obj.frameHeight, 'frameHeight', { int: true, min: 1 });
      if (c.obj(obj.animations, 'animations')) {
        for (const [name, a] of Object.entries(obj.animations)) {
          const ap = `animations.${name}`;
          if (!c.obj(a, ap)) continue;
          if (c.arr(a.frames, `${ap}.frames`)) {
            if (a.frames.length === 0) c.fail(`${ap}.frames`, 'needs at least one frame');
            a.frames.forEach((f, i) => c.num(f, `${ap}.frames[${i}]`, { int: true, min: 0 }));
          }
          c.num(a.fps, `${ap}.fps`, { min: 0 });
          c.bool(a.loop, `${ap}.loop`);
        }
        if (typeof obj.defaultAnimation !== 'string' || !(obj.defaultAnimation in obj.animations)) {
          c.fail('defaultAnimation', 'should name one of the animations');
        }
      }
    } else if (obj.kind === 'text') {
      if (typeof obj.text !== 'string') c.fail('text', 'should be text');
      c.num(obj.width, 'width', { min: 1 });
      c.num(obj.height, 'height', { min: 1 });
      c.num(obj.fontSize, 'fontSize', { min: 1 });
      c.color(obj.color, 'color');
      if (obj.align !== 'left' && obj.align !== 'center' && obj.align !== 'right') c.fail('align', 'should be left, center or right');
      if (obj.shadow !== undefined) c.color(obj.shadow, 'shadow');
    } else {
      c.fail('kind', 'should be "sprite", "box" or "text"');
    }
    issues.push(...c.issues);
  }

  // tilesets/*.json
  for (const [key, t] of Object.entries(bundle.tilesets ?? {})) {
    const c = new Checker(files.tilesets?.[key] ?? `tilesets/${key}.json`);
    const ts = t as unknown;
    if (!c.obj(ts, '')) {
      issues.push(...c.issues);
      continue;
    }
    c.id(ts.id, 'id');
    c.str(ts.name, 'name');
    c.str(ts.image, 'image');
    c.num(ts.tileWidth, 'tileWidth', { int: true, min: 1 });
    c.num(ts.tileHeight, 'tileHeight', { int: true, min: 1 });
    if (ts.tiles !== undefined && c.obj(ts.tiles, 'tiles')) {
      for (const [k, v] of Object.entries(ts.tiles)) {
        if (!/^\d+$/.test(k)) c.fail(`tiles.${k}`, 'keys are tile numbers (0, 1, 2…)');
        if (c.obj(v, `tiles.${k}`) && v.solid !== undefined && v.solid !== 'solid' && v.solid !== 'oneWay') {
          c.fail(`tiles.${k}.solid`, 'should be "solid" or "oneWay"');
        }
      }
    }
    if (ts.terrains !== undefined && c.arr(ts.terrains, 'terrains')) {
      const ids = new Set<string>();
      ts.terrains.forEach((tr, i) => {
        const p = `terrains[${i}]`;
        if (!c.obj(tr, p)) return;
        c.id(tr.id, `${p}.id`);
        if (typeof tr.id === 'string') {
          if (ids.has(tr.id)) c.fail(`${p}.id`, `duplicate terrain id "${tr.id}"`);
          ids.add(tr.id);
        }
        c.str(tr.name, `${p}.name`);
        if (c.arr(tr.tiles, `${p}.tiles`)) {
          if (tr.tiles.length !== 16) c.fail(`${p}.tiles`, `needs 16 tile numbers, one per neighbour combination (has ${tr.tiles.length})`);
          tr.tiles.forEach((n, j) => c.num(n, `${p}.tiles[${j}]`, { int: true, min: 0 }));
        }
      });
    }
    issues.push(...c.issues);
  }

  // scenes/*.json
  const instanceIds = new Map<string, string>();
  for (const [key, s] of Object.entries(bundle.scenes)) {
    const file = files.scenes[key] ?? `scenes/${key}.json`;
    const c = new Checker(file);
    const scene = s as unknown;
    if (!c.obj(scene, '')) {
      issues.push(...c.issues);
      continue;
    }
    c.id(scene.id, 'id');
    c.str(scene.name, 'name');
    c.num(scene.width, 'width', { min: 1 });
    c.num(scene.height, 'height', { min: 1 });
    c.color(scene.backgroundColor, 'backgroundColor');
    if (scene.eventSheet !== undefined && (typeof scene.eventSheet !== 'string' || !bundle.events[scene.eventSheet])) {
      c.fail('eventSheet', `no event sheet has id "${String(scene.eventSheet)}"`);
    }
    if (c.arr(scene.layers, 'layers')) {
      scene.layers.forEach((l, li) => {
        const lp = `layers[${li}]`;
        if (!c.obj(l, lp)) return;
        c.id(l.id, `${lp}.id`);
        c.str(l.name, `${lp}.name`);
        c.num(l.parallaxX, `${lp}.parallaxX`);
        c.num(l.parallaxY, `${lp}.parallaxY`);
        c.bool(l.visible, `${lp}.visible`);
        if (l.tiles !== undefined && c.obj(l.tiles, `${lp}.tiles`)) {
          const tl = l.tiles;
          if (typeof tl.tileset !== 'string' || !bundle.tilesets?.[tl.tileset]) c.fail(`${lp}.tiles.tileset`, `no tileset has id "${String(tl.tileset)}"`);
          if (c.arr(tl.rows, `${lp}.tiles.rows`)) {
            tl.rows.forEach((row, ri) => {
              if (typeof row !== 'string') return c.fail(`${lp}.tiles.rows[${ri}]`, 'should be text like "0 1 1 . 2"');
              const bad = row.trim() ? row.trim().split(/\s+/).find((tok) => tok !== '.' && !/^\d+$/.test(tok)) : undefined;
              if (bad !== undefined) c.fail(`${lp}.tiles.rows[${ri}]`, `"${bad}" isn't a tile number (use digits, or "." for empty)`);
            });
          }
        }
        if (!c.arr(l.instances, `${lp}.instances`)) return;
        l.instances.forEach((inst, ii) => {
          const ip = `${lp}.instances[${ii}]`;
          if (!c.obj(inst, ip)) return;
          c.id(inst.id, `${ip}.id`);
          if (typeof inst.id === 'string') {
            const where = `${file} ${ip}`;
            const prev = instanceIds.get(inst.id);
            if (prev) c.fail(`${ip}.id`, `duplicate instance id "${inst.id}" (also at ${prev})`);
            else instanceIds.set(inst.id, where);
          }
          if (typeof inst.object !== 'string' || !bundle.objects[inst.object]) {
            c.fail(`${ip}.object`, `no object has id "${String(inst.object)}"`);
          }
          c.num(inst.x, `${ip}.x`);
          c.num(inst.y, `${ip}.y`);
          c.optNum(inst.angle, `${ip}.angle`);
          c.optNum(inst.scaleX, `${ip}.scaleX`);
          c.optNum(inst.scaleY, `${ip}.scaleY`);
          c.vars(inst.variables, `${ip}.variables`);
        });
      });
    }
    issues.push(...c.issues);
  }

  // events/*.json: structure and object references. Whether each condition or
  // action type exists is checked by the runtime, which owns the catalog.
  for (const [key, sh] of Object.entries(bundle.events ?? {})) {
    const c = new Checker(files.events?.[key] ?? `events/${key}.json`);
    const sheet = sh as unknown;
    if (!c.obj(sheet, '')) {
      issues.push(...c.issues);
      continue;
    }
    c.id(sheet.id, 'id');
    c.str(sheet.name, 'name');
    checkEventItems(c, bundle, sheet.events, 'events', new Set());
    issues.push(...c.issues);
  }

  // State machines on object types.
  for (const [key, o] of Object.entries(bundle.objects)) {
    const sm = (o as { stateMachine?: unknown }).stateMachine;
    if (sm === undefined) continue;
    const c = new Checker(files.objects[key] ?? `objects/${key}.json`);
    if (!c.obj(sm, 'stateMachine')) {
      issues.push(...c.issues);
      continue;
    }
    const seen = new Set<string>();
    const stateIds = new Set<string>();
    if (c.arr(sm.states, 'stateMachine.states')) {
      if (sm.states.length === 0) c.fail('stateMachine.states', 'needs at least one state');
      sm.states.forEach((st, i) => {
        const p = `stateMachine.states[${i}]`;
        if (!c.obj(st, p)) return;
        c.id(st.id, `${p}.id`);
        if (typeof st.id === 'string') {
          if (stateIds.has(st.id)) c.fail(`${p}.id`, `duplicate state id "${st.id}"`);
          stateIds.add(st.id);
          seen.add(st.id);
        }
        c.str(st.name, `${p}.name`);
        c.num(st.x, `${p}.x`);
        c.num(st.y, `${p}.y`);
        if (st.animation !== undefined && typeof st.animation !== 'string') c.fail(`${p}.animation`, 'should be text');
        checkEventItems(c, bundle, st.events, `${p}.events`, seen);
      });
    }
    if (typeof sm.initial !== 'string' || !stateIds.has(sm.initial)) c.fail('stateMachine.initial', 'should name one of the states');
    if (c.arr(sm.transitions, 'stateMachine.transitions')) {
      sm.transitions.forEach((t, i) => {
        const p = `stateMachine.transitions[${i}]`;
        if (!c.obj(t, p)) return;
        c.id(t.id, `${p}.id`);
        if (typeof t.id === 'string') {
          if (seen.has(t.id)) c.fail(`${p}.id`, `duplicate id "${t.id}"`);
          seen.add(t.id);
        }
        if (t.from !== '*' && (typeof t.from !== 'string' || !stateIds.has(t.from))) c.fail(`${p}.from`, `no state has id "${String(t.from)}"`);
        if (typeof t.to !== 'string' || !stateIds.has(t.to)) c.fail(`${p}.to`, `no state has id "${String(t.to)}"`);
        checkAces(c, bundle, t.conditions, `${p}.conditions`, seen);
      });
    }
    issues.push(...c.issues);
  }

  return issues;
}

/** Check a list of conditions or actions: ids, types, object references, parameter values. */
function checkAces(c: Checker, bundle: ProjectBundle, list: unknown, path: string, seen: Set<string>) {
  if (!c.arr(list, path)) return;
  list.forEach((ace, j) => {
    const ap = `${path}[${j}]`;
    if (!c.obj(ace, ap)) return;
    c.id(ace.id, `${ap}.id`);
    if (typeof ace.id === 'string') {
      if (seen.has(ace.id)) c.fail(`${ap}.id`, `duplicate id "${ace.id}"`);
      seen.add(ace.id);
    }
    c.str(ace.type, `${ap}.type`);
    if (ace.object !== undefined && (typeof ace.object !== 'string' || !bundle.objects[ace.object])) {
      c.fail(`${ap}.object`, `no object has id "${String(ace.object)}"`);
    }
    if (c.obj(ace.params, `${ap}.params`)) {
      for (const [k, v] of Object.entries(ace.params)) {
        const t = typeof v;
        if (t !== 'string' && t !== 'number' && t !== 'boolean') c.fail(`${ap}.params.${k}`, 'should be a number, text or true/false');
      }
    }
  });
}

/** Check a tree of events, groups and comments. */
function checkEventItems(c: Checker, bundle: ProjectBundle, items: unknown, path: string, seen: Set<string>) {
  if (!c.arr(items, path)) return;
  items.forEach((item, i) => {
    const p = `${path}[${i}]`;
    if (!c.obj(item, p)) return;
    c.id(item.id, `${p}.id`);
    if (typeof item.id === 'string') {
      if (seen.has(item.id)) c.fail(`${p}.id`, `duplicate id "${item.id}"`);
      seen.add(item.id);
    }
    if (item.kind === 'comment') {
      if (typeof item.text !== 'string') c.fail(`${p}.text`, 'should be text');
    } else if (item.kind === 'group') {
      c.str(item.name, `${p}.name`);
      checkEventItems(c, bundle, item.children, `${p}.children`, seen);
    } else if (item.kind === 'event') {
      checkAces(c, bundle, item.conditions, `${p}.conditions`, seen);
      checkAces(c, bundle, item.actions, `${p}.actions`, seen);
      checkEventItems(c, bundle, item.children, `${p}.children`, seen);
    } else {
      c.fail(`${p}.kind`, 'should be "event", "group" or "comment"');
    }
  });
}

/** Allowed variable names (global and instance): usable in expressions. */
export const VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function formatIssues(issues: Issue[]): string {
  return issues.map((i) => `${i.file}${i.path ? ` → ${i.path}` : ''}: ${i.message}`).join('\n');
}
