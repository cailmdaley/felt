/**
 * AppDialog — the paper card the Capture and Stash forms and the settings
 * sheet live in, built on UI SDK Dialog.
 *
 * The dialog traps focus, makes the board inert, closes on Escape (after any
 * open popup inside it), labels itself by its title, and draws its backdrop
 * and card in the top layer, above the board.
 *
 * The chrome is the board's manuscript language: the forms' paper field (`--kbn-form-paper`)
 * under a slightly darker header band, a brass hairline under the header, and
 * EB Garamond throughout. It is small enough to carry inline, with a small
 * sheet for the entrance keyframes (CSS-only, so the content's mount is what
 * triggers it) and the geometry a media query has to answer.
 */

import type { JSX } from 'react'
import { Dialog, DialogBackdrop, DialogContent, DialogTitle } from '@ui-sdk/react/dialog'
import { useEffect, useState, type ReactNode } from 'react'
import { injectStyles } from './injectStyles'

/** Entrance keyframes and viewport geometry — the things inline styles
 *  cannot express. */
function injectAppDialogStyles(): void {
  injectStyles('app-dialog-styles', `
    @keyframes app-dialog-scrim-in { from { opacity: 0; } to { opacity: 1; } }
    @keyframes app-dialog-card-in {
      from { transform: translate(-50%, calc(-50% - 6px)); opacity: 0; }
      to   { transform: translate(-50%, -50%); opacity: 1; }
    }
    /* GEOMETRY LIVES HERE, not in the inline style object beside it, for one
       reason: an inline style cannot be answered by a media query, and below
       700px this card stops being a centred sheet of paper and becomes the
       whole screen. The paper — ground and type — stays inline;
       only the shape a viewport can argue with is written as a rule. */
    .app-dialog-card {
      box-sizing: border-box;
      position: fixed;
      top: 50%;
      left: 50%;
      transform: translate(-50%, -50%);
      /* 46rem holds four controls at a comfortable width without the yap's
         measure running past a readable line. */
      width: min(46rem, 92vw);
      max-height: 85vh;
      border: 1px solid color-mix(in srgb, var(--kbn-graphite) 22%, transparent);
      border-radius: 4px;
      box-shadow:
        0 1px 0 color-mix(in srgb, var(--kbn-rag) 60%, transparent) inset,
        0 14px 36px color-mix(in srgb, var(--kbn-shade) 26%, transparent),
        0 2px 6px color-mix(in srgb, var(--kbn-shade) 12%, transparent);
      animation: app-dialog-card-in 160ms ease-out;
    }
    /* A card carrying its own two-column page rather than one stack of fields
       — the settings sheet. Wider because a rail plus a pane needs the room,
       and taller because the thing being edited is a file, not a form: the
       measure that matters is how much of it you can see at once. */
    .app-dialog-card-wide {
      width: min(64rem, 94vw);
      max-height: 88vh;
      height: min(44rem, 88vh);
    }
    @media (max-width: 700px), (max-height: 500px) and (pointer: coarse) {
      .app-dialog-card {
        top: var(--app-dialog-top, 0);
        left: 0;
        transform: none;
        width: 100%;
        /* dvh, not vh: the mobile browser's collapsing chrome makes vh taller
           than the screen, which puts the submit button under the fold at the
           exact moment the keyboard is up. The keyboard itself changes neither
           unit on an iPhone: useAboveKeyboard measures what it leaves. */
        height: var(--app-dialog-room, 100dvh);
        max-height: var(--app-dialog-room, 100dvh);
        border: none;
        border-radius: 0;
        box-shadow: none;
        animation: app-dialog-sheet-in 160ms ease-out;
      }
      /* Every field at 16px, because iOS zooms the page for anything smaller
         and a zoomed page cannot be scrolled back. */
      .app-dialog-card input,
      .app-dialog-card select,
      .app-dialog-card textarea {
        font-size: var(--type-row);
      }
      .app-dialog-card button,
      .app-dialog-card select,
      .app-dialog-card .form-chrome {
        min-height: 44px;
      }
      .app-dialog-card .form-chrome input[type="checkbox"] {
        width: 22px;
        height: 22px;
      }
      /* The footer belongs to the BOTTOM EDGE, two ways, because a form can
         be shorter or taller than the screen and both must land right.
         min-height plus margin-top:auto pushes it down when the content is
         short (otherwise it floats mid-screen with a field of blank paper
         under it); sticky pins it when the content scrolls, which is the
         case that matters once the keyboard is up. */
      .app-dialog-body > .form-sheet {
        min-height: 100%;
      }
      .app-dialog-body > * > .form-foot {
        margin-top: auto;
        position: sticky;
        bottom: -16px;
        margin-left: -22px;
        margin-right: -22px;
        margin-bottom: -16px;
        padding: 10px 22px calc(14px + env(safe-area-inset-bottom, 0px));
        background: var(--kbn-form-well);
        border-top: 1px solid color-mix(in srgb, var(--kbn-graphite) 10%, transparent);
      }
      /* Esc and ⌘↵ are a keyboard's line, and a phone has neither key. */
      .app-dialog-body > * > .form-foot > .form-foot-hint {
        display: none;
      }
      .app-dialog-body > * > .form-foot > .form-buttons {
        flex: 1;
        gap: 10px;
      }
      .app-dialog-body > * > .form-foot > .form-buttons > .form-btn {
        flex: 1;
      }
    }
    @keyframes app-dialog-sheet-in {
      from { transform: translateY(10px); opacity: 0; }
      to   { transform: none; opacity: 1; }
    }
    @media (prefers-reduced-motion: reduce) {
      .app-dialog-card { animation: none; }
    }
  `)
}

