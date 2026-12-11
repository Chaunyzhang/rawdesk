import type { AgentPermissionMode } from '@rawdesk/contracts/harness';

// The permission modes this driver starts Claude Code in (the SDK's PermissionMode), named as Claude Code names them.
// The installed SDK (initializeResult / Query) exposes no dynamic permission-mode list, so all SDK PermissionMode choices are listed.
// PreToolUse still checks the owner's irreversible list first in every mode.
export const claudePermissionModes: AgentPermissionMode[] = [
  { mode: 'default', displayName: 'Default', description: 'Ask before edits and commands.', asks: true, isDefault: true },
  { mode: 'acceptEdits', displayName: 'Accept edits', description: 'Make file edits without asking; ask before commands.', asks: true },
  { mode: 'plan', displayName: 'Plan mode', description: 'Read and plan without changing anything; ask before carrying out the plan.', asks: true },
  { mode: 'auto', displayName: 'Auto', description: 'Use a classifier to approve safe calls; ask when uncertain.', asks: true },
  { mode: 'dontAsk', displayName: "Don't ask", description: 'Run allowed tools without asking; refuse calls not already allowed.', asks: false },
  { mode: 'bypassPermissions', displayName: 'Bypass permissions', description: 'Run every tool without asking.', asks: false },
];
