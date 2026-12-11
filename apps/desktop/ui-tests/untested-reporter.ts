// 把“没测”的部分单独列出来，交付说明里按证据分级标“没跑”（playbooks/5-content.md）。
// 来源：跳过的测试（缺标记、没登记画面）和 coverage 注记（例如 Canvas 区域审计看不到）。
import type { Reporter, TestCase, TestResult } from '@playwright/test/reporter';

export default class UntestedReporter implements Reporter {
  private lines: string[] = [];

  onTestEnd(test: TestCase, result: TestResult) {
    for (const a of test.annotations) {
      if (a.type === 'skip' && result.status === 'skipped') this.lines.push(`${test.title}：${a.description ?? '跳过'}`);
      if (a.type === 'coverage') this.lines.push(`${test.title}：${a.description}`);
    }
  }

  onEnd() {
    if (!this.lines.length) return;
    console.log(`\n没测到（交付说明里标“没跑”，或补上标记 / 画面后重跑）：`);
    for (const l of [...new Set(this.lines)]) console.log(`  - ${l}`);
  }
}
