// Only a new milestone accepted for this opening on this link advances its idle deadline.
export function replayProgress(requestId: string, generation: number, engineLaunchId: string) {
  const seen = new Set<string>();
  let waiting: NodeJS.Timeout | undefined;
  return {
    observe(request: string, link: number, engine: string, milestone: string) {
      if (request !== requestId || link !== generation || engine !== engineLaunchId) return false;
      if (!seen.has(milestone)) {
        seen.add(milestone);
        waiting?.refresh();
      }
      return true;
    },
    async until<T>(work: Promise<T>, step: string) {
      const stalled = new Promise<never>((_, reject) => {
        waiting = setTimeout(() => reject(Error(`Missing ${step} for ${requestId} on ${engineLaunchId}/${generation} after ${[...seen].join(', ')}`)), 5000); // test-rules: allow 外部重放看门狗兜底超时，正常由事件完成清理且单元测试用假时钟验证
      });
      try { return await Promise.race([work, stalled]); }
      finally { clearTimeout(waiting); waiting = undefined; }
    },
  };
}
