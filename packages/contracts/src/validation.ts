import type { AnySchemaObject, ValidateFunction } from 'ajv';
import { loadCompiler } from '#validator-compiler';
import { schemaCompiler, validatorGroup } from './validator-group.js';

export function createValidators(rootId: string, schemas: readonly AnySchemaObject[]): (ref: string) => ValidateFunction {
  const documents = new Map(schemas.map(schema => [schema.$id!, schema]));
  return validatorGroup(rootId, [...documents.keys()], id => documents.get(id), () => schemaCompiler(loadCompiler(), schemas));
}
