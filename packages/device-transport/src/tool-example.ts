import { createValidators } from '@rawdesk/contracts/validation';

type Schema = Parameters<typeof createValidators>[1][number];
type Fields = Record<string, unknown>;

const examples = new WeakMap<Schema, { method: string | undefined; result: Fields | undefined }>();

// Sample the advertised schema. Never borrow values from a session or previous
// command. Only the host knows the built-in method, including its conditional fields.
export function toolInputExample(root: Schema, method?: string): Fields | undefined {
  if (!root || typeof root !== 'object') return;
  const cached = examples.get(root);
  if (cached && cached.method === method) return cached.result;
  let remaining = 512;
  function sample(schema: Schema, key: string, refs: string[]): unknown {
    if (--remaining < 0) return;
    if (typeof schema.$ref === 'string') {
      const ref = schema.$ref;
      if (!ref.startsWith('#/') || refs.includes(ref)) return;
      const target = ref.slice(2).split('/').reduce((node, part) => {
        const field = part.replaceAll('~1', '/').replaceAll('~0', '~');
        return node && Object.hasOwn(node, field) ? node[field] : undefined;
      }, root);
      return target && sample(target, key, [...refs, ref]);
    }
    if (Object.hasOwn(schema, 'const')) return schema.const;
    if (schema.enum) {
      // A role needs no node-only flags and is a valid subject for settings.
      return key === 'kind' && schema.enum.includes('node') && schema.enum.includes('role') ? 'role' : schema.enum[0];
    }
    if (schema.oneOf || schema.anyOf) {
      const { oneOf, anyOf, ...base } = schema;
      const options = (oneOf ?? anyOf) as Schema[];
      const candidates = options.map(option => sample({
        ...base, ...option, properties: { ...base.properties, ...option.properties },
        required: [...new Set<string>([...(base.required ?? []), ...(option.required ?? [])])],
      }, key, refs)).filter(value => value !== undefined);
      // Prefer the native local file and event forms to a worktree or a deadline.
      if (key === 'params' || key === 'condition') {
        const local = candidates.find(value => value && typeof value === 'object' &&
          ('executionFile' in value || ('kind' in value && value.kind === 'delivery')));
        if (local) return local;
      }
      return candidates.sort((a, b) => JSON.stringify(a).length - JSON.stringify(b).length)[0];
    }
    switch (schema.type) {
      case 'boolean': return false;
      case 'null': return null;
      case 'number':
      case 'integer': return key === 'expectedVersion' && method === 'assignments.claim' ? 1 : schema.minimum ?? 0;
      case 'string':
        if (schema.pattern?.includes('{64}')) return '0'.repeat(64);
        if (key === 'url') return 'https://example.org/';
        if (key === 'localTime') return '2030-01-01T09:00';
        if (key === 'timeZone') return 'UTC';
        if (key === 'bytesBase64') return 'YQ==';
        return schema.pattern ? key : '<' + key + '>';
      case 'array': {
        const count = schema.minItems ?? (key === 'recipients' ? 1 : 0);
        if (count > 8) return;
        const items = Array.from({ length: count }, () => sample(schema.items, key, refs));
        return items.includes(undefined) ? undefined : items;
      }
      default: {
        const entries: [string, unknown][] = [];
        const fields = new Set<string>(schema.required ?? []);
        for (const field of Object.keys(schema.properties ?? {})) {
          if (fields.size >= (schema.minProperties ?? 0)) break;
          fields.add(field);
        }
        for (const field of fields) {
          const value = sample(schema.properties?.[field] ?? {}, field, refs);
          if (value === undefined) return;
          entries.push([field, value]);
        }
        return Object.fromEntries(entries);
      }
    }
  }

  // Plugin schemas may require patterns or conditional constraints we cannot
  // synthesize. Omit the example in that case, keeping discovery usable.
  let result: Fields | undefined;
  try {
    // A generic todo lacks the evidence required to accept a delivery.
    const value = method === 'assignments.putTodo' ? { expectedVersion: 0, params: {
      assignmentId: '<assignmentId>', todoId: 'accept:<deliveryId>', title: '验收', status: 'accepted', acceptance: '<验收依据>',
    } } : sample(root, '', []);
    if (value && typeof value === 'object' && !Array.isArray(value) && JSON.stringify(value).length <= 1024) {
      const id = 'example.json';
      const validate = createValidators(id, [{ ...root, $id: id }])('#');
      if (validate(value)) result = value as Fields;
    }
  } catch {
    // Unsupported schema. Never publish an unchecked example.
  }
  examples.set(root, { method, result });
  return result;
}
