import { HUB_ROWS, hubTimes, type HubRow } from './hub-family.js'
import imageData from './fixtures/figure.png?inline'
import { mapSwarmFixture } from './map-fixtures.js'
import { WORKSPACE_HOST, WORKSPACE_ID, WORKSPACE_UID, blobFor, type WorkspaceExample } from './workspace-fixtures.js'

export const THREAD_SWARM_UID = 'thread-swarm'
export const THREAD_SWARM_ID = `${WORKSPACE_ID}/swarm-sweep`

/**
 * Thread review: a working root whose threads stand in each review state (one
 * with its orchestrator, one marked for the human, one working), and a closed
 * thread whose orchestrator is not on the board, which falls to the human.
 */
export function addThreadReviewFixtures(example: WorkspaceExample, now: number): void {
  example.feed.fibers = []
  type Row = { id: string; name: string; parent?: string; status: string; phase?: string; outcome: string; mark?: string }
  const rows: Row[] = [
    { id: 'atlas', name: 'Shear calibration atlas', status: 'active', phase: 'working', outcome: 'Calibrating the atlas; three threads out.' },
    { id: 'atlas/fit', name: 'Fit the multiplicative bias', parent: 'atlas', status: 'closed', outcome: 'The bias fit converged at m = -0.012 ± 0.004.' },
    { id: 'atlas/cuts', name: 'Choose the magnitude cut', parent: 'atlas', status: 'closed', outcome: 'A 24.5 cut keeps 81% of sources.', mark: 'The cut moves S8 by one sigma; worth your eyes before we adopt it.' },
    { id: 'atlas/sims', name: 'Image simulations', parent: 'atlas', status: 'active', phase: 'working', outcome: 'Rendering the second batch.' },
    { id: 'archive-run/followup', name: 'Independent follow-up', parent: 'archive-run', status: 'closed', outcome: 'The follow-up found nothing new.' },
  ]
  for (const row of rows) {
    example.feed.fibers.push({
      origin: WORKSPACE_HOST, felt_store: '/fixture-store/workspace', path: `${row.id}/constitution.md`, orchestrator: row.parent,
      fiber: { id: row.id, uid: row.id, name: row.name, status: row.status, outcome: row.outcome, created_at: new Date(now - 3600000).toISOString(),
        closed_at: row.status === 'closed' ? new Date(now - 60000).toISOString() : undefined,
        shuttle: { kind: 'oneshot', host: WORKSPACE_HOST, agent: 'codex-sol', project_dir: '/fixture-project',
          thread_parent: row.parent ? { uid: row.parent, host: WORKSPACE_HOST, slug: row.parent, name: row.parent } : undefined,
          review: row.mark ? { note: row.mark, at: new Date(now - 30000).toISOString() } : undefined } },
      runtime: row.phase ? { state: 'running', phase: row.phase, session_uuid: `session-${row.id}` } : null,
    })
    example.bodies[row.id] = `## Desired State\n\n${row.name}.\n\n## Status\n\nThread review fixture.`
  }
}

