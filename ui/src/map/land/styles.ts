// How each country builds: its walls, its roofs, the shape of its houses, and what it raises where a
// town's own note stands. The forms that say what a thread is doing are put together in build.ts out
// of the wings and towers given here, so that they read the same under every roof. Which country
// builds how comes from its notes (culture.ts).
import { CULTURE, type Culture } from './culture.js'
import { ROOF, WALL } from './townshade.js'

const { PI } = Math

/** Puts up the parts of one building. x is along its front, z towards the street, y up from its floor. */
export interface Mason {
  /** A block of length `L`, width `W` and height `H` under a roof that rises `R` to a ridge along its length. */
  block(
    x: number,
    z: number,
    L: number,
    W: number,
    H: number,
    R: number,
    wall: number,
    roof: number,
    o?: {
      /** 0 for gables, 1 for a pyramid. */
      hip?: number
      /** How far the eaves stand out, and how far their corners sweep up. */
      over?: number
      sweep?: number
      turn?: number
      y?: number
    },
  ): void
  /** A drum of radius `r0` at its foot and `r1` at its head under a cone, or a dome, that rises `R`. */
  drum(
    x: number,
    z: number,
    r0: number,
    r1: number,
    H: number,
    R: number,
    wall: number,
    roof: number,
    o?: { y?: number; over?: number; dome?: boolean },
  ): void
  /** 0 to 1, always the same for one building. */
  roll(k: number): number
  /** In the mountains, by the sea, and how green the land is. */
  high: boolean
  coast: boolean
  lush: number
  cited: number
  town: number
}

export interface Style {
  /** The roof it is known by from afar. */
  roof: number
  /** Its walls: of houses, of great buildings, of forts, and of what has lost its roof. */
  plain: number
  fine: number
  fort: number
  rough: number
  /** Steps and columns. */
  step: number
  post: number
  /** Whether it has chimneys. */
  hearths: boolean
  house(): void
  /** The building of a town's own note, the tallest of the town. */
  church(grand: boolean): void
  /** Part of a larger building under a roof of its own. `hip` is how far its ends slope too, where roofs do. */
  wing(x: number, z: number, L: number, W: number, H: number, R: number, wall: number, turn?: number, hip?: number): void
  /** A square tower `w` across and `h` to its cap, and a round one of radius `r`. */
  tower(x: number, z: number, w: number, h: number, wall: number): void
  turret(x: number, z: number, r: number, h: number, wall: number): void
  /** The roof over the columns of a hall. */
  canopy(): void
  chimney(x: number, z: number, h: number): void
}

type Build = (m: Mason) => Style

/** Gabled and hipped roofs: what timber, plank and tile share. `pitch` is how steep they are. */
function gabled(m: Mason, roof: number, pitch: number, over: number) {
  const { block, drum } = m
  return {
    roof,
    hearths: true,
    step: WALL.ashlar,
    post: WALL.ashlar,
    wing: (x, z, L, W, H, R, wall, turn = 0, hip = 0) => block(x, z, L, W, H, R * pitch, wall, roof, { turn, hip, over }),
    tower: (x, z, w, h, wall) => {
      block(x, z, w, w, h, 0, wall, ROOF.stone, { over: 0.001 })
      block(x, z, w * 1.06, w * 1.06, 0.003, w * 1.5 * pitch, wall, roof, { hip: 1, over: 0.001, y: h - 0.001 })
    },
    turret: (x, z, r, h, wall) => drum(x, z, r, r, h, r * 1.8 * pitch, wall, roof),
    canopy: () => block(0, 0, 0.061, 0.087, 0.006, 0.019, WALL.ashlar, ROOF.lead, { y: 0.0525, over: 0.002, turn: PI / 2 }),
    chimney: (x, z, h) => block(x, z, 0.007, 0.0065, h, 0, WALL.brick, ROOF.lead, { over: 0 }),
  } satisfies Partial<Style>
}

