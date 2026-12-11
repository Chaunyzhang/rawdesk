import { effortName } from '../../../../features/desk/index.js';
import type { AgentModel } from '../../../../shared/api/index.js';
import styles from './Chat.module.css';

/**
 * 模型的上下文窗口：Agent 的模型表里不报这一项，照 Anthropic 的模型表（2026-11-03）记在这里；带 [1m] 的是 1M 上下文的那一版。
 * 不在表里的模型不写上下文（不猜）；出了新模型在这里补一行
 */
const contexts: Record<string, string> = {
  'claude-fable-5-2': '1M',
  'claude-fable-5-1': '1M',
  'claude-fable-5': '1M',
  'claude-opus-5-5': '1M',
  'claude-opus-5': '1M',
  'claude-opus-4-8': '1M',
  'claude-opus-4-7': '1M',
  'claude-opus-4-6': '1M',
  'claude-sonnet-5-5': '1M',
  'claude-sonnet-5': '1M',
  'claude-sonnet-4-6': '1M',
  'claude-haiku-5-5': '1M',
  'claude-haiku-4-5': '200K',
};

const contextOf = (id: string) => (/\[1m\]$/i.test(id) ? '1M' : contexts[id.replace(/\[[^\]]*\]$/, '')]);

/** 全名：Claude 的模型菜单里写 Agent 的叫法（Opus 5.5），全名前面带上 Claude（Claude Opus 5.5） */
const fullName = (m: AgentModel) => (m.id.startsWith('claude-') && !/^claude\b/i.test(m.name) ? `Claude ${m.name}` : m.name);

/**
 * 模型的详细信息：模型菜单里不写灰字，鼠标停在一项上时在菜单旁边浮出来（老板 2026-12-08：“不要加灰字改成悬浮显示详细信息不得了”）。
 * 只写三项（老板 2026-12-08：“显示全名，上下文，支持思考档位就行”）：全名、上下文、思考强度（这个模型能选的档；不支持写“不支持”）。
 * “未连接”卡、输入框模型菜单、岗位设置共用
 */
export function ModelDetail({ model }: { model: AgentModel }) {
  const context = contextOf(model.id);
  return (
    <dl className={styles['modelDetail']}>
      <dt>全名</dt>
      <dd>{fullName(model)}</dd>
      {context && (
        <>
          <dt>上下文</dt>
          <dd>{context}</dd>
        </>
      )}
      <dt>思考强度</dt>
      <dd>{model.efforts.length ? model.efforts.map((e) => effortName(e)).join('、') : '不支持'}</dd>
    </dl>
  );
}
