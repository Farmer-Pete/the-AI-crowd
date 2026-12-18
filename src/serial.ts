// Runs an async job one run at a time. The registry read uses it: a timer starts one every 2 seconds and
// a new session starts another, and two reads that overlap could finish out of order, so an older read
// would undo a newer one and log a state change that never happened.
// A call made while a run is going starts no second run. It waits for that run, then one more run that
// starts after it, so what the caller gets back is never older than its call. Calls made during the same
// run share that one extra run.
export function serially(job: () => Promise<void>): () => Promise<void> {
  let running: Promise<void> | null = null;
  let next: Promise<void> | null = null;
  function run(): Promise<void> {
    if (!running) {
      running = job().finally(() => { running = null; });
      return running;
    }
    // A failed run still lets the next one start.
    next ??= running.catch(() => undefined).then(() => {
      next = null;
      return run();
    });
    return next;
  }
  return run;
}
