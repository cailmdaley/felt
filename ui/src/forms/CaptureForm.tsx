/**
 * CaptureForm — chat-first "new idea" capture for the kanban.
 *
 * The `✶` button in the kanban header opens this dialog. The user speaks/types
 * a free-form yap, picks a project and optionally an agent, and Submit POSTs to
 * the Shuttle daemon's `POST /api/v1/capture`. The daemon spawns a *background*
 * session that crystallizes the yap into a fiber and claims itself — the card
 * shows up on the board organically later; there is no optimistic placeholder.
 *
 * Contrast with StashForm: stash files the fiber directly (title, slug, shuttle
 * block — you do the structuring); capture hands raw thought to a session that
 * does the structuring for you.
 *
 * Standalone-UI note: `shuttleBase` defaults to `''` (relative), so the form
 * talks to its own daemon same-origin (dev: through the Vite proxy). Capture is
 * owner-routed at the daemon — `origin` forwards to the owning host — so the
 * project picker offers remote projects too.
 *
 * A caller that already knows some of the work opens the form with it filled in
 * ({@link CaptureStart}): the Fleet Map's place, host and words, say. All the
 * form's controls stay as they are, for the human to change.
 *
 * Built on AppDialog, which owns focus, Escape and the modal layer.
 * Cmd/Ctrl+Enter submits. The column, the control row, the session and
 * `--chrome` controls and the footer are formKit's, shared with StashForm;
 * the yap (17px, the one field the dialog exists for) is Capture's own.
 */

import type { JSX } from 'react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { AppDialog } from './AppDialog'
import { injectStyles } from './injectStyles'
import {
  captureOutcome,
  captureRequestBody,
  type CaptureResponseData,
} from './captureApi'
import { HumanMessageIds } from '../board/humanMessageId'
import { daemonErrorMessage, daemonFetch } from '../board/daemonApi'
import { conversationDevice } from '../board/conversationOpening'
import { isMobileViewport } from '../board/mobile'
import { agentGroups, agentLabel, resolveEffort, unsetAgent, type AgentEntry } from './agents'
import { useAgentRegistry } from './useAgentRegistry'
import type { Host, HostAndProject, Project } from './projectModel'
import { AddProjectPath, useProjectSelection } from './ProjectPicker'
import {
  ChromeFlag,
  EffortField,
  Field,
  FormError,
  FormFoot,
  HostProjectFields,
  injectFormKitStyles,
} from './formKit'

/**
 * Shown until the registry answers, and kept when it cannot. The live list
 * comes from /api/v1/agents (constraint metadata included), so effort stays
 * disabled and --chrome stays hidden on the fallback.
 */
const FALLBACK_AGENTS: AgentEntry[] = [
  { id: 'claude-opus', default: true },
  { id: 'claude-sonnet', default: false },
  { id: 'claude-fable', default: false },
  { id: 'codex', default: false },
]

/** What a caller already knows of the work the form opens on. */
export interface CaptureStart {
  /** The dialog's title. */
  title?: string
  /** Words to begin with, for the human to change. */
  words?: string
  /** The host to run on, by name. One the fleet lacks leaves the form on its own default. */
  host?: string
  /** The directory to run in, on `host`. */
  projectDir?: string
  /** What the form says of the work beyond its controls: where it will be filed, say. */
  note?: string
  /** The prompt the agent gets for the words as the human left them. */
  compose?: (words: string) => string
}

/** A session the form started. */
export interface CaptureLaunch {
  tmuxSession: string
  /** What the human asked for, as they left it. */
  words: string
  /** The host it runs on, by name. */
  host: string
  /** Whether Rex on this phone moved to it. */
  went: boolean
}

export interface CaptureFormProps {
  /** Every project, in picker order; each carries its own originId + path. */
  projects: Project[]
  /** Every host the picker can point at — the store registry's origins. The
   *  host control is the left half of the pair; the project list is whatever
   *  the selected host owns. */
  hosts: Host[]
  /** Register a new project directory and hand back the refreshed project set
   *  (the island re-derives it from the daemon). Absent → no add-project row. */
  onProjectAdded?: (path: string) => Promise<Project[]>
  /** Called after an ordinary successful launch. */
  onSpawned: (launch: CaptureLaunch) => void
  /** Called on cancel / Esc / overlay click. */
  onCancel: () => void
  /** Shuttle daemon base. Defaults to `''` (relative / same-origin). */
  shuttleBase?: string
  start?: CaptureStart
  /** The host and project `start` names, among `hosts` and `projects`. */
  initialSelection?: HostAndProject
}

