-- One company writer owns these rows. Stable keys exclude the connection
-- generation so a reconnected reader can find the same attempt and receipts.
-- execution.remoteLaunch stores a RemoteLaunchPermit, keyed by attemptId.
-- One live tree may serve several rounds, each with its original consumption.
CREATE INDEX remote_launch_tree ON current_rows (
  value_json ->> '$.permit.binding.execution.deviceId', value_json ->> '$.permit.binding.execution.instanceId',
  value_json ->> '$.tree.launchId', value_json ->> '$.tree.treeId', value_json ->> '$.tree.treeGeneration',
  value_json ->> '$.permit.binding.round.attemptId'
) WHERE domain = 'execution.remoteLaunch';

CREATE UNIQUE INDEX remote_launch_consumption ON current_rows (value_json ->> '$.permit.consumptionId')
  WHERE domain = 'execution.remoteLaunch';

-- RemoteStreamSegment indexes sealed bytes on the host. RemoteArchiveAck
-- records its durable, contiguous prefix separately from segment arrival.
CREATE UNIQUE INDEX remote_segment_range ON current_rows (
  value_json ->> '$.origin.round.attemptId', value_json ->> '$.origin.execution.deviceId',
  value_json ->> '$.origin.execution.instanceId', value_json ->> '$.origin.tree.launchId',
  value_json ->> '$.origin.tree.treeId', value_json ->> '$.origin.tree.treeGeneration',
  value_json ->> '$.stream', value_json ->> '$.first'
) WHERE domain = 'artifacts.remoteSegment';

CREATE UNIQUE INDEX remote_archive_stream ON current_rows (
  value_json ->> '$.origin.round.attemptId', value_json ->> '$.origin.execution.deviceId',
  value_json ->> '$.origin.execution.instanceId', value_json ->> '$.origin.tree.launchId',
  value_json ->> '$.origin.tree.treeId', value_json ->> '$.origin.tree.treeGeneration',
  value_json ->> '$.stream'
) WHERE domain = 'artifacts.remoteArchive';

-- A RemoteDeliveryLink, keyed by the host deliveryId, points back to the one
-- verified assignments.delivery. Budget postings keep their existing keys.
CREATE INDEX remote_delivery_round ON current_rows (
  value_json ->> '$.remoteSource.origin.round.attemptId', value_json ->> '$.remoteSource.consumptionId',
  value_json ->> '$.assignmentId', value_json ->> '$.deliveryId'
) WHERE domain = 'assignments.remoteDelivery';

PRAGMA user_version = 14;
