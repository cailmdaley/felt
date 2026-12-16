/**
 * Stores and Projects — one component, because they are the same shape and
 * almost none of the same thing.
 *
 * Both are flat lists of absolute paths on one host, so both get the same
 * surface: a row per path with a way to drop it, a way to add one, and the
 * file underneath. What differs is what a path MEANS, which is the whole
 * reason `stores.json` and `projects.json` are two files rather than one:
 *
 *   - a **store** is where the daemon enumerates fibers. On macOS it is kept
 *     clear of `~/Documents` so polling never touches TCC-protected paths.
 *   - a **project** is a checkout a human can file new work into, and those
 *     live in exactly the protected places the poll list stays out of.
 *
 * Conflating them drags polling into Full-Disk-Access territory, which is the
 * bug the split exists to prevent — so this component never offers to copy a
 * path from one list to the other, however convenient that would look.
 *
 * Adding differs too, and it is the more consequential difference. Registering
 * a **project** initializes its `.felt/` if it has none: that call creates
 * something on the host's disk, and it is the only one on this page that does.
 * Adding a **store** only writes the list — a directory with no `.felt/` in it
 * is simply a store with no fibers, which the poller reads as empty rather
 * than as an error.
 *
 * ## Where the rows come from, and why not from the feed
 *
 * The list is read from the OWNING HOST, through `GET /api/v1/config/:id`, not
 * from the origins feed the sheet already holds. The feed is a hub's cache,
 * and for a remote it has not heard from it reports an empty list — which is
 * indistinguishable, there, from a host that genuinely has none. Every write
 * here is a whole-list REPLACE, so seeding from that empty list and pressing
 * Add would have persisted a single row over that host's entire registry. A
 * live read cannot say "empty" about a host that never answered: it either
 * works or it fails, and a failure renders as a failure.
 *
 * Each save carries the digest that came with the list it is editing, so two
 * people editing one host's list cannot silently drop each other's rows.
 */

import type { JSX } from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'

import { FileEditor } from './FileEditor'
import { useSettingsDraft } from './SettingsDraftContext'
import {
  addProject,
  chooseFolder,
  CONFIG_FILENAME,
  loadConfigFile,
  saveProjects,
  saveStores,
  type ConfigFileSummary,
  type SettingsHost,
} from './settingsApi'

type PathListKind = 'stores' | 'projects'

export interface PathListSectionProps {
  shuttleBase: string
  host: SettingsHost
  kind: PathListKind
  /** This file's row from the config index — for the environment-override warning. */
  summary: ConfigFileSummary | undefined
  /** The host's lists were rewritten; the page should refetch its origins. */
  onChanged: () => void
}

const COPY: Record<
  PathListKind,
  { lede: JSX.Element; addLabel: string; empty: string }
> = {
  stores: {
    lede: (
      <>
        Where this daemon reads fibers. Add a directory containing <code>.felt/</code>; linked
        projects are read automatically. Anyone who can write to a store that{' '}
        <strong>starts work</strong> can launch agents on this host, so leave that off for a store
        shared beyond people you trust.
      </>
    ),
    addLabel: 'Add a store',
    empty: 'No stores configured — this daemon polls nothing and dispatches nothing.',
  },
  projects: {
    lede: (
      <>
        Where <strong>Stash and Capture</strong> can create work. Adding a project creates{' '}
        <code>.felt/</code> if needed. This list is separate from the stores the daemon polls.
      </>
    ),
    addLabel: 'Add a project',
    empty:
      'No projects registered — the pickers fall back to deriving candidates from the store registry and the cards on the board.',
  },
}

/** The list as the owning host holds it, with the digest that guards a replace. */
interface Loaded {
  paths: string[]
  /** Stores only: listed, and their notes start no work. */
  notesOnly: string[]
  /** Stores only: reached through a mount and not listed. */
  mounted: string[]
  digest: string | null
  override: ConfigFileSummary['env_override']
}

interface StoreRow {
  path: string
  startsWork: boolean
  listed: boolean
}

