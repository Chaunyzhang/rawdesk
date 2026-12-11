import type { RoundActivitySnapshot } from '@rawdesk/contracts/original';

/**
 * 对话的轮只读变了的（conversation.readRounds 带 afterSequence = 上次读到的 watermark）：引擎只回这之后有新记录或换了状态的轮，每轮都是完整的一份。
 * 原来打开对话、每次推送、每 1.5 秒轮询都整份读最近 20 轮：RAW 15 轮 726KB，一次 0.8～1.4 秒（2026-12-08 真窗口实测），
 * 第一次点开要等它（老板 2026-12-08：“打开 Agent 会有一段加载时间……可能有 1 秒左右”）；只读变了的，没变时约 8 毫秒。
 * 合并和旧界面一样（renderer/chat/Rounds.tsx 的 applyRounds）：同一次尝试（attemptId）换成新的一份；新出现的接在后面，
 * 再按第一条记录的提交序号排（排序是稳定的；还没有记录的轮在最后），晚到的旧轮（后台任务收尾）也落回原位。没变就原样返回、只记下新的 watermark。
 */
export function mergeRounds(prev: RoundActivitySnapshot, next: RoundActivitySnapshot): RoundActivitySnapshot {
  const position = { ...prev.position, watermark: Math.max(prev.position.watermark, next.position.watermark) };
  if (!next.rounds.length) return { ...prev, position };
  const changed = new Map(next.rounds.map((r) => [r.round.attemptId, r]));
  const known = new Set(prev.rounds.map((r) => r.round.attemptId));
  const rounds = [...prev.rounds.map((r) => changed.get(r.round.attemptId) ?? r), ...next.rounds.filter((r) => !known.has(r.round.attemptId))];
  const place = (r: (typeof rounds)[number]) => r.items[0]?.commitSequence ?? Infinity;
  rounds.sort((a, b) => (place(a) === place(b) ? 0 : place(a) < place(b) ? -1 : 1));
  return { rounds, position };
}
