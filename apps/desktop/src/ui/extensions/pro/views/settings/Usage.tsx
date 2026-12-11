import { motion } from 'motion/react';
import { useState } from 'react';
import { useActions, type CompanySettingsView, type MoneyLine } from '../../../../features/desk/index.js';
import { Button, TextInput } from '../../ui/controls.js';
import { phys } from '../../ui/springs.js';
import { Block, Entry, Problem } from './SettingsDialog.js';
import styles from './Usage.module.css';

/** 钱存成百万分之一美元，订阅额度存成万分比 */
const money = (n: number, currency = 'USD') => `${currency === 'USD' ? '$' : `${currency} `}${(n / 1_000_000).toFixed(2)}`;
const unitOf = (l: MoneyLine) => (l.unit === 'percent' ? 100 : 1_000_000);
export const show = (l: MoneyLine, n: number) => (l.unit === 'percent' ? `${Math.round(n / 100)}%` : money(n, l.currency));

/** 改上限的范围：公司、业务按 id；账号只能改订阅窗口的上限（要带窗口），API key 的账号没有可改的 */
function scopeOf(line: MoneyLine) {
  if (line.scope !== 'account') return { kind: line.scope, scopeId: line.id };
  return line.windowId ? { kind: 'accountWindow' as const, scopeId: line.id, windowId: line.windowId } : undefined;
}

/** 到上限变红，过八成变黄 */
const tone = (share: number) => (share >= 1 ? 'err' : share >= 0.8 ? 'attn' : 'ok');

/**
 * 一条上限，照设置行：左边名字、下面一行“已用 · 上限”，右边一个窄的上限框（空着 = 不限）；
 * 改了数才出现“保存”（回车也存），不摆一颗常灰的按钮。设了上限才画条（不限时一根空条没有意义）。
 * 条挂在弹簧上（和统计页同一组参数）：进行中的那段画在已用后面、颜色淡一档。API key 的账号没有可改的上限，不出输入框。
 */
function Limit({ line }: { line: MoneyLine }) {
  const act = useActions();
  const scope = scopeOf(line);
  const percent = line.unit === 'percent';
  const [text, setText] = useState(line.limit !== undefined ? (line.limit / unitOf(line)).toString() : '');
  const value = Number.parseFloat(text);
  const next = Number.isFinite(value) && value >= 0 && (!percent || value <= 100) ? Math.round(value * unitOf(line)) : undefined;
  const problem = text.trim() && next === undefined ? (percent ? '请输入 0–100' : '请输入不小于 0 的数') : undefined;
  const limit = line.limit;
  const changed = next !== undefined && next !== limit;
  const used = limit ? Math.min(1, line.used / limit) : 0;
  const held = limit ? Math.min(1, (line.used + line.reserved) / limit) : 0;
  const save = () => {
    if (scope && changed) act?.engine({ kind: 'limit.set', scope, limit: next });
  };
  return (
    <div className={styles['limit']}>
      <div className={styles['row']}>
        <span className={styles['text']}>
          <span className={styles['name']}>{line.name}</span>
          <span className={styles['figures']}>
            已用 {show(line, line.used)}
            {line.reserved > 0 && ` + ${show(line, line.reserved)} 进行中`} · 上限 {limit !== undefined ? show(line, limit) : '不限'}
          </span>
        </span>
        {scope && (
          <span className={styles['edit']}>
            {changed && (
              <Button variant="primary" onClick={save}>
                保存
              </Button>
            )}
            <TextInput
              aria-label={`${line.name}的上限`}
              type="number"
              min={0}
              {...(percent ? { max: 100, step: '1' } : { step: '0.01' })}
              placeholder={percent ? '不限' : '不限'}
              value={text}
              invalid={!!problem}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && save()}
            />
          </span>
        )}
      </div>
      {limit !== undefined && (
        <div className={styles['bar']} data-tone={tone(held)} role="meter" aria-label={`${line.name}用量`} aria-valuemin={0} aria-valuemax={limit} aria-valuenow={line.used + line.reserved}>
          <motion.i className={styles['held']} initial={{ scaleX: 0 }} animate={{ scaleX: held }} transition={phys.settle} />
          <motion.i className={styles['used']} initial={{ scaleX: 0 }} animate={{ scaleX: used }} transition={phys.settle} />
        </div>
      )}
      {problem && <p className={styles['problem']}>{problem}</p>}
    </div>
  );
}

const keyOf = (l: MoneyLine) => `${l.id}:${l.windowId ?? ''}:${l.limit ?? ''}`;

/**
 * 公司设置 › 用量：公司、业务、账号窗口三种上限集中在这一节看和改（老板 2026-12-06：用量是设置，账本归公司，钱的刹车一处改）。
 * 花在哪、怎么变的在统计页看，这里不放图。
 */
export function Usage({ view }: { view: CompanySettingsView }) {
  const u = view.usage;
  return (
    <>
      <Problem text={u.error ?? (u.company ? undefined : '无法读取用量')} />
      <Block title="预算">
        {u.company && <Limit key={keyOf(u.company)} line={u.company} />}
        {u.businesses.map((b) => (
          <Limit key={keyOf(b)} line={b} />
        ))}
        {!u.company && !u.businesses.length && <Entry sub="暂无数据" />}
      </Block>
      <Block title="账号额度">
        {u.accounts.length ? u.accounts.map((a) => <Limit key={keyOf(a)} line={a} />) : <Entry sub="暂无数据" />}
      </Block>
    </>
  );
}
