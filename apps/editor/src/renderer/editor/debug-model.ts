import type { ConditionData, EventBlock, EventItem, EventSheetFile, ProjectBundle } from '@pocket-studio/format';
import type { EventProblem, TickTrace } from '@pocket-studio/runtime';
import { describeAce, eventNumbers } from './events-model.js';

/** One condition of an event, as it went for the object being debugged. */
export interface WhyLine {
  aceId: string;
  /** The condition as written, e.g. "On collision with Coin". */
  text: string;
  mark: 'pass' | 'fail' | 'skipped' | 'none';
  /** Values and reasons, e.g. "Not touching any Coin; nearest (coin3) is 34 px away". */
  detail?: string;
}

/** What one event did this frame, from the point of view of one object. */
export interface WhyRow {
  eventId: string;
  number: number;
  status: 'ran' | 'blocked' | 'not-checked' | 'off' | 'broken';
  /** One-sentence summary in plain words. */
  summary: string;
  lines: WhyLine[];
}

interface Walked {
  event: EventBlock;
  /** Enclosing event (for sub-events). */
  parent: EventBlock | null;
  off: boolean;
}

function walk(items: EventItem[], parent: EventBlock | null, off: boolean, out: Walked[]) {
  for (const item of items) {
    if (item.kind === 'comment') continue;
    const isOff = off || !!item.disabled;
    if (item.kind === 'group') {
      walk(item.children, parent, isOff, out);
      continue;
    }
    out.push({ event: item, parent, off: isOff });
    walk(item.children, item, isOff, out);
  }
}

/** Does this condition look at (or name) the object type? */
function mentions(c: { object?: string; params: Record<string, unknown> }, typeId: string): boolean {
  return c.object === typeId || c.params.other === typeId || c.params.object === typeId;
}

/**
 * Explain, for one object at one moment, every event that's about it (it, or
 * its type, appears in the event's conditions or actions): whether the event
 * ran, and for each condition whether it passed for this object and why.
 */
export function explainObject(
  bundle: ProjectBundle,
  sheet: EventSheetFile,
  trace: TickTrace | undefined,
  problems: EventProblem[],
  instanceId: string,
  typeId: string,
): WhyRow[] {
  const numbers = eventNumbers(sheet);
  const walked: Walked[] = [];
  walk(sheet.events, null, false, walked);
  const checks = new Map((trace?.conditions ?? []).map((c) => [c.conditionId, c]));
  const checked = new Set(trace?.checked ?? []);
  const ran = new Set(trace?.ran ?? []);
  const typeName = bundle.objects[typeId]?.name ?? typeId;

  const rows: WhyRow[] = [];
  for (const { event, parent, off } of walked) {
    const relevant = event.conditions.some((c) => mentions(c, typeId)) || event.actions.some((a) => mentions(a, typeId));
    if (!relevant) continue;
    const number = numbers.get(event.id) ?? 0;
    const lines: WhyLine[] = event.conditions.map((c) => lineFor(bundle, c, checks.get(c.id), instanceId, typeId));
    const base = { eventId: event.id, number, lines };

    const aceIds = new Set([event.id, ...event.conditions.map((c) => c.id), ...event.actions.map((a) => a.id)]);
    const problem = problems.find((p) => aceIds.has(p.id));
    if (off) {
      rows.push({ ...base, status: 'off', summary: 'Switched off (this event or its group is turned off).' });
    } else if (problem) {
      rows.push({ ...base, status: 'broken', summary: `Never runs: it has a problem. ${problem.message}` });
    } else if (!trace) {
      rows.push({ ...base, status: 'not-checked', summary: 'No record for this moment.' });
    } else if (!checked.has(event.id)) {
      const pn = parent ? numbers.get(parent.id) : undefined;
      rows.push({
        ...base,
        status: 'not-checked',
        summary: pn ? `Not checked: it's inside event ${pn}, which didn't run this frame.` : 'Not checked this frame.',
      });
    } else if (ran.has(event.id)) {
      const forThis = lines.filter((l) => l.mark === 'pass' || l.mark === 'fail');
      rows.push({
        ...base,
        status: 'ran',
        summary: forThis.some((l) => l.mark === 'fail')
          ? `Ran, but not for this ${typeName}: ${firstFail(lines)}`
          : 'Ran this frame: all its conditions were true.',
      });
    } else {
      rows.push({ ...base, status: 'blocked', summary: `Didn't run: ${firstFail(lines)}` });
    }
  }
  return rows;
}

function firstFail(lines: WhyLine[]): string {
  const f = lines.find((l) => l.mark === 'fail');
  if (!f) return 'a condition was false.';
  return `“${f.text}” was false${f.detail ? ` (${f.detail})` : ''}.`;
}

function lineFor(
  bundle: ProjectBundle,
  c: ConditionData,
  check: TickTrace['conditions'][number] | undefined,
  instanceId: string,
  typeId: string,
): WhyLine {
  const text = describeAce(bundle, 'condition', c) + (c.negated ? ' (inverted)' : '');
  if (!check) return { aceId: c.id, text, mark: 'none' };
  if (check.result === 'skipped') return { aceId: c.id, text, mark: 'skipped', detail: 'Not checked: an earlier condition was false' };
  const mine = check.instances.find((i) => i.id === instanceId);
  if (mine) return { aceId: c.id, text, mark: mine.pass ? 'pass' : 'fail', detail: mine.detail };
  if (mentions(c, typeId) && check.instances.length) {
    return {
      aceId: c.id,
      text,
      mark: 'fail',
      detail: check.truncated ? 'Not recorded (too many objects checked)' : 'This one wasn’t picked by the conditions before it',
    };
  }
  return { aceId: c.id, text, mark: check.result === 'true' ? 'pass' : 'fail', detail: check.detail };
}
