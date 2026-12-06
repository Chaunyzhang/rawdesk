// Embed the same reviewed function used by the client. No host JS runs with
// access to vault primitives, key bytes or user-presence decisions.
const { mkdirSync, writeFileSync } = require('node:fs');
const { reviewOperation } = require('../../target/src/native-owner/review.js');
const { budgetSubject, settingsName, settingsReview } = require('../../target/src/native-owner/settings-review.js');
mkdirSync(require('node:path').dirname(process.argv[2]), { recursive: true });
const helpers = [settingsName, budgetSubject, settingsReview].map(fn => fn.toString()).join('\n');
writeFileSync(process.argv[2], 'static constexpr char reviewSource[] = R"RAWOWNER((() => {\n'
  + helpers + '\nreturn ' + reviewOperation.toString() + ';\n})())RAWOWNER";\n');
