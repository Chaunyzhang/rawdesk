import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { InputData, JSONSchemaInput, JSONSchemaStore, quicktype } from 'quicktype-core';
import ts from 'typescript';

const contracts = fileURLToPath(new URL('../packages/contracts/', import.meta.url));
const schemaDir = join(contracts, 'schema');
const { values: { group, check } } = parseArgs({ options: { group: { type: 'string' }, check: { type: 'boolean' } } });
const available = (await readdir(schemaDir)).filter(name => name.endsWith('.json')).sort();
if (group !== undefined && !available.includes(group + '.json')) {
  throw new Error('Unknown contract group: ' + group);
}

class LocalSchemaStore extends JSONSchemaStore {
  async fetch(address) {
    return JSON.parse(await readFile(new URL(address), 'utf8'));
  }
}

async function emit(file, source) {
  if (!check) return writeFile(file, source);
  const existing = await readFile(file, 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (existing !== source) {
    console.error('Generated contract differs: ' + file);
    process.exitCode = 1;
  }
}

// Register only this group's schemas, including references reached through another file.
async function loadGroup(filename) {
  const files = new Set([filename]);
  let schema;
  for (const file of files) {
    const source = await readFile(join(schemaDir, file), 'utf8');
    const parsed = JSON.parse(source, (key, value) => {
      if (key === '$ref' && !value.startsWith('#')) {
        files.add(join(dirname(file), value.split('#')[0]));
      }
      return value;
    });
    if (file === filename) schema = parsed;
  }
  return { schema, files };
}

function renderValidation(schema, filename, files, header) {
  const group = basename(filename, '.json');
  const definitions = Object.keys(schema.definitions).filter(name => {
    const definition = schema.definitions[name];
    return !definition.$ref && !definition.$async;
  });
  return [
    '// ' + header,
    "import type { ValidateFunction } from 'ajv';",
    `import { createGroupValidators } from '#validator-group/${group}';`,
    '',
    `export const schemaFiles = ${JSON.stringify([...files].sort())} as const;`,
    `const validate = createGroupValidators('${filename}', schemaFiles, ${JSON.stringify(definitions)});`,
    "export function getValidator(ref = '#'): ValidateFunction {",
    '  return validate(ref);',
    '}',
    '',
  ].join('\n');
}

// Non-Node consumers keep synchronous ESM validators with ordinary JSON
// imports. Node resolves the same private import to its on-demand loader.
function renderSchemas(files, header) {
  const name = file => basename(file, '.json') + 'Schema';
  const inputs = [...files].sort();
  return [
    '// ' + header,
    "import { createValidators } from '../../src/validation.js';",
    ...inputs.map(file => `import ${name(file)} from '../../schema/${file}' with { type: 'json' };`),
    '',
    'export function createGroupValidators(rootId: string, _files: readonly string[], _definitions: readonly string[]) {',
    `  return createValidators(rootId, [${inputs.map(name).join(', ')}]);`,
    '}',
    '',
  ].join('\n');
}

// Each branch both validates its wire request and describes its public operation.
// Groups containing only internal frames have no operation branches.
function operationBranches(schema) {
  return (schema.allOf ?? []).flatMap(rule => rule.oneOf ?? [])
    .filter(branch => branch['x-kind']);
}

// quicktype merges oneOf object shapes into a single record of optional fields.
// A catalog target, params or result that names alternative records must preserve
// those alternatives (including when Rust deserializes and re-serializes a request).
function catalogUnions(schema) {
  const unions = new Map();
  for (const branch of operationBranches(schema)) {
    for (const { $ref } of [branch.properties.target, branch.properties.params, branch['x-result']]) {
      if (!$ref.startsWith('#/definitions/')) continue;
      const name = $ref.split('/').at(-1);
      const choices = schema.definitions[name].oneOf;
      if (choices?.every(choice => choice.$ref)) unions.set(name, choices.map(choice => choice.$ref));
    }
  }
  return unions;
}

function renderUnion(name, refs, lang) {
  const members = refs.map(ref => {
    const [file, pointer] = ref.split('#');
    const type = pointer.split('/').at(-1);
    const group = basename(file, '.json');
    if (lang === 'typescript') return file ? `import("../${group}/types.js").${type}` : type;
    return `    ${type}(${file ? 'super::' + group + '::' : ''}${type}),`;
  });
  if (lang === 'typescript') return `export type ${name} = ${members.join(' | ')};\n`;
  return `#[derive(Debug, Clone, Serialize, Deserialize)]\n#[serde(untagged)]\npub enum ${name} {\n${members.join('\n')}\n}\n`;
}

// These fields were required on the business-only protocol. Its consumers keep
// that projection by default. <'wire'> includes the new world-scoped records.
const legacyFields = {
  RoundBinding: 'businessId', ReadBudgetParams: 'businessId', BudgetSnapshot: 'business',
  Worker: 'businessId', Assignment: 'businessId', SessionToken: 'businessId',
  OriginalRecord: 'businessId', InboxItem: 'businessId', ActionBinding: 'businessId',
  SendMessageParams: 'workspace', Message: 'workspace',
};
const projection = 'View extends "legacy" | "wire" = "legacy"';

function projectTypes(source) {
  const file = ts.createSourceFile('types.ts', source, ts.ScriptTarget.Latest, true);
  const records = file.statements.filter(ts.isTypeAliasDeclaration).map(node => {
    const name = node.name.text;
    const field = ts.isTypeLiteralNode(node.type) && node.type.members.find(member =>
      member.questionToken && member.name?.getText(file) === legacyFields[name]);
    const scope = ts.isTypeLiteralNode(node.type) && node.type.members.some(member =>
      member.questionToken && member.name?.getText(file) === 'scope' && member.type.getText(file) === 'ScopeKind');
    const refs = [];
    function visit(child) {
      if (ts.isTypeReferenceNode(child)) refs.push(child.typeName);
      ts.forEachChild(child, visit);
    }
    visit(node.type);
    return { node, name, field, scope, refs };
  });
  const projected = new Set(records.filter(record => record.field || record.scope).map(record => record.name));
  // Containers such as RoundPermit and WorkerView must carry the same view as their fields.
  let previousSize;
  do {
    previousSize = projected.size;
    for (const { name, refs } of records) {
      if (refs.some(ref => projected.has(ref.getText(file)))) projected.add(name);
    }
  } while (previousSize !== projected.size);
  const edits = [];
  for (const { node, name, field, scope, refs } of records) {
    if (!projected.has(name)) continue;
    edits.push([node.name.end, '<' + projection + '>']);
    for (const ref of refs) {
      if (projected.has(ref.getText(file))) edits.push([ref.end, '<View>']);
    }
    if (field || scope) {
      const fields = [];
      if (field) fields.push(field.name.getText(file) + ': ' + field.type.getText(file));
      if (scope) fields.push('scope?: "business"');
      edits.push([node.type.end, ' & (View extends "legacy" ? { ' + fields.join('; ') + ' } : {})']);
    }
  }
  for (const [at, value] of edits.sort(([a], [b]) => b - a)) source = source.slice(0, at) + value + source.slice(at);
  return { source, projected };
}

function renderOperations(schema, filename, header, projected) {
  const catalog = {};
  const typeRows = [];
  let usesProjection = false;
  function typeName(ref) {
    const [file, pointer] = ref.split('#');
    const type = pointer.split('/').at(-1);
    const module = file ? '../' + basename(file, '.json') + '/types.js' : './types.js';
    if (!file && schema.definitions[type].additionalProperties === false &&
        Object.keys(schema.definitions[type].properties ?? {}).length === 0) {
      return 'Record<string, never>';
    }
    // Preserve the original caller's result/parameter types. The wire view
    // additionally carries reports registered before an action exists.
    const legacy = !file && schema.definitions[type]['x-legacy'];
    if (legacy) {
      usesProjection = true;
      return `View extends "legacy" ? import("./types.js").${legacy} : import("./types.js").${type}`;
    }
    const localProjection = !file && projected.has(type);
    if (localProjection) usesProjection = true;
    return 'import(' + JSON.stringify(module) + ').' + type + (localProjection ? '<View>' : '');
  }
  for (const branch of operationBranches(schema)) {
    const { method, params, target } = branch.properties;
    const name = method.const;
    const [domain, verb] = name.split('.');
    const cliVerb = verb.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
    const callers = branch['x-callers'];
    const result = branch['x-result'].$ref;
    const agentCallable = callers.includes('role');
    catalog[name] = {
      description: branch.description,
      kind: branch['x-kind'],
      owner: branch['x-owner'],
      callers,
      target: target.$ref,
      params: params.$ref,
      result,
      error: schema['x-error']?.$ref,
      cli: agentCallable ? [domain, cliVerb] : null,
      mcp: agentCallable ? domain + '_' + cliVerb.replaceAll('-', '_') : null,
    };
    typeRows.push('  ' + JSON.stringify(name) + ': {',
      '    target: ' + typeName(target.$ref) + ';',
      '    params: ' + typeName(params.$ref) + ';',
      '    result: ' + typeName(result) + ';',
      '  };');
  }
  return [
    '// ' + header,
    '',
    'export const schemaFile = ' + JSON.stringify('@rawdesk/contracts/schema/' + filename) + ';',
    'export const operations = ' + JSON.stringify(catalog, null, 2) + ' as const;',
    '',
    'export interface OperationTypes' + (usesProjection ? '<' + projection + '>' : '') + ' {',
    ...typeRows,
    '}',
    '',
  ].join('\n');
}

// The round subpath points at the generated TypeScript module. Its wire-level
// cumulative counter normalization is shared by the host and budget settlement.
const roundUsage = `
const tokenKinds = ['input', 'output', 'cacheRead', 'cacheCreation'] as const;

function quantity(n: number): number {
  if (!Number.isSafeInteger(n) || n < 0) throw new RangeError('Expected a non-negative safe integer budget quantity');
  return n;
}

// A session counter epoch changes on reset. A known zero baseline can represent
// the start of a fresh session. Drivers normalize cumulative counters to TokenUsage.
export type ModelUsageSnapshot = {
  sessionEpoch: string; sourceId: string; models: Readonly<Record<string, TokenUsage>>;
};

function isZeroUsage(tokens: TokenUsage): boolean {
  const counts = Object.values(tokens);
  return counts.length > 0 && counts.every(count => count === 0);
}

export function modelSourceId(consumptionId: string, model: string) {
  return JSON.stringify(['budget.modelTotal', consumptionId, model]);
}

export function modelUsageDifferences(
  consumptionId: string, previous: ModelUsageSnapshot | undefined,
  current: ModelUsageSnapshot & { previousSourceId: string; basis: UsageBasis; sourceSequence?: number },
): UsageReading[] | undefined {
  if (!previous || previous.sessionEpoch !== current.sessionEpoch || previous.sourceId !== current.previousSourceId ||
      previous.sourceId === current.sourceId) return undefined;
  if (Object.keys(previous.models).some(model => !Object.hasOwn(current.models, model))) return undefined;
  const readings: UsageReading[] = [];
  let zeroReading: UsageReading | undefined;
  for (const [model, cumulative] of Object.entries(current.models)) {
    const before = Object.hasOwn(previous.models, model) ? previous.models[model] : undefined;
    const tokens: TokenUsage = {};
    for (const key of tokenKinds) {
      const oldCount = before ? before[key] : 0;
      const count = cumulative[key];
      if (count === undefined && before?.[key] === undefined) continue;
      if (oldCount === undefined || count === undefined || quantity(count) < quantity(oldCount)) return undefined;
      tokens[key] = count - oldCount;
    }
    if (!Object.keys(tokens).length) return undefined;
    const reading: UsageReading = { consumptionId, model, tokens, sourceId: modelSourceId(consumptionId, model),
      basis: { ...current.basis, sourceRef: JSON.stringify([previous.sourceId, current.sourceId, current.basis.sourceRef]) },
      ...(current.sourceSequence !== undefined && { sourceSequence: current.sourceSequence }) };
    if (!isZeroUsage(tokens)) readings.push(reading);
    else if (!zeroReading || model < zeroReading.model) zeroReading = reading;
  }
  if (!readings.length && zeroReading) readings.push(zeroReading);
  return readings;
}
`;

for (const filename of group === undefined ? available : [group + '.json']) {
  const name = basename(filename, '.json');
  const path = join(schemaDir, filename);
  const { schema, files } = await loadGroup(filename);
  const url = pathToFileURL(path).href;
  const unions = catalogUnions(schema);
  const uris = unions.size
    ? Object.keys(schema.definitions).filter(type => !unions.has(type)).map(type => url + '#/definitions/' + type)
    : [url + '#/definitions/'];
  const output = join(contracts, 'generated', name);
  const header = 'Generated from packages/contracts/schema/' + filename +
    ' by scripts/gen-contracts.mjs. Do not edit.';
  if (!check) await mkdir(output, { recursive: true });
  let projected;
  for (const [lang, file, rendererOptions] of [
    ['typescript', 'types.ts', { 'just-types': 'true', 'prefer-types': 'true', 'explicit-unions': 'true' }],
    ['rust', 'types.rs', { 'skip-serializing-none': 'true' }],
  ]) {
    const input = new JSONSchemaInput(new LocalSchemaStore());
    await input.addSource({ name, uris });
    const inputData = new InputData();
    inputData.addInput(input);
    const { lines } = await quicktype({
      inputData, lang, rendererOptions, combineClasses: false,
      leadingComments: [header],
    });
    const runtime = name === 'round' && lang === 'typescript' ? roundUsage : '';
    const unionTypes = [...unions].map(([type, refs]) => '\n' + renderUnion(type, refs, lang)).join('');
    let source = lines.join('\n').trimEnd() + '\n';
    if (lang === 'typescript') ({ source, projected } = projectTypes(source));
    await emit(join(output, file), source + unionTypes + runtime);
  }
  await emit(join(output, 'operations.ts'), renderOperations(schema, filename, header, projected));
  await emit(join(output, 'validate.ts'), renderValidation(schema, filename, files, header));
  await emit(join(output, 'schemas.ts'), renderSchemas(files, header));
}
