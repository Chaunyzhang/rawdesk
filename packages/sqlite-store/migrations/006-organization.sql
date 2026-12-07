-- Replace the approval-origin trigger so the original action and inbox item
-- must match within the same world or business.
DROP TRIGGER work_approval_origin;
CREATE TRIGGER work_approval_origin BEFORE INSERT ON current_rows
WHEN NEW.domain = 'approvals.approval' AND NOT EXISTS (
  SELECT 1 FROM current_rows a JOIN current_rows i
    ON i.domain = 'owner-inbox.item' AND i.id = (NEW.value_json ->> '$.itemId')
  WHERE a.domain = 'approvals.action' AND a.id = (NEW.value_json ->> '$.actionId')
    AND (i.value_json ->> '$.kind') = 'approval' AND (i.value_json ->> '$.sourceId') = a.id
    AND (i.value_json ->> '$.sourceRole.deviceId', i.value_json ->> '$.sourceRole.instanceId',
         i.value_json ->> '$.sourceRole.worldId', i.value_json ->> '$.sourceRole.roleId') =
        (a.value_json ->> '$.binding.mailbox.role.deviceId', a.value_json ->> '$.binding.mailbox.role.instanceId',
         a.value_json ->> '$.binding.mailbox.role.worldId', a.value_json ->> '$.binding.mailbox.role.roleId')
    AND (i.value_json ->> '$.conversationId') = (a.value_json ->> '$.binding.mailbox.conversationId')
    AND CASE WHEN json_type(i.value_json, '$.scope') IS NULL
        THEN json_type(i.value_json, '$.worldId') IS NULL
        ELSE (i.value_json ->> '$.worldId') = (i.value_json ->> '$.sourceRole.worldId')
          AND (i.value_json ->> '$.worldId') = (SELECT world_id FROM world_state) END
    AND CASE WHEN json_type(a.value_json, '$.binding.scope') IS NULL
        THEN json_type(a.value_json, '$.binding.worldId') IS NULL
        ELSE (a.value_json ->> '$.binding.worldId') = (a.value_json ->> '$.binding.mailbox.role.worldId')
          AND (a.value_json ->> '$.binding.worldId') = (SELECT world_id FROM world_state) END
    AND (
      ((i.value_json ->> '$.scope') = 'world' AND (a.value_json ->> '$.binding.scope') = 'world'
        AND json_type(i.value_json, '$.businessId') IS NULL AND json_type(a.value_json, '$.binding.businessId') IS NULL)
      OR
      ((json_type(i.value_json, '$.scope') IS NULL OR (i.value_json ->> '$.scope') = 'business')
        AND (json_type(a.value_json, '$.binding.scope') IS NULL OR (a.value_json ->> '$.binding.scope') = 'business')
        AND json_type(i.value_json, '$.businessId') = 'text' AND length(i.value_json ->> '$.businessId') > 0
        AND (i.value_json ->> '$.businessId') = (a.value_json ->> '$.binding.businessId'))
    )
)
BEGIN
  SELECT RAISE(ABORT, 'approval does not match original action and inbox item');
END;

PRAGMA user_version = 6;
