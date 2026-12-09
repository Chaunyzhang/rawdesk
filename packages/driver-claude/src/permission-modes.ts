import type { AgentPermissionMode } from '@rawdesk/contracts/harness';

// The permission modes this driver starts Claude Code in (the SDK's PermissionMode), named as Claude Code names them.
// auto needs an eligible account and dontAsk refuses instead of asking, so neither is offered.
// PreToolUse still checks the owner's irreversible list first in every mode.
export const claudePermissionModes: AgentPermissionMode[] = [
  { mode: 'default', displayName: 'Default', description: 'Ask before edits and commands.', asks: true, isDefault: true },
  { mode: 'acceptEdits', displayName: 'Accept edits', description: 'Make file edits without asking; ask before commands.', asks: true },
  { mode: 'plan', displayName: 'Plan mode', description: 'Read and plan without changing anything; ask before carrying out the plan.', asks: true },
  { mode: 'bypassPermissions', displayName: 'Bypass permissions', description: 'Run every tool without asking.', asks: false },
];
