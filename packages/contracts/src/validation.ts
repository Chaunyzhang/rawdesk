import { Ajv, type AnySchema, type AnySchemaObject, type ValidateFunction } from 'ajv';

// Roots, named definitions and operation branches are used when building the
// command catalog and MCP tools. Their schema metadata is available immediately.
function catalogSchema(documents: ReadonlyMap<string, AnySchemaObject>, ref: string): AnySchema | undefined {
  const [file, pointer, extra] = ref.split('#');
  const root = documents.get(file!);
  if (!root || extra !== undefined) return;
  if (!pointer) return root;

  const definition = /^\/definitions\/([^/%]+)$/.exec(pointer);
  if (definition) {
    const key = definition[1]!.replaceAll('~1', '/').replaceAll('~0', '~');
    if (root.definitions && Object.hasOwn(root.definitions, key)) return root.definitions[key];
    return;
  }
  const branch = /^\/allOf\/(0|[1-9]\d*)\/oneOf\/(0|[1-9]\d*)$/.exec(pointer);
  if (branch) return root.allOf?.[Number(branch[1])]?.oneOf?.[Number(branch[2])];
}

export function createValidators(rootId: string, schemas: readonly AnySchemaObject[]): (ref: string) => ValidateFunction {
  const documents = new Map(schemas.map(schema => [schema.$id!, schema]));
  const validators = new Map<string, ValidateFunction>();
  let ajv: Ajv | undefined;

  function compile(id: string) {
    ajv ??= new Ajv({
      schemas: [...schemas],
      keywords: ['x-error', 'x-kind', 'x-owner', 'x-callers', 'x-result', 'x-legacy'],
      strictTypes: false, // Operation branches inherit object constraints through allOf.
    });
    const validator = ajv.getSchema(id);
    if (!validator || '$async' in validator) throw new Error('Expected a synchronous schema at ' + id);
    return validator;
  }

  return function getValidator(ref: string): ValidateFunction {
    const id = ref.startsWith('#') ? rootId + ref : ref;
    const key = id.endsWith('#') && documents.has(id.slice(0, -1)) ? id.slice(0, -1) : id;
    const cached = validators.get(key);
    if (cached) return cached;

    const schema = catalogSchema(documents, key);
    // Ajv supplies the metadata for aliases and handles other pointers.
    if (schema === undefined || (typeof schema === 'object' && (schema.$ref || schema.$async))) return compile(id);
    let compiled: ValidateFunction | undefined;
    const resolve = () => compiled ??= compile(id);
    const validate = ((data: unknown, context?: Parameters<ValidateFunction>[1]) => {
      const check = resolve();
      const accepted = check(data, context);
      validate.errors = check.errors ?? null;
      return accepted;
    }) as ValidateFunction;
    validate.errors = null;
    validate.schema = schema;
    Object.defineProperty(validate, 'schemaEnv', { get: () => resolve().schemaEnv, enumerable: true });
    validators.set(key, validate);
    return validate;
  };
}
