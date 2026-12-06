// Owner-confirmed approval operations for the main process. No React and no renderer module here:
// the desk wiring registers these with mountOwnerControl and imports only this file.
import type { CompanyAddress } from '@rawdesk/contracts/base';
import type { ApproveParams, SetRulesParams } from '@rawdesk/contracts/approval';
import type { OwnerOperation } from '../../main/owner-control.js';

// The owner challenge of both decisions names the approval and its row version.
// Params are untrusted renderer input; throwing refuses them.
const approvalTarget: OwnerOperation = {
  targetId: params => {
    const { approvalId } = params as Partial<ApproveParams>;
    if (typeof approvalId !== 'string' || approvalId === '') throw new Error('approvalId');
    return approvalId;
  },
};

export const decisionOperations: Readonly<Record<'approvals.approve' | 'approvals.reject', OwnerOperation>> = {
  'approvals.approve': approvalTarget,
  'approvals.reject': approvalTarget,
};

// The owner challenge for the whole rule list names the company's list, so a proof for one company's
// list never matches another's. Params and company are untrusted renderer input; throwing refuses them.
export const rulesTargetId = (company: CompanyAddress) => `approvals.rules:${company.companyId}`;

export const rulesOperations: Readonly<Record<'approvals.setRules', OwnerOperation>> = {
  'approvals.setRules': {
    targetId: (params, company) => {
      const { rules } = params as Partial<SetRulesParams>;
      if (typeof company.companyId !== 'string' || company.companyId === '' || !Array.isArray(rules)) throw new Error('rules');
      return rulesTargetId(company);
    },
  },
};
