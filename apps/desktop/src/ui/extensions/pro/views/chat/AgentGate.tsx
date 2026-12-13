import { motion } from 'motion/react';
import { useEffect, useState, type ReactNode } from 'react';
import { Bot } from 'lucide-react';
import { effortsOf, findModel, harnesses, harnessName, useActions, type ChatView, type ReminderView, type SidebarView } from '../../../../features/desk/index.js';
import { useAgentIcons, useAgentLogins, useAgentModels, type AgentModel } from '../../../../shared/api/index.js';
import { Button, Select, TextInput } from '../../ui/controls.js';
import { Slider } from '../../ui/Slider.js';
import { ModelDetail } from './ModelDetail.js';
import { settle } from '../../ui/springs.js';
import styles from './Chat.module.css';

/**
 * 岗位开不了工的那几种（老板 2026-12-07：“如果没连上 agent 不应该在中间显示未连接和快速连接的卡片吗”）。
 * 这几种不是一条通知，是这个对话此刻的状态：不放页顶横幅，放在消息流中间，连上以前一直在。
 */
const gates = {
  'execution.accountMissing': 'missing',
  'execution.ACCOUNT_LOGIN_REQUIRED': 'login',
} as const;
export type GateKind = (typeof gates)[keyof typeof gates];
export const isGate = (r: ReminderView): boolean => r.kind in gates;

/**
 * 这个对话现在是不是卡在“没连上 Agent”。信号有两个：
 *   - 引擎的岗位绑定（数据层 ChatView.agent，来自 agents.bindings）：还没选 Agent、或选的那家这台机器上用不了，算没连上；新岗位没发过话也看得出来；
 *   - 引擎挂给这个岗位的提醒（唤醒它时找不到账号、登录失效）：临时 Worker 不在绑定表里，靠它；已经选了 Agent 的，“缺账号”那条不算。
 * 本机关掉横幅不算连上。它正在干活就不算卡着；有提醒、已经干过活又没有等着开始的话，也不算；
 * 在卡上就地连上了（数据层 ChatView.connect = done）也不算，引擎还没读到也一样
 */
export function gateOf(chat: ChatView, shownRounds: number): GateKind | undefined {
  if (chat.busy || chat.connect === 'done') return undefined;
  if (chat.agent === 'missing' || chat.agent === 'unavailable') return 'missing';
  const chosen = chat.agent === 'explicit' || chat.agent === 'legacy';
  const r = chat.reminders.find((x) => isGate(x) && !(chosen && gates[x.kind as keyof typeof gates] === 'missing'));
  if (!r) return undefined;
  if (shownRounds > 0 && !chat.queued.some((a) => a.delivery === 'waitStart')) return undefined;
  return gates[r.kind as keyof typeof gates];
}

/** 侧栏里这个岗位（或临时 Worker）用的哪家 Agent */
export function harnessOf(sidebar: SidebarView, roleId: string | undefined): string | undefined {
  if (!roleId) return undefined;
  const rows = [...sidebar.top, ...sidebar.workers, ...sidebar.orgs.flatMap((g) => [...g.roles, ...g.workers])];
  return rows.find((x) => x.id === roleId)?.harness;
}

/**
 * 消息流中间的“未连接”卡（照 Codex、Claude 桌面端没登录时的样子：Agent 图标、一行状态、能做的那一步）。
 * 文案照 UI workflow：标准产品用语、不写解释句；“消息留着、连上再处理”由气泡下的“等待连接”表达，不另写。
 * 未连接：就地选 Agent → 模型 → 思考强度，点“连接”（老板 2026-12-07：“这卡片不应该直接放可选的 Agent 吗，选完 agent 选模型，选完模型选思考强度，你跳个设置有啥用”）；
 * 登录失效：重新登录只能在那家 Agent 里做，写明在哪做，按钮给能在这里做的另一步（换账号）。
 */
export function AgentGate({ kind, chat, harness }: { kind: GateKind; chat: ChatView; harness: string | undefined }) {
  return kind === 'missing' ? <Connect chat={chat} /> : <Relogin harness={harness} />;
}

/** 卡的外框：灰掉的 Agent 图标带一个灰点 + 一行状态 */
function Card({ harness, title, children }: { harness: string | undefined; title: string; children: ReactNode }) {
  const icons = useAgentIcons();
  const src = harness ? icons[harness as keyof typeof icons] : undefined;
  return (
    <motion.div className={styles['gate']} role="status" initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0, transition: settle }}>
      <span className={styles['gateMark']} aria-hidden>
        {src ? <img src={src} alt="" width={26} height={26} /> : <Bot size={24} strokeWidth={1.6} />}
        <i />
      </span>
      <h2>{title}</h2>
      {children}
    </motion.div>
  );
}