const appDialogOverlayStyles: React.CSSProperties = {
  position: 'fixed',
  inset: 0,
  background: 'color-mix(in srgb, var(--kbn-shade) 45%, transparent)',
  backdropFilter: 'blur(2px)',
  animation: 'app-dialog-scrim-in 120ms ease-out',
}

/** The paper, and only the paper — see `.app-dialog-card` for the shape. */
const appDialogContentStyles: React.CSSProperties = {
  background: 'var(--kbn-form-paper)',
  backgroundImage:
    'linear-gradient(135deg, color-mix(in srgb, var(--kbn-owed) 2.5%, transparent) 0%, transparent 60%),' +
    'linear-gradient(315deg, color-mix(in srgb, var(--kbn-graphite) 2%, transparent) 0%, transparent 70%)',
  color: 'var(--kbn-graphite)',
  fontFamily: "var(--font-serif)",
  display: 'flex',
  flexDirection: 'column',
  overflow: 'hidden',
}

const headerStyles: React.CSSProperties = {
  position: 'relative',
  padding: '13px 22px 11px',
  background: 'var(--kbn-form-band)',
  borderBottom: '1px solid color-mix(in srgb, var(--kbn-graphite) 10%, transparent)',
  flex: 'none',
}

/** The brass hairline under the header, fading out at both ends. */
const headerRuleStyles: React.CSSProperties = {
  position: 'absolute',
  left: 0,
  right: 0,
  bottom: '-1px',
  height: '1px',
  background:
    'linear-gradient(to right, transparent 0%, color-mix(in srgb, var(--kbn-owed) 0%, transparent) 6%,' +
    ' color-mix(in srgb, var(--kbn-owed) 55%, transparent) 50%, color-mix(in srgb, var(--kbn-owed) 0%, transparent) 94%, transparent 100%)',
}

/**
 * The part of the screen a phone's keyboard leaves, as the card's own custom
 * properties: the sheet ends above the keys, with its footer in reach.
 */
function useAboveKeyboard(): React.CSSProperties {
  const [style, setStyle] = useState<React.CSSProperties>({})
  useEffect(() => {
    const view = window.visualViewport
    if (!view) return
    const measure = (): void => {
      // Zoomed in, the viewport is a window onto the page and says nothing of a keyboard.
      const covered = view.scale < 1.01 && window.innerHeight - view.height > 80
      setStyle(covered ? { '--app-dialog-room': `${Math.round(view.height)}px`, '--app-dialog-top': `${Math.round(view.offsetTop)}px` } as React.CSSProperties : {})
    }
    measure()
    view.addEventListener('resize', measure)
    view.addEventListener('scroll', measure)
    return () => {
      view.removeEventListener('resize', measure)
      view.removeEventListener('scroll', measure)
    }
  }, [])
  return style
}

export interface AppDialogProps {
  open: boolean
  onOpenChange: (next: boolean) => void
  title: ReactNode
  /** Small mono kicker on the right of the title row (e.g. `shuttle · capture`). */
  eyebrow?: ReactNode
  /**
   * Widen and fix the card's height — for a child that is a PAGE (a rail and
   * a pane) rather than a column of fields. A form should be as tall as its
   * fields; a page should be as tall as the room allows, so its own scroll
   * region does not change size as you move between sections.
   */
  wide?: boolean
  /**
   * Hand the body to the child whole: no padding, no scroll of its own.
   *
   * The default body is one padded scroll region, which is right for a form
   * and wrong for anything with two panes — a single outer scrollbar would
   * carry the rail off the top of the card as you read down the pane. A flush
   * child owns its own layout and its own overflow.
   */
  flush?: boolean
  initialFocus?: 'auto' | 'content' | 'none'
  children: ReactNode
}

export function AppDialog({
  open,
  onOpenChange,
  title,
  eyebrow,
  wide,
  flush,
  initialFocus,
  children,
}: AppDialogProps): JSX.Element {
  injectAppDialogStyles()
  const above = useAboveKeyboard()
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogBackdrop style={appDialogOverlayStyles} />
      <DialogContent
        initialFocus={initialFocus}
        className={wide ? 'app-dialog-card app-dialog-card-wide' : 'app-dialog-card'}
        style={{ ...appDialogContentStyles, ...above }}
      >
        <div style={headerStyles}>
          <div
            style={{
              display: 'flex',
              alignItems: 'baseline',
              justifyContent: 'space-between',
              gap: '12px',
            }}
          >
            <DialogTitle
              style={{
                margin: 0,
                fontSize: 'var(--type-prose)',
                fontWeight: 600,
                lineHeight: 'var(--leading-tight)',
              }}
            >
              {title}
            </DialogTitle>
            {eyebrow && (
              <span
                style={{
                  fontFamily: 'var(--font-serif)',
                  fontSize: 'var(--type-note)',
                  fontVariant: 'all-small-caps',
                  letterSpacing: 'var(--track-kicker)',
                  color: 'var(--kbn-graphite-faint)',
                }}
              >
                {eyebrow}
              </span>
            )}
          </div>
          <span style={headerRuleStyles} aria-hidden="true" />
        </div>
        {/* One scroll region; the child owns its own internal rhythm so the
            form's blocks are all direct siblings on one alignment grid. */}
        <div
          className="app-dialog-body"
          style={
            flush
              ? { flex: '1 1 auto', minHeight: 0, display: 'flex', overflow: 'hidden' }
              : { padding: '15px 22px 16px', overflowY: 'auto', flex: '1 1 auto' }
          }
        >
          {children}
        </div>
      </DialogContent>
    </Dialog>
  )
}
