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
  files: { scenes: Record<string, string>; objects: Record<string, string> } = { scenes: {}, objects: {} },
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
    } else {
      c.fail('kind', 'should be "sprite" or "box"');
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
    if (c.arr(scene.layers, 'layers')) {
      scene.layers.forEach((l, li) => {
        const lp = `layers[${li}]`;
        if (!c.obj(l, lp)) return;
        c.id(l.id, `${lp}.id`);
        c.str(l.name, `${lp}.name`);
        c.num(l.parallaxX, `${lp}.parallaxX`);
        c.num(l.parallaxY, `${lp}.parallaxY`);
        c.bool(l.visible, `${lp}.visible`);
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

  return issues;
}

export function formatIssues(issues: Issue[]): string {
  return issues.map((i) => `${i.file}${i.path ? ` → ${i.path}` : ''}: ${i.message}`).join('\n');
}
