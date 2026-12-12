// Generated from packages/contracts/schema/original.json by scripts/gen-contracts.mjs. Do not edit.

export const schemaFile = "@rawdesk/contracts/schema/original.json";
export const operations = {
  "conversation.readRounds": {
    "description": "Read a role or temporary worker’s round activity. Read the latest 20 by default and pass position.nextCursor as cursor for older history. Poll with the last watermark to receive complete replacement snapshots of changed rounds. MCP defaults to maxBytes=16000. Use sourceId to read one original. For oversized originals, concatenate sourceChunk.text in order and parse the JSON to recover the original item or progress reading. Pass nextPart as part to continue after the last listed entry. Poll from the first page’s watermark for changes made during pagination. For progress chunks reuse position.filter.atSourceSequence on subsequent parts to keep the same reading. Restart the list if its entry leaves the window, or restart the source if its reading changes (WRITE_CONFLICT). Use item.recordId for memory.graph and item.sourceId as conversation.send’s correction causeId.",
    "kind": "query",
    "owner": "conversations",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/RoleAddress",
    "params": "#/definitions/ReadRoundsParams",
    "result": "#/definitions/RoundActivitySnapshot",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "conversation",
      "read-rounds"
    ],
    "mcp": "conversation_read_rounds"
  },
  "memory.graph": {
    "description": "Read original text and authorized relationships. Use a recordId from a work view, a local message or source ID, or an explicit holder and source ID.",
    "kind": "query",
    "owner": "memory",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/WorldAddress",
    "params": "#/definitions/GraphParams",
    "result": "#/definitions/GraphResult",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "memory",
      "graph"
    ],
    "mcp": "memory_graph"
  },
  "conversation.timeline": {
    "description": "Trusted owner role page. Read committed input, rounds, speech, actions and cards in order. Pass position.nextCursor for the preceding window of up to 20 rounds. Refresh to update question states.",
    "kind": "query",
    "owner": "conversations",
    "callers": [
      "owner"
    ],
    "target": "base.json#/definitions/RoleAddress",
    "params": "#/definitions/TimelineParams",
    "result": "#/definitions/TimelineSnapshot",
    "error": "base.json#/definitions/CommandError",
    "cli": null,
    "mcp": null
  }
} as const;

export interface OperationTypes {
  "conversation.readRounds": {
    target: import("../base/types.js").RoleAddress;
    params: import("./types.js").ReadRoundsParams;
    result: import("./types.js").RoundActivitySnapshot;
  };
  "memory.graph": {
    target: import("../base/types.js").WorldAddress;
    params: import("./types.js").GraphParams;
    result: import("./types.js").GraphResult;
  };
  "conversation.timeline": {
    target: import("../base/types.js").RoleAddress;
    params: import("./types.js").TimelineParams;
    result: import("./types.js").TimelineSnapshot;
  };
}
