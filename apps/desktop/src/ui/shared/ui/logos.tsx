import { useId } from 'react';
import styles from './logos.module.css';

/*
 * 各家 Agent 的标志，Avatar 用（老板 2026-12-04：头像放各个 Agent 的 logo）。
 * 图形取自 @lobehub/icons-static-svg 1.107.0（MIT 许可，https://github.com/lobehub/lobe-icons），只留路径；
 * 颜色不写在这里，走 tokens（color.logo.*），OpenCode 跟主色。
 */

export type Harness = 'claude' | 'codex' | 'opencode';

/** 岗位设置里的 harness 名 → 认得的哪一家；认不出给 undefined（头像退回黑方块） */
export function harnessOf(name: string | undefined): Harness | undefined {
  const n = name?.toLowerCase().replace(/[\s_-]/g, '') ?? '';
  if (n.startsWith('claude')) return 'claude';
  if (n.startsWith('codex')) return 'codex';
  if (n.startsWith('opencode')) return 'opencode';
  return undefined;
}

const names: Record<Harness, string> = { claude: 'Claude Code', codex: 'Codex', opencode: 'OpenCode' };

export function HarnessLogo({ harness }: { harness: Harness }) {
  const gradient = useId();
  return (
    <svg className={`${styles['logo']} ${styles[harness]}`} viewBox="0 0 24 24" aria-hidden="true" focusable="false" data-harness={names[harness]}>
      {harness === 'claude' && <path fillRule="evenodd" clipRule="evenodd" d="M20.998 10.949H24v3.102h-3v3.028h-1.487V20H18v-2.921h-1.487V20H15v-2.921H9V20H7.488v-2.921H6V20H4.487v-2.921H3V14.05H0V10.95h3V5h17.998v5.949zM6 10.949h1.488V8.102H6v2.847zm10.51 0H18V8.102h-1.49v2.847z" />}
      {harness === 'codex' && (
        <>
          <defs>
            <linearGradient id={gradient} gradientUnits="userSpaceOnUse" x1="12" x2="12" y1="3" y2="21">
              <stop className={styles['from']} />
              <stop className={styles['mid']} offset=".5" />
              <stop className={styles['to']} offset="1" />
            </linearGradient>
          </defs>
          <path fill={`url(#${gradient})`} d="M9.064 3.344a4.578 4.578 0 012.285-.312c1 .115 1.891.54 2.673 1.275.01.01.024.017.037.021a.09.09 0 00.043 0 4.55 4.55 0 013.046.275l.047.022.116.057a4.581 4.581 0 012.188 2.399c.209.51.313 1.041.315 1.595a4.24 4.24 0 01-.134 1.223.123.123 0 00.03.115c.594.607.988 1.33 1.183 2.17.289 1.425-.007 2.71-.887 3.854l-.136.166a4.548 4.548 0 01-2.201 1.388.123.123 0 00-.081.076c-.191.551-.383 1.023-.74 1.494-.9 1.187-2.222 1.846-3.711 1.838-1.187-.006-2.239-.44-3.157-1.302a.107.107 0 00-.105-.024c-.388.125-.78.143-1.204.138a4.441 4.441 0 01-1.945-.466 4.544 4.544 0 01-1.61-1.335c-.152-.202-.303-.392-.414-.617a5.81 5.81 0 01-.37-.961 4.582 4.582 0 01-.014-2.298.124.124 0 00.006-.056.085.085 0 00-.027-.048 4.467 4.467 0 01-1.034-1.651 3.896 3.896 0 01-.251-1.192 5.189 5.189 0 01.141-1.6c.337-1.112.982-1.985 1.933-2.618.212-.141.413-.251.601-.33.215-.089.43-.164.646-.227a.098.098 0 00.065-.066 4.51 4.51 0 01.829-1.615 4.535 4.535 0 011.837-1.388zm3.482 10.565a.637.637 0 000 1.272h3.636a.637.637 0 100-1.272h-3.636zM8.462 9.23a.637.637 0 00-1.106.631l1.272 2.224-1.266 2.136a.636.636 0 101.095.649l1.454-2.455a.636.636 0 00.005-.64L8.462 9.23z" />
        </>
      )}
      {harness === 'opencode' && <path fillRule="evenodd" d="M16 6H8v12h8V6zm4 16H4V2h16v20z" />}
    </svg>
  );
}
