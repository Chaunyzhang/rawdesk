import type { Ajv, AnySchema, AnySchemaObject, ValidateFunction } from 'ajv';

type SchemaReader = (file: string) => AnySchemaObject | undefined;
const definitionPrefix = '/definitions/';

// MCP reads catalog metadata without compiling the operation. Aliases and other
// JSON pointers keep Ajv's own lookup and error behavior.
function catalogSchema(root: AnySchemaObject, pointer?: string): AnySchema | undefined {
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

export function schemaCompiler(Compiler: typeof Ajv, schemas: readonly AnySchemaObject[]) {
  return new Compiler({
    schemas: [...schemas],
    keywords: ['x-error', 'x-kind', 'x-owner', 'x-callers', 'x-result'],
    strictTypes: false, // Operation branches inherit object constraints through allOf.
    validateSchema: false, // Meta-schema validity is checked by packages/contracts/test/validation/validation.test.ts; skip redundant runtime checks.
  });
}

export function validatorGroup(rootId: string, files: readonly string[], read: SchemaReader,
  compiler: () => Ajv, definitions?: ReadonlySet<string>): (ref?: string) => ValidateFunction {
  const validators = new Map<string, ValidateFunction>();
  let ajv: Ajv | undefined;

  function compile(id: string) {
    ajv ??= compiler();
    const validator = ajv.getSchema(id);
    if (!validator || '$async' in validator) throw new Error('Expected a synchronous schema at ' + id);
    return validator;
  }

  return function getValidator(ref = '#') {
    const id = ref.startsWith('#') ? rootId + ref : ref;
    const [file, pointer, extra] = id.split('#');
    const known = files.includes(file!);
    const key = known && pointer === '' && extra === undefined ? file! : id;
    const cached = validators.get(key);
    if (cached) return cached;

    // Generated object roots and their named concrete definitions can be
    // registered before even their JSON is loaded. Unknown refs still fail at lookup.
    let metadata: (() => AnySchema) | undefined;
    if (definitions && file === rootId && extra === undefined) {
      if (key === rootId) metadata = () => read(file)!;
      else if (pointer?.startsWith(definitionPrefix)) {
        const name = pointer.slice(definitionPrefix.length);
        if (definitions.has(name)) metadata = () => read(file)!.definitions![name]!;
      }
    }
    if (!metadata) {
      if (!known) throw new Error('Expected a synchronous schema at ' + id);
      const document = extra === undefined && read(file!);
      const schema = document ? catalogSchema(document, pointer) : undefined;
      if (schema === undefined || (typeof schema === 'object' && (schema.$ref || schema.$async))) return compile(id);
      metadata = () => schema;
    }
    let compiled: ValidateFunction | undefined;
    const resolve = () => compiled ??= compile(id);
    const validate = ((data: unknown, context?: Parameters<ValidateFunction>[1]) => {
      const check = resolve();
      const accepted = check(data, context);
      validate.errors = check.errors ?? null;
      return accepted;
    }) as ValidateFunction;
    validate.errors = null;
    const storeSchema = (value: AnySchema) => {
      Object.defineProperty(validate, 'schema', { value, enumerable: true, writable: true, configurable: true });
      return value;
    };
    Object.defineProperties(validate, {
      schema: { get: () => storeSchema(metadata()), set: storeSchema, enumerable: true, configurable: true },
      schemaEnv: { get: () => resolve().schemaEnv, enumerable: true },
    });
    validators.set(key, validate);
    return validate;
  };
}