/** Family stories: a question under quiet ancestry, a working root over an asker, an orphan, and an entirely quiet tree. */
export function addFrontierFixtures(example: WorkspaceExample, now: number): void {
  example.feed.fibers = []
  const rows: Array<{ id: string; name: string; parent?: string; status: string; phase?: string; horizon?: string; tempered?: boolean; pinned?: boolean }> = [
    { id: 'quiet-chair', name: 'Quiet chair', status: 'open', horizon: 'stashed' },
    { id: 'quiet-chair/analysis', name: 'Response analysis', parent: 'quiet-chair', status: 'active', phase: 'working' },
    { id: 'quiet-chair/quiet-branch', name: 'Validation', parent: 'quiet-chair', status: 'open', horizon: 'stashed' },
    { id: 'quiet-chair/quiet-branch/cut', name: 'Choose the response cut', parent: 'quiet-chair/quiet-branch', status: 'active', phase: 'attention' },
    { id: 'awake-chair', name: 'Live orchestration', status: 'active', phase: 'working' },
    { id: 'awake-chair/question', name: 'Choose the mask', parent: 'awake-chair', status: 'active', phase: 'attention', pinned: true },
    { id: 'awake-chair/quiet', name: 'Quiet branch', parent: 'awake-chair', status: 'open' },
    { id: 'awake-chair/quiet/review', name: 'Review null tests', parent: 'awake-chair/quiet', status: 'closed' },
    { id: 'awake-chair/draft', name: 'Quiet draft', parent: 'awake-chair', status: 'open' },
    { id: 'missing-chair/folder/orphan', name: 'Independent follow-up', parent: 'absent-uid', status: 'closed' },
    { id: 'resting-chair', name: 'Resting programme', status: 'open', horizon: 'stashed' },
    { id: 'resting-chair/draft', name: 'Unstarted plan', parent: 'resting-chair', status: 'open', pinned: true },
  ]
  for (const row of rows) {
    example.feed.fibers.push({
      origin: WORKSPACE_HOST, felt_store: '/fixture-store/workspace', path: `${row.id}/constitution.md`, orchestrator: row.parent,
      fiber: { id: row.id, uid: row.id, name: row.name, status: row.status, horizon: row.horizon, tempered: row.tempered,
        tags: row.pinned ? ['pinned'] : undefined, created_at: new Date(now - 3600000).toISOString(),
        closed_at: row.status === 'closed' ? new Date(now - 60000).toISOString() : undefined,
        shuttle: { kind: 'oneshot', host: WORKSPACE_HOST, agent: 'codex-sol', project_dir: '/fixture-project',
          ask: row.phase === 'attention' ? { text: 'Which cut should we use?', at: new Date(now - 120000).toISOString() } : undefined } },
      runtime: row.phase ? { state: 'running', phase: row.phase, session_uuid: `session-${row.id}` } : null,
    })
    example.bodies[row.id] = `## Desired State\n\n${row.name}.\n\n## Status\n\nFrontier fixture.`
  }
}

/** A small family with every state, a plain-folder gap and three constitution levels. */
export function addThreadFixtures(example: WorkspaceExample, now: number, many = false): void {
  const rows: Array<[string, string, string, string | null, string]> = [
    ['analysis', 'Response analysis', 'active', null, 'working'],
    ['analysis/checks/question', 'Choose the response cut', 'active', 'analysis', 'attention'],
    ['analysis/review', 'Review the response tests', 'closed', 'analysis', ''],
    ['analysis/checks/question/deep', 'Deep follow-up on the response cut', 'active', 'analysis/checks/question', 'working'],
    ['archive/followup', 'Question from the accepted pilot', 'active', 'archive', 'attention'],
    ['review', 'Review the null tests', 'closed', null, ''],
    ['draft', 'Draft the validation plan', 'open', null, ''],
    ['rest', 'Next validation', 'open', null, ''],
    ['archive', 'Accepted pilot', 'closed', null, ''],
    ['discard', 'Discarded pilot', 'closed', null, ''],
  ]
  if (many) {
    for (let n = 1; n <= 15; n++) rows.push([`review-${n}`, `Validation review ${n}`, 'closed', null, ''])
    for (let n = 1; n <= 2; n++) rows.push([`question-${n}`, `Choose validation ${n}`, 'active', null, 'attention'])
  }
  for (const [n, [slug, name, status, parent, phase]] of rows.entries()) {
    const id = `${WORKSPACE_ID}/${slug}`
    example.feed.fibers.push({
      origin: WORKSPACE_HOST, felt_store: '/fixture-store/workspace', path: `${id}/${slug.split('/').at(-1)}.md`,
      orchestrator: parent ? `thread-${parent}` : WORKSPACE_UID,
      // A thread with no worker holds results and messages for its next one.
      pending_results: slug === 'review' ? 2 : undefined,
      scheduled_messages: slug === 'analysis/checks/question' ? [
        { id: 'fit-check', not_before: new Date(now + 8 * 3600000).toISOString(), from: 'analysis', text: 'Check the fit converged' },
        { id: 'catalogue-check', not_before: new Date(now + 24 * 3600000).toISOString(), from: 'analysis', text: 'Inspect the new catalogue residuals' },
      ] : undefined,
      fiber: { id, uid: `thread-${slug}`, name, status, tags: slug === 'review' ? ['pinned'] : undefined, horizon: slug === 'rest' ? 'stashed' : undefined, created_at: new Date(now - 3600000 + n * 60000).toISOString(),
        closed_at: status === 'closed' ? new Date(now - 60000).toISOString() : undefined,
        tempered: slug === 'archive' ? true : slug === 'discard' ? false : undefined,
        outcome: `${name}: evidence and next steps are ready.`,
        ...(slug === 'analysis' ? { outcome_at: new Date(now - 5 * 3600000).toISOString(), modified_at: new Date(now - 60000).toISOString() } : {}),
        shuttle: slug === 'draft' ? { kind: 'oneshot' } : { kind: 'oneshot', host: WORKSPACE_HOST, agent: 'codex-sol', project_dir: '/fixture-project',
          ...(slug === 'rest' ? { role: 'surveyor', seat: true } : {}),
          ask: phase === 'attention' ? { text: 'Which cut should we use?', at: new Date(now - 120000).toISOString() } : undefined },
      },
      runtime: phase ? { state: 'running', phase, session_uuid: `session-${slug}` } : null,
    })
    example.bodies[id] = `## Desired State\n\n${name}.\n\n## Status\n\nEvidence ready.`
  }
}

