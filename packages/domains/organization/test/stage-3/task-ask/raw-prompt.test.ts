import { describe, expect, it } from 'vitest';
import { BUILTIN_RAW_DEFAULT_PROMPT } from '../../../src/world.js';

describe('Task-ask RAW built-in prompt rules', () => {
  it('instructs RAW to use inbox_ask instead of vendor question dialogs and explains owner wakeup', () => {
    expect(BUILTIN_RAW_DEFAULT_PROMPT).toContain('inbox_ask');
    expect(BUILTIN_RAW_DEFAULT_PROMPT).toContain('提问卡');
    expect(BUILTIN_RAW_DEFAULT_PROMPT).toContain('不用厂商自带的提问框');
    expect(BUILTIN_RAW_DEFAULT_PROMPT).toContain('老板答了会叫醒你');
  });

  it('replaces ask-in-reply on missing worker agent with inbox_ask question card phrasing', () => {
    expect(BUILTIN_RAW_DEFAULT_PROMPT).not.toContain('在回复里问老板想给它用哪个 Agent');
    expect(BUILTIN_RAW_DEFAULT_PROMPT).toContain('用 inbox_ask 给老板发提问卡问想给它用哪个 Agent');
    expect(BUILTIN_RAW_DEFAULT_PROMPT).toContain('agents_list');
    expect(BUILTIN_RAW_DEFAULT_PROMPT).toContain('occupancy_selectAgent');
  });
});
