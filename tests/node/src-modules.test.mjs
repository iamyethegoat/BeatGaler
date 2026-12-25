import { expect, test } from 'vitest';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

// El mapa de importaciones de src/, desde sus dos páginas (index.html y share.html): sin círculos y sin archivos sueltos.
const ENTRIES = ['src/main.tsx', 'src/share/main.tsx'];
const isCode = (file) => /\.tsx?$/.test(file) && !file.endsWith('.d.ts');
const files = readdirSync('src', { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
  .map((entry) => path.join(entry.parentPath, entry.name).replaceAll('\\', '/')).filter(isCode);

function resolve(from, specifier) {
  const base = path.posix.join(path.posix.dirname(from), specifier.replace(/\?.*$/, '')).replace(/\.jsx?$/, '');
  return [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`].find((file) => isCode(file) && existsSync(file));
}

/** Lo que importa un archivo; `runtime` deja fuera los `import type`, que no existen al ejecutar. */
function importsOf(file) {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, false, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const all = new Set();
  const runtime = new Set();
  const add = (node, typeOnly) => {
    const target = node && ts.isStringLiteralLike(node) && node.text.startsWith('.') ? resolve(file, node.text) : undefined;
    if (!target) return;
    all.add(target);
    if (!typeOnly) runtime.add(target);
  };
  const visit = (node) => {
    if (ts.isImportDeclaration(node)) add(node.moduleSpecifier, node.importClause?.isTypeOnly);
    else if (ts.isExportDeclaration(node)) add(node.moduleSpecifier, node.isTypeOnly);
    else if (ts.isImportTypeNode(node)) add(node.argument.literal, true);
    else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) add(node.arguments[0], false);
    else if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'URL') add(node.arguments?.[0], false);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { all, runtime };
}

const graph = new Map(files.map((file) => [file, importsOf(file)]));

test('todo archivo de src se alcanza desde una de las dos páginas', () => {
  const seen = new Set();
  const pending = [...ENTRIES];
  while (pending.length) {
    const file = pending.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    pending.push(...graph.get(file).all);
  }
  expect(files.filter((file) => !seen.has(file)), 'archivos que nadie importa: bórralos o conéctalos').toEqual([]);
});

test('ningún archivo de src se importa a sí mismo dando un rodeo', () => {
  const state = new Map();
  const cycles = [];
  const visit = (file, trail) => {
    if (state.get(file) === 'visto') return;
    if (state.get(file) === 'abierto') { cycles.push([...trail.slice(trail.indexOf(file)), file].join(' → ')); return; }
    state.set(file, 'abierto');
    for (const next of graph.get(file).runtime) visit(next, [...trail, file]);
    state.set(file, 'visto');
  };
  for (const file of files) visit(file, []);
  expect(cycles).toEqual([]);
});
