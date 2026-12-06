import { useEffect, useState } from 'react';
import type { CommandError, CompanyAddress } from '@rawdesk/contracts/base';
import type { IrreversibleRule, RuleSet, SetRulesParams } from '@rawdesk/contracts/approval';
import type { Outcome } from '../../preload/mail.js';
import type { OwnerApi, OwnerChange, OwnerResult } from '../../preload/owner.js';
import { ConfirmChange, spent, type ChangeLines } from '../Budget.js';
import { errorMessage, type Locale } from '../errors.js';

const words = {
  zh: {
    title: '不可逆操作清单', empty: '清单是空的：现在没有操作要等老板批准。', loading: '正在读取…', retry: '重新读取', version: '清单版本',
    operation: '操作', repository: '仓库', branch: '目标分支', parameters: '参数（JSON 对象，可不填）', remove: '删去', add: '加入清单',
    review: '核对后本人确认', undo: '放弃修改', invalid: '参数要填 JSON 对象', unchanged: '清单没有改动。',
    summary: (count: number, added: number, removed: number) => `不可逆清单改为 ${count} 条（新增 ${added} 条，删去 ${removed} 条）`,
    impact: '之后经过审批通道、命中清单的操作，都要等你批准才执行。Agent 绕开审批通道，直接用脚本、浏览器或桌面软件做的操作，不保证拦住。',
  },
  en: {
    title: 'Irreversible actions', empty: 'The list is empty, so no action waits for your approval.', loading: 'Loading…', retry: 'Read again', version: 'List version',
    operation: 'Operation', repository: 'Repository', branch: 'Target branch', parameters: 'Parameters (JSON object, optional)', remove: 'Remove', add: 'Add to list',
    review: 'Review, then confirm in person', undo: 'Discard edits', invalid: 'Parameters must be a JSON object', unchanged: 'The list has no edits.',
    summary: (count: number, added: number, removed: number) => `Set the irreversible list to ${count} rules (${added} added, ${removed} removed)`,
    impact: 'From now on, an action through the approval channel that matches the list waits for your approval. Actions an Agent takes directly through scripts, a browser or desktop apps are not guaranteed to be held.',
  },
};

// Read through the trusted owner control only.
export interface RulesApi {
  rules(company: CompanyAddress): Promise<Outcome<RuleSet>>;
}

export type RulesChange = OwnerChange<'approvals.setRules', Omit<SetRulesParams, 'proof'>>;

// The new list replaces the one the owner read, at the version it was read at. An unconfigured list is version 0.
export const rulesChange = (company: CompanyAddress, read: RuleSet, rules: IrreversibleRule[], commandId: string): RulesChange =>
  ({ operation: 'approvals.setRules', commandId, company, params: { rules }, expectedVersion: read.version });

export interface RuleForm {
  ruleId: string;
  operation: string;
  repository: string;
  targetBranch: string;
  parameters: string;
}

export const emptyRuleForm = (): RuleForm =>
  ({ ruleId: crypto.randomUUID(), operation: '', repository: '', targetBranch: '', parameters: '' });

// Undefined when the operation is blank or the parameters are not a JSON object.
export function ruleFromForm(form: RuleForm): IrreversibleRule | undefined {
  const operation = form.operation.trim();
  if (operation === '') return undefined;
  let parameters: Record<string, unknown> | undefined;
  if (form.parameters.trim() !== '') {
    try {
      parameters = JSON.parse(form.parameters) as Record<string, unknown>;
    } catch {
      return undefined;
    }
    if (parameters === null || typeof parameters !== 'object' || Array.isArray(parameters)) return undefined;
  }
  const repository = form.repository.trim();
  const targetBranch = form.targetBranch.trim();
  return {
    ruleId: form.ruleId, operation,
    ...(repository === '' ? {} : { repository }), ...(targetBranch === '' ? {} : { targetBranch }),
    ...(parameters === undefined ? {} : { parameters }),
  };
}

export function ruleText(rule: IrreversibleRule, locale: Locale): string {
  const text = words[locale];
  return [
    rule.operation,
    ...(rule.repository === undefined ? [] : [`${text.repository} ${rule.repository}`]),
    ...(rule.targetBranch === undefined ? [] : [`${text.branch} ${rule.targetBranch}`]),
    ...(rule.parameters === undefined ? [] : [JSON.stringify(rule.parameters)]),
  ].join(' · ');
}

// A change under review keeps the list it was made against, so a read after submission does not rewrite its summary.
export interface RulesReview {
  change: RulesChange;
  base: RuleSet;
}

export const reviewRules = (company: CompanyAddress, read: RuleSet, rules: IrreversibleRule[], commandId: string): RulesReview =>
  ({ change: rulesChange(company, read, rules, commandId), base: read });

