-- Both authors and recipients can see a letter. Receipt updates have their own
-- commit sequence and can arrive long after the letter was sent.
CREATE INDEX mail_sender_sequence ON current_rows(
  value_json ->> '$.sender.subjectId', commit_sequence, id
) WHERE domain = 'conversations.message' AND value_json ->> '$.sender.kind' = 'role';

CREATE INDEX mail_conversation_sequence ON current_rows(
  value_json ->> '$.conversationId', commit_sequence, id
) WHERE domain = 'conversations.message';

CREATE INDEX mail_recipient_sequence ON current_rows(
  value_json ->> '$.recipient.roleId', commit_sequence, id
) WHERE domain = 'conversations.delivery';

-- Version 1 is committed with its letter. Only subsequent receipt versions can
-- update an older letter while a subscriber is catching up.
CREATE INDEX mail_changed_delivery_sequence ON current_rows(domain, commit_sequence, id)
  WHERE domain = 'conversations.delivery' AND version > 1;

PRAGMA user_version = 5;
