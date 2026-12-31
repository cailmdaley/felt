// The Fleet Map's signs, drawn the way an engraver would put them in a map's
// key: an outline, and one shaded flank. The signs for states are the buildings
// the land shows for them (a kiln works, a lighthouse calls), so the key and
// the country speak the same language.

/** Each sign on a 32 px square: its lines, and the flank in shade. */
export const SIGNS = {
  working: [
    'M5 27H27M10 27C10 20 13 17 13.5 11H18.5C19 17 22 20 22 27M14 27V23.5A2 2 0 0 1 18 23.5V27M16 8C13.5 6.5 18.5 5 16 2.5',
    'M16 11H18.5C19 17 22 20 22 27H18V23.5A2 2 0 0 0 16 21.5Z',
  ],
  asking: [
    'M5 27H27M12 27L13.4 13H18.6L20 27M12.4 13H19.6M13.6 13V9.5H18.4V13M13 9.5L16 6.5L19 9.5M10.5 11L5 9.5M10.5 8L6 4.5M21.5 11L27 9.5M21.5 8L26 4.5M12.8 19H19.2',
    'M16 13H18.6L20 27H16Z',
  ],
  resting: [
    'M4 27H28M7 27V17.5H25V27M5.5 17.5L9.5 11H22.5L26.5 17.5M19.5 11V7.5H22V11M14 27V22H18V27M10 20.5V23M22 20.5V23',
    'M18 17.5H25V27H18Z',
  ],
  review: [
    'M5 27H27M8 27V16.5M24 27V16.5M6.5 16.5H25.5M8 16.5C9.5 12 12.5 10 16 10C19.5 10 22.5 12 24 16.5M12 27V21.5A4 4 0 0 1 20 21.5V27M16 2.5L17.1 5.4L20 6.5L17.1 7.6L16 10L14.9 7.6L12 6.5L14.9 5.4Z',
    'M16 10C19.5 10 22.5 12 24 16.5H16ZM20 16.5H24V27H20Z',
  ],
  untended: [
    'M4 27H28M8 27V12L10 13.5L11.5 9.5L13 12V27M13 16C14 13.5 17 12.5 19 13.5M22 27V17L20.5 18.5L19.5 16.5M25 27V20.5L22 19M15 27C15 24.5 14.5 23.5 13.8 22.5M16 27C16.2 24.5 17 23.5 18.4 23',
    'M10.5 13L11.5 9.5L13 12V27H10.5ZM22 17L25 20.5V27H22Z',
  ],
  shared: [
    'M3 25H29M5 25V11H9V25M23 25V11H27V25M4.5 11L7 7.5L9.5 11M22.5 11L25 7.5L27.5 11M9 18H23M9 25C10 20.5 14 19 16 19C18 19 22 20.5 23 25M9 15.5H23',
    'M7 11H9V25H7ZM25 11H27V25H25Z',
  ],
  find: ['M13.5 21A7.5 7.5 0 1 0 13.5 6A7.5 7.5 0 0 0 13.5 21ZM19 18.8L27 27M9.5 13.5A4 4 0 0 1 13.5 9.5', ''],
  names: ['M4 24L10 8L16 24M6.2 18.5H13.8M28 14V24M28 19A5 5 0 1 0 18 19A5 5 0 0 0 28 19', ''],
  key: ['M6 6H26V26H6ZM10 11H12M15 11H22M10 16H12M15 16H22M10 21H12M15 21H22', ''],
  options: ['M7 10H25M7 16H25M7 22H25', ''],
} as const

export type SignName = keyof typeof SIGNS

const SVG = 'http://www.w3.org/2000/svg'

function path(className: string, d: string): SVGPathElement {
  const p = document.createElementNS(SVG, 'path')
  p.setAttribute('class', className)
  p.setAttribute('d', d)
  return p
}

function drawing(className: string, side: number): SVGSVGElement {
  const svg = document.createElementNS(SVG, 'svg')
  svg.setAttribute('class', className)
  svg.setAttribute('viewBox', `0 0 ${side} ${side}`)
  svg.setAttribute('aria-hidden', 'true')
  return svg
}

export function sign(name: SignName): SVGSVGElement {
  const [line, shade] = SIGNS[name]
  const svg = drawing('map-sign', 32)
  if (shade) svg.append(path('shade', shade))
  svg.append(path('line', line))
  return svg
}

/** One stroke or shape of the rose, on a 100 px square. */
export interface RosePart { part: 'ring' | 'ticks' | 'light' | 'shade' | 'north light' | 'north shade'; d: string }

/** A compass rose: eight points, each half in light and half in shade, in a graduated ring. North is the long gold one. */
export function roseParts(): RosePart[] {
  const at = (angle: number, r: number): string => `${(50 + Math.sin(angle) * r).toFixed(1)} ${(50 - Math.cos(angle) * r).toFixed(1)}`
  let ticks = ''
  for (let i = 0; i < 32; i++) {
    const a = (i * Math.PI) / 16
    ticks += `M${at(a, 46)}L${at(a, i % 8 === 0 ? 38 : i % 4 === 0 ? 41 : 43)}`
  }
  const point = (i: number, reach: number, width: number): [string, string] => {
    const a = (i * Math.PI) / 4
    const half = (side: number): string => `M50 50L${at(a + (side * Math.PI) / 4, width)}L${at(a, reach)}Z`
    return [half(-1), half(1)]
  }
  let light = ''
  let shade = ''
  for (const [i, reach, width] of [[1, 25, 7], [3, 25, 7], [5, 25, 7], [7, 25, 7], [2, 34, 8], [4, 34, 8], [6, 34, 8]] as const) {
    const [l, s] = point(i, reach, width)
    light += l
    shade += s
  }
  const north = point(0, 42, 8.5)
  return [
    { part: 'ring', d: 'M50 4A46 46 0 1 1 49.99 4ZM50 21A29 29 0 1 1 49.99 21Z' },
    { part: 'ticks', d: ticks },
    { part: 'light', d: light },
    { part: 'shade', d: shade },
    { part: 'north light', d: north[0] },
    { part: 'north shade', d: north[1] },
  ]
}

export function rose(): SVGSVGElement {
  const svg = drawing('map-rose', 100)
  svg.append(...roseParts().map(({ part, d }) => path(part, d)))
  return svg
}
