// Test-only executable installed into a disposable version next to its CLI.
const { readFileSync, appendFileSync } = require('node:fs');
const { createHash, createPrivateKey, sign } = require('node:crypto');
const { join } = require('node:path');
const [, , , root, action] = process.argv;
const { mode, privateKey, registration } = JSON.parse(readFileSync(join(root, 'simulator.json')));
appendFileSync(join(root, 'prompts'), action + '\n');
const packet = readFileSync(0, 'utf8');
if (mode === 'error-exit') process.exit(2);
if (mode === 'old') console.log(JSON.stringify({ error: 'PROTOCOL_UNSUPPORTED', version: 1, requiredVersion: 2 }));
else if (mode === 'cancel') console.log(JSON.stringify({ error: 'OWNER_CANCELLED' }));
else if (action === 'enroll') console.log(JSON.stringify({ registration }));
else {
  const { challenge, details } = JSON.parse(packet);
  if (createHash('sha256').update(details).digest('hex') !== JSON.parse(challenge).request.operationDigest) process.exit(1);
  console.log(JSON.stringify({ signature: sign('sha256', Buffer.from(mode === 'wrong' ? details : challenge),
    createPrivateKey(privateKey)).toString('base64') }));
}