/**
 * Roots beside their leading requests: a root
 * idle at its prompt over ten workers, a working root over four askers and another
 * over seven, a resting root whose only life is a thread, and a root awaiting
 * review while its threads work.
 */
export function addFamilyFixtures(example: WorkspaceExample, now: number): void {
  example.feed.fibers = []
  type Row = { id: string; name: string; parent?: string; status: string; phase?: string; horizon?: string; ask?: boolean; age?: number }
  const rows: Row[] = [
    { id: 'cmbx', name: 'CMB-lensing cross-correlation', status: 'active', phase: 'waiting', age: 14 },
    ...Array.from({ length: 10 }, (_, n): Row => ({ id: `cmbx/patch-${n + 1}`, name: `Reconstruct patch ${n + 1}`, parent: 'cmbx', status: 'active', phase: 'working' })),
    { id: 'shear', name: 'Cosmic shear null tests', status: 'active', phase: 'working' },
    { id: 'shear/psf', name: 'Choose the PSF leakage model', parent: 'shear', status: 'active', phase: 'attention', ask: true, age: 3 },
    { id: 'shear/bmodes', name: 'B-mode covariance', parent: 'shear', status: 'active', phase: 'waiting', age: 9 },
    { id: 'shear/blinding', name: 'Blinding scheme', parent: 'shear', status: 'active', phase: 'waiting', age: 22 },
    { id: 'shear/masks', name: 'Mask apodisation', parent: 'shear', status: 'active', phase: 'waiting', age: 41 },
    { id: 'kinlens', name: 'Kinematic lensing pilot', status: 'open', horizon: 'stashed' },
    { id: 'kinlens/rotation', name: 'Rotation-curve priors', parent: 'kinlens', status: 'open', horizon: 'stashed' },
    { id: 'kinlens/rotation/fit', name: 'Fit the Tully-Fisher scatter', parent: 'kinlens/rotation', status: 'active', phase: 'working' },
    { id: 'pipeline', name: 'Pipeline orchestration', status: 'closed' },
    { id: 'pipeline/slurm', name: 'SLURM allocation sizing', parent: 'pipeline', status: 'active', phase: 'working' },
    { id: 'pipeline/containers', name: 'Container rebuild', parent: 'pipeline', status: 'active', phase: 'working' },
    { id: 'survey', name: 'Survey footprint audit', status: 'active', phase: 'working' },
    ...Array.from({ length: 7 }, (_, n): Row => ({ id: `survey/tile-${n + 1}`, name: `Tile ${n + 1} depth check`, parent: 'survey', status: 'active', phase: 'waiting', age: 5 + n * 6 })),
  ]
  for (const row of rows) {
    const at = new Date(now - (row.age ?? 30) * 60000)
    example.feed.fibers.push({
      origin: WORKSPACE_HOST, felt_store: '/fixture-store/workspace', path: `${row.id}/constitution.md`, orchestrator: row.parent,
      fiber: { id: row.id, uid: row.id, name: row.name, status: row.status, horizon: row.horizon,
        created_at: new Date(now - 3600000).toISOString(),
        closed_at: row.status === 'closed' ? new Date(now - 60000).toISOString() : undefined,
        shuttle: { kind: 'oneshot', host: WORKSPACE_HOST, agent: 'codex-sol', project_dir: '/fixture-project',
          ask: row.ask ? { text: 'Which leakage model?', at: at.toISOString() } : undefined } },
      runtime: row.phase ? { state: 'running', phase: row.phase, session_uuid: `session-${row.id}`, phase_since: at.getTime() } : null,
    })
    example.bodies[row.id] = `## Desired State\n\n${row.name}.\n\n## Status\n\nFamily fixture.`
  }
  addLoneFixture(example, now)
  addHubFixture(example, now)
  addHubSends(example, now)
}

