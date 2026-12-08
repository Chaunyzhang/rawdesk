import { useId, useState } from 'react';
import type { CommandError, WorldAddress, InstanceAddress } from '@rawdesk/contracts/base';
import type { ScopeGrant, VersionedGrant } from '@rawdesk/contracts/owner';
import type { Outcome } from '../preload/mail.js';
import type { GrantChange, OwnerApi } from '../preload/owner.js';
import { ConfirmChange, type ChangeLines } from './Budget.js';
import { errorMessage, type Locale } from './errors.js';

const words = {
  zh: {
    title: '业务凭据授权', business: '业务', credential: '凭据引用', device: '执行设备', instance: '实例',
    grant: '授权', revoke: '撤回授权', review: '核对后本人确认',
    grantSummary: (credential: string, business: string, where: string) => `允许业务 ${business} 在 ${where} 上使用凭据 ${credential}`,
    revokeSummary: (credential: string, business: string, where: string) => `撤回业务 ${business} 在 ${where} 上使用凭据 ${credential} 的授权`,
    grantImpact: '之后在这台设备、这个实例上为该业务开的轮次，会把这份凭据注入它的 Agent 进程；别的业务和别的设备拿不到。凭据原文不经过这次提交。',
    revokeImpact: '之后为该业务新开的轮次不再注入这份凭据，轮次照常启动，Agent 会收到缺了哪一项。已经在跑的进程不受这次修改影响。',
  },
  en: {
    title: 'Business credential grants', business: 'Business', credential: 'Credential reference', device: 'Execution device', instance: 'instance',
    grant: 'Grant', revoke: 'Revoke grant', review: 'Review, then confirm in person',
    grantSummary: (credential: string, business: string, where: string) => `Allow business ${business} to use credential ${credential} on ${where}`,
    revokeSummary: (credential: string, business: string, where: string) => `Revoke the grant of credential ${credential} to business ${business} on ${where}`,
    grantImpact: 'Rounds this business starts on this device and instance get the credential injected into their Agent process. Other businesses and devices do not. The secret itself is not part of this change.',
    revokeImpact: 'New rounds of this business no longer get the credential. They still start and the Agent is told which item is missing. Processes already running are not changed.',
  },
};

const where = (execution: InstanceAddress) => `${execution.deviceId}/${execution.instanceId}`;

export function grantLines(change: GrantChange, locale: Locale): ChangeLines {
  const text = words[locale];
  const { scopeId: businessId = '', credentialRef, execution, granted } = change.params.grant;
  const { worldId, deviceId, instanceId } = change.company;
  return {
    summary: (granted ? text.grantSummary : text.revokeSummary)(credentialRef, businessId, where(execution)),
    target: `${worldId} · ${deviceId}/${instanceId}`,
    impact: granted ? text.grantImpact : text.revokeImpact,
  };
}

// The grant row within one world: one per world or node, execution and credential reference.
export const grantKey = (grant: Omit<ScopeGrant, 'granted'>) =>
  [grant.scope, grant.scopeId ?? '', grant.execution.deviceId, grant.execution.instanceId, grant.credentialRef].join('\n');

// expectedVersion is the row version privacy.listGrants returned. A target absent from the complete list is 0.
export const grantVersion = (grant: ScopeGrant, grants: readonly VersionedGrant[]) =>
  grants.find(row => grantKey(row.grant) === grantKey(grant))?.version ?? 0;

// Reads every page of one business's grants.
export async function loadGrants(
  api: Pick<OwnerApi, 'grants'>, company: WorldAddress, businessId: string,
): Promise<Outcome<VersionedGrant[]>> {
  const grants: VersionedGrant[] = [];
  let cursor: string | undefined;
  do {
    const page = await api.grants(company, { scope: 'node', worldId: company.worldId, scopeId: businessId, ...(cursor === undefined ? {} : { cursor }) });
    if (!page.ok) return page;
    grants.push(...page.value.grants);
    cursor = page.value.position.nextCursor;
  } while (cursor !== undefined);
  return { ok: true, value: grants };
}

interface GrantForm {
  businessId: string;
  credentialRef: string;
  deviceId: string;
  instanceId: string;
  granted: boolean;
  commandId: string;
}

// The company's own device and instance run the rounds in this stage, so they are the default execution.
export function Privacy({ api, company, businessId, locale }: {
  api: OwnerApi; company: WorldAddress; businessId: string; locale: Locale;
}) {
  const text = words[locale];
  const choice = useId();
  const [form, setForm] = useState<GrantForm>(() => ({
    businessId, credentialRef: '', deviceId: company.deviceId, instanceId: company.instanceId, granted: true,
    commandId: crypto.randomUUID(),
  }));
  const [change, setChange] = useState<GrantChange>();
  const [reading, setReading] = useState(false);
  const [error, setError] = useState<CommandError>();
  // The form is locked while the grant version is read and while a change is under review.
  const locked = change !== undefined || reading;

  // Any edit is a different change with a new command id.
  const edit = (patch: Partial<Omit<GrantForm, 'commandId'>>) =>
    setForm(current => ({ ...current, ...patch, commandId: crypto.randomUUID() }));

  const grant: ScopeGrant = {
    scope: 'node', worldId: company.worldId, scopeId: form.businessId.trim(), credentialRef: form.credentialRef.trim(),
    execution: { deviceId: form.deviceId.trim(), instanceId: form.instanceId.trim() }, granted: form.granted,
  };
  const ready = form.businessId.trim() !== '' && grant.credentialRef !== '' &&
    grant.execution.deviceId !== '' && grant.execution.instanceId !== '';

  // Reads the grant's current version just before the owner reviews the change.
  async function review() {
    if (!ready || locked) return;
    setReading(true);
    try {
      const read = await loadGrants(api, company, form.businessId.trim());
      setError(read.ok ? undefined : read.error);
      if (!read.ok) return;
      setChange({
        operation: 'privacy.setGrant', commandId: form.commandId, company, params: { grant },
        expectedVersion: grantVersion(grant, read.value),
      });
    } finally {
      setReading(false);
    }
  }

  return (
    <section aria-label={text.title}>
      <h2>{text.title}</h2>
      <fieldset disabled={locked}>
        <label>{text.business} <input value={form.businessId} onChange={event => edit({ businessId: event.target.value })} /></label>
        <label>{text.credential} <input value={form.credentialRef} onChange={event => edit({ credentialRef: event.target.value })} /></label>
        <label>{text.device} <input value={form.deviceId} onChange={event => edit({ deviceId: event.target.value })} /></label>
        <label>{text.instance} <input value={form.instanceId} onChange={event => edit({ instanceId: event.target.value })} /></label>
        <label>
          <input type="radio" name={choice} checked={form.granted} onChange={() => edit({ granted: true })} /> {text.grant}
        </label>
        <label>
          <input type="radio" name={choice} checked={!form.granted} onChange={() => edit({ granted: false })} /> {text.revoke}
        </label>
      </fieldset>
      {error && <p role="alert">{errorMessage(error, locale)}</p>}
      {!change && <button type="button" disabled={!ready || reading} onClick={() => void review()}>{text.review}</button>}
      {change && (
        <ConfirmChange
          api={api} change={change} lines={grantLines(change, locale)} locale={locale}
          onClose={() => {
            setChange(undefined);
            setForm(current => ({ ...current, commandId: crypto.randomUUID() }));
          }}
        />
      )}
    </section>
  );
}
