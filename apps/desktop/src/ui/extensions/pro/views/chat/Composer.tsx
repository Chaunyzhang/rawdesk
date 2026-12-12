import { lazy, Suspense, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { motion, useAnimationControls } from 'motion/react';
import { ArrowUp, ChevronDown, FileText, Plus, Shield, Square, X } from 'lucide-react';
import { autoMode, effortName, effortsOf, findModel, modelsOf, useActions, type AgentStatus, type ChatView } from '../../../../features/desk/index.js';
import { canPickFiles, pickPending, releasePending, takeFiles, useAgentModels, type PendingFile } from '../../../../shared/api/index.js';
import { Button, IconButton } from '../../ui/controls.js';
import { anchorOf, Menu, type Anchor } from '../../ui/Menu.js';
import { Slider } from '../../ui/Slider.js';
import { ModelDetail } from './ModelDetail.js';
import { StatusMark, Tag } from '../../ui/parts.js';
import styles from './Chat.module.css';

const Glass = lazy(() => import('../../gl/ComposerGlassCanvas.js'));

/** 侧栏不标的三种状态，落在输入框的工具行里：只画图形、不写字（老板 2026-12-07：“谁的状态也不应该写汉字”），这几个字只给读屏 */
const notices: Partial<Record<AgentStatus, string>> = {
  attention: '有操作待核对',
  paused: '已暂停',
  blocked: '等待其他岗位',
};

/**
 * “+”右边的模型按钮（照参考图放左边）：“模型 · 思考强度”，往上弹菜单，选了马上存、下一轮起生效。
 * 模型表问 Agent 本身（和“未连接”卡同一份）：菜单写 Agent 的叫法、鼠标停在一项上浮出详细信息（精确型号、别名、能选的思考强度），存精确型号；思考强度的档位跟着当前模型走。
 * 问不到模型表时退回常用别名
 */
function ModelButton({ model, roleId }: { model: NonNullable<ChatView['model']>; roleId: string }) {
  const act = useActions();
  const [at, setAt] = useState<Anchor>();
  const models = useAgentModels(model.harness);
  const listed = models?.length ? models : undefined;
  const current = findModel(listed, model.model);
  const list = listed
    ? listed.map((m) => ({ id: m.id, name: m.name, detail: <ModelDetail model={m} /> }))
    : [...new Set([...(modelsOf[model.harness] ?? []), ...(model.model ? [model.model] : [])])].map((m) => ({ id: m, name: m, detail: undefined }));
  const levels = effortsOf(listed ? current?.efforts : undefined);
  return (
    <>
      <Button aria-haspopup="menu" aria-expanded={!!at} title="切换模型" onClick={(e) => setAt(at ? undefined : anchorOf(e.currentTarget, true))}>
        <span className={styles['model']}>
          {current?.name ?? (model.model || '默认模型')} · {effortName(model.effort)}
        </span>
        <ChevronDown size={13} strokeWidth={2} aria-hidden />
      </Button>
      <Menu
        label="模型"
        anchor={at}
        onClose={() => setAt(undefined)}
        entries={[
          { heading: '模型' },
          ...list.map((m) => ({
            label: m.name,
            checked: current ? m.id === current.id : m.id === model.model,
            onSelect: () => act?.engine({ kind: 'role.model', roleId, model: m.id }),
            ...(m.detail ? { detail: m.detail } : {}),
          })),
          ...(levels.length > 1
            ? [
                'gap' as const,
                { heading: '思考强度' },
                {
                  slot: (
                    <Slider<string>
                      label="思考强度"
                      value={levels.some((l) => l.value === (model.effort ?? '')) ? (model.effort ?? '') : ''}
                      options={levels.map((e) => [e.value, e.label] as const)}
                      onChange={(effort) => act?.engine({ kind: 'role.model', roleId, effort })}
                    />
                  ),
                },
              ]
            : []),
        ]}
      />
    </>
  );
}

/**
 * 发送键左边的权限模式按钮（照参考图：盾牌 + 模式名）。选的是岗位背后那家 Agent 自己的权限模式（Claude Code 的 Default、Plan……），
 * 和审批规则是两回事。选了会问的模式，Agent 做某一步前停下来问，对话里出一张卡，老板点允许或拒绝。下一轮起生效。
 */
function PermissionButton({ permission, roleId }: { permission: NonNullable<ChatView['permission']>; roleId: string }) {
  const act = useActions();
  const [at, setAt] = useState<Anchor>();
  if (permission.pendingLabel) return <Button disabled title="正在获取权限选项"><Shield size={14} aria-hidden />{permission.pendingLabel}</Button>;
  const current = permission.modes.find((m) => m.mode === permission.current) ?? autoMode;
  return (
    <>
      <Button aria-haspopup="menu" aria-expanded={!!at} title="权限模式" onClick={(e) => setAt(at ? undefined : anchorOf(e.currentTarget, true))}>
        <Shield size={14} strokeWidth={1.75} aria-hidden />
        <span className={styles['model']}>{current.name}</span>
        <ChevronDown size={13} strokeWidth={2} aria-hidden />
      </Button>
      <Menu
        label="权限模式"
        anchor={at}
        onClose={() => setAt(undefined)}
        entries={[
          { heading: '权限模式' },
          ...[autoMode, ...permission.modes].map((m) => ({
            label: m.name,
            checked: m.mode === current.mode,
            onSelect: () => act?.engine({ kind: 'role.permission', roleId, mode: m.mode }),
            ...(m.description ? { detail: <p className={styles['modeDetail']}>{m.description}</p> } : {}),
          })),
        ]}
      />
    </>
  );
}

/**
 * 输入框：WebGL 玻璃 + 光环（全应用唯一允许外溢的彩色光）。空闲没有光；聚焦很淡地转；Agent 干活时慢慢流动；每发一句有 600ms 余辉。
 * 只有一个键：Agent 在干活、输入框空着时是停止（停止），有字就是发送（插话）。发送键按下去被压扁、弹回来。
 * ↑ 在第一行时翻出上一句发过的话。没有 WebGL2 时保留 CSS 的那块底。
 */
/** intakeRef：对话区接住拖进来的文件后，交给输入框放进附件托盘（拖到消息流上也算） */
export function Composer({ chat, focus, intakeRef }: { chat: ChatView; focus: number; intakeRef?: RefObject<((files: readonly PendingFile[]) => void) | undefined> }) {
  const act = useActions();
  const [draft, setDraft] = useState('');
  // 字上面等着发的文件（附件托盘）：发送时先传给引擎，消息带着附件发出去
  const [tray, setTray] = useState<PendingFile[]>([]);
  const [pulse, setPulse] = useState(0);
  const area = useRef<HTMLTextAreaElement>(null);
  const history = useRef<string[]>([]);
  const cursor = useRef(-1);
  const kept = useRef('');
  const squash = useAnimationControls();
  const running = chat.busy;
  const stop = running && draft.trim() === '' && !tray.length;
  // “取消纠正”：真引擎还不出纠正，只在这一页把它清掉（和 CSS 版一样）
  const [dropped, setDropped] = useState<string>();
  const correcting = chat.correcting && chat.correcting !== dropped ? chat.correcting : undefined;

  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = '0px';
    el.style.height = `${Math.min(220, el.scrollHeight)}px`;
  }, [draft]);

  useLayoutEffect(() => {
    if (focus > 0) area.current?.focus();
  }, [focus]);

  /** 文件进托盘（选的、贴的、拖进来的），光标回输入框 */
  const put = (files: readonly PendingFile[]) => {
    if (!files.length) return;
    setTray((t) => [...t, ...files]);
    area.current?.focus();
  };
  const remove = (id: string) => setTray((t) => {
    releasePending(t.filter((f) => f.id === id));
    return t.filter((f) => f.id !== id);
  });
  useLayoutEffect(() => {
    if (intakeRef) intakeRef.current = put;
  });
  /** 附件：系统选文件框 */
  const attach = async () => put(await pickPending());
  /** 粘贴的文件（截图这类没有文件的图也是）进托盘；不是文件就照常贴文字 */
  const paste = (e: { preventDefault(): void }, data: DataTransfer | null) => {
    const files = takeFiles(data, 'paste');
    if (!files) return;
    e.preventDefault();
    put(files);
  };

  const submit = () => {
    void squash.start({ scale: [0.84, 1], transition: { type: 'spring', stiffness: 640, damping: 18 } });
    if (stop) return act?.interrupt();
    const text = draft.trim();
    if (!text && !tray.length) return;
    if (text) history.current.push(text);
    cursor.current = -1;
    setPulse((p) => p + 1);
    act?.send(text, tray);
    setDraft('');
    setTray([]);
  };

  const recall = (dir: 1 | -1) => {
    const h = history.current;
    if (dir === 1) {
      if (cursor.current === -1) kept.current = draft;
      cursor.current = Math.min(h.length - 1, cursor.current + 1);
    } else cursor.current -= 1;
    setDraft(cursor.current === -1 ? kept.current : (h[h.length - 1 - cursor.current] ?? ''));
  };

  const keys = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    const el = e.currentTarget;
    if (e.key === 'ArrowUp' && history.current.length && el.selectionStart === 0 && el.selectionEnd === 0 && !draft.includes('\n')) {
      e.preventDefault();
      return recall(1);
    }
    if (e.key === 'ArrowDown' && cursor.current !== -1) {
      e.preventDefault();
      return recall(-1);
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      submit();
    }
  };

  const notice = notices[chat.role.status];
  return (
    <div className={styles['dockline']}>
      <div
        className={styles['composer']}
        onClick={(e) => {
          if (e.target === e.currentTarget) area.current?.focus();
        }}
      >
        <Suspense fallback={null}>
          <Glass active={running} pulse={pulse} />
        </Suspense>
        {tray.length > 0 && (
          <div className={styles['tray']}>
            {tray.map((f) => (
              <span key={f.id} className={styles['trayItem']} title={f.name}>
                {f.local ? <img src={f.local} alt={f.name} /> : (
                  <span className={styles['trayFile']}>
                    <FileText size={15} strokeWidth={1.8} />
                    <span className={styles['trayName']}>{f.name}</span>
                  </span>
                )}
                <button type="button" className={styles['trayRemove']} aria-label={`拿掉 ${f.name}`} title="拿掉" onClick={() => remove(f.id)}>
                  <X size={10} strokeWidth={2.8} />
                </button>
              </span>
            ))}
          </div>
        )}
        <textarea
          ref={area}
          rows={1}
          className={styles['area']}
          aria-label={running ? '插话' : '消息'}
          placeholder={running ? `插话给 ${chat.role.name}` : `发消息给 ${chat.role.name}`}
          value={draft}
          onChange={(e) => {
            setDraft(e.target.value);
            cursor.current = -1;
          }}
          onKeyDown={keys}
          onPaste={(e) => paste(e, e.clipboardData)}
        />
        <div className={styles['tools']}>
          <IconButton
            icon={Plus}
            label={canPickFiles() ? '添加附件' : '添加附件（预览中不可用）'}
            round
            size="l"
            className={styles['attach']}
            disabled={!canPickFiles()}
            onClick={() => void attach()}
          />
          {chat.bindingStatus === 'loading' && <span role="status">正在读取模型和权限…</span>}
          {chat.bindingStatus === 'failed' && <Button onClick={() => act?.engine({ kind: 'agents.retry' })}>重新读取模型和权限</Button>}
          {chat.model && chat.roleId && <ModelButton model={chat.model} roleId={chat.roleId} />}
          {correcting ? (
            <span className={styles['target']}>
              <Tag>{correcting}</Tag>
              <IconButton icon={X} label="取消纠正" onClick={() => setDropped(correcting)} />
            </span>
          ) : (
            notice && (
              <span className={styles['notice']}>
                <StatusMark status={chat.role.status} label={notice} size={12} />
              </span>
            )
          )}
          <span className={styles['grow']} />
          {chat.permission && chat.roleId && <PermissionButton permission={chat.permission} roleId={chat.roleId} />}
          <motion.button
            type="button"
            animate={squash}
            className={styles['send']}
            data-stop={stop || undefined}
            aria-label={stop ? '停止' : '发送'}
            title={stop ? '停止' : '发送（Enter）'}
            disabled={!stop && !draft.trim() && !tray.length}
            onClick={submit}
          >
            {stop ? <Square size={12} fill="currentColor" strokeWidth={0} /> : <ArrowUp size={17} strokeWidth={2.4} />}
          </motion.button>
        </div>
      </div>
    </div>
  );
}