const timber: Build = (m) => {
  const { block, drum, roll, high, coast, lush, cited } = m,
    roof = high ? ROOF.shingle : lush > 0.42 && !coast && roll(m.town % 7) < 0.25 ? ROOF.thatch : ROOF.slate,
    solid = roof === ROOF.thatch ? ROOF.slate : roof,
    kind = roll(1),
    wall = high
      ? WALL.log
      : coast
        ? kind < 0.7
          ? WALL.brick
          : WALL.lime
        : kind < 0.6
          ? WALL.half
          : kind < 0.8
            ? WALL.brick
            : WALL.stone,
    kit = gabled(m, solid, 1.15, 0.005),
    { chimney } = kit
  return {
    ...kit,
    roof,
    plain: high ? WALL.log : WALL.half,
    fine: high ? WALL.stone : coast ? WALL.brick : WALL.ashlar,
    fort: WALL.stone,
    rough: WALL.stone,
    house() {
      const v = roll(2)
      if (high) {
        // a chalet: broad low roof, gable to the valley, a balcony across the front
        const L = 0.047 + 0.01 * v
        block(0, 0, 0.054, L, 0.029, 0.017, wall, roof, { over: 0.0095, turn: PI / 2 })
        block(0, 0.03, L * 0.94, 0.007, 0.0026, 0, WALL.log, ROOF.shingle, { y: 0.0125, over: 0 })
        chimney(0.008, -0.012, 0.047)
      } else if (cited >= 3 && v < 0.7) {
        // a town house: its gable to the street, each floor standing out over the one below
        const W = 0.034 + 0.006 * v
        block(0, 0, 0.044, W, 0.022, 0, wall === WALL.half ? WALL.stone : wall, solid, { over: 0, turn: PI / 2 })
        block(0, 0.001, 0.05, W + 0.005, 0.03, 0.034 + 0.008 * v, wall, solid, { y: 0.022, turn: PI / 2, over: 0.004 })
        chimney(0.009, -0.012, 0.082)
      } else if (v > 0.6) {
        // a farmhouse with a wing
        const wing = roll(3) < 0.5 ? 1 : -1
        block(0, 0.004, 0.064, 0.034, 0.024, 0.021, wall, roof)
        block(wing * 0.02, -0.022, 0.032, 0.026, 0.02, 0.017, wall, roof, { turn: PI / 2 })
        chimney(-wing * 0.022, 0.004, 0.049)
      } else {
        // a cottage
        block(0, 0, 0.05 + 0.012 * v, 0.036, 0.023, 0.022, wall, roof, {
          hip: roof === ROOF.thatch ? 0.45 : roll(4) < 0.2 ? 0.6 : 0,
        })
        chimney(0.02, 0, 0.049)
        if (roll(5) < 0.5) block(-0.036, 0.002, 0.018, 0.026, 0.014, 0.011, wall, roof)
      }
    },
    church(grand) {
      // the long side lies along the street; the tower ends it
      const w = high ? WALL.stone : coast ? WALL.brick : WALL.ashlar
      block(-0.014, 0, 0.088, 0.04, 0.043, 0.034, w, solid)
      block(0.047, 0, 0.032, 0.032, grand ? 0.105 : 0.086, 0, w, ROOF.stone, { over: 0.001 })
      block(0.047, 0, 0.034, 0.034, 0.003, grand ? 0.085 : 0.066, w, grand ? ROOF.lead : solid, {
        hip: 1,
        over: 0.001,
        y: grand ? 0.104 : 0.085,
      })
      drum(-0.058, 0, 0.016, 0.016, 0.036, 0.018, w, solid)
      if (grand) {
        block(-0.022, 0, 0.032, 0.088, 0.041, 0.027, w, solid, { turn: PI / 2 })
        for (const z of [-1, 1]) block(-0.014, z * 0.026, 0.084, 0.015, 0.024, 0.006, w, solid)
      }
    },
  }
}

