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