/** A constitution without threads, whose page opens on its tapestry. */
function addLoneFixture(example: WorkspaceExample, now: number): void {
  const id = 'morning-post', dir = `/fixture-store/workspace/${id}`, at = now - 20 * 60000
  example.feed.fibers.push({
    origin: WORKSPACE_HOST, felt_store: '/fixture-store/workspace', path: `${id}/${id}.md`, dir,
    fiber: { id, uid: id, name: 'Morning post', status: 'active', outcome: 'Three letters need you today; the rest is filed.', created_at: new Date(now - 3600000).toISOString(),
      shuttle: { kind: 'standing', host: WORKSPACE_HOST, agent: 'claude-opus', project_dir: '/fixture-project' } },
    runtime: { state: 'running', phase: 'waiting', session_uuid: `session-${id}`, phase_since: at },
  })
  example.bodies[id] = '## Desired State\n\nThe morning read.\n\n## Status\n\nLone fixture.'
  const page = '<!doctype html><html><head><meta charset="utf-8"><title>Morning post</title><style>body{font:16px Georgia;margin:24px}.map{height:60vh;display:grid;place-items:center;background:#e4dcc8}</style></head><body><div class="map">today</div><h1>Morning post</h1><p>Three letters need you today.</p></body></html>'
  example.files.push({ owner: WORKSPACE_HOST, path: `${dir}/tapestry.html`, mime: 'text/html', body: new Blob([page], { type: 'text/html' }) })
}

/** Two constitutions whose tapestries are one link to a talk: `talk` declares it a public page published elsewhere, `talk-notes` does not. */
export function addRemotePageFixture(example: WorkspaceExample, now: number): void {
  for (const [id, declared] of [['talk', true], ['talk-notes', false]] as const) {
    const dir = `/fixture-store/workspace/${id}`
    example.feed.fibers.push({
      origin: WORKSPACE_HOST, felt_store: '/fixture-store/workspace', path: `${id}/${id}.md`, dir,
      fiber: { id, uid: id, name: declared ? 'The talk' : 'Notes on the talk', status: 'active', outcome: 'The deck is published.', created_at: new Date(now - 3600000).toISOString(),
        shuttle: { kind: 'oneshot', host: WORKSPACE_HOST, agent: 'claude-opus', project_dir: '/fixture-project' } },
      runtime: null,
    })
    example.bodies[id] = '## Desired State\n\nThe talk, published.\n\n## Status\n\nRemote page fixture.'
    const meta = declared ? '<meta name="shuttle-page" content="https://example.org/">' : ''
    const page = `<!doctype html><html><head><meta charset="utf-8"><title>The talk</title>${meta}</head><body><h1>The talk</h1><p><a href="https://example.org/">Open the talk</a></p></body></html>`
    example.files.push({ owner: WORKSPACE_HOST, path: `${dir}/tapestry.html`, mime: 'text/html', body: new Blob([page], { type: 'text/html' }) })
  }
}

