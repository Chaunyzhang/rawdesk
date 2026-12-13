import { AnimatePresence, motion } from 'motion/react';
import { useLayoutEffect, useRef, useState } from 'react';
import { ChevronDown, GitMerge, MessageSquare, ShieldAlert } from 'lucide-react';
import { useActions, type CardView } from '../../../../features/desk/index.js';
import { Button, IconButton, TextArea } from '../../ui/controls.js';
import { Markdown } from '../../ui/Markdown.js';
import { Tag } from '../../ui/parts.js';
import { settle } from '../../ui/springs.js';
import { left, outcomes, results, subjectOf, targetOf } from './kinds.js';
import styles from './DecisionCard.module.css';

/** Agent 给的快捷回复最多露几个，其余收进“更多” */
const replyCapacity = 4;
/** 回答前的编号：普通数字（圈码在小字号下糊成一个点） */
const marks = Array.from({ length: 20 }, (_, i) => String(i + 1));

/** 汇报按高度收起：MD 不能按字数截，先限高，量出放不下才出“展开” */
function useClamp(content: string) {
  const box = useRef<HTMLDivElement>(null);
  const [over, setOver] = useState(false);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () => setOver(el.scrollHeight > el.clientHeight + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [content]);
  return { box, over };
}

/**
 * 卡上的入口：只在“找老板的事”的抽屉顶栏，一个“打开对话”（开它的对话、光标进输入框）。
 * 对话里的卡没有入口：卡就在它的对话里，打开对话是自己跳自己；复制也不要（老板 2026-12-08：“要复制复制干嘛”）。
 */
export function CardLinks({ card }: { card: CardView }) {
  const act = useActions();
  return <IconButton icon={MessageSquare} label="打开对话" onClick={() => act?.reply(card.roleId)} />;
}

/**
 * 一件要老板出面的事。对话里和“找老板的事”的抽屉里是同一张。
 * 老板 2026-12-08：“作为一个问题卡片，应该就是直接正文就能说明”“谁发的还用说吗”“每个回答都占一行”：
 * 不是一块浮起来的卡，直接落在消息流里，和回复一样是正文（太长收起）；没有种类、发件人、标题，也没有复制。
 * 批准类正文上面多一行要批准的对象（仓库 #编号 → 分支 · 还剩多久，右边“不可逆”）——这是拍板要看的，不是重复。
 * 下面一列回答，一项一行、等宽，编号（1 2 3）占左边一列，字都从同一条线起，长的在自己那行里折行；最后一行“回复…”（去输入框自己写）。
 * 答过以后卡还留在问它的那一轮（数据层按问话那次调用放），只剩正文，回答收掉——老板那句回答紧跟着就是下一轮开头的气泡（老板 2026-12-08：“卡没有了”）。
 * detail：抽屉里的排法，正文不收起，非批准的事可以在抽屉里直接写回复；答过的写“已回答 · 选了什么”。
 */
