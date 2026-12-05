import { channel } from 'node:diagnostics_channel';

const samples = channel('rawdesk.control-timing');
export function markCommand(request: { commandId: string; method: string; params: object }, stage: string) {
  if (!samples.hasSubscribers || !['occupancy.interrupt', 'conversation.send'].includes(request.method)) return;
  const round = (request.params as { round?: { attemptId?: string } }).round;
  samples.publish({ requestId: request.commandId, method: request.method, attemptId: round?.attemptId, stage, at: controlClockMs() });
}
// One host's monotonic clock, shared by its Node processes and worker threads.
// These marks live in the experiment, never in a vendor frame or a company row.
export const controlClockMs = () => Number(process.hrtime.bigint()) / 1e6;

export interface ControlMarks {
  requestId: string;
  attemptId: string;
  enteredMs: number | null;
  osReceiptMs: number | null;
  commitQueuedMs: number | null;
  committedMs: number | null;
  vendorReplyMs: number | null;
  terminalMs: number | null;
}

function elapsed(start: number, end: number) {
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start)
    throw new Error('Invalid monotonic control marks');
  return end - start;
}

export function controlDurations(requestId: string, attemptId: string, sentMs: number, marks: ControlMarks) {
  if (marks.requestId !== requestId || marks.attemptId !== attemptId) throw new Error('Control marks belong to another request');
  function between(start: number | null, end: number | null) {
    if (end === null) return null;
    if (start === null) throw new Error('Control stage completed before its start was recorded');
    return elapsed(start, end);
  }
  between(marks.enteredMs, marks.osReceiptMs);
  return {
    entryMs: between(sentMs, marks.enteredMs),
    localMs: between(sentMs, marks.osReceiptMs),
    receiptToQueueMs: between(marks.osReceiptMs, marks.commitQueuedMs),
    commitMs: between(marks.commitQueuedMs, marks.committedMs),
    durableMs: between(sentMs, marks.committedMs),
    vendorMs: between(sentMs, marks.vendorReplyMs),
    terminalMs: between(sentMs, marks.terminalMs),
  };
}

export function latencySummary(samples: readonly number[], timeouts = 0) {
  const ordered = [...samples].sort((a, b) => a - b);
  for (const value of ordered) elapsed(0, value);
  return { samples: ordered.length, timeouts, p99Ms: ordered[Math.ceil(ordered.length * 0.99) - 1] ?? null,
    maxMs: ordered.at(-1) ?? null };
}

// Call in each measured main thread around the same load interval. A late final
// tick is measured even if sampling stops before the timer gets to run again.
export function startProcessTiming(intervalMs = 10) {
  let previous = controlClockMs();
  let maxStallMs = 0;
  let maxRssBytes = process.memoryUsage.rss();
  let samples = 0;
  function sample() {
    const now = controlClockMs();
    maxStallMs = Math.max(maxStallMs, now - previous - intervalMs);
    previous = now;
    maxRssBytes = Math.max(maxRssBytes, process.memoryUsage.rss());
    samples++;
  }
  const timer = setInterval(sample, intervalMs);
  timer.unref();
  return () => {
    clearInterval(timer);
    sample();
    return { pid: process.pid, maxStallMs, maxRssBytes, samples };
  };
}
