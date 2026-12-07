/**
 * Time a per-tick function the way the speed budgets mean it: the typical
 * cost of a tick. Runs a warm-up, then several batches, and returns the
 * median batch's ms per tick. One stall on a shared CI machine (another job,
 * a garbage-collection pause) lands in one batch and is ignored; a real
 * slowdown makes every batch slow and still fails.
 */
export function msPerTick(tick: () => void, { warmup = 10, batches = 7, perBatch = 20 } = {}): number {
  for (let i = 0; i < warmup; i++) tick();
  const results: number[] = [];
  for (let b = 0; b < batches; b++) {
    const t0 = performance.now();
    for (let i = 0; i < perBatch; i++) tick();
    results.push((performance.now() - t0) / perBatch);
  }
  results.sort((a, b) => a - b);
  return results[Math.floor(results.length / 2)]!;
}
