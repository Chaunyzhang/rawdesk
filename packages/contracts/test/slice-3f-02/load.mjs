import { registerHooks } from 'node:module';

const entry = process.argv[2];
const urls = new Set();
registerHooks({ resolve(specifier, context, next) {
  if (entry === 'portable' && specifier.startsWith('#validator-')) {
    context = { ...context, conditions: context.conditions.filter(condition => condition !== 'node' && condition !== 'node-addons') };
  }
  const result = next(specifier, context);
  urls.add(result.url);
  return result;
} });

function snapshot() {
  const contracts = [...urls].filter(url => url.includes('/packages/contracts/'));
  return { contracts: contracts.length, schemas: contracts.filter(url => url.includes('/schema/')).map(url => url.split('/').pop()).sort(),
    ajv: [...urls].some(url => url.includes('/node_modules/ajv/')) };
}

if (entry === 'base' || entry === 'portable') {
  const { getValidator } = await import('@rawdesk/contracts/base/validate');
  const imported = snapshot();
  const check = getValidator('#/definitions/WorkspaceRef');
  const registered = snapshot();
  const type = check.schema.type;
  const metadata = snapshot();
  const valid = check({ ownerDeviceId: 'device', rootId: 'office', relativePath: '.' });
  console.log(JSON.stringify({ imported, registered, metadata, validated: snapshot(), type, valid }));
} else {
  await import(new URL('../../../../apps/engine/target/src/' + entry, import.meta.url));
  console.log(JSON.stringify(snapshot()));
}