/** As much of the screen as the words may take before they scroll in their own box. */
const YAP_MAX = 0.5

export function CaptureForm({
  projects: availableProjects,
  hosts,
  onProjectAdded,
  onSpawned,
  onCancel,
  shuttleBase = '',
  start,
  initialSelection,
}: CaptureFormProps): JSX.Element {
  const [prompt, setPrompt] = useState(start?.words ?? '')
  const [chosenAgent, setAgent] = useState<string>('')
  // Axes come from the selected agent's registry constraint metadata — no
  // hardcoded lists. Left to Shuttle, the effort is empty unless the human picks
  // one; `handleAgentChange` seeds a named agent's own default_effort.
  const [effort, setEffort] = useState<string>('')
  const [chrome, setChrome] = useState<boolean>(false)
  const [mobile] = useState(() => isMobileViewport())
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const submittingRef = useRef(false)
  /** One id per thing asked: Submit again after a lost answer starts no second session. */
  const [messageIds] = useState(() => new HumanMessageIds())
  const {
    selectedHostId,
    selectedHost,
    handleHostChange,
    projects,
    hostProjects,
    selectedProjectId,
    setSelectedProjectId,
    selectedProject,
    addProject,
  } = useProjectSelection<Project>({
    shuttleBase,
    projects: availableProjects,
    hosts,
    onProjectAdded,
    initialSelection,
  })

  const agents = useAgentRegistry(shuttleBase, selectedHost) ?? FALLBACK_AGENTS
  // A host that lacks the agent chosen on another leaves the choice to Shuttle.
  const agent = agents.some((a) => a.id === chosenAgent) ? chosenAgent : ''

  // The words show whole: the box grows to them, and keeps a height the human dragged it to.
  useLayoutEffect(() => {
    const box = textareaRef.current
    if (!box || box.scrollHeight <= box.clientHeight) return
    box.style.height = `${Math.min(box.scrollHeight + box.offsetHeight - box.clientHeight, window.innerHeight * YAP_MAX)}px`
  }, [prompt])

  useEffect(() => {
    if (!mobile) textareaRef.current?.focus()
  }, [mobile])

  const unset = unsetAgent(agents)
  const agentRec = agent ? agents.find((a) => a.id === agent) : unset
  const effectiveEffort = resolveEffort(agentRec, effort)
  const chromeCapable = selectedHost.browserCapable && agentRec?.chrome_capable === true

  useEffect(() => {
    if (!chromeCapable) setChrome(false)
  }, [chromeCapable])

  const handleAgentChange = (id: string): void => {
    setAgent(id)
    const rec = id ? agents.find((a) => a.id === id) : unset
    setEffort(resolveEffort(rec, ''))
    if (!(selectedHost.browserCapable && rec?.chrome_capable === true)) setChrome(false)
  }

  const handleCaptureHostChange = (id: string): void => {
    setChrome(false)
    handleHostChange(id)
  }

  const submit = async (): Promise<void> => {
    if (submittingRef.current) return
    const trimmed = prompt.trim()
    if (!trimmed) {
      setError('Say something first — the session needs a yap to work with.')
      textareaRef.current?.focus()
      return
    }
    if (!selectedProject) {
      setError('Pick a project — the capture session needs a directory to land in.')
      return
    }
    submittingRef.current = true
    setSubmitting(true)
    setError(null)
    const asked = start?.compose?.(trimmed) ?? trimmed
    try {
      const res = await daemonFetch(`${shuttleBase}/api/v1/capture`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(captureRequestBody({
          prompt: asked,
          messageId: messageIds.for([asked, selectedProject.originId, selectedProject.path, agent, effectiveEffort, chrome && chromeCapable].join('\0')),
          projectDir: selectedProject.path,
          origin: selectedProject.originId,
          agent,
          ...(effectiveEffort ? { effort: effectiveEffort } : {}),
          chrome: chrome && chromeCapable,
          // A phone's page has no window to show the session in: Rex there moves to it.
          ...(conversationDevice().desktop ? {} : { showIn: 'ios' as const }),
        })),
      })
      const data = await res.json().catch(() => ({})) as CaptureResponseData
      const outcome = captureOutcome(res, data, { projectDir: selectedProject.path })
      if (outcome.kind === 'error') throw new Error(outcome.message)
      onSpawned({
        tmuxSession: outcome.tmuxSession,
        words: trimmed,
        host: selectedHost.isLocal ? selectedHost.label : selectedHost.id,
        went: outcome.went,
      })
    } catch (err) {
      submittingRef.current = false
      setError(daemonErrorMessage(err))
      setSubmitting(false)
    }
  }

  const handleKeyDown = (e: React.KeyboardEvent): void => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault()
      void submit()
    }
  }

  return (
    <AppDialog
      open
      onOpenChange={(next) => {
        if (!next && !submitting) onCancel()
      }}
      title={start?.title ?? 'New idea'}
      eyebrow="shuttle · capture"
      initialFocus={mobile ? 'content' : 'auto'}
    >
      <div className="form-sheet" onKeyDown={handleKeyDown}>
        <textarea
          ref={textareaRef}
          className="capture-yap"
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          placeholder="Speak the idea — a session will write the card"
          rows={6}
        />
        {start?.note && <p className="capture-note">{start.note}</p>}
        <div className="form-controls">
          {(projects.length > 0 || onProjectAdded) && (
            <HostProjectFields
              hosts={hosts}
              selectedHostId={selectedHostId}
              onHostChange={handleCaptureHostChange}
              projects={hostProjects}
              selectedProjectId={selectedProjectId}
              onProjectChange={setSelectedProjectId}
              onAddProject={onProjectAdded ? addProject.begin : undefined}
            />
          )}
          <Field label="Agent" className="form-line">
            <select
              className="form-select"
              value={agent}
              onChange={(e) => handleAgentChange(e.target.value)}
            >
              <option value="">{unset.label}</option>
              {agentGroups(agents).map((group) => (
                <optgroup key={group.label} label={group.label}>
                  {group.agents.map((a) => (
                    <option key={a.id} value={a.id}>
                      {agentLabel(a)}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          </Field>
          <EffortField agent={agentRec} effort={effort} onChange={setEffort} />
        </div>
        {addProject.pathOpen && onProjectAdded && (
          <AddProjectPath
            hostLabel={selectedHost.label}
            busy={addProject.busy}
            error={addProject.pathError}
            onSubmit={addProject.submitPath}
            onCancel={addProject.closePath}
          />
        )}
        <ChromeFlag checked={chrome} capable={chromeCapable} onChange={setChrome} />
        <FormError error={error} />
        <FormFoot
          verb="spawn"
          submitLabel={submitting ? 'Spawning…' : 'Spawn'}
          submitting={submitting}
          disabled={submitting || !prompt.trim()}
          tone="cobalt"
          onCancel={onCancel}
          onSubmit={() => void submit()}
        />
      </div>
    </AppDialog>
  )
}

/** The shared form sheet and Capture's prose field. */
export function injectCaptureFormStyles(): void {
  injectFormKitStyles()
  injectStyles('capture-form-styles', `
    /* The yap. 17px because this is the dialog's one piece of prose — the
       controls beneath it read at 15px, the labels at 11px. */
    .capture-yap {
      width: 100%;
      box-sizing: border-box;
      resize: vertical;
      min-height: 8.5rem;
      font-family: var(--font-serif);
      font-size: var(--type-prose);
      line-height: var(--leading-prose);
      color: var(--kbn-graphite);
      background: var(--kbn-blank);
      border: 1px solid color-mix(in srgb, var(--kbn-graphite) 20%, transparent);
      border-radius: 3px;
      padding: 10px 12px;
      transition: border-color 120ms ease-out, box-shadow 120ms ease-out;
    }
    .capture-note {
      margin: 0;
      font-size: var(--type-note);
      color: var(--kbn-graphite-soft);
    }
    .capture-yap::placeholder {
      color: var(--kbn-graphite-faint);
      font-style: italic;
    }
    .capture-yap:focus {
      outline: none;
      border-color: color-mix(in srgb, var(--kbn-agent) 70%, var(--kbn-blank));
      box-shadow: 0 0 0 2px color-mix(in srgb, var(--kbn-agent) 16%, transparent);
    }
  `)
}
