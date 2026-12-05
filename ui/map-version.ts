import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/**
 * A hash of the map's source (`src/map`, tests aside): the version of the world
 * cache the browser keeps, so continents and landmasses built by other code are
 * never read back. Builds define it as `__MAP_CODE_VERSION__`.
 */
export function mapCodeVersion(): string {
  const dir = fileURLToPath(new URL('./src/map/', import.meta.url))
  const hash = createHash('sha256')
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith('.ts') || name.includes('.test.')) continue
    hash.update(name).update(readFileSync(dir + name))
  }
  return hash.digest('hex').slice(0, 16)
}
