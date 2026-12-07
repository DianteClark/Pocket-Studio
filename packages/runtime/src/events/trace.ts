/**
 * Event tracing: a record of what the event sheet did each tick, in enough
 * detail to answer "why didn't my event fire?".
 *
 * For every condition checked we keep whether it was true, and for object
 * conditions, the verdict for each object it looked at with the actual values
 * involved ("Y = 230.5, needs > 288"). Traces are kept per tick for the last
 * few seconds, and rewind re-creates them, so you can scrub to the moment
 * something went wrong and ask.
 */

export interface InstanceCheck {
  /** Instance id. */
  id: string;
  /** Did this instance pass the condition (after "invert")? */
  pass: boolean;
  /** Plain-language explanation with values. */
  detail?: string;
}

export interface ConditionCheck {
  conditionId: string;
  eventId: string;
  /** "skipped": an earlier condition in the same event was false, so this one wasn't checked. */
  result: 'true' | 'false' | 'skipped';
  /** Plain-language explanation (for conditions that aren't about objects). */
  detail?: string;
  /** For object conditions: each object it looked at. */
  instances: InstanceCheck[];
  /** True if more objects were checked than are listed. */
  truncated?: boolean;
  /** For state machine arrows and state events: the object whose machine was running. */
  owner?: string;
}

export interface TickTrace {
  tick: number;
  /** Events whose conditions were checked this tick (in order). */
  checked: string[];
  /** Events whose conditions all passed, so their actions ran. */
  ran: string[];
  conditions: ConditionCheck[];
}

const MAX_INSTANCES_PER_CHECK = 64;

export class EventTracer {
  /** Record traces (cheap, but off for exported games). */
  enabled = true;
  /** How many ticks of traces to keep. */
  maxTicks = 60 * 10;
  /** Pause the game when one of these events runs. */
  readonly breakpoints = new Set<string>();
  /** Set when a breakpoint event ran; the Game pauses and clears it. */
  hit: { eventId: string; tick: number } | null = null;
  /** Off while rewind re-simulates past ticks, so run counts and breakpoints aren't repeated. */
  live = true;

  private traces = new Map<number, TickTrace>();
  private current: TickTrace | null = null;
  /** How many times each event has run since play started (or the last reset). */
  readonly runs = new Map<string, number>();

  beginTick(tick: number) {
    if (!this.enabled) return;
    this.current = { tick, checked: [], ran: [], conditions: [] };
    this.traces.set(tick, this.current);
    // Rewind re-simulates: drop traces from the old future.
    for (const t of this.traces.keys()) if (t > tick || t <= tick - this.maxTicks) this.traces.delete(t);
  }

  endTick() {
    this.current = null;
  }

  /** Start recording a condition check. Returns the record to fill in, or null if not tracing. */
  condition(eventId: string, conditionId: string): ConditionCheck | null {
    if (!this.current) return null;
    const c: ConditionCheck = { conditionId, eventId, result: 'false', instances: [] };
    this.current.conditions.push(c);
    return c;
  }

  /** Has this condition's record reached its size limit? */
  isFull(check: ConditionCheck): boolean {
    if (check.instances.length >= MAX_INSTANCES_PER_CHECK) {
      check.truncated = true;
      return true;
    }
    return false;
  }

  addInstance(check: ConditionCheck, entry: InstanceCheck) {
    if (check.instances.length >= MAX_INSTANCES_PER_CHECK) {
      check.truncated = true;
      return;
    }
    check.instances.push(entry);
  }

  eventChecked(eventId: string) {
    this.current?.checked.push(eventId);
  }

  eventRan(eventId: string, tick: number) {
    this.current?.ran.push(eventId);
    if (!this.live) return;
    this.runs.set(eventId, (this.runs.get(eventId) ?? 0) + 1);
    if (this.breakpoints.has(eventId) && !this.hit) this.hit = { eventId, tick };
  }

  /** The trace of a tick, if still kept. */
  at(tick: number): TickTrace | undefined {
    return this.traces.get(tick);
  }

  reset() {
    this.traces.clear();
    this.runs.clear();
    this.hit = null;
  }
}

/** Numbers for explanations: 230.5, 12, 0.33 (not 0.3333333). */
export function fmt(v: unknown): string {
  if (typeof v === 'number') return String(Math.round(v * 100) / 100);
  if (typeof v === 'string') return JSON.stringify(v);
  return String(v);
}

const WORDS: Record<string, string> = { '=': '=', '!=': '≠', '<': '<', '<=': '≤', '>': '>', '>=': '≥' };
/** "needs ≥ 9" */
export function needs(op: string, rhs: unknown): string {
  return `needs ${WORDS[op] ?? op} ${fmt(rhs)}`;
}
