import { expect, it } from 'vitest';
import { drivers, live, liveSuite } from './live.js';

liveSuite();

// Ordinary remote rounds of one seat through the public CLI. The memory vendor keeps the word only in the vendor
// session that received it. The second round starts with the first tree resident and idle, the third after that
// tree was killed. Both must reopen the same vendor session on a new tree with the next connection generation.
it.concurrent.for(drivers)('continues the first %s vendor session in later ordinary remote rounds', { timeout: 30_000 }, (driver, ctx) => live(ctx, async nodes => {
  const role = await nodes.spawn(await nodes.registerAccount(driver), driver);
  const first = await nodes.round(role, 'remember 青柠');
  expect(first.reply).toBe('noted');
  const resident = await nodes.round(role, 'recall');
  const original = (await nodes.inventory()).find(entry => entry.tree.launchId === resident.attempt.tree.launchId)!;
  for (const pid of [original.agent.pid, original.proxy.pid]) process.kill(pid, 'SIGKILL');
  await nodes.waitTreeExit(original);
  expect(await nodes.live(original)).toBe(false);
  const exited = await nodes.round(role, 'recall');
  const rounds = [first, resident, exited];
  expect(rounds.map(round => round.reply)).toEqual(['noted', 'word: 青柠', 'word: 青柠']);
  expect(new Set(rounds.map(round => round.attempt.tree.launchId)).size).toBe(3);
  expect(rounds.map(round => round.handle.vendorSessionId)).toEqual(Array(3).fill(first.handle.vendorSessionId));
  expect(rounds.map(round => round.handle.vendorConnectionGeneration)).toEqual([1, 2, 3]);
  // The vendor started one session and resumed it twice, each time with no other process holding it.
  const events = nodes.events(driver);
  expect(events.filter(entry => entry.event === 'started')).toHaveLength(1);
  expect(events.filter(entry => entry.event === 'resumed')).toEqual(Array(2).fill(expect.objectContaining({ thread: first.handle.vendorSessionId, otherHolders: [] })));
  // The executor kept both earlier launches as retired evidence; only the last tree still runs.
  for (const round of [first, resident]) expect(nodes.launchRecord(round.attempt.tree.launchId)).toMatchObject({ phase: 'retired' });
  const trees = await nodes.inventory();
  for (const round of rounds) expect(await nodes.live(trees.find(entry => entry.tree.launchId === round.attempt.tree.launchId)!)).toBe(round === exited);
  // Codex continues metering from the source tree's checkpoint: each round is billed for its own 7 output tokens.
  if (driver !== 'codex') return;
  const output = (id: string) => nodes.rows('budget.usage').filter(row => row.value.reading?.consumptionId === 'round/' + id)
    .map(row => row.value.reading.tokens.output);
  expect(rounds.map(round => output(round.id))).toEqual([[7], [7], [7]]);
}));
