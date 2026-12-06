// The pre-streaming host asked the same Claude SDK to launch without partial messages.
// Install this option only in v1's executable. Both hosts use their real launch
// evidence and the supervisor's unmodified configuration comparison.
require('node:module').registerHooks({ load(url, context, next) {
  const result = next(url, context);
  if (!url.endsWith('/driver-claude/target/src/sdk.js')) return result;
  const source = String(result.source);
  if (!source.includes('includePartialMessages: true')) throw Error('Missing installed Claude SDK options');
  return { ...result, source: source.replace('includePartialMessages: true', 'includePartialMessages: false') };
} });