/** A live swarm coordinator thread (`?example=threads&page=thread&f=thread-swarm@umber-workstation`). */
export function addSwarmThreadFixture(example: WorkspaceExample, now: number): void {
  const swarm = mapSwarmFixture(now).swarm
  const dir = `/fixture-store/workspace/${THREAD_SWARM_ID}`
  example.feed.fibers.push({
    origin: WORKSPACE_HOST,
    felt_store: '/fixture-store/workspace',
    path: `${THREAD_SWARM_ID}/swarm-sweep.md`,
    dir,
    orchestrator: WORKSPACE_UID,
    fiber: {
      id: THREAD_SWARM_ID,
      uid: THREAD_SWARM_UID,
      name: 'Shear v4 Systematics Sweep',
      status: 'active',
      created_at: new Date(now - 50 * 60_000).toISOString(),
      outcome: 'Coordinating five parallel systematics checks before freezing the blinded v4 data vector.',
      shuttle: {
        kind: 'oneshot',
        host: WORKSPACE_HOST,
        agent: 'agy-neon',
        effort: 'xhigh',
        project_dir: '/fixture-project',
        swarm: true,
      },
    },
    runtime: {
      state: 'running',
      phase: 'working',
      session_uuid: '7f2e4a10-8c23-4e11-9b04-2d1a00000099',
      phase_since: now - 4 * 60_000,
      swarm,
    },
  })
  example.bodies[THREAD_SWARM_ID] = '## Desired State\n\nVerify PSF leakage, B-mode nulls, photo-z shift priors, and jackknife covariance in parallel via `/swarm`.\n\n## Status\n\nSwarm active with 5 workers (2 working, 1 waiting, 1 done, 1 killed).'
}

/** The hub threads that carry a tapestry in their fiber directory. */
const HUB_TAPESTRIES: readonly string[] = ['hub/pipeline-steward', 'hub/pipeline-steward/rebuild', 'hub/cosmology', 'hub/psf-coupling']