const plank: Build = (m) => {
  const { block, roll, cited, high } = m,
    turf = roll(6) < (high ? 0.7 : 0.28),
    roof = turf ? ROOF.turf : ROOF.board,
    kit = gabled(m, ROOF.board, 1.25, 0.005),
    { chimney } = kit
  /** A board church in steps, each narrower than the one below, with a spirelet on top. */
  const stave = (grand: boolean) => {
    const w = WALL.log,
      r = ROOF.board,
      up = grand ? 0.026 : 0
    block(0, 0, 0.104, 0.062, 0.013, 0.02, w, r, { hip: 0.7, over: 0.006 })
    block(0, 0, 0.082, 0.038, 0.044, 0.036, w, r, { over: 0.007 })
    if (grand) block(0, 0, 0.05, 0.024, 0.075, 0.03, w, r, { over: 0.006 })
    block(0, 0, 0.022, 0.022, 0.08 + up, 0.014, w, r, { hip: 1, over: 0.006 })
    block(0, 0, 0.013, 0.013, 0.1 + up, 0.046, w, r, { hip: 1, over: 0.004 })
    block(0.012, 0.034, 0.022, 0.016, 0.018, 0.02, w, r, { turn: PI / 2, over: 0.004 })
  }
  return {
    ...kit,
    roof: ROOF.board,
    plain: WALL.plank,
    fine: WALL.plank,
    fort: WALL.stone,
    rough: WALL.stone,
    post: WALL.white,
    house() {
      const v = roll(2)
      if (cited >= 3 && v < 0.7) {
        // two floors, with a gable over the door
        block(0, 0, 0.058, 0.038, 0.044, 0.026, WALL.plank, roof)
        block(0, 0.012, 0.022, 0.022, 0.05, 0.016, WALL.plank, roof, { turn: PI / 2, over: 0.003 })
        chimney(0.014, -0.004, 0.078)
        block(0, 0.026, 0.026, 0.011, 0.003, 0, WALL.white, ROOF.shingle, { y: 0.019, over: 0 })
      } else if (v > 0.55) {
        // a long house and its barn
        const side = roll(3) < 0.5 ? 1 : -1
        block(0, 0.006, 0.066, 0.031, 0.023, 0.024, WALL.plank, roof)
        block(side * 0.022, -0.025, 0.036, 0.024, 0.018, 0.02, WALL.log, ROOF.turf, { turn: PI / 2 })
        chimney(-side * 0.006, 0.006, 0.054)
      } else {
        // a cabin, its gable to the street, as boat houses have it
        block(0, 0, 0.052, 0.034 + 0.006 * v, 0.024, 0.028, WALL.plank, roof, { turn: PI / 2 })
        chimney(0, -0.008, 0.059)
        if (roll(5) < 0.45) block(0.03, -0.006, 0.024, 0.028, 0.014, 0.012, WALL.log, roof)
      }
    },
    church: stave,
  }
}

const tile: Build = (m) => {
  const { block, drum, roll, cited, high } = m,
    roof = ROOF.tile,
    wall = high ? WALL.stone : roll(1) < 0.22 ? WALL.stone : WALL.plaster,
    kit = gabled(m, roof, 0.62, 0.0045)
  return {
    ...kit,
    plain: WALL.plaster,
    fine: roll(1) < 0.5 ? WALL.ashlar : WALL.plaster,
    fort: WALL.stone,
    rough: WALL.stone,
    canopy: () => block(0, 0, 0.061, 0.087, 0.006, 0.015, WALL.ashlar, roof, { y: 0.0525, over: 0.003, turn: PI / 2 }),
    house() {
      const v = roll(2),
        side = roll(3) < 0.5 ? 1 : -1
      if (cited >= 3 && v < 0.72) {
        // tall and plain, a lower house leaning on it
        block(side * 0.008, 0, 0.038 + 0.008 * v, 0.042, 0.062, 0.01, wall, roof, { hip: roll(4) < 0.4 ? 0.8 : 0 })
        block(-side * 0.024, 0.003, 0.028, 0.036, 0.036 + 0.008 * v, 0.008, wall, roof, { turn: roll(5) < 0.5 ? PI / 2 : 0 })
      } else if (v > 0.62) {
        // a farm round a corner of yard, with a dovecote
        block(0, -0.01, 0.062, 0.03, 0.03, 0.009, wall, roof)
        block(side * 0.022, 0.016, 0.034, 0.024, 0.022, 0.007, wall, roof, { turn: PI / 2 })
        block(-side * 0.026, -0.008, 0.017, 0.017, 0.052, 0.009, wall, roof, { hip: 1, over: 0.003 })
      } else {
        block(0, 0, 0.044 + 0.012 * v, 0.036, 0.036 + 0.014 * roll(7), 0.0095, wall, roof)
        if (roll(5) < 0.6) block(side * 0.032, -0.003, 0.024, 0.028, 0.022, 0.007, wall, roof)
        block(-side * 0.012, -0.004, 0.008, 0.007, 0.054, 0.002, WALL.lime, roof, { over: 0.001 })
      }
    },
    church(grand) {
      // a broad nave and a bell tower that stands by itself
      const w = grand ? WALL.ashlar : WALL.plaster
      block(-0.012, 0, 0.09, 0.034, 0.05, 0.013, w, roof)
      for (const z of [-1, 1]) block(-0.012, z * 0.023, 0.086, 0.017, 0.028, 0.006, w, roof)
      drum(-0.06, 0, 0.016, 0.016, 0.036, 0.009, w, roof)
      block(0.05, 0.02, 0.023, 0.023, grand ? 0.128 : 0.106, 0, w, ROOF.stone, { over: 0.002 })
      block(0.05, 0.02, 0.023, 0.023, 0.002, 0.016, w, roof, { hip: 1, over: 0.003, y: grand ? 0.128 : 0.106 })
      if (grand) {
        block(-0.026, 0, 0.04, 0.076, 0.048, 0.012, w, roof, { turn: PI / 2 })
        drum(-0.026, 0, 0.021, 0.021, 0.02, 0.024, w, roof, { y: 0.056, dome: true })
        drum(-0.026, 0, 0.005, 0.005, 0.008, 0.006, w, roof, { y: 0.1, over: 0.001 })
      }
    },
  }
}

