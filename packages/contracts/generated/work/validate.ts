// Generated from packages/contracts/schema/work.json by scripts/gen-contracts.mjs. Do not edit.
import type { ValidateFunction } from 'ajv';
import { createGroupValidators } from '#validator-group/work';

export const schemaFiles = ["base.json","driver.json","organization.json","original.json","round.json","tree.json","work.json"] as const;
const validate = createGroupValidators('work.json', schemaFiles, ["RemoteAssignmentRef","ScopedArtifactRef","ChunkRef","ChunkManifest","PeerDispatchParams","PeerDeliverParams","RegisterExecutionFileParams","RegisterReceivedArtifactParams","ReadPeerArtifactParams","PeerArtifactChunk","ReadOnlyArtifactCopy","MailboxRef","Worker","WorkerView","WorkerListParams","WorkerList","SpawnWorkerParams","DelegateParams","DelegateResult","CloseWorkerParams","DispatchStatus","RoleControlParams","Assignment","AssignmentParticipant","AssignmentClaim","ArtifactVersionRef","PullRequestRef","TestResult","Worktree","ArtifactVersion","ReportedWork","AssignmentList","Delivery","DeliveryView","RoleNotReadyReason","AssignmentView","DispatchParams","AssignmentKey","DeliverParams","ReworkParams","CreateWorktreeParams","WorktreeKey","RegisterArtifactParams","ReadArtifactParams","ArtifactChunk","SessionToken","AssignmentState","AssignmentAction","Todo","TodoDependency","TodoGraph","WorkspaceLocation","FileIdentity","WorkspaceFileVersion","WorkspaceEntry","WorkspaceListing","ListWorkspaceParams","FindWorkspaceParams","ReadWorkspaceParams","WorkspaceFileContents","WriteWorkspaceParams","WorkspaceWriteReceipt","FileComparison","CommitComparison","WorkspaceDiff","WorkspaceRevision","TransferWorkspaceParams","WorkspaceCommit","WorkspaceCommitGraph","RemoteDeliverySource"]);
export function getValidator(ref = '#'): ValidateFunction {
  return validate(ref);
}
