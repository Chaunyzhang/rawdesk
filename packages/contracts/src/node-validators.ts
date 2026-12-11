import { createRequire } from 'node:module';
import type { Ajv, AnySchemaObject } from 'ajv';
import { schemaCompiler, validatorGroup } from './validator-group.js';

const require = createRequire(import.meta.url);
const read = (file: string): AnySchemaObject => require('../schema/' + file);

export const loadCompiler = () => (require('ajv') as typeof import('ajv')).Ajv;

let sharedAjv: Ajv | undefined;
const registeredFiles = new Set<string>();

export function createGroupValidators(rootId: string, schemaFiles: readonly string[], definitions: readonly string[]) {
  // Only generated filenames reach read(). The Node module cache shares the
  // documents across groups while one Ajv instance compiles shared schemas once.
  return validatorGroup(rootId, schemaFiles, read, () => {
    const Compiler = loadCompiler();
    if (!sharedAjv) sharedAjv = schemaCompiler(Compiler, []);
    for (const file of schemaFiles) {
      if (!registeredFiles.has(file)) {
        registeredFiles.add(file);
        sharedAjv.addSchema(read(file));
      }
    }
    return sharedAjv;
  }, new Set(definitions));
}
