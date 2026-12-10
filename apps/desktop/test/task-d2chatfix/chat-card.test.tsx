import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { worlds } from '../../src/ui/features/desk/fixtures.js';
import type { CardView } from '../../src/ui/features/desk/view.js';
import { DecisionCard } from '../../src/ui/pages/DecisionCard.js';

// 老板 2026-12-09：「我都在这个对话栏里了，就不要显示这个卡片谁发的。标题甚至还和正文重复了。」选「不要标题，直接显示正文」
const report =
  '老板，我看过了：现在这个世界里只有一家空的「公司」，里面就我一个人，工作目录也是空的。搭「做 Skill、管 Skill 的公司」之前，我需要您先定一个方向——这家公司主要干哪一类事？\n\n我的建议是选第一项。';
const card: CardView = {
  id: 'ask-1',
  roleId: worlds.typical.chat.roleId,
  status: 'open',
  from: 'RAW',
  kind: 'question',
  report,
  options: ['做 + 管都要', '只管不做'],
  answerable: true,
};
const first = '老板，我看过了：现在这个世界里只有一家空的「公司」，里面就我一个人，工作目录也是空的';
const count = (html: string, text: string) => html.split(text).length - 1;

it('chat card shows no sender and no title, and keeps the whole body', () => {
  const html = renderToStaticMarkup(<DecisionCard card={card} />);
  const head = html.match(/<header[\s\S]*?<\/header>/)?.[0] ?? '';
  expect(head).not.toContain('RAW');
  expect(head).not.toContain(first);
  // 第一句只出现一次，在正文里；正文一字不少
  expect(count(html, first)).toBe(1);
  expect(html).toContain('搭「做 Skill、管 Skill 的公司」之前');
  expect(html).toContain('我的建议是选第一项。');
  // 图标和复制键还在
  expect(head).toContain('<svg');
  expect(head).toContain('复制汇报');
});

it('business roles also show no sender in chat', () => {
  const html = renderToStaticMarkup(<DecisionCard card={{ ...card, from: 'Leader', business: '网站' }} />);
  const head = html.match(/<header[\s\S]*?<\/header>/)?.[0] ?? '';
  expect(head).not.toContain('Leader');
  expect(head).not.toContain('网站');
});

it('inbox drawer card is unchanged: keeps its title, and a one-line first paragraph is not repeated', () => {
  const html = renderToStaticMarkup(<DecisionCard card={card} detail />);
  expect(html).toMatch(new RegExp(`<h2[^>]*>${first}</h2>`));
  const permission = renderToStaticMarkup(<DecisionCard card={{ ...card, kind: 'execution.permissionPending', report: '请求执行 Bash\n\n```\nls\n```' }} detail />);
  expect(count(permission, '请求执行 Bash')).toBe(1);
});
