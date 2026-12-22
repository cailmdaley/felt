// The Fleet Map's world worker lays the world out and raises its land off the
// main thread. Nothing it imports at runtime may pull what draws the map into
// the inlined worker bundle.

import { readFileSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import ts from 'typescript'
import { expect, it } from 'vitest'

function runtimeSpecifiers(file: string): string[] {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest)
  const found: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause
      if (!clause?.isTypeOnly) {
        const named = clause?.namedBindings
        const allTypeNamed =
          !clause?.name &&
          named &&
          ts.isNamedImports(named) &&
          named.elements.length > 0 &&
          named.elements.every(e => e.isTypeOnly)
        if (!allTypeNamed) found.push(node.moduleSpecifier.text)
      }
    } else if (ts.isExportDeclaration(node) && !node.isTypeOnly && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.exportClause
      const allTypeNamed =
        clause &&
        ts.isNamedExports(clause) &&
        clause.elements.length > 0 &&
        clause.elements.every(e => e.isTypeOnly)
      if (!allTypeNamed) found.push(node.moduleSpecifier.text)
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments[0] && ts.isStringLiteral(node.arguments[0])) {
      found.push(node.arguments[0].text)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

it('worldWorker reaches nothing that draws', () => {
  const entry = resolve('src/map/worldWorker.ts')
  const seen = new Set<string>()
  const queue = [entry]
  const offenders: string[] = []
  while (queue.length) {
    const file = queue.pop()!
    if (seen.has(file)) continue
    seen.add(file)
    for (const spec of runtimeSpecifiers(file)) {
      if (/^three(\/|$)|\/(engine|gl|shaders|townshade|landscape|MapPage)(\.js)?$/.test(spec)) {
        offenders.push(`${relative('src', file)} imports ${spec}`)
      } else if (spec.startsWith('.')) {
        queue.push(resolve(dirname(file), spec.replace(/(\.js)?$/, '.ts')))
      }
    }
  }
  expect(seen.size).toBeGreaterThan(5)
  expect(offenders).toStrictEqual([])
})
