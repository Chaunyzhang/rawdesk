import { open } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgentModelTable, ProfileCapacitySpec } from '@rawdesk/contracts/harness';

// Codex model/list omits context size. Match the local CLI cache to the exact installed
// version and visible model IDs. Never substitute the optional expanded window.
export async function codexCapacities(dir: string, version: string, table: AgentModelTable | undefined) {
  const result: Record<string, ProfileCapacitySpec> = Object.create(null);
  if (!dir || !version || table?.state !== 'listed') return result;
  try {
    const file = await open(join(dir, 'models_cache.json'), 'r');
    const cache = await (async () => {
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.size > 16 * 1024 * 1024) return;
        return JSON.parse(await file.readFile('utf8'));
      } finally { await file.close(); }
    })();
    if (cache?.client_version !== version || !Array.isArray(cache.models)) return result;
    const visible = new Set(table.models.map(m => m.model));
    for (const item of cache.models) {
      if (!visible.has(item?.slug)) continue;
      const n = item.context_window, pct = item.effective_context_window_percent;
      if (!Number.isSafeInteger(n) || n < 1 || n > 100_000_000 ||
          !Number.isInteger(pct) || pct < 1 || pct > 100) continue;
      // Local handoff policy: leave a quarter of the usable window for output.
      const usable = Math.floor(n * pct / 100);
      if (usable < 2) continue;
      result[item.slug] = { contextTokens: n, outputReserveTokens: Math.ceil(usable / 4), estimateMarginTokens: n - usable };
    }
  } catch { /* Missing or incomplete cache: leave the engine's unknown-capacity guard intact. */ }
  return result;
}