export function PathListSection({
  shuttleBase,
  host,
  kind,
  summary,
  onChanged,
}: PathListSectionProps): JSX.Element {
  const [loaded, setLoaded] = useState<Loaded | null>(null)
  const [typed, setTyped] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const [fileToken, setFileToken] = useState(0)
  useSettingsDraft(`${kind}-form`, typed.trim() !== '', busy)

  const read = useCallback(
    (keepNote = false): Promise<void> => {
      if (!keepNote) setNote(null)
      setError(null)
      return loadConfigFile(shuttleBase, host, kind)
        .then((file) => {
          setLoaded({ paths: file.entries ?? [], notesOnly: file.notes_only ?? [], mounted: file.mounted ?? [], digest: file.digest ?? null, override: file.env_override })
        })
        .catch((err: Error) => {
          setLoaded(null)
          setError(err.message)
        })
    },
    [shuttleBase, host, kind],
  )

  // Mount, and every host or section switch. The list is dropped to null
  // BEFORE the new read is issued, so a slow answer can never paint one host's
  // paths under another host's name — the state this page must never reach.
  const readRef = useRef(read)
  readRef.current = read
  useEffect(() => {
    setLoaded(null)
    setTyped('')
    setNote(null)
    void readRef.current()
  }, [shuttleBase, host.origin, kind])

  const paths = loaded?.paths ?? []
  const notesOnly = loaded?.notesOnly ?? []

  const persist = async (next: string[], nextNotesOnly = notesOnly): Promise<boolean> => {
    if (busy || !loaded) return false
    setBusy(true)
    setError(null)
    setNote(null)
    try {
      if (kind === 'stores') await saveStores(shuttleBase, host, next, nextNotesOnly, loaded.digest)
      else await saveProjects(shuttleBase, host, next, loaded.digest)
      await read()
      setFileToken((n) => n + 1)
      onChanged()
      return true
    } catch (err) {
      setError((err as Error).message)
      return false
    } finally {
      setBusy(false)
    }
  }

  const add = async (raw: string): Promise<void> => {
    const path = raw.trim()
    if (!path || !loaded) return
    if (paths.includes(path) || notesOnly.includes(path)) {
      setError(`${path} is already on the list.`)
      return
    }
    if (kind === 'stores') {
      if (await persist([...paths, path])) setTyped('')
      return
    }
    // Projects go through the endpoint that also creates the store, so the
    // answer can say whether it made one — a fact worth reporting, since it is
    // the only thing this page writes to disk that is not a config file.
    if (busy) return
    setBusy(true)
    setError(null)
    setNote(null)
    try {
      const result = await addProject(shuttleBase, host, path)
      setTyped('')
      // The note is set BEFORE the refresh and survives it. It is the
      // confirmation for the only call here that creates anything on disk, and
      // a refresh that cleared it would make it flash and vanish.
      if (result.initialized) setNote(`Initialized a new felt store at ${result.path}.`)
      else if (!result.registered) setNote(`${result.path} was already registered.`)
      await read(true)
      setFileToken((n) => n + 1)
      onChanged()
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const pick = async (): Promise<void> => {
    if (busy) return
    setError(null)
    setNote(null)
    setBusy(true)
    try {
      const result = await chooseFolder(shuttleBase, host)
      if (result.path) {
        setBusy(false)
        await add(result.path)
        return
      }
      // No path, no error. The dialog was dismissed — or it never opened, which
      // every mechanism reports the same way a dismissal looks. Say so rather
      // than answer a long wait with silence.
      setNote(
        host.isLocal
          ? 'No folder chosen.'
          : `No folder came back from ${host.label}. Either someone dismissed it there, or that host could not raise a dialog — type the path instead.`,
      )
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const copy = COPY[kind]
  const filename = CONFIG_FILENAME[kind]

  // Read the override with the list itself, so controls never briefly offer
  // a write while the separate config index is still loading.
  const overridden = loaded ? loaded.override : summary?.env_override ?? null
  const frozen = busy || overridden !== null || loaded === null

  // The file's rows, and for stores whether each one's notes may start work. A
  // store the daemon reaches only through a mount is shown unticked below them:
  // ticking it lists it. Under an environment override the file is inactive and
  // the mounts belong to another list, so only the file's rows are drawn.
  const rows: StoreRow[] = [
    ...paths.map((path) => ({ path, startsWork: true, listed: true })),
    ...notesOnly.map((path) => ({ path, startsWork: false, listed: true })),
    ...(overridden ? [] : loaded?.mounted ?? []).map((path) => ({ path, startsWork: false, listed: false })),
  ]
  const listed = paths.length + notesOnly.length

  const setStartsWork = (path: string, startsWork: boolean): void => {
    const others = paths.filter((p) => p !== path)
    const rest = notesOnly.filter((p) => p !== path)
    void (startsWork ? persist([...others, path], rest) : persist(others, [...rest, path]))
  }

  return (
    <>
      <p className="set-lede">{copy.lede}</p>

      {overridden && (
        <div className="set-notice" role="status">
          <strong>Managed by {overridden.var}</strong>
          <p>Using <span className="set-mono">{overridden.value}</span>.</p>
          <p>To edit this list here, remove <span className="set-mono">{overridden.var}</span> from
            this host’s daemon startup configuration and restart it with the same paths in{' '}
            <span className="set-mono">{filename}</span>.</p>
          <p>The saved file below is inactive.</p>
        </div>
      )}

      {loaded === null && !error && <div className="set-empty">Reading…</div>}

      {loaded !== null && listed > 0 && (
        <div className="set-section-label">
          {listed} {kind === 'stores' ? 'store' : 'project'}
          {listed === 1 ? '' : 's'}{overridden ? ' saved · inactive' : ' configured'}
        </div>
      )}

      {loaded !== null &&
        (rows.length === 0 ? (
          <div className="set-empty">{overridden ? `No paths saved in ${filename}. The environment setting above is active.` : copy.empty}</div>
        ) : (
          <ul className="set-list">
            {rows.map(({ path, startsWork, listed: inFile }) => (
              <li className="set-row" key={path}>
                <span className="set-row-main">
                  <span className="set-row-path">{path}</span>
                  {!inFile && <span className="set-row-note">Reached through a mount; tick to list it.</span>}
                  {inFile && listed === 1 && !overridden && (
                    <span className="set-row-note">
                      {kind === 'stores' ? 'Removing this stops polling these fibers.' : 'Removing this restores the default project choices.'}
                    </span>
                  )}
                </span>
                {kind === 'stores' && (
                  <label className="set-row-mark">
                    <input
                      type="checkbox"
                      checked={startsWork}
                      disabled={frozen}
                      aria-label={`Notes in ${path} start work`}
                      onChange={(e) => setStartsWork(path, e.target.checked)}
                    />
                    starts work
                  </label>
                )}
                {!overridden && inFile && (
                  <button
                    type="button"
                    className="set-btn set-btn-drop"
                    disabled={frozen}
                    title={`Remove ${path} from the list`}
                    aria-label={`Remove ${path}`}
                    onClick={() => void persist(paths.filter((p) => p !== path), notesOnly.filter((p) => p !== path))}
                  >
                    ✕
                  </button>
                )}
              </li>
            ))}
          </ul>
        ))}

      {/* Nothing to add to a list that could not be read. A disabled form under
          "this host has no settings API" is furniture, not an affordance. */}
      {!overridden && loaded !== null && (
        <>
          <div className="set-section-label">{copy.addLabel}</div>
          <div className="set-actions">
            <input
              className="set-input"
              style={{ flex: '1 1 16rem', minWidth: 0 }}
              placeholder="/absolute/path/on/this/host"
              value={typed}
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              disabled={frozen}
              onChange={(e) => setTyped(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  void add(typed)
                }
              }}
              aria-label={copy.addLabel}
            />
            <button
              type="button"
              className="set-btn set-btn-primary"
              disabled={frozen || typed.trim() === ''}
              onClick={() => void add(typed)}
            >
              Add
            </button>
            {host.nativeFolderPicker && (
              <button
                type="button"
                className="set-btn"
                disabled={frozen}
                title={
                  host.isLocal
                    ? undefined
                    : `Opens a folder dialog on ${host.label}, and waits for someone there to answer it`
                }
                onClick={() => void pick()}
              >
                Browse…
              </button>
            )}
          </div>
          {!host.isLocal && (
            <p className="set-row-note" style={{ marginTop: '6px' }}>
              Type the path as it exists on {host.label}.
              {host.nativeFolderPicker
                ? ' Browse raises a dialog on that machine’s own desktop and waits for someone there to answer it.'
                : ' That host reports no folder dialog, so there is nothing to browse with.'}
            </p>
          )}
        </>
      )}

      {note && <div className="set-said">{note}</div>}
      {error && (
        <div className="set-error" role="alert">
          {error}
        </div>
      )}

      <FileEditor
        shuttleBase={shuttleBase}
        host={host}
        id={kind}
        reloadToken={fileToken}
        readOnlyReason={overridden ? `${overridden.var} overrides this file. Change the daemon startup configuration to enable editing.` : undefined}
        onSaved={() => {
          void read()
          onChanged()
        }}
      />
    </>
  )
}
