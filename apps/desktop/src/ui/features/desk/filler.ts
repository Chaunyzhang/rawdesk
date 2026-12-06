// 第 3、4 批的测试文字：只有长度是真的（来自 cases 的字数），内容是占位。第 5 批换成真实文案和数据。
const pool =
  '测试文字按真实内容的长度生成用来检查排版是否会被撑开截断或者错位这里的每一个字都没有意义只代表一个字的宽度';

/** n 个字的测试文字；seed 让相邻几段不完全一样 */
export function filler(n: number, seed = 0): string {
  let out = '';
  let i = seed % pool.length;
  while (out.length < n) {
    out += pool[i] ?? '';
    i = (i + 1) % pool.length;
  }
  return out;
}
