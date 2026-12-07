// The engine and both supervisor entry points receive identical observations.
const runtime = { execution: { deviceId: 'mac', instanceId: 'instance' }, platform: 'darwin',
  driverId: 'codex', authMode: 'subscription', accountRef: 'account', accountConfigVersion: 'v1',
  configurationDigest: 'legacy', actualHostBuild: 'build', actualExecutableVersion: '1', actualDriverVersion: 'sdk' };
const { codexResumeEvidence } = require('../../../../../packages/driver-codex/target/src/capabilities.js');
const observed = { sourceRef: 'thread/start', cwd: '/work', model: 'model-a', sandbox: 'workspace-write',
  approvalPolicy: 'untrusted', approvalsReviewer: 'user' };
function fact(changes = {}, work = { configDir: '/profile' }) {
  return { runtime, resumeEvidence: codexResumeEvidence(work, ['app-server', '--stdio'], { ...observed, ...changes }) };
}
const rich = fact();
const display = { runtime: { ...runtime, configurationDigest: 'changed-framing' },
  resumeEvidence: { ...rich.resumeEvidence, sourceRef: 'thread/resume' } };
module.exports = [
  ['old/new', { runtime }, rich, true], ['new/old', rich, { runtime }, true],
  ['mixed legacy mismatch', { runtime }, display, false], ['new/new display', rich, display, true],
  ['account identity', rich, { ...rich, runtime: { ...runtime, accountRef: 'other' } }, false],
  ['model', rich, fact({ model: 'model-b' }), false], ['work profile', rich, fact({}, { configDir: '/other' }), false],
  ['cwd', rich, fact({ cwd: '/other' }), false], ['sandbox', rich, fact({ sandbox: 'read-only' }), false],
  ['approval policy', rich, fact({ approvalPolicy: 'never' }), false],
  ['approval reviewer', rich, fact({ approvalsReviewer: 'guardian' }), false],
  ['incomplete proof', rich, { runtime, resumeEvidence: { ...rich.resumeEvidence, executionDigest: '' } }, false],
];
