import { TemplateValidationError } from './types.js';

export type FrontmatterValue = string | boolean | string[];

function parseQuoted(raw: string, quote: '"' | "'", file: string, location: string): string {
  if (raw.length < 2 || !raw.endsWith(quote)) {
    throw new TemplateValidationError(file, location, `字符串引号未闭合: ${raw}`);
  }
  if (quote === '"') {
    try {
      const parsed = JSON.parse(raw);
      if (typeof parsed === 'string') return parsed;
    } catch {
      throw new TemplateValidationError(file, location, `双引号字符串格式不合法: ${raw}`);
    }
  }
  return raw.slice(1, -1).replaceAll("''", "'");
}

function parseInlineArray(raw: string, file: string, location: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.map((item, index) => {
        if (typeof item !== 'string') {
          throw new TemplateValidationError(file, `${location}[${index}]`, '数组项必须是字符串');
        }
        return item;
      });
    }
  } catch (error) {
    if (error instanceof TemplateValidationError) throw error;
  }
  const inner = raw.slice(1, -1).trim();
  if (!inner) return [];
  return inner.split(',').map((part, index) => {
    const item = part.trim();
    if (!item) {
      throw new TemplateValidationError(file, `${location}[${index}]`, '数组项不能为空');
    }
    if ((item.startsWith('"') || item.startsWith("'")) && (item[0] === '"' || item[0] === "'")) {
      return parseQuoted(item, item[0], file, `${location}[${index}]`);
    }
    return item;
  });
}

function parseScalarOrInline(raw: string, file: string, location: string): FrontmatterValue {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (raw.startsWith('[')) {
    if (!raw.endsWith(']')) {
      throw new TemplateValidationError(file, location, `数组方括号未闭合: ${raw}`);
    }
    return parseInlineArray(raw, file, location);
  }
  if (raw.startsWith('"') || raw.startsWith("'")) {
    return parseQuoted(raw, raw[0] as '"' | "'", file, location);
  }
  return raw;
}

/** Parse a `---` frontmatter block and markdown body from a role definition file. */
export function parseRoleMarkdown(
  content: string,
  file: string,
): { frontmatter: Record<string, FrontmatterValue>; body: string } {
  const normalized = content.replace(/^\uFEFF/, '').replaceAll('\r\n', '\n');
  const lines = normalized.split('\n');
  if (lines[0]?.trim() !== '---') {
    throw new TemplateValidationError(file, 'frontmatter', '岗位文件必须以 --- 开头');
  }
  const endIndex = lines.findIndex((line, index) => index > 0 && line.trim() === '---');
  if (endIndex === -1) {
    throw new TemplateValidationError(file, 'frontmatter', '缺少结束的 --- 分隔行');
  }

  const frontmatter: Record<string, FrontmatterValue> = {};
  let pendingArrayKey: string | undefined;

  for (let i = 1; i < endIndex; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    if (/^-\s+/.test(trimmed)) {
      if (!pendingArrayKey) {
        throw new TemplateValidationError(file, `frontmatter.line(${i + 1})`, '列表项缺少所属字段名');
      }
      const existing = frontmatter[pendingArrayKey];
      const list = Array.isArray(existing) ? existing : [];
      const itemRaw = trimmed.slice(1).trim();
      const item = (itemRaw.startsWith('"') || itemRaw.startsWith("'"))
        ? parseQuoted(itemRaw, itemRaw[0] as '"' | "'", file, `frontmatter.${pendingArrayKey}[${list.length}]`)
        : itemRaw;
      if (!item) {
        throw new TemplateValidationError(file, `frontmatter.${pendingArrayKey}[${list.length}]`, '列表项不能为空');
      }
      list.push(item);
      frontmatter[pendingArrayKey] = list;
      continue;
    }

    pendingArrayKey = undefined;
    const colon = line.indexOf(':');
    if (colon === -1) {
      throw new TemplateValidationError(file, `frontmatter.line(${i + 1})`, `字段行缺少冒号: ${trimmed}`);
    }
    const key = line.slice(0, colon).trim();
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key)) {
      throw new TemplateValidationError(file, `frontmatter.line(${i + 1})`, `非法字段名: ${key}`);
    }
    if (Object.hasOwn(frontmatter, key)) {
      throw new TemplateValidationError(file, `frontmatter.${key}`, `重复字段: ${key}`);
    }
    const rawValue = line.slice(colon + 1).trim();
    if (!rawValue) {
      // Peek next non-empty, non-comment line to distinguish a multi-line list from empty string.
      let isList = false;
      for (let j = i + 1; j < endIndex; j++) {
        const next = lines[j]!.trim();
        if (!next || next.startsWith('#')) continue;
        isList = /^-\s+/.test(next);
        break;
      }
      if (isList) {
        frontmatter[key] = [];
        pendingArrayKey = key;
      } else {
        frontmatter[key] = '';
      }
      continue;
    }
    frontmatter[key] = parseScalarOrInline(rawValue, file, `frontmatter.${key}`);
  }

  const body = lines
    .slice(endIndex + 1)
    .join('\n')
    .replace(/^(?:\n)+/, '')
    .replace(/(?:\n)+$/, '');

  return { frontmatter, body };
}

/** Join non-empty prompt segments in the exact order and newline format of world-preset.ts. */
export function joinNonEmptyPromptParts(parts: readonly (string | undefined)[]): string | undefined {
  const present = parts.filter((part): part is string => typeof part === 'string' && part.trim().length > 0);
  return present.length > 0 ? present.join('\n') : undefined;
}