const dome: Build = (m) => {
  const { block, drum, roll, cited, high } = m,
    wall = high ? WALL.stone : WALL.wash,
    flat = ROOF.lime,
    blue = ROOF.glaze
  const bulb = (x: number, z: number, r: number, y: number, h = 0.006, roof: number = blue) =>
    drum(x, z, r, r, h, r * 0.98, wall, roof, { y, over: 0.0006, dome: true })
  return {
    roof: flat,
    plain: wall,
    fine: WALL.wash,
    fort: WALL.stone,
    rough: WALL.stone,
    step: WALL.white,
    post: WALL.white,
    hearths: false,
    chimney: () => {},
    wing: (x, z, L, W, H, R, w, turn = 0) => {
      block(x, z, L, W, H + R * 0.25, 0, w, flat, { turn, over: 0 })
      if (R > 0.0175) bulb(x, z, W * 0.4, H + R * 0.25)
    },
    tower: (x, z, w, h, wl) => {
      block(x, z, w, w, h, 0, wl, flat, { over: 0.001 })
      bulb(x, z, w * 0.46, h, 0.008)
    },
    turret: (x, z, r, h, wl) => drum(x, z, r, r, h, r, wl, blue, { over: 0.0006, dome: true }),
    canopy() {
      block(0, 0, 0.089, 0.063, 0.007, 0, WALL.white, flat, { y: 0.0525, over: 0.001 })
      bulb(0, 0, 0.026, 0.0595, 0.008)
    },
    house() {
      const v = roll(2),
        side = roll(3) < 0.5 ? 1 : -1
      if (cited >= 3 && v < 0.75) {
        // white boxes one on another, and a dome for the look-out
        block(0, 0, 0.056, 0.042, 0.026, 0, wall, flat, { over: 0 })
        block(side * 0.009, -0.004, 0.034, 0.032, 0.05, 0, wall, flat, { over: 0 })
        if (v < 0.5) bulb(side * 0.009, -0.004, 0.0135, 0.05)
        block(-side * 0.02, 0.014, 0.014, 0.012, 0.037, 0, wall, flat, { over: 0 })
      } else {
        block(0, 0, 0.04 + 0.01 * v, 0.036, 0.024 + 0.008 * roll(7), 0, wall, flat, { over: 0 })
        if (roll(5) < 0.7) block(side * 0.03, 0.005 - 0.012 * v, 0.024, 0.026, 0.016, 0, wall, flat, { over: 0 })
        if (roll(4) < 0.22) drum(0, 0, 0.0145, 0.0145, 0.03, 0.013, wall, roll(8) < 0.5 ? blue : flat, { over: 0, dome: true })
        // steps up to the roof
        block(-side * 0.027, 0.004, 0.008, 0.02, 0.012, 0, wall, flat, { over: 0 })
      }
    },
    church(grand) {
      const w = WALL.wash
      block(0, 0, 0.086, 0.036, 0.034, 0, w, flat, { over: 0 })
      block(-0.008, 0, 0.036, 0.07, 0.034, 0, w, flat, { over: 0 })
      drum(-0.008, 0, 0.0215, 0.0215, 0.052, 0.0225, w, blue, { over: 0.0008, dome: true })
      drum(-0.008, 0, 0.0035, 0.0035, 0.006, 0.006, w, blue, { y: 0.074, over: 0.0004, dome: true })
      block(0.044, 0.004, 0.021, 0.021, grand ? 0.1 : 0.08, 0, w, flat, { over: 0.001 })
      bulb(0.044, 0.004, 0.0094, grand ? 0.1 : 0.08, 0.004)
      if (grand)
        for (const [x, z] of [
          [-0.036, -0.024],
          [-0.036, 0.024],
          [0.02, -0.024],
          [0.02, 0.024],
        ])
          drum(x, z, 0.0105, 0.0105, 0.034, 0.0105, w, blue, { over: 0.0004, dome: true })
    },
  }
}

