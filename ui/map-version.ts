import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

function collectTsFiles(root: string, prefix = ''): string[] {
  const out: string[] = []
  for (const entry of readdirSync(root + prefix, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) out.push(...collectTsFiles(root, rel))
    else if (entry.name.endsWith('.ts') && !entry.name.includes('.test.')) out.push(rel)
  }
  return out
}

/**
 * A hash of the map's source (`src/map`, tests aside): the version of the world
 * cache the browser keeps, so continents and landmasses built by other code are
 * never read back. Builds define it as `__MAP_CODE_VERSION__`.
 */
export function mapCodeVersion(): string {
  const dir = fileURLToPath(new URL('./src/map/', import.meta.url))
  const hash = createHash('sha256')
  for (const rel of collectTsFiles(dir)) {
    hash.update(rel).update('\0').update(readFileSync(dir + rel)).update('\0')
  }
  return hash.digest('hex').slice(0, 16)
}
