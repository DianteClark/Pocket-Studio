import type { ActionData, ConditionData, EventBlock, EventItem, EventSheetFile, ParamValue, ProjectBundle } from '@pocket-studio/format';
import { ACTION_BY_TYPE, COMPARISONS, CONDITION_BY_TYPE, type ActionDef, type ConditionDef, type ParamDef } from '@pocket-studio/runtime';

/** Where an item sits in the sheet's tree. */
export interface ItemLocation {
  item: EventItem;
  list: EventItem[];
  index: number;
  parent: EventItem | null;
}

export function findItem(items: EventItem[], id: string, parent: EventItem | null = null): ItemLocation | undefined {
  for (let index = 0; index < items.length; index++) {
    const item = items[index]!;
    if (item.id === id) return { item, list: items, index, parent };
    if (item.kind !== 'comment') {
      const inner = findItem(item.children, id, item);
      if (inner) return inner;
    }
  }
  return undefined;
}

export interface AceLocation {
  event: EventBlock;
  kind: 'condition' | 'action';
  list: (ConditionData | ActionData)[];
  index: number;
  ace: ConditionData | ActionData;
}

export function findAce(items: EventItem[], aceId: string): AceLocation | undefined {
  for (const item of items) {
    if (item.kind === 'event') {
      let i = item.conditions.findIndex((c) => c.id === aceId);
      if (i >= 0) return { event: item, kind: 'condition', list: item.conditions, index: i, ace: item.conditions[i]! };
      i = item.actions.findIndex((a) => a.id === aceId);
      if (i >= 0) return { event: item, kind: 'action', list: item.actions, index: i, ace: item.actions[i]! };
    }
    if (item.kind !== 'comment') {
      const inner = findAce(item.children, aceId);
      if (inner) return inner;
    }
  }
  return undefined;
}

/** Event numbers as shown in the sheet (and in runtime problem reports). */
export function eventNumbers(sheet: EventSheetFile): Map<string, number> {
  const out = new Map<string, number>();
  let n = 0;
  const walk = (items: EventItem[]) => {
    for (const item of items) {
      if (item.kind === 'event') out.set(item.id, ++n);
      if (item.kind !== 'comment') walk(item.children);
    }
  };
  walk(sheet.events);
  return out;
}

/** Every id used in a sheet (to keep new ids unique). */
export function allIds(sheet: EventSheetFile): Set<string> {
  const ids = new Set<string>();
  const walk = (items: EventItem[]) => {
    for (const item of items) {
      ids.add(item.id);
      if (item.kind === 'event') {
        for (const c of item.conditions) ids.add(c.id);
        for (const a of item.actions) ids.add(a.id);
      }
      if (item.kind !== 'comment') walk(item.children);
    }
  };
  walk(sheet.events);
  return ids;
}

/** Move an item up or down within its list. Returns false at the ends. */
export function moveItem(sheet: EventSheetFile, id: string, delta: -1 | 1): boolean {
  const loc = findItem(sheet.events, id);
  if (!loc) return false;
  const to = loc.index + delta;
  if (to < 0 || to >= loc.list.length) return false;
  loc.list.splice(loc.index, 1);
  loc.list.splice(to, 0, loc.item);
  return true;
}

export function removeItem(sheet: EventSheetFile, id: string): boolean {
  const loc = findItem(sheet.events, id);
  if (loc) {
    loc.list.splice(loc.index, 1);
    return true;
  }
  const ace = findAce(sheet.events, id);
  if (ace) {
    ace.list.splice(ace.index, 1);
    return true;
  }
  return false;
}

export function defOf(kind: 'condition' | 'action', type: string): ConditionDef | ActionDef | undefined {
  return kind === 'condition' ? CONDITION_BY_TYPE.get(type) : ACTION_BY_TYPE.get(type);
}

/** How a parameter value reads in the sheet. */
export function formatParam(bundle: ProjectBundle, def: ParamDef, value: ParamValue | undefined, objectId?: string): string {
  const v = value ?? def.default;
  switch (def.type) {
    case 'state': {
      const st = (objectId ? bundle.objects[objectId]?.stateMachine?.states : undefined)?.find((s) => s.id === v);
      return st?.name ?? (v ? `⟨missing state⟩` : '⟨choose⟩');
    }
    case 'object':
      return bundle.objects[String(v)]?.name ?? (v ? `⟨missing ${String(v)}⟩` : '⟨choose⟩');
    case 'scene':
      return bundle.scenes[String(v)]?.name ?? (v ? `⟨missing ${String(v)}⟩` : '⟨choose⟩');
    case 'comparison':
      return COMPARISONS.find((c) => c.id === v)?.label ?? String(v);
    case 'boolean':
      return v === true ? 'yes' : 'no';
    case 'layer':
      return v ? String(v) : 'top layer';
    case 'global':
    case 'variable':
      return v ? String(v) : '⟨choose⟩';
    default:
      return String(v);
  }
}

/** The sentence shown for a condition/action, e.g. "On collision with Coin". */
export function describeAce(bundle: ProjectBundle, kind: 'condition' | 'action', data: ConditionData | ActionData): string {
  const def = defOf(kind, data.type);
  if (!def) return `Unknown ${kind} “${data.type}”`;
  let text = def.display;
  for (const p of def.params) text = text.replace(`{${p.id}}`, formatParam(bundle, p, data.params[p.id], data.object));
  return text;
}

/** Subject shown at the start of a row: the object's name, or System / Input. */
export function subjectOf(bundle: ProjectBundle, kind: 'condition' | 'action', data: ConditionData | ActionData): string {
  if (data.object) return bundle.objects[data.object]?.name ?? data.object;
  const def = defOf(kind, data.type);
  return def?.category === 'input' ? 'Controls' : 'System';
}

/** Store numbers typed as plain numbers ("3") as numbers, everything else as typed. */
export function normaliseParam(def: ParamDef, raw: string | boolean): ParamValue {
  if (typeof raw === 'boolean') return raw;
  if ((def.type === 'number' || def.type === 'value' || def.type === 'text') && /^-?\d+(\.\d+)?$/.test(raw.trim())) return Number(raw.trim());
  return raw;
}

/**
 * Rename a global variable everywhere it's used: "global" parameters and
 * whole-word uses in expressions (outside quoted text).
 */
export function renameGlobalInSheet(sheet: EventSheetFile, from: string, to: string) {
  const re = new RegExp(`(?<![A-Za-z0-9_.])${from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_])`, 'g');
  const rewrite = (src: string) =>
    src
      .split(/("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/)
      .map((part, i) => (i % 2 === 1 ? part : part.replace(re, to)))
      .join('');
  const walk = (items: EventItem[]) => {
    for (const item of items) {
      if (item.kind === 'event') {
        for (const ace of [...item.conditions, ...item.actions]) {
          const def = defOf(item.conditions.includes(ace as ConditionData) ? 'condition' : 'action', ace.type);
          for (const p of def?.params ?? []) {
            const v = ace.params[p.id];
            if (p.type === 'global' && v === from) ace.params[p.id] = to;
            else if ((p.type === 'number' || p.type === 'text' || p.type === 'value') && typeof v === 'string') ace.params[p.id] = rewrite(v);
          }
        }
      }
      if (item.kind !== 'comment') walk(item.children);
    }
  };
  walk(sheet.events);
}
