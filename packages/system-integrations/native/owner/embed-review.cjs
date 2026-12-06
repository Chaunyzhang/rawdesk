// Embed the same reviewed function used by the client. No host JS runs with
// access to vault primitives, key bytes or user-presence decisions.
const { mkdirSync, writeFileSync } = require('node:fs');
const { reviewOperation } = require('../../target/src/native-owner/review.js');
mkdirSync(require('node:path').dirname(process.argv[2]), { recursive: true });
writeFileSync(process.argv[2], 'static constexpr char reviewSource[] = R"RAWOWNER(('
  + reviewOperation.toString() + '))RAWOWNER";\n');
