export function testEnvironment(overrides = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^RAWDESK_/i.test(key) || key === 'MCP_SESSION_TOKEN') delete env[key];
  }
  return { ...env, ...overrides };
}
