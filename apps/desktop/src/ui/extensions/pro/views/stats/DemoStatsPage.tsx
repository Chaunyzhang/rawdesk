import { useMemo, type ComponentProps } from 'react';
import { harnesses, modelsOf } from '../../../../features/desk/index.js';
import { demoStats } from './demo.js';
import { StatsPage } from './StatsPage.js';

type Props = Pick<ComponentProps<typeof StatsPage>, 'range' | 'sidebar' | 'onRange'>;

export default function DemoStatsPage({ range, sidebar, onRange }: Props) {
  const names = JSON.stringify([sidebar.orgs.map((g) => g.name ?? '未命名组织'),
    [...sidebar.top, ...sidebar.orgs.flatMap((g) => g.roles)].map((x) => x.name)]);
  const view = useMemo(() => {
    let [businesses, roles] = JSON.parse(names) as [string[], string[]];
    if (businesses.length < 3) businesses = ['网站', '电商', '自媒体', 'RawDesk 迭代'];
    if (roles.length < 6) roles = ['RAW', '网站 Leader', '电商 Leader', '自媒体 Leader', 'PM', '设计', '运营', '客服', '内容'];
    const models = harnesses.flatMap((h) => (modelsOf[h.value]?.length ? (modelsOf[h.value] ?? []) : [h.label]).map((m): [string, string] => [m, h.label]));
    return demoStats(range, { businesses, roles: [...new Set(roles)].map((name) => ({ name })), models });
  }, [range, names]);
  return <StatsPage sidebar={sidebar} view={view} range={range} onRange={onRange} demo />;
}
