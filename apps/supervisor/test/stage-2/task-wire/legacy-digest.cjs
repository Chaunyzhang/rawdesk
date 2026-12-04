// Installed only in the disposable v1 launcher. Reproduce the original digest
// of its submitted configuration, which included settingsVersion/systemPrompt.
require('node:module').registerHooks({ load(url, context, next) {
  const result = next(url, context);
  if (!url.endsWith('/vendor-session.js')) return result;
  const source = String(result.source), old = ': immutableConfig(config);';
  if (!source.includes(old)) throw Error('Missing installed configuration digest');
  return { ...result, source: source.replace(old, ': config;') };
} });