const earth: Build = (m) => {
  const { block, drum, roll, cited } = m,
    w = WALL.earth,
    flat = ROOF.terrace
  /** A buttress that tapers to a point over the wall. */
  const horn = (x: number, z: number, h: number, r = 0.0045) =>
    drum(x, z, r, r * 0.55, h, r * 1.6, w, flat, { over: 0, dome: true })
  const corners = (x: number, z: number, L: number, W: number, h: number, r?: number) => {
    for (const a of [-1, 1]) for (const b of [-1, 1]) horn(x + (a * L) / 2, z + (b * W) / 2, h, r)
  }
  return {
    roof: flat,
    plain: w,
    fine: w,
    fort: w,
    rough: w,
    step: WALL.stone,
    post: WALL.beam,
    hearths: false,
    chimney: () => {},
    wing: (x, z, L, W, H, R, wall, turn = 0) => {
      block(x, z, L, W, H, 0, wall, flat, { turn, over: 0 })
      // a second storey, set back
      if (R > 0.015) block(x, z, L * 0.62, W * 0.7, H + R * 0.75, 0, wall, flat, { turn, over: 0 })
    },
    tower: (x, z, t, h, wall) => {
      block(x, z, t, t, h * 0.62, 0, wall, flat, { over: 0 })
      block(x, z, t * 0.76, t * 0.76, h, 0, wall, flat, { over: 0 })
      corners(x, z, t * 0.7, t * 0.7, h + 0.008, 0.005)
    },
    turret: (x, z, r, h, wall) => drum(x, z, r * 1.15, r * 0.72, h, r * 1.1, wall, flat, { over: 0, dome: true }),
    canopy() {
      block(0, 0, 0.089, 0.063, 0.008, 0, w, flat, { y: 0.0525, over: 0.001 })
      block(0, -0.004, 0.05, 0.034, 0.013, 0, w, flat, { y: 0.0605, over: 0 })
    },
    house() {
      const v = roll(2),
        side = roll(3) < 0.5 ? 1 : -1
      if (cited >= 3 && v < 0.75) {
        // three terraces, each the yard of the one above
        block(0, 0, 0.064, 0.046, 0.021, 0, w, flat, { over: 0 })
        block(side * 0.008, -0.006, 0.045, 0.033, 0.042, 0, w, flat, { over: 0 })
        block(side * 0.015, -0.01, 0.026, 0.023, 0.062, 0, w, flat, { over: 0 })
      } else if (v > 0.6) {
        // round a yard, with a store for grain
        block(0, -0.013, 0.062, 0.022, 0.025, 0, w, flat, { over: 0 })
        block(side * 0.021, 0.01, 0.02, 0.03, 0.019, 0, w, flat, { over: 0 })
        drum(-side * 0.02, 0.013, 0.0095, 0.0085, 0.016, 0.008, w, flat, { over: 0, dome: true })
      } else {
        block(0, 0, 0.046 + 0.012 * v, 0.036, 0.022 + 0.004 * v, 0, w, flat, { over: 0 })
        if (roll(5) < 0.6) block(side * 0.011, -0.005, 0.027, 0.025, 0.041, 0, w, flat, { over: 0 })
        if (roll(4) < 0.3) horn(-side * 0.02, 0.014, 0.034, 0.004)
      }
    },
    church(grand) {
      // a wall of tapering towers towards the street, horns along the roof
      const h = grand ? 0.11 : 0.088
      block(-0.002, -0.006, 0.094, 0.046, 0.042, 0, w, flat, { over: 0 })
      block(-0.002, -0.006, 0.07, 0.03, 0.053, 0, w, flat, { over: 0 })
      drum(0, 0.018, 0.017, 0.0085, h, 0.015, w, flat, { over: 0, dome: true })
      for (const x of [-1, 1]) drum(x * 0.032, 0.018, 0.014, 0.007, h * 0.8, 0.012, w, flat, { over: 0, dome: true })
      for (const x of [-1, 1]) horn(x * 0.049, 0.017, 0.056, 0.006)
      for (const x of [-0.045, -0.015, 0.015, 0.045]) horn(x, -0.029, 0.054)
      if (grand) block(0.0, -0.05, 0.088, 0.046, 0.024, 0, w, flat, { over: 0 })
    },
  }
}