/** The hub family, with its ledgers and sent files; the map's unread marks count from three hours back. */
function addHubFixture(example: WorkspaceExample, now: number): void {
  const hour = 3_600_000
  const phases: Partial<Record<HubRow['state'], string>> = { work: 'working', turn: 'waiting', ask: 'attention', new: 'waiting', blocked: 'blocked' }
  try { localStorage.setItem('shuttle.workspace.document-seen-baseline', String(now - 3 * hour)) } catch { /* The harness runs without storage too. */ }
  for (const row of HUB_ROWS) {
    const moved = now - row.hours * hour, closed = ['review', 'done', 'discard'].includes(row.state)
    const session = `session-${row.id}`, launches = hubTimes(row, row.launches, now)
    example.feed.fibers.push({
      origin: WORKSPACE_HOST, felt_store: '/fixture-store/workspace', path: `${row.id}/constitution.md`, dir: `/fixture-store/workspace/${row.id}`, orchestrator: row.parent,
      fiber: { id: row.id, uid: row.id, name: row.name, status: closed ? 'closed' : row.state === 'draft' || row.state === 'rest' ? 'open' : 'active',
        horizon: row.state === 'rest' ? 'stashed' : undefined, tempered: row.state === 'done' ? true : row.state === 'discard' ? false : undefined,
        outcome: row.note && row.state !== 'ask' ? row.note : undefined,
        created_at: new Date(moved - (row.parent ? row.hours / 2 + 20 + row.launches * 9 : 30 * 24) * hour).toISOString(), closed_at: closed ? new Date(moved).toISOString() : undefined,
        shuttle: { kind: 'oneshot', host: WORKSPACE_HOST, agent: 'codex-sol', project_dir: '/fixture-project',
          // Its last run: from its last launch, until its last move for one stopped since.
          runtime: launches.length ? { dispatched_at: new Date(Math.min(launches.at(-1)!, moved - hour / 3)).toISOString(), handed_off_at: phases[row.state] ? undefined : new Date(moved).toISOString() } : undefined,
          ask: row.state === 'ask' ? { text: row.note, at: new Date(moved).toISOString() } : undefined } },
      // The hub's worker has a terminal, so its conversation opens.
      runtime: phases[row.state] ? { state: 'running', phase: phases[row.state], session_uuid: session, tmux_session: row.id === 'hub' ? 'hub-shuttle' : undefined, phase_since: moved } : null,
    })
    example.bodies[row.id] = `## Desired State\n\n${row.name}.\n\n## Status\n\n${row.note}`
    if (HUB_TAPESTRIES.includes(row.id)) {
      // A screen-filling map above the findings, as tapestries are drawn, so a page drawn at full height meets viewport units.
      const page = `<!doctype html><html><head><meta charset="utf-8"><title>${row.name}</title><style>.map{height:100vh;display:grid;place-items:center;background:#e4dcc8}</style></head><body><div class="map">map</div><h1>${row.name}</h1>${`<p>${row.note}</p>`.repeat(12)}</body></html>`
      example.files.push({ owner: WORKSPACE_HOST, path: `/fixture-store/workspace/${row.id}/tapestry.html`, mime: 'text/html', body: new Blob([page], { type: 'text/html' }) })
    }
    launches.forEach((at, n) => example.sessions.push({ at, fiber: row.id, uid: row.id, session, harness: 'codex', agent: 'codex-sol', host: WORKSPACE_HOST, tmux: null, kind: n === launches.length - 1 ? 'dispatch' : 'resume' }))
    for (const at of hubTimes(row, row.commits, now)) example.commits.push({ at, session, host: WORKSPACE_HOST })
    hubTimes(row, row.files, now).forEach((at, n) => {
      const fullPath = `/fixture-project/${row.id}/${['report.html', 'summary.png', 'figure.png', 'notes.md', 'leakage-by-tile.pdf', 'psf-residuals.png'][n % 6].replace(/^(?=.)/, n >= 6 ? `run-${n}-` : '')}`
      example.receipts.push({ fullPath, basename: fullPath.split('/').at(-1), timestamp: at, sessionId: session, uid: row.id, host: WORKSPACE_HOST })
      // Its reports are pages that exist, so stepping onto one shows it.
      if (fullPath.endsWith('.html')) example.files.push({ owner: WORKSPACE_HOST, path: fullPath, mime: 'text/html', body: new Blob([`<!doctype html><html><head><meta charset="utf-8"><title>${row.name}: report</title></head><body style="font:16px Georgia;margin:32px"><h1>Report: ${row.name}</h1><p>A report from the thread.</p></body></html>`], { type: 'text/html' }) })
    })
  }
}

/**
 * The hub's own sends, as a chair's are: figures sent together, reports that
 * all share one file name and live in other fibers' directories, scripts and
 * notes from outside any fiber.
 */
