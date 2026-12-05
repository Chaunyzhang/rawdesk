-- The company writer commits these narrow position rows with its ordinary
-- outbox intent or command receipt. Content, wakeups and receipts retain their
-- original owners. Existing local writers do not use either row domain.
CREATE UNIQUE INDEX peer_mail_source_sequence ON current_rows (
  domain, json_extract(value_json, '$.source.deviceId'), json_extract(value_json, '$.source.instanceId'),
  json_extract(value_json, '$.source.companyId'), json_extract(value_json, '$.sourceGeneration'),
  json_extract(value_json, '$.target.deviceId'), json_extract(value_json, '$.target.instanceId'),
  json_extract(value_json, '$.target.companyId'), json_extract(value_json, '$.sourceSequence')
) WHERE domain IN ('devices.peerOutbox', 'devices.peerInbox');

CREATE VIEW peer_mail_positions AS
SELECT domain, id AS command_key,
       json_array(value_json ->> '$.source.deviceId', value_json ->> '$.source.instanceId',
                  value_json ->> '$.source.companyId', value_json ->> '$.sourceGeneration',
                  value_json ->> '$.target.deviceId', value_json ->> '$.target.instanceId',
                  value_json ->> '$.target.companyId') AS stream_id,
       value_json ->> '$.commandId' AS command_id, value_json ->> '$.paramsDigest' AS params_digest,
       value_json ->> '$.sourceSequence' AS source_sequence,
       value_json ->> '$.sourceCommitSequence' AS source_commit_sequence,
       value_json ->> '$.targetCommitSequence' AS target_commit_sequence,
       commit_sequence AS recorded_at_commit
FROM current_rows WHERE domain IN ('devices.peerOutbox', 'devices.peerInbox');

-- Sequence numbers start at one in each directed stream. A later receiver
-- commit proves only its own letter; acknowledgements cannot jump a hole.
CREATE VIEW peer_mail_gaps AS
WITH confirmed AS (
  SELECT domain, stream_id, source_sequence,
         lag(source_sequence, 1, 0) OVER (PARTITION BY domain, stream_id ORDER BY source_sequence) AS previous
  FROM peer_mail_positions WHERE target_commit_sequence IS NOT NULL
)
SELECT domain, stream_id, previous + 1 AS first_missing, source_sequence - 1 AS last_missing
FROM confirmed WHERE source_sequence > previous + 1;

CREATE VIEW peer_mail_watermarks AS
WITH streams AS (
  SELECT domain, stream_id, max(source_sequence) AS last_observed,
         max(source_sequence) FILTER (WHERE target_commit_sequence IS NOT NULL) AS last_confirmed
  FROM peer_mail_positions GROUP BY domain, stream_id
), holes AS (
  SELECT domain, stream_id, min(first_missing) AS first_missing
  FROM peer_mail_gaps GROUP BY domain, stream_id
)
SELECT streams.domain, streams.stream_id, last_observed,
       coalesce(first_missing - 1, last_confirmed, 0) AS confirmed_through
FROM streams LEFT JOIN holes USING (domain, stream_id);

PRAGMA user_version = 13;
