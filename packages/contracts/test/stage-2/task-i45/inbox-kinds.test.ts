import { globSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { expect, it } from 'vitest';
import ownerSchema from '../../../schema/owner.json' with { type: 'json' };

const root = fileURLToPath(new URL('../../../../../', import.meta.url));

it('lists every inbox kind produced by the engine and its domains', () => {
  const sources = globSync(['apps/*/src/**/*.ts', 'packages/**/src/**/*.ts'], {
    cwd: root, exclude: ['**/node_modules/**', '**/target/**'],
  }).map(file => root + file);
  const program = ts.createProgram(sources, {
    target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.NodeNext, skipLibCheck: true, strict: true,
  });
  const checker = program.getTypeChecker();
  const kinds = new Set<string>();

  function values(expression: ts.Expression): string[] {
    if (ts.isConditionalExpression(expression)) return [...values(expression.whenTrue), ...values(expression.whenFalse)];
    if (ts.isBinaryExpression(expression) && expression.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      return values(expression.left).flatMap(prefix => values(expression.right).map(suffix => prefix + suffix));
    }
    const type = checker.getTypeAtLocation(expression);
    return (type.isUnion() ? type.types : [type]).map(member => {
      if (!member.isStringLiteral()) throw new Error('Inbox kind cannot be enumerated: ' + expression.getText());
      return member.value;
    });
  }

  function collect(node: ts.Node) {
    if (ts.isObjectLiteralExpression(node)) {
      // Each producer supplies an item identity, body and kind, including
      // producers that spread their scope and source fields into the item.
      const fields = new Map(node.properties.flatMap(field =>
        field.name && ts.isIdentifier(field.name) ? [[field.name.text, field] as const] : []));
      const kind = fields.get('kind');
      if (kind && !fields.has('category') && fields.has('itemId') && fields.has('body') && (fields.has('visibility') || fields.has('sourceRole'))) {
        if (ts.isPropertyAssignment(kind)) {
          values(kind.initializer).forEach(value => kinds.add(value));
        } else if (ts.isShorthandPropertyAssignment(kind)) {
          const binding = checker.getShorthandAssignmentValueSymbol(kind)?.valueDeclaration;
          // A for-of binding has no initializer. Its literal union is available at the use site.
          const expression = binding && ts.isVariableDeclaration(binding) && binding.initializer
            ? binding.initializer : kind.name;
          values(expression).forEach(value => kinds.add(value));
        }
      }
    }
    ts.forEachChild(node, collect);
  }

  for (const file of sources) collect(program.getSourceFile(file)!);
  expect([...kinds].sort()).toEqual([...ownerSchema.definitions.InboxItem.properties.kind.examples].sort());
});
