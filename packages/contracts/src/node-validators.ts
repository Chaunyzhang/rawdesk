import { createRequire } from 'node:module';
import type { AnySchemaObject } from 'ajv';
import { schemaCompiler, validatorGroup } from './validator-group.js';

const require = createRequire(import.meta.url);
const read = (file: string): AnySchemaObject => require('../schema/' + file);

export const loadCompiler = () => (require('ajv') as typeof import('ajv')).Ajv;

export function createGroupValidators(rootId: string, schemaFiles: readonly string[], definitions: readonly string[]) {
  // Only generated filenames reach read(). The Node module cache shares the
  // documents across groups while each group compiles its own reachable set.
  return validatorGroup(rootId, schemaFiles, read, () => schemaCompiler(loadCompiler(), schemaFiles.map(read)), new Set(definitions));
}
