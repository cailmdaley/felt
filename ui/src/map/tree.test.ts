import { describe, expect, it } from 'vitest'
import { mapTerrainFixture } from '../../harness/map-fixtures.js'
import {
  TREE_FLAG_DECISION,
  TREE_FLAG_DIRECTORY,
  TREE_FLAG_FIBER,
  TREE_FLAG_THREAD,
  ancestorsOf,
  buildFiberTree,
  citerDoublings,
  isInside,
  parseTreeRows,
} from './tree.js'
import type { TreeRow } from './types.js'

describe('map/tree', () => {
  it('reconstructs paths (including virtual continent roots with leading /), masses, doublings, and DFS pre/post intervals', () => {
    const rows: TreeRow[] = [
      [-1, 'guild', 'Guild', '', 0, '', TREE_FLAG_DIRECTORY, 0, 0, 12],
      [0, '/roles', 'Roles', '01J00000000000000000000001', 2, 'open', TREE_FLAG_FIBER | TREE_FLAG_DIRECTORY, 0.4, 20000, 9],
      [1, 'archivist', 'Archivist', '01J00000000000000000000002', 7, 'open', TREE_FLAG_FIBER | TREE_FLAG_THREAD, 0.8, 20010],
      [1, 'charter', 'Charter', '01J00000000000000000000003', 3, 'closed', TREE_FLAG_FIBER | TREE_FLAG_DECISION, 0.2, 20005],
      [0, '/practices', 'Practices', '', 0, '', TREE_FLAG_DIRECTORY, 0, 0, 3],
      [4, 'notes', 'Notes', '01J00000000000000000000004', 0, 'open', TREE_FLAG_FIBER, 1.0, 20020],
    ]

    const tree = parseTreeRows(rows)
    expect(tree.roots).toStrictEqual([0])

    const guild = tree.byId.get('guild')!
    const roles = tree.byId.get('roles')!
    const archivist = tree.byId.get('roles/archivist')!
    const charter = tree.byId.get('roles/charter')!
    const practices = tree.byId.get('practices')!
    const notes = tree.byId.get('practices/notes')!

    expect([guild, roles, archivist, charter, practices, notes].every(Boolean)).toBe(true)
    expect(guild.mass).toBe(4) // roles (index fiber) + archivist + charter + notes; virtual practices does not count itself
    expect(roles.mass).toBe(3)
    expect(practices.mass).toBe(1)
    expect(practices.born).toBe(notes.born) // virtual directory inherits earliest descendant birth
    expect(practices.hasUid).toBe(false)
    expect(practices.uid).toBe(notes.uid) // uid-less directory falls back to eldest descendant fiber's uid
    expect(roles.citers).toBe(2)
    expect(roles.subtreeCiters).toBe(9)
    expect(archivist.doublings).toBe(citerDoublings(7)) // floor(log2(8)) = 3
    expect(archivist.isThread).toBe(true)
    expect(charter.isDecision).toBe(true)

    expect(isInside(archivist, roles)).toBe(true)
    expect(isInside(archivist, guild)).toBe(true)
    expect(isInside(notes, roles)).toBe(false)
    expect(isInside(roles, archivist)).toBe(false)
    expect(ancestorsOf(tree, archivist).map(n => n.id)).toStrictEqual(['guild', 'roles', 'roles/archivist'])
  })

  it('falls back to continents, areas, cities, and fiberItems when bundle.tree is absent', () => {
    const bundle = mapTerrainFixture()
    const tree = buildFiberTree(bundle)
    expect(tree.roots.length).toBe(bundle.continents.length)
    const catalog = tree.byId.get('meridian/catalog')!
    expect(catalog.mass).toBe(190)
    expect(catalog.subtreeCiters).toBe(520)
    const audit = tree.byId.get('meridian/catalog/mask-audit')!
    expect(audit.isThread).toBe(true)
    expect(isInside(audit, catalog)).toBe(true)
  })
})