/** Agent 的 App 图标（16 见方），没装 App 的那家用通用图标 */
function AgentIcon({ harness }: { harness: string }) {
  const icons = useAgentIcons();
  const src = icons[harness as keyof typeof icons];
  return src ? <img src={src} alt="" width={16} height={16} /> : <Bot size={16} strokeWidth={1.75} />;
}

/** 模型菜单里一项的详细信息（鼠标停在上面时浮出来） */
const detailOf = (list: readonly AgentModel[], id: string) => {
  const m = list.find((x) => x.id === id);
  return m && <ModelDetail model={m} />;
};

/**
 * 就地连接：Agent、模型都是下拉（老板 2026-12-07：“模型你不可能做成切换……这种精确选择的场景”），思考强度是 WebGL 的分档滑钮（ui/Slider）。
 * Agent 只列本机引擎能跑的（有登录的，useAgentLogins），下拉里带 App 图标。
 * 模型问 Agent 本身（useAgentModels）：名字用 Agent 的叫法（Opus 5.5），菜单里不写灰字，鼠标停在一项上浮出详细信息（ModelDetail：精确型号、别名、能选的思考强度）；存进岗位的是精确型号（别名 sonnet / opus 换成它指向的那个，版本钉住）；
 * 问不到模型表的那家手填。一步一步选（老板 2026-12-07：“选完 agent 选模型，选完模型选思考强度”）：Agent 默认选岗位上次用的那家（没有就第一家），
 * 模型一开始不选、按钮写“选择模型”（灰字），换 Agent 也清空；思考强度（连同上面那道细线）只在选定模型之后才有，档位跟着那个模型走（Claude Code 报 low … max），默认是“默认”；
 * 没选定模型这一行整个不存在（老板 2026-12-08：“没选模型不出思考强度，因为每个模型可选的不一样”“就是没选模型这个组件都不存在”）：
 * 模型表还在加载、手填的、对不上表里哪个模型、模型不支持时都没有，不拿通用的几档凑。
 * 没选模型“连接”按不了。点“连接”交给数据层的 role.connect，连的时候按钮写“正在连接…”。
 * 选的那家本机装了、还没登录（引擎扫描的结果 loginRequired）：模型这一行换成“账号 未登录”，按钮“登录…”在“终端”里跑它自己的登录
 * （数据层 agent.login，命令由引擎给出），等的时候写“等待登录…”；登录完重读本机 Agent 和模型，接着选模型、连接。
 * 一家能跑的都没有：写明，按钮去本机设置的“Agent 登录”添加
 */
