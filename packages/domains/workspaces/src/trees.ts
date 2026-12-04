import { isDeepStrictEqual } from 'node:util';
import type { CompanyAddress } from '@rawdesk/contracts/base';
import type { Worktree } from '@rawdesk/contracts/work';

type Reader = {
  company: CompanyAddress;
  readRow(ref: { domain: string; id: string }): { version: number; value: Record<string, unknown> } | undefined;
};

export const worktreeRef = (id: string) => ({ domain: 'workspaces.worktree', id });

export function readWorktree(tx: Reader, id: string) {
  return tx.readRow(worktreeRef(id))?.value as Worktree | undefined;
}

// WorktreePort on the company writer. Local path evidence stays on the holder.
export const worktrees = {
  record(tx: Reader, verified: Worktree, expectedVersion: number) {
    const { roleId, ...company } = verified.worker;
    if (!isDeepStrictEqual(company, tx.company)) {
      throw Object.assign(new Error('Worktree belongs to a different company'), {
        code: 'INVALID_ARGUMENT', location: 'workspaces.worktree', retry: 'correctInput',
      });
    }
    const previous = readWorktree(tx, verified.worktreeId);
    const nextVersion = expectedVersion + 1;
    if ((previous?.version ?? 0) !== expectedVersion || verified.version !== nextVersion ||
        (previous ? previous.state !== 'active' ||
          !isDeepStrictEqual(verified, { ...previous, version: nextVersion, state: 'released' })
          : verified.state !== 'active')) {
      throw Object.assign(new Error('Worktree registration changed'), {
        code: 'WRITE_CONFLICT', location: 'workspaces.worktree', retry: 'reconcileFirst',
      });
    }
    return { rows: [{ ref: worktreeRef(verified.worktreeId), expectedVersion, next: { version: nextVersion, value: verified } }] };
  },
};