export function rulesLines(change: RulesChange, read: RuleSet, locale: Locale): ChangeLines {
  const before = new Set(read.rules.map(rule => rule.ruleId));
  const after = new Set(change.params.rules.map(rule => rule.ruleId));
  const { companyId, deviceId, instanceId } = change.company;
  return {
    summary: words[locale].summary(
      after.size, [...after].filter(id => !before.has(id)).length, [...before].filter(id => !after.has(id)).length,
    ),
    target: `${companyId} · ${deviceId}/${instanceId}`,
    impact: words[locale].impact,
  };
}

export function RuleListBody({ rules, version, locale, onRemove }: {
  rules: readonly IrreversibleRule[]; version: number; locale: Locale; onRemove?(ruleId: string): void;
}) {
  const text = words[locale];
  return (
    <div>
      <p>{text.version} {version}</p>
      {rules.length === 0 ? <p>{text.empty}</p> : (
        <ul>
          {rules.map(rule => (
            <li key={rule.ruleId}>
              {ruleText(rule, locale)}
              {onRemove && <button type="button" onClick={() => onRemove(rule.ruleId)}>{text.remove}</button>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// The owner edits a draft of the list read from the service, then confirms the whole list in person.
export function RuleList({ api, company, locale }: { api: OwnerApi & RulesApi; company: CompanyAddress; locale: Locale }) {
  const text = words[locale];
  const [read, setRead] = useState<RuleSet>();
  const [draft, setDraft] = useState<IrreversibleRule[]>([]);
  const [form, setForm] = useState(emptyRuleForm);
  const [review, setReview] = useState<RulesReview>();
  const [error, setError] = useState<CommandError>();
  const [reads, setReads] = useState(0);
  const { companyId, deviceId, instanceId } = company;

  // Another company starts empty: no list, draft or open confirmation of the previous one stays.
  useEffect(() => {
    setRead(undefined);
    setDraft([]);
    setForm(emptyRuleForm());
    setReview(undefined);
    setError(undefined);
  }, [companyId, deviceId, instanceId]);

  // A fresh read replaces the draft, so edits always start from the version they will be checked against.
  useEffect(() => {
    let current = true;
    void api.rules({ companyId, deviceId, instanceId }).then(outcome => {
      if (!current) return;
      if (outcome.ok) {
        setRead(outcome.value);
        setDraft(outcome.value.rules);
      }
      setError(outcome.ok ? undefined : outcome.error);
    });
    return () => {
      current = false;
    };
  }, [api, companyId, deviceId, instanceId, reads]);

  const reload = () => setReads(count => count + 1);
  const rule = ruleFromForm(form);
  const edited = read !== undefined && JSON.stringify(draft) !== JSON.stringify(read.rules);
  const locked = review !== undefined;

  // Applied or unknown, or the list changed meanwhile: read it again. Other failures keep the draft.
  function settled(result: OwnerResult) {
    if (spent(result) || ('error' in result && result.error.code === 'WRITE_CONFLICT')) reload();
  }

  return (
    <section aria-label={text.title}>
      <h2>{text.title}</h2>
      {error && <p role="alert">{errorMessage(error, locale)} <button type="button" onClick={reload}>{text.retry}</button></p>}
      {!read ? (!error && <p>{text.loading}</p>) : (
        <>
          <RuleListBody
            rules={draft} version={read.version} locale={locale}
            {...(locked ? {} : { onRemove: (ruleId: string) => setDraft(current => current.filter(item => item.ruleId !== ruleId)) })}
          />
          <fieldset disabled={locked}>
            <label>{text.operation} <input value={form.operation} onChange={event => setForm({ ...form, operation: event.target.value })} /></label>
            <label>{text.repository} <input value={form.repository} onChange={event => setForm({ ...form, repository: event.target.value })} /></label>
            <label>{text.branch} <input value={form.targetBranch} onChange={event => setForm({ ...form, targetBranch: event.target.value })} /></label>
            <label>{text.parameters} <textarea value={form.parameters} onChange={event => setForm({ ...form, parameters: event.target.value })} /></label>
            <button
              type="button" disabled={rule === undefined}
              onClick={() => {
                if (!rule) return;
                setDraft(current => [...current, rule]);
                setForm(emptyRuleForm());
              }}
            >
              {text.add}
            </button>
          </fieldset>
          {form.parameters.trim() !== '' && form.operation.trim() !== '' && rule === undefined && <p role="alert">{text.invalid}</p>}
          {!review && (
            <>
              {!edited && <p>{text.unchanged}</p>}
              <button type="button" disabled={!edited} onClick={() => setReview(reviewRules(company, read, draft, crypto.randomUUID()))}>
                {text.review}
              </button>
              <button type="button" disabled={!edited} onClick={() => setDraft(read.rules)}>{text.undo}</button>
            </>
          )}
          {review && (
            <ConfirmChange
              api={api} change={review.change} lines={rulesLines(review.change, review.base, locale)} locale={locale}
              onResult={settled} onClose={() => setReview(undefined)}
            />
          )}
        </>
      )}
    </section>
  );
}
