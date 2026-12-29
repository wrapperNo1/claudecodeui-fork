/**
 * Fork: tracks the CLI process behind every run of a session until it has exited.
 *
 * Interrupting a run only ends its current turn: a notification already queued
 * in the CLI starts the next one, so the old process can carry on beside the
 * one that resumes the same session, both writing to one transcript.
 */

type RunControl = {
  /** Asks the run to wind down (interrupt, close stdin). */
  stop: () => void;
  /** Ends its process for certain. */
  kill: () => void;
};

type LiveRun = RunControl & { exited: Promise<void> };

const liveRuns = new Map<string, Set<LiveRun>>();

/** Registers a run. The returned function must be called once its stream has ended. */
export function trackRun(sessionId: string, control: RunControl): () => void {
  let markExited: () => void = () => {};
  const run: LiveRun = { ...control, exited: new Promise<void>((resolve) => { markExited = resolve; }) };
  const runs = liveRuns.get(sessionId) ?? new Set<LiveRun>();
  liveRuns.set(sessionId, runs.add(run));

  return () => {
    markExited();
    runs.delete(run);
    if (runs.size === 0 && liveRuns.get(sessionId) === runs) {
      liveRuns.delete(sessionId);
    }
  };
}

function exitsWithin(run: LiveRun, ms: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    void run.exited.then(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

/** Stops every tracked run of a session and resolves once they are gone, killing any that stays. */
export async function endRuns(sessionId: string, graceMs: number = 5000): Promise<void> {
  await Promise.all([...(liveRuns.get(sessionId) ?? [])].map(async (run) => {
    run.stop();
    if (await exitsWithin(run, graceMs)) {
      return;
    }
    console.warn(`[Claude SDK] A run of session ${sessionId} did not exit; ending its process.`);
    run.kill();
    if (!(await exitsWithin(run, graceMs))) {
      console.error(`[Claude SDK] A run of session ${sessionId} is still alive; continuing without it.`);
    }
  }));
}
