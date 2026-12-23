import { describe, expect, it } from 'vitest'
import { parseCompositeFeed } from '../board/KanbanComposite'
import { deriveHosts, deriveProjects, startingAt } from './projectModel'

const feed = parseCompositeFeed({
  host: 'recorder', origins: { recorder: { kind: 'local' }, scribe: { kind: 'remote' } }, fibers: [],
})

describe('project host browser capabilities', () => {
  it('carries each host browser capability independently through the store registry', () => {
    for (const localCapable of [true, false]) {
      const model = deriveProjects(feed, {
        host: 'recorder', origins: {
          recorder: { kind: 'local', projects: ['/desk'], browser_capable: localCapable },
          scribe: { kind: 'remote', display: 'Scribe', projects: ['/science'], browser_capable: !localCapable },
        },
      })
      expect(model.hosts.map(({ id, browserCapable }) => ({ id, browserCapable }))).toEqual([
        { id: 'local', browserCapable: localCapable }, { id: 'scribe', browserCapable: !localCapable },
      ])
      expect(model.projects.map(({ path, originId }) => ({ path, originId }))).toEqual([
        { path: '/desk', originId: 'local' }, { path: '/science', originId: 'scribe' },
      ])
    }
  })

  it('requires explicit boolean true and fails closed for feed-only and fallback hosts', () => {
    for (const value of [undefined, null, false, 'true', 1, {}, []]) {
      const model = deriveProjects(feed, {
        host: 'recorder', origins: {
          recorder: { kind: 'local', browser_capable: value },
          scribe: { kind: 'remote', browser_capable: value },
        },
      })
      expect(model.hosts.map((host) => host.browserCapable)).toEqual([false, false])
    }
    expect(deriveProjects(feed).hosts.map((host) => host.browserCapable)).toEqual([false, false])
    expect(deriveHosts({}, 'recorder', {})).toEqual([
      { id: 'local', label: 'recorder', isLocal: true, nativeFolderPicker: false, browserCapable: false },
    ])
  })
})

describe('where a form opens when its caller names a place', () => {
  const model = deriveProjects(feed, {
    host: 'recorder', origins: {
      recorder: { kind: 'local', projects: ['/desk', '/lab'] },
      scribe: { kind: 'remote', display: 'Scribe', projects: ['/science'] },
    },
  })
  const at = (host?: string, projectDir?: string) => {
    const { projects, selection } = startingAt(model, { host, projectDir })
    const project = projects.find((p) => p.id === selection?.projectId)
    return { count: projects.length, host: selection?.hostId, on: project?.originId, path: project?.path }
  }

  it('finds the daemon’s own host by its name, and a remote by its id', () => {
    expect(at('recorder', '/lab/')).toEqual({ count: 3, host: 'local', on: 'local', path: '/lab' })
    expect(at('scribe', '/science')).toEqual({ count: 3, host: 'scribe', on: 'scribe', path: '/science' })
  })

  it('offers a directory its host does not list, and only a host where no directory is named', () => {
    expect(at('scribe', '/elsewhere/deep')).toEqual({ count: 4, host: 'scribe', on: 'scribe', path: '/elsewhere/deep' })
    expect(at('scribe')).toEqual({ count: 3, host: 'scribe', on: undefined, path: undefined })
  })

  it('leaves the form on its own default for a host the fleet lacks', () => {
    expect(startingAt(model, { host: 'gone', projectDir: '/desk' })).toEqual({ projects: model.projects })
    expect(startingAt(model)).toEqual({ projects: model.projects })
  })
})
