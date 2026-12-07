/**
 * Fixed-timestep accumulator. Game logic always advances in exact 1/60 s
 * ticks, whatever the monitor's refresh rate; rendering interpolates between
 * the last two ticks using `alpha`. This keeps jumps and physics identical on
 * 60 Hz and 144 Hz screens and makes logic deterministic.
 */
export class FixedStep {
  private acc = 0;
  /** Total ticks ever run. */
  tick = 0;

  constructor(
    readonly step = 1 / 60,
    /** Cap on ticks per frame, so a long stall (breakpoint, tab switch) doesn't freeze the game catching up. */
    readonly maxSteps = 5,
  ) {}

  /** Feed real elapsed seconds; returns how many ticks to run and the interpolation factor. */
  advance(dt: number): { steps: number; alpha: number } {
    this.acc += Math.max(0, Math.min(dt, this.step * this.maxSteps));
    let steps = 0;
    // Small epsilon so float error doesn't drop a tick at exact multiples.
    while (this.acc >= this.step - 1e-9 && steps < this.maxSteps) {
      this.acc -= this.step;
      steps++;
    }
    if (steps === this.maxSteps && this.acc > this.step) this.acc = 0;
    this.tick += steps;
    return { steps, alpha: Math.max(0, Math.min(1, this.acc / this.step)) };
  }

  reset() {
    this.acc = 0;
    this.tick = 0;
  }
}
