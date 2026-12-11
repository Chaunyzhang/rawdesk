import type {
  CommandError, ErrorCode, RecipientReceiptStatus, ReceiptStatus, Retry,
} from '@rawdesk/contracts/base';

// The interface maps registered keys to text. Callers decide by key, never by text.
export type Locale = 'zh' | 'en';
type Text = Record<Locale, string>;

const receiptText: Record<ReceiptStatus, Text> = {
  received: { zh: '已收件', en: 'Received' },
  applied: { zh: '已生效', en: 'Applied' },
  failed: { zh: '未提交', en: 'Not committed' },
  needsReconciliation: { zh: '待核对', en: 'Needs reconciliation' },
};

const deliveryText: Record<RecipientReceiptStatus, Text> = {
  pending: { zh: '待送达', en: 'Pending delivery' },
  received: { zh: '已收件', en: 'Received' },
  consumed: { zh: '已读取', en: 'Read' },
};

const errorText: Record<ErrorCode, Text> = {
  HOST_OFFLINE: { zh: '连不上后台，这次操作没有执行', en: 'The service is unreachable. Nothing was done.' },
  ACCOUNT_LOGIN_REQUIRED: { zh: '账号需要重新登录', en: 'The account needs to sign in again.' },
  PROTOCOL_UNSUPPORTED: { zh: '桌面和后台的版本对不上', en: 'The desktop and the service use incompatible versions.' },
  WRITE_CONFLICT: { zh: '提交冲突：内容已被改过，请看最新状态后再发', en: 'Write conflict: the record changed. Check the latest state and send again.' },
  EFFECT_UNKNOWN: { zh: '不确定后台是否已收下', en: 'Unknown whether the service received it.' },
  INSTANCE_MISMATCH: { zh: '连到的不是这个 RawDesk 实例，这次操作没有执行', en: 'Connected to a different RawDesk instance. Nothing was done.' },
  INVALID_ARGUMENT: { zh: '内容不符合要求，请修改', en: 'The input is invalid. Please correct it.' },
  CONFIG_CORRUPT: { zh: '本机的配置文件坏了，读不出来，这次操作没有执行', en: 'A local configuration file is corrupt. Nothing was done.' },
  ACCESS_DENIED: { zh: '没有这项操作的权限', en: 'This operation is not permitted.' },
  NOT_FOUND: { zh: '找不到这条记录', en: 'The record was not found.' },
  PEER_IDENTITY_MISMATCH: { zh: '对方设备的身份对不上，这次操作没有执行', en: "The peer device's identity does not match. Nothing was done." },
  EXTERNAL_UNAVAILABLE: {
    zh: '外部服务（如 GitHub）连不上或未登录，这次操作没有执行',
    en: 'An external service such as GitHub is unreachable or not signed in. Nothing was done.',
  },
  CONSTRAINT_REJECTED: {
    zh: '当前操作被组织约束拒绝',
    en: 'This operation was rejected by an organization constraint.',
  },
  CONSTRAINT_UNAVAILABLE: {
    zh: '组织约束检查不可用，这次操作没有执行',
    en: 'Organization constraint checking is unavailable. Nothing was done.',
  },
};

export const isErrorCode = (code: unknown): code is ErrorCode => typeof code === 'string' && Object.hasOwn(errorText, code);

// A native failure keeps its own reason key. A version mismatch also names the version found and the one required.
export interface FailureDetail {
  reason?: string;
  hint?: string;
  version?: number;
  requiredVersion?: number;
}

const retryText: Record<Retry, Text> = {
  sameCommand: { zh: '可以原样重发', en: 'You can send it again unchanged.' },
  reconcileFirst: { zh: '先核对结果', en: 'Check the result first.' },
  loginAgain: { zh: '重新登录后再发', en: 'Sign in again, then send.' },
  correctInput: { zh: '改好后再发', en: 'Correct it, then send.' },
  none: { zh: '', en: '' },
};

export const receiptLabel = (status: ReceiptStatus, locale: Locale) => receiptText[status][locale];
export const deliveryLabel = (status: RecipientReceiptStatus, locale: Locale) => deliveryText[status][locale];

const versionText = (version: number, requiredVersion: number, locale: Locale) =>
  locale === 'zh' ? `（当前版本 ${version}，需要版本 ${requiredVersion}）` : ` (version ${version} found, version ${requiredVersion} required)`;

export function errorMessage(error: Pick<CommandError, 'code' | 'retry'> & FailureDetail, locale: Locale): string {
  const detail = error.hint?.trim();
  if ((error.code === 'CONSTRAINT_REJECTED' || error.code === 'CONSTRAINT_UNAVAILABLE') && detail) {
    return detail;
  }
  const hint = retryText[error.retry][locale];
  let text = errorText[error.code][locale];
  if (error.version !== undefined && error.requiredVersion !== undefined) {
    text += versionText(error.version, error.requiredVersion, locale);
  }
  return hint ? `${text}${locale === 'zh' ? '。' : ' '}${hint}` : text;
}
