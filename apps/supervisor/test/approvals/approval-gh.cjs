// Process boundary for gh. The single merge applies, loses its reply, then becomes visible to GET.
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs');
const { delimiter, join } = require('node:path');
const args = process.argv.slice(2);
const url = 'https://github.com/studio/app', head = 'a'.repeat(40), sha = 'b'.repeat(40);
const api = 'repos/studio/app/pulls/22';
function http(body) {
  process.stdout.write('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n' + JSON.stringify(body));
}
if (args[0] === 'pr' && args[1] === 'view') {
  if (existsSync('gh-offline')) process.exit(1);
  console.log(JSON.stringify({ url: url + '/pull/22', number: 22, headRefOid: head,
    baseRefOid: 'c'.repeat(40), baseRefName: 'main', state: 'OPEN' }));
} else if (args[0] === 'repo' && args[1] === 'view') {
  console.log(JSON.stringify({ url, defaultBranchRef: { name: 'main' } }));
} else if (args[0] === 'api' && args.includes('--include') && process.env.GH_TOKEN === 'fixture-allowed') {
  const index = args.indexOf('--method'), method = args[index + 1], endpoint = args[index + 2];
  if (method === 'PUT' && endpoint === api + '/merge' && args.includes('sha=' + head) && args.includes('merge_method=squash')) {
    appendFileSync('count', 'effect\n');
    writeFileSync('merge-time', new Date().toISOString());
    process.exit(1);
  }
  if (method !== 'GET' || process.env.RAWDESK_SESSION_TOKEN ||
      process.env.PATH.split(delimiter).some(dir => existsSync(join(dir, '.rawdesk-wrapper')))) throw Error('Invalid merge read environment');
  appendFileSync('gh-reads', endpoint + '\n');
  if (endpoint === api) http({ number: 22, merged: existsSync('visible'), head: { sha: head }, base: { ref: 'main', repo: { html_url: url } },
    merged_at: readFileSync('merge-time', 'utf8'), merge_commit_sha: sha });
  else if (endpoint === 'repos/studio/app/commits/' + sha) http({ sha });
  else throw Error('Unexpected API path');
} else throw Error('Unexpected gh invocation');