const eaves: Build = (m) => {
  const { block, drum, roll, cited, high } = m,
    roof = high ? ROOF.shingle : ROOF.swept,
    w = WALL.post,
    over = 0.0085,
    sweep = 0.0055
  /** A skirt of roof all round, and a steeper gable standing out of it. */
  const hall = (x: number, z: number, L: number, W: number, H: number, R: number, wall: number, turn = 0, y = 0) => {
    const skirt = Math.min(W * 0.24, R * 0.62)
    block(x, z, L, W, H, skirt * 1.15, wall, roof, { hip: 1, over, sweep, turn, y })
    block(x, z, L * 0.74, W * 0.56, H + skirt * 0.55, R - skirt * 0.55 + 0.004, wall, roof, {
      over: 0.003,
      sweep: 0.002,
      turn,
      y,
    })
  }
  const tiers = (x: number, z: number, w0: number, step: number, n: number, wall: number) => {
    let y = 0
    for (let k = 0; k < n; k++) {
      const t = w0 * (1 - 0.13 * k)
      block(x, z, t, t, step, k === n - 1 ? t * 0.55 : t * 0.34, wall, roof, { hip: 1, over: over * (1.15 - 0.1 * k), sweep, y })
      y += step + t * 0.14
    }
    drum(x, z, 0.0016, 0.0012, 0.016, 0.004, WALL.beam, ROOF.lead, { y: y + w0 * 0.12, over: 0 })
  }
  return {
    roof,
    plain: w,
    fine: w,
    fort: WALL.stone,
    rough: WALL.stone,
    step: WALL.stone,
    post: WALL.red,
    hearths: false,
    chimney: () => {},
    wing: (x, z, L, W, H, R, wall, turn = 0) => hall(x, z, L, W, H, R, wall, turn),
    tower: (x, z, t, h, wall) => tiers(x, z, t, h / 3.6, 3, wall === WALL.stone ? w : wall),
    turret: (x, z, r, h, wall) => {
      block(x, z, r * 1.9, r * 1.9, h * 0.72, 0, wall, ROOF.stone, { over: 0.001 })
      block(x, z, r * 1.6, r * 1.6, h * 0.28, r * 0.9, w, roof, { hip: 1, over, sweep, y: h * 0.72 })
    },
    canopy: () => hall(0, 0, 0.088, 0.062, 0.003, 0.026, WALL.red, 0, 0.0525),
    house() {
      const v = roll(2),
        side = roll(3) < 0.5 ? 1 : -1
      if (cited >= 3 && v < 0.75) {
        // two floors, a skirt of roof between them
        block(0, 0, 0.058, 0.042, 0.021, 0.012, w, roof, { hip: 1, over, sweep })
        hall(0, 0, 0.044, 0.031, 0.018, 0.017, w, 0, 0.025)
      } else if (v > 0.6) {
        // two halls round a yard with a wall
        hall(0, -0.012, 0.062, 0.028, 0.02, 0.016, w)
        block(side * 0.024, 0.014, 0.03, 0.02, 0.016, 0.01, w, roof, { turn: PI / 2, over: 0.005, sweep: 0.003 })
        block(-side * 0.008, 0.03, 0.04, 0.003, 0.009, 0.002, WALL.lime, roof, { over: 0.0015 })
      } else hall(0, 0, 0.05 + 0.012 * v, 0.036, 0.021, 0.019, w)
    },
    church(grand) {
      // a pagoda, and a hall beside it
      block(-0.034, 0, 0.056, 0.056, 0.005, 0, WALL.stone, ROOF.stone, { over: 0 })
      tiers(-0.034, 0, grand ? 0.044 : 0.038, grand ? 0.0165 : 0.0155, grand ? 5 : 4, w)
      hall(0.034, 0, 0.06, 0.044, 0.026, 0.024, w)
      block(0.034, 0, 0.074, 0.058, 0.004, 0, WALL.stone, ROOF.stone, { over: 0 })
    },
  }
}

const NAMED: Record<Culture, Build> = { timber, plank, tile, dome, earth, eaves }
/** By the numbers of `CULTURE`. */
export const STYLES: readonly Build[] = (Object.keys(CULTURE) as Culture[])
  .sort((a, b) => CULTURE[a] - CULTURE[b])
  .map((c) => NAMED[c])