export function DecisionCard({ card, detail }: { card: CardView; detail?: boolean }) {
  const act = useActions();
  const [unfolded, setUnfolded] = useState(false);
  const [allReplies, setAllReplies] = useState(false);
  const [body, setBody] = useState('');
  const { box, over } = useClamp(card.report);
  const a = card.approval;
  const pending = a?.state === 'pending';
  const replies = pending ? (allReplies ? a.options : a.options.slice(0, replyCapacity)) : [];
  const more = pending ? a.options.length - replies.length : 0;
  const own = !a && card.status === 'open' && card.answerable ? (card.options ?? []) : [];
  const answers = [...(a ? ['批准', '驳回'] : []), ...replies, ...own];
  const answer = (i: number, text: string) => {
    if (!a) return act?.engine({ kind: 'item.answer', itemId: card.id, option: text });
    if (i === 0) act?.approve(card.id);
    else if (i === 1) act?.reject(card.id, '');
    else act?.option(card.id, text);
  };
  // Agent 问能不能执行某一步（choiceOnly）：只在卡上选允许或拒绝，不另写回复
  const [writing, setWriting] = useState(false);
  const write = (detail || writing) && !a && card.status === 'open' && card.answerable && !card.choiceOnly;
  // 正文就是汇报；批准类没写汇报时用要批准的是什么顶上
  const report = card.report.trim() || subjectOf(card);
  return (
    <article className={styles['card']} data-detail={detail || undefined}>
      {a && (
        <div className={styles['target']}>
          <GitMerge size={14} strokeWidth={1.75} aria-hidden />
          <span className={styles['targetText']}>{targetOf(a)}</span>
          {pending && <span className={styles['left']}>· {left(a.expiresIn)}</span>}
          <span className={styles['grow']} />
          <Tag tone="attn">
            <ShieldAlert size={12} strokeWidth={2} aria-hidden />
            不可逆
          </Tag>
        </div>
      )}
      <div className={styles['report']}>
        <div ref={box} className={unfolded || detail ? undefined : styles['clamp']} data-over={(over && !unfolded) || undefined}>
          <Markdown>{report}</Markdown>
        </div>
        {!detail && (over || unfolded) && (
          <button type="button" className={styles['unfold']} aria-expanded={unfolded} onClick={() => setUnfolded(!unfolded)}>
            {unfolded ? '收起全文' : '展开全文'}
            <ChevronDown size={13} strokeWidth={2} className={styles['chev']} aria-hidden />
          </button>
        )}
      </div>
      {card.status === 'resolved' && !a ? (
        // 答过的：仅在时间线里有对应来信时省略答案，抽屉保留
        detail || !card.answeredByMail ? (
          <div className={styles['outcome']}>
            {card.outcome ?? (card.answer ? '已回答' : '已处理')}
            {card.withdrawalReason && <span>· {card.withdrawalReason}</span>}
            {card.answer && <span>· {card.answer}</span>}
          </div>
        ) : null
      ) : a?.deciding ? (
        <div role="status" className={styles['outcome']}>正在提交审批…</div>
      ) : a && !pending ? (
        <div className={styles['outcome']}>
          {outcomes[a.state as keyof typeof outcomes]}
          {a.result && <span>· {results[a.result]}</span>}
          {a.reason && <span>· {a.reason}</span>}
        </div>
      ) : (answers.length > 0 || a || card.answerable) && (
        <div className={styles['answers']}>
          {answers.map((text, i) => (
            <button key={i} type="button" className={styles['answer']} onClick={() => answer(i, text)}>
              <span className={styles['mark']}>{marks[i]}</span>
              <span className={styles['words']}>{text}</span>
            </button>
          ))}
          {more > 0 && (
            <button type="button" className={styles['answer']} data-quiet="" onClick={() => setAllReplies(true)}>
              <span className={styles['mark']} />
              <span className={styles['words']}>其余 {more} 项</span>
            </button>
          )}
          {card.skippable && (
            <button type="button" className={styles['answer']} data-quiet="" onClick={() => act?.engine({ kind: 'item.skip', itemId: card.id })}>
              <span className={styles['mark']} />
              <span className={styles['words']}>跳过</span>
            </button>
          )}
          <AnimatePresence initial={false}>
            {write ? (
              <motion.div className={styles['write']} initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto', transition: settle }}>
                <TextArea aria-label="回复" value={body} rows={3} placeholder="输入回复" onChange={(e) => setBody(e.target.value)} />
                <span className={styles['send']}>
                  <Button onClick={() => card.skippable && !detail ? setWriting(!writing) : act?.reply(card.roleId)}>{detail ? '打开对话' : '取消'}</Button>
                  <Button variant="primary" disabled={!body.trim()} onClick={() => act?.engine({ kind: 'item.answer', itemId: card.id, body: body.trim() })}>
                    发送
                  </Button>
                </span>
              </motion.div>
            ) : (
              // 只有能回的卡才有“回复…”；系统提醒（缺账号、运行出错这类）回不了，不摆“打开对话”
              (a || (card.answerable && !card.choiceOnly)) && (
                <button type="button" className={styles['answer']} data-quiet="" onClick={() => card.skippable && !detail ? setWriting(!writing) : act?.reply(card.roleId)}>
                  <span className={styles['mark']}>{marks[answers.length]}</span>
                  <span className={styles['words']}>回复…</span>
                </button>
              )
            )}
          </AnimatePresence>
        </div>
      )}
    </article>
  );
}
