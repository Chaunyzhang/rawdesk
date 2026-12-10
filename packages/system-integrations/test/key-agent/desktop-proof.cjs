// This test-only main opens the real desktop and drives its shipped preload API.
// Its bytes, including the sample operation, are signed inside the proof bundle.
const assert = require('node:assert/strict');
const { randomUUID, createHash } = require('node:crypto');
const { existsSync, readFileSync } = require('node:fs');
const { app } = require('electron');
const { basename, join } = require('node:path');

const arg = name => process.argv.find(a => a.startsWith(name + '='))?.slice(name.length + 1);
const root = arg('--instance-root');
const instanceId = arg('--instance');
assert.ok(instanceId.startsWith('proof36-') && basename(root) === instanceId);
const step = arg('--owner-proof-step');
const systemPresence = process.argv.includes('--system-presence');
const version = ['grant', 'revoke', 'cancel'].indexOf(step);
assert.ok(version >= 0);
const execution = { deviceId: 'proof-mac', instanceId };
const change = {
  operation: 'privacy.setGrant', commandId: randomUUID(), world: { ...execution, worldId: 'sample' },
  expectedVersion: version, params: { grant: { scope: 'node', worldId: 'sample', scopeId: 'sample', credentialRef: 'marker', execution, granted: step !== 'revoke' } },
};

async function drive(contents) {
  const desktopVersion = app.getVersion();
  assert.equal(desktopVersion, step === 'grant' ? '0.1.0' : '0.1.1');
  const prompt = join(root, 'proof-prompt');
  const enrollment = '为 RawDesk 实例 ' + instanceId + ' 登记本人控制端';
  if (systemPresence && step === 'grant') console.log('0.1.0 请接受首次登记「' + enrollment + '」。');
  if (systemPresence && step === 'revoke') console.log('已换到 0.1.1。请记录是否再次出现登记框，以及另外出现的钥匙串访问授权框次数。');
  const read = await contents.executeJavaScript(
    'window.rawdeskOwner.grants(' + JSON.stringify(change.world) + ', {"scope":"node","worldId":"sample","scopeId":"sample"})');
  assert.equal(read.ok, true, JSON.stringify(read));
  if (!systemPresence) {
    if (step === 'grant') {
      assert.equal(readFileSync(prompt, 'utf8'), enrollment);
      console.log('模拟登记提示已核对', enrollment);
    } else {
      assert.equal(existsSync(prompt), false, 'the second desktop asked to enroll again');
      console.log('0.1.1 已使用原登记，未出现登记提示。');
    }
  }
  const input = JSON.stringify(change);
  const shown = await contents.executeJavaScript('window.rawdeskOwner.prepare(' + input + ')');
  assert.equal(shown.ok, true);
  const { digest, canonical, targetId } = shown.value;
  assert.equal(createHash('sha256').update(canonical).digest('hex'), digest);
  assert.deepEqual(JSON.parse(canonical), {
    method: change.operation, target: change.world, expectedVersion: version, params: change.params,
  });
  const operation = '确认 ' + change.operation + '，目标 ' + targetId + '，版本 ' + version + '（实例 ' + instanceId + '）';
  if (systemPresence) console.log(desktopVersion, { grant: '请确认授权', revoke: '请确认撤销', cancel: '请取消本次操作' }[step],
    '「' + operation + '」。本次挑战有效期为 60 秒。');
  const result = await contents.executeJavaScript('window.rawdeskOwner.confirm(' + input + ',' + JSON.stringify(digest) + ')');
  assert.equal(result.status, step === 'cancel' ? 'cancelled' : 'applied', JSON.stringify(result));
  if (!systemPresence) {
    assert.equal(readFileSync(prompt, 'utf8'), operation);
    console.log('模拟操作提示已核对', operation);
  }
  console.log('Desktop', desktopVersion, step, JSON.stringify(result));
}

app.commandLine.appendSwitch('use-mock-keychain'); // Keep Chromium profile storage out of the user keychain.
app.once('browser-window-created', (_event, win) => {
  win.hide();
  win.webContents.once('did-finish-load', () => drive(win.webContents).then(() => app.quit(), error => {
    console.error(error);
    app.exit(1);
  }));
});
require('./main/main.cjs');
