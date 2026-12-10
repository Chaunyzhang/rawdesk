export type HostExitWatcher = (listener: (reason: string) => void) => () => void;

// Tracks milestones accepted for an opening on a link and fails fast if the host process exits before `step`.
export function replayProgress(requestId: string, generation: number, engineLaunchId: string, onHostExit?: HostExitWatcher) {
  const seen = new Set<string>();
  return {
    observe(request: string, link: number, engine: string, milestone: string) {
      if (request !== requestId || link !== generation || engine !== engineLaunchId) return false;
      seen.add(milestone);
      return true;
    },
    async until<T>(work: Promise<T>, step: string) {
      if (!onHostExit) return work;
      let stop = () => {};
      const exited = new Promise<never>((_, reject) => {
        stop = onHostExit(reason => {
          reject(Error(`Host exited (${reason}) before ${step} for ${requestId} on ${engineLaunchId}/${generation} after ${[...seen].join(', ')}`));
        });
      });
      try { return await Promise.race([work, exited]); }
      finally { stop(); }
    },
  };
}
