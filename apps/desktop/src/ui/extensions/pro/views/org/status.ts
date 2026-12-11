import type { AgentStatus } from '../../../../features/desk/index.js';

/**
 * 状态的叫法，只给读屏念：界面上谁的状态都不写字，用 StatusMark 的图形和动画（老板 2026-12-07：“谁的状态也不应该写汉字”）。
 * 和基础版状态点的读屏叫法同一套。
 */
export const statusLabel: Record<AgentStatus, string> = { running: '运行中', blocked: '等待中', waiting: '待处理', attention: '待核对', paused: '已暂停', idle: '空闲' };