function Connect({ chat }: { chat: ChatView }) {
  const act = useActions();
  const logins = useAgentLogins(`${chat.login ?? ''}:${chat.scans ?? 0}`);
  const ready = harnesses.filter((h) => logins?.some((l) => l.driverId === h.value && l.state !== 'unavailable'));
  const used = chat.model;
  const [handoff, setHandoff] = useState<'carry' | 'summary'>('carry');
  const [agent, setAgent] = useState<string>();
  const [model, setModel] = useState<string>();
  const [effort, setEffort] = useState<string>();
  const pick = agent ?? (ready.find((h) => h.value === used?.harness) ?? ready[0])?.value;
  const replacing = chat.activeSeat && pick !== used?.harness;
  const mine = logins?.filter((l) => l.driverId === pick && l.state !== 'unavailable') ?? [];
  const signedOut = mine.length > 0 && mine.every((l) => l.state === 'loginRequired');
  const models = useAgentModels(signedOut ? undefined : pick, chat.login);
  useRecheck(signedOut && chat.login !== 'pending' ? chat.roleId : undefined);
  const listed = models?.length ? models : undefined;
  const chosen = model ?? '';
  const found = listed ? findModel(listed, chosen) : undefined;
  const levels = found ? effortsOf(found.efforts) : [];
  const wanted = effort ?? '';
  const level = levels.some((l) => l.value === wanted) ? wanted : '';
  const pending = chat.connect === 'pending';
  if (!logins) return <Card harness={used?.harness} title="未连接 Agent">{null}</Card>;
  if (!pick)
    return (
      <Card harness={used?.harness} title="未连接 Agent">
        <p>本机没有可用的 Agent 登录</p>
        <div className={styles['gateActions']}>
          <Button variant="primary" size="l" onClick={() => act?.settings('agents')}>
            Agent 登录…
          </Button>
        </div>
      </Card>
    );
  return (
    <Card harness={pick} title="未连接 Agent">
      <div className={styles['gateForm']}>
        <span>Agent</span>
        <Select
          aria-label="Agent"
          className={styles['gatePick']}
          value={pick}
          iconOf={(v) => <AgentIcon harness={v} />}
          onChange={(e) => {
            setAgent(e.target.value);
            setModel(undefined);
          }}
        >
          {ready.map((h) => (
            <option key={h.value} value={h.value}>
              {h.label}
            </option>
          ))}
        </Select>
        {signedOut ? (
          <>
            <span>账号</span>
            <span className={styles['gateState']}>未登录</span>
          </>
        ) : (
          <>
            {replacing && (
              <>
                <span>上下文</span>
                <Select aria-label="上下文" className={styles['gatePick']} value={handoff} onChange={(e) => setHandoff(e.target.value === 'summary' ? 'summary' : 'carry')}>
                  <option value="carry">携带上下文</option>
                  <option value="summary">只交接摘要</option>
                </Select>
              </>
            )}
            <span>模型</span>
            {models === undefined ? (
              <Select aria-label="模型" className={styles['gatePick']} value="" disabled>
                <option value="">正在加载…</option>
              </Select>
            ) : listed ? (
              <Select aria-label="模型" className={styles['gatePick']} value={chosen} required detailOf={(v) => detailOf(listed, v)} onChange={(e) => setModel(e.target.value)}>
                <option value="" disabled>
                  选择模型
                </option>
                {listed.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
              </Select>
            ) : (
              <TextInput className={styles['gatePick']} value={chosen} placeholder="模型名" aria-label="模型" onChange={(e) => setModel(e.target.value)} />
            )}
            {levels.length > 1 && (
              <>
                <i className={styles['gateRule']} aria-hidden />
                <span className={styles['gateSliderName']}>思考强度</span>
                <Slider<string> label="思考强度" value={level} options={levels.map((e) => [e.value, e.label] as const)} onChange={setEffort} />
              </>
            )}
          </>
        )}
      </div>
      <div className={styles['gateActions']}>
        {signedOut ? (
          <Button
            variant="primary"
            size="l"
            disabled={chat.login === 'pending' || !chat.roleId || !pick}
            onClick={() => chat.roleId && pick && act?.engine({ kind: 'agent.login', roleId: chat.roleId, driverId: pick })}
          >
            {chat.login === 'pending' ? '等待登录…' : '登录…'}
          </Button>
        ) : (
          <Button
            variant="primary"
            size="l"
            disabled={pending || !chosen.trim() || !chat.roleId}
            onClick={() => chat.roleId && act?.engine({ kind: 'role.connect', roleId: chat.roleId, driverId: pick, model: chosen.trim(), ...(replacing ? { handoff } : {}), ...(level ? { effort: level } : {}) })}
          >
            {pending ? '正在连接…' : '连接'}
          </Button>
        )}
      </div>
    </Card>
  );
}

/**
 * 显示“未登录”时让引擎重新看一眼本机 Agent（数据层 agent.rescan，不出提示）：卡出来时一次，窗口回到前台时再一次，至少隔 5 秒。
 * 老板可能在终端或别处登录过了（引擎只在启动时、点“登录…”跑完时扫描），扫到登录了，卡自己往下走到选模型
 */
let lastRecheck = 0;
function useRecheck(roleId: string | undefined) {
  const act = useActions();
  useEffect(() => {
    if (!roleId || !act) return;
    const check = () => {
      if (Date.now() - lastRecheck < 5000) return;
      lastRecheck = Date.now();
      void act.engine({ kind: 'agent.rescan', roleId });
    };
    check();
    addEventListener('focus', check);
    return () => removeEventListener('focus', check);
  }, [roleId, act]);
}

/** 登录失效：写明在哪重新登录；这里能做的是换个账号接手 */
function Relogin({ harness }: { harness: string | undefined }) {
  const act = useActions();
  const agent = harness ? harnessName(harness) : 'Agent';
  return (
    <Card harness={harness} title={`${agent} 登录已失效`}>
      <p>{`请在 ${agent} 中重新登录`}</p>
      <div className={styles['gateActions']}>
        <Button variant="soft" size="l" onClick={() => act?.roleSettings('agent')}>
          更换账号…
        </Button>
      </div>
    </Card>
  );
}
