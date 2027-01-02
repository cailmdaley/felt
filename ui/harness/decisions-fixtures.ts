import type { BoardRecord } from '../src/board/boardFeed.js'
import type { PulseData, SkepticVerdict, StoredDecision } from '../src/board/decisions.js'
import { addChannelsFixtures, type ChannelsFixture } from './channels-fixtures.js'
import { WORKSPACE_HOST, type WorkspaceExample } from './workspace-fixtures.js'

export interface DecisionsFixture {
  channels: ChannelsFixture
  decisions: Record<string, Record<string, StoredDecision>>
  skeptic: Record<string, SkepticVerdict>
  supersededBy: Record<string, string>
  pulse: PulseData
}

const INTERACTIVE_TAPESTRY = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Joint Covariance &amp; Model Tasting</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; padding: 20px 24px 72px; font: 15px/1.55 Georgia, serif; background: #fbf6e9; color: #1b1611; }
  @media (prefers-color-scheme: dark) { body { background: #16202b; color: #f4ebdd; } .card { background: #1d2733; border-color: #363c43; } }
  h1 { margin: 0 0 6px; font-size: 22px; }
  .lede { margin: 0 0 18px; opacity: 0.78; }
  .card { margin: 0 0 16px; padding: 14px 16px; border: 1px solid rgba(154,123,53,0.34); border-radius: 6px; background: #f2e8d2; }
  .eyebrow { margin: 0 0 6px; font: 600 11px/1.2 ui-monospace, monospace; letter-spacing: 0.08em; text-transform: uppercase; opacity: 0.72; }
  .row { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 10px; }
  button { padding: 7px 12px; border: 1px solid rgba(154,123,53,0.45); border-radius: 4px; background: transparent; color: inherit; font: 14px/1.2 Georgia, serif; cursor: pointer; }
  button[data-default='true'] { border-style: dashed; }
  button[data-kind='hold'] { border-color: #a84a3e; }
  button[data-shuttle-challenge] { border-color: #bc4538; color: #bc4538; }
  .ab { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 10px; margin-top: 10px; }
  .ab-card { text-align: left; padding: 10px 12px; }
  .slider-row { display: flex; align-items: center; gap: 10px; margin-top: 10px; }
  .slider-row input { flex: 1; }
  .mono { font: 12px/1.2 ui-monospace, monospace; }
</style>
</head>
<body>
  <h1>Joint Covariance &amp; Alignment Tasting</h1>
  <p class="lede">Every card below writes back to the thread via <code>window.shuttle</code>. Defaults are already moving; tap to bend, hold, or challenge the premise.</p>

  <section class="card" data-shuttle-mode="default-go">
    <p class="eyebrow">Default-Go · Alignment Model</p>
    <p>Keeping the linear alignment model moves the amplitude by at most 0.08σ on the blind catalog; switching to a three-amplitude spline widens uncertainty by 23%.</p>
    <div class="row">
      <button type="button" data-shuttle-decide="ia-model" data-value="linear" data-label="Keep linear alignment" data-default="true">Keep linear (running)</button>
      <button type="button" data-shuttle-decide="ia-model" data-value="spline" data-label="Switch to three-amplitude spline">Switch to 3-amplitude spline</button>
      <button type="button" data-shuttle-decide="ia-model" data-value="hold" data-kind="hold" data-label="Hold alignment choice">⏸ Hold / Stop</button>
      <button type="button" data-shuttle-challenge="ia-model" data-claim="Linear alignment fits the simulated sky without bias">⚑ Challenge premise</button>
    </div>
  </section>

  <section class="card" data-shuttle-ab="acoustic-take" data-shuttle-mode="default-go">
    <p class="eyebrow">Sensory Taste · A/B &amp; Rosin Slider</p>
    <p>Audition two physical-model renders of the wooden lute body and dial the brightness balance.</p>
    <div class="ab">
      <button type="button" class="ab-card" data-shuttle-decide="acoustic-take" data-value="warm-wood" data-kind="taste" data-label="Take A · Warm cedar body" data-default="true"><strong>Take A · Warm cedar</strong><br><span class="mono">440 Hz · damping 0.32</span></button>
      <button type="button" class="ab-card" data-shuttle-decide="acoustic-take" data-value="bright-pluck" data-kind="taste" data-label="Take B · Bright gut pluck"><strong>Take B · Bright pluck</strong><br><span class="mono">440 Hz · damping 0.19</span></button>
    </div>
    <div class="slider-row">
      <label class="mono" for="rosin">Brightness</label>
      <input id="rosin" type="range" min="0" max="100" value="58" data-shuttle-decide="rosin" data-kind="taste" data-label="Rosin brightness" data-unit="%">
      <span class="mono" data-shuttle-value-for="rosin">58%</span>
    </div>
  </section>

  <section class="card" data-shuttle-fiber="cmbx/foregrounds" data-shuttle-mode="hold">
    <p class="eyebrow">Cross-Fiber Gate · → cmbx/foregrounds</p>
    <p>Cluster foreground threshold affects downstream area and residual bias.</p>
    <div class="row">
      <button type="button" data-shuttle-decide="fg-cut" data-value="5sigma" data-label="Mask at 5σ (94% area)" data-default="true">5σ mask (94% area)</button>
      <button type="button" data-shuttle-decide="fg-cut" data-value="3sigma" data-label="Mask at 3σ (83% area)">3σ mask (83% area)</button>
    </div>
  </section>
</body>
</html>`

/**
 * Rich, hygiene-clean offline fixture exercising bidirectional decision tapestries,
 * inline `--option` choices, `--corrects` superseding links, Two-Voice Skeptic caveats,
 * Tension Wire entries, and the 4-chip Fleet Pulse footer.
 */
export function addDecisionsFixtures(fixture: WorkspaceExample, now: number): DecisionsFixture {
  const channels = addChannelsFixtures(fixture, now)
  const byId = new Map<string, string>()
  for (const row of fixture.feed.fibers) {
    const f = row.fiber as { id: string; uid?: string }
    if (f.uid) byId.set(f.id, f.uid)
  }
  const covUid = byId.get('cmbx/covariance') ?? 'cmbx/covariance'
  const fgUid = byId.get('cmbx/foregrounds') ?? 'cmbx/foregrounds'
  const cmbxUid = byId.get('cmbx') ?? 'cmbx'

  // Replace cmbx/covariance's tapestry with the interactive tasting tapestry.
  const covPath = '/fixture-store/workspace/cmbx/covariance/tapestry.html'
  const idx = fixture.files.findIndex(f => f.path === covPath)
  const body = new Blob([INTERACTIVE_TAPESTRY], { type: 'text/html' })
  if (idx >= 0) fixture.files[idx] = { owner: WORKSPACE_HOST, path: covPath, mime: 'text/html', body }
  else fixture.files.push({ owner: WORKSPACE_HOST, path: covPath, mime: 'text/html', body })

  // Add an explicit claim + superseding correction pair and an inline-options ask.
  const claimId = 'dec-claim-1'
  const corrId = 'dec-corr-2'
  const askId = 'dec-ask-3'
  const board = channels.board as Array<BoardRecord & { root: string }>
  board.push(
    {
      id: claimId, root: cmbxUid, fiber: covUid, kind: 'post', timestamp: now - 42 * 60_000,
      to: { label: 'Sam' },
      text: 'All four simulated-sky validation tests pass with the analytic covariance.',
    },
    {
      id: corrId, root: cmbxUid, fiber: covUid, kind: 'post', timestamp: now - 16 * 60_000,
      to: { label: 'Sam' },
      corrects: claimId,
      text: 'Correction: I ran recovery on the full 5×2pt vector only. Fitted to the cross-correlations alone, the amplitude shifts 1.0σ low even without noise. Most arguable: keeping the linear alignment model — choice is yours.',
    },
    {
      id: askId, root: cmbxUid, fiber: fgUid, kind: 'asked', timestamp: now - 11 * 60_000,
      to: { label: 'Sam' },
      text: 'Cluster foreground mask threshold: **5σ** keeps 94% area (0.3σ residual); **3σ** removes residual at 11% area cost.',
      options: [
        { id: '5sigma', label: 'Keep 5σ mask', default: true, mode: 'default-go' },
        { id: '3sigma', label: 'Switch to 3σ mask', mode: 'hold' },
      ],
    },
  )
  channels.waiting[fgUid] = { id: askId, at: now - 11 * 60_000 }

  return {
    channels,
    decisions: {
      [covUid]: {
        'ia-model': {
          id: 'ia-model',
          choice: 'linear',
          label: 'Keep linear alignment',
          kind: 'choice',
          mode: 'default-go',
          delivered: true,
          at: now - 5 * 60_000,
        },
      },
    },
    skeptic: {
      [covUid]: {
        verdict: 'caveat',
        holes: [
          'The 5×2pt pass hid a 1.0σ recovery shift in the 3×2pt subset until checked separately.',
          'Simulated mocks dropped strong alignments after the initial null test failed — post-hoc sky change.',
        ],
        alternative: 'Run a pre-registered alignment-bracketed stress test before freezing the covariance.',
        challenger: 'neon-flash',
        content_hash: 'fixture-hash-1',
        at: now - 12 * 60_000,
      },
    },
    supersededBy: { [claimId]: corrId },
    pulse: {
      hosts: { up: 5, total: 6, skewed: ['remote-node-02'], unreachable: ['remote-node-03'] },
      workers: { working: 18, idle: 4, blocked: 0, awaiting_review: 3, orchestrator_review: 2 },
      attention: { asks: 2, waiting: 5, human_6h: 14, total_6h: 412 },
      fuel: {
        claude: { status: 'ok', authenticated: true, remaining_pct: 19 },
        antigravity: { status: 'ok', authenticated: true, remaining_pct: 83 },
        copilot: { status: 'ok', authenticated: true, remaining_pct: 71 },
        checked_at: new Date(now - 60_000).toISOString(),
      },
    },
  }
}
