// Every new sentence for background subagents and the CLI's own turns lives here.
// Code passes only these codes; the wording is still waiting on product (T1-T9).

export type DenyCode = 'parentEnded' | 'childStopped' | 'roleChanged' | 'vendorTurnNotAdopted' | 'executionDisconnected';

const denials: Record<DenyCode, string> = {
  // T1, #27 original.
  parentEnded: '这一轮已经结束，后台子代理不能再调工具。',
  // T2
  childStopped: '这个后台子代理已经被停止，不能再调工具。',
  // T3
  roleChanged: '岗位已经换人，原来那一轮派出的后台子代理不能再调工具。',
  // T4
  vendorTurnNotAdopted: '这次是你自己醒来的回合，没有接成新的一轮，工具调用未执行。',
  // Existing sentence, not new.
  executionDisconnected: '原执行机连接已断开，本次调用已关闭。',
};

export const denyCodes = Object.keys(denials) as DenyCode[];
export function isDenyCode(value: unknown): value is DenyCode {
  return typeof value === 'string' && Object.hasOwn(denials, value);
}

export function denialText(code: DenyCode) {
  return denials[code];
}

// T8: the parent round's approval activity for a background subagent's blocked call.
export function childDenialActivity(child: string, tool: string, code: DenyCode) {
  return `后台子代理 ${child} 调用 ${tool} 被拦下：${denials[code]}`;
}

// T5: the CLI started a turn of its own after the round ended; nothing adopted it.
export const selfTurnRecorded = '岗位在这一轮结束后自己醒来说了话，这次没有接成新的一轮，说的话记在这一轮里。';

// Why the engine did not open a round on a turn the CLI started on its own (DeclineVendorTurn.reason).
export type VendorTurnDecline = 'treeChanged' | 'roleChanged' | 'handoff' | 'openFailed';
const declined: Record<VendorTurnDecline | 'vendorClosed', string> = {
  // T6: another tree, a new occupant or session; the old session's turn is interrupted.
  treeChanged: '岗位原来的会话自己醒来了，但岗位已经换了工作环境或换了人，这个回合已打断，醒来说的话记在这一轮里。',
  roleChanged: '岗位原来的会话自己醒来了，但岗位已经换了工作环境或换了人，这个回合已打断，醒来说的话记在这一轮里。',
  // T9
  handoff: '岗位正在换人，这次自己醒来的回合没有接成新的一轮，说的话记在这一轮里。',
  // T7: the open failed after its retry, or the vendor exited before any decision.
  openFailed: '岗位自己醒来的回合没能接成新的一轮，已经说的话记在这一轮里。',
  vendorClosed: '岗位自己醒来的回合没能接成新的一轮，已经说的话记在这一轮里。',
};
export function vendorTurnNotice(reason: VendorTurnDecline | 'vendorClosed') {
  return declined[reason];
}
