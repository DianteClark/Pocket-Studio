import type { Input } from './input.js';
import type { World, WorldState } from './world.js';

/**
 * Records a running game so it can be rewound and replayed.
 *
 * Every tick we store which controls were held (a few bytes). Every
 * `keyframeEvery` ticks we also store a complete snapshot of the world. To jump
 * to any tick we restore the nearest snapshot before it and re-simulate the
 * recorded inputs up to that exact tick. Because the engine is deterministic,
 * the result is identical to what happened.
 *
 * Only the last `maxTicks` are kept (30 seconds by default).
 */
export class Timeline {
  /** inputs[i] = controls held during tick (first + i). */
  private inputs: string[][] = [];
  private keyframes = new Map<number, WorldState>();
  /** First tick we still have data for. */
  private first = 0;

  constructor(
    readonly maxTicks = 60 * 30,
    readonly keyframeEvery = 30,
  ) {}

  /** Earliest tick you can rewind to. */
  get start(): number {
    return this.first;
  }

  /** Latest tick recorded (the live edge). */
  get end(): number {
    return this.first + this.inputs.length;
  }

  get length(): number {
    return this.inputs.length;
  }

  clear(fromTick = 0) {
    this.inputs = [];
    this.keyframes.clear();
    this.first = fromTick;
  }

  /**
   * Call before running each tick, after input has been read for it.
   * Saves a snapshot on keyframe ticks, then records the tick's input.
   */
  record(world: World, held: string[]) {
    if (world.tick !== this.end) this.clear(world.tick); // a jump we didn't make: start over
    if (world.tick % this.keyframeEvery === 0 || this.keyframes.size === 0) {
      this.keyframes.set(world.tick, world.saveState());
    }
    this.inputs.push(held);
    this.trim();
  }

  private trim() {
    if (this.inputs.length <= this.maxTicks) return;
    // Drop whole keyframe intervals from the front so the oldest kept tick has a snapshot.
    const keys = [...this.keyframes.keys()].sort((a, b) => a - b);
    const target = this.end - this.maxTicks;
    let newFirst = this.first;
    for (const k of keys) if (k <= target) newFirst = k;
    if (newFirst === this.first) return;
    this.inputs.splice(0, newFirst - this.first);
    for (const k of keys) if (k < newFirst) this.keyframes.delete(k);
    this.first = newFirst;
  }

  /** Controls held during a recorded tick. */
  inputAt(tick: number): string[] | undefined {
    return this.inputs[tick - this.first];
  }

  /**
   * Put the world into the state it had at the start of `tick` (clamped to
   * what's recorded), by restoring a snapshot and replaying inputs.
   * `step` runs one tick of the world. Returns the tick reached.
   */
  seek(world: World, input: Input, tick: number, step: () => void): number {
    const target = Math.max(this.start, Math.min(this.end, Math.round(tick)));
    let key = -1;
    for (const k of this.keyframes.keys()) if (k <= target && k > key) key = k;
    if (key < 0) return world.tick;
    world.loadState(this.keyframes.get(key)!);
    input.restoreCurrent(this.inputAt(key - 1) ?? []);
    for (let t = key; t < target; t++) {
      input.replay(this.inputAt(t) ?? []);
      step();
    }
    return world.tick;
  }

  /** Snapshots after `tick` no longer match the project (it was edited): forget them, keep the inputs. */
  dropKeyframesAfter(tick: number) {
    for (const k of [...this.keyframes.keys()]) if (k > tick) this.keyframes.delete(k);
  }

  /** Refresh the snapshot for the world's current tick if it's a keyframe tick (used while replaying). */
  rekey(world: World) {
    if (world.tick % this.keyframeEvery === 0) this.keyframes.set(world.tick, world.saveState());
  }

  /** Forget everything after `tick` (when resuming play from a rewound moment). */
  truncate(tick: number) {
    const keep = Math.max(0, tick - this.first);
    this.inputs.length = Math.min(this.inputs.length, keep);
    for (const k of [...this.keyframes.keys()]) if (k > tick) this.keyframes.delete(k);
  }
}