function addHubSends(example: WorkspaceExample, now: number): void {
  const store = '/fixture-store/workspace/hub', project = '/fixture-project'
  // The hub's own tapestry: a title, where it stands, and a figure, so its view's preview shows a page.
  const tapestry = `<!doctype html><html><head><meta charset="utf-8"><title>Shear survey hub</title><style>body{font:17px/1.55 Georgia,serif;margin:32px 40px;color:#30291f;background:#fbf6e9}h1{font-size:34px;margin:0 0 8px}.lede{font-size:20px;color:#5b4f3a;margin:0 0 20px}figure{margin:0 0 18px}figcaption{color:#6b5d45;font-size:15px}</style></head><body><h1>Shear survey hub</h1><p class="lede">The v3 catalogue is on the cluster; the mocks reproduce the data vector, and two calls wait on you before the release branch.</p><figure><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 300" width="100%"><rect width="640" height="300" fill="#f1e9d6"/><path d="M60 260V30M60 260H610" stroke="#a39478" fill="none"/><path d="M80 230C180 90 260 200 360 120S520 150 600 60" stroke="#3f8278" stroke-width="4" fill="none"/><path d="M80 240C180 120 260 220 360 150S520 180 600 90" stroke="#b5643c" stroke-width="3" stroke-dasharray="8 6" fill="none"/><text x="72" y="46" font-size="18" fill="#30291f">ξ+ by tomographic bin, data against the mocks</text></svg><figcaption>The data vector against the non-tomographic mock.</figcaption></figure><p>Threads move one at a time, starting with the mocks; the pipeline steward asks whether the workflow rewrite lands before the cut.</p></body></html>`
  example.files.push({ owner: WORKSPACE_HOST, path: `${store}/tapestry.html`, mime: 'text/html', body: new Blob([tapestry], { type: 'text/html' }) })
  const figure = (hue: number, label: string): Blob => new Blob([`<svg xmlns="http://www.w3.org/2000/svg" width="320" height="220"><rect width="320" height="220" fill="hsl(${hue} 30% 94%)"/><path d="M20 190 C 90 40, 160 160, 300 30" fill="none" stroke="hsl(${hue} 55% 38%)" stroke-width="5"/><text x="20" y="34" font-family="Georgia" font-size="22" fill="#333">${label}</text></svg>`], { type: 'image/svg+xml' })
  const page = (title: string): Blob => new Blob([`<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body style="font:16px Georgia;margin:32px"><h1>${title}</h1><p>A report sent to the hub.</p></body></html>`], { type: 'text/html' })
  // A file sent as a blob the board can't draw, and one sent and since deleted.
  const sends: Array<[hours: number, files: Array<[path: string, body: Blob | null]>]> = [
    [.4, [[`${store}/psf-coupling/report.html`, page('PSF coupling')], [`${project}/scripts/psf_fit.py`, new Blob(['print(1)\n'])],
      [`${project}/plots/psf-residuals.png`, blobFor(imageData, 'image/png')], [`${project}/plots/rho-stats.svg`, figure(210, 'rho stats')], [`${project}/plots/leakage.svg`, figure(20, 'leakage')]]],
    [2.5, [[`${store}/cosmology/report.html`, page('Blinded cosmology')], [`${project}/sc/Rex.shortcut`, new Blob([new Uint8Array(22_707)], { type: 'application/octet-stream' })]]],
    [6, [[`${store}/learn/report.html`, page('Lessons')], [`${project}/notes/covariance.pdf`, new Blob(['%PDF-1.4'], { type: 'application/pdf' })]]],
    [11, [[`${project}/plots/tile-01.svg`, figure(140, 'tile 1')], [`${project}/plots/tile-02.svg`, figure(160, 'tile 2')], [`${project}/plots/tile-03.svg`, figure(180, 'tile 3')]]],
    [22, [[`${store}/footprint/report.html`, page('Footprint')]]],
    [31, [[`${store}/response/report.html`, page('Shear response')], [`${store}/response/fit_response.py`, new Blob(['print(2)\n'])]]],
    [52, [[`${project}/notes/meeting.md`, new Blob(['# Meeting\n'])], [`${project}/notes/agenda.md`, null]]],
    [80, [[`${store}/photo-z/report.html`, page('Photo-z calibration')]]],
  ]
  for (const [hours, files] of sends) for (const [fullPath, body] of files) {
    if (body) example.files.push({ owner: WORKSPACE_HOST, path: fullPath, mime: body.type || 'text/plain', body })
    example.receipts.push({ fullPath, basename: fullPath.split('/').at(-1), timestamp: now - hours * 3_600_000, sessionId: 'session-hub', uid: 'hub', host: WORKSPACE_HOST })
  }
}
