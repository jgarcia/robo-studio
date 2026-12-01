import { fromValues, solveToPose } from './cartesian'
import { BOX_SIZE, CONVEYOR, PICK_POINT, ROBOT_BASE, TABLE } from './cell'

/**
 * Ready-made flows for the saved-positions rail, built from where things are
 * in the cell rather than from hand-taught angles, so they follow the layout
 * if it changes.
 */

export type ProgramStep = {
  name: string
  angles: number[]
  /** 0 closed … 1 open. */
  grip: number
}

export type Flow = {
  id: string
  name: string
  description: string
  /** How many boxes it moves — what to have ready before pressing Play. */
  boxes: number
  /** Solves the steps from `seed`, normally wherever the arm stands. */
  build: (seed: number[]) => ProgramStep[]
}

type Point = [number, number, number]

/** A world point (Y up, metres) in the robot's base frame (Z up, millimetres). */
function toBase([x, y, z]: readonly [number, number, number]): Point {
  const [bx, by, bz] = ROBOT_BASE
  // The base is the world turned -90° about X: world Y is base Z, world Z is base -Y.
  return [(x - bx) * 1000, -(z - bz) * 1000, (y - by) * 1000]
}

const mm = (metres: number) => metres * 1000
const HALF_BOX = mm(BOX_SIZE / 2)
/** Height of the bench top in the base frame — the base is bolted to it. */
const BENCH = mm(TABLE.height - ROBOT_BASE[1])
const BELT = mm(CONVEYOR.surface - ROBOT_BASE[1])
/** Let go this far above where the box will rest, so it settles rather than being pushed in. */
const DROP = 10

/** TCP on the centre of a box waiting at the belt's stop. */
export const PICK_TCP = toBase(PICK_POINT)

/**
 * Pick & place sets the box down here: on the bench in front of the belt,
 * well inside the reachable strip. It lets go a box-height up, so the first
 * box drops a little and a second run lands on top of it rather than inside.
 */
export const PLACE_TCP: Point = [-300, -300, BENCH + HALF_BOX + mm(BOX_SIZE * 1.6)]

/**
 * Palletize's 2×2 grid, 70 mm pitch (50 mm boxes, 20 mm apart), off to the
 * side of the pick & place spot so the two flows don't land on each other.
 */
export const PALLET_SLOTS: Point[] = [
  [-215, -300],
  [-145, -300],
  [-215, -370],
  [-145, -370],
].map(([x, y]) => [x, y, BENCH + HALF_BOX + DROP])

/**
 * Return to belt lets go here: over the belt, upstream of the stop, so the
 * belt carries the box back down to be picked again.
 */
export const RETURN_TCP: Point = [-560, 0, BELT + HALF_BOX + DROP]

/** Clearance above pick and place for the approach and the retreat, millimetres. */
const CLEARANCE = 90

/**
 * Tool pointing straight down, jaws along the base Y: they close across the
 * belt, on the box's sides. Along the belt they would meet its front and back,
 * and the jaw behind would land on the next box queued 12 mm upstream.
 */
const DOWN = [180, 0, 90]

const OPEN = 0.6
const CLOSED = 0

const raise = ([x, y, z]: Point, by: number): Point => [x, y, z + by]

type PlanStep = { name: string; at: Point | null; grip: number }

/**
 * One box from `from` to `to`, as eight steps. The jaws close and open in
 * steps of their own, at the same angles as the step before: a grasp needs the
 * jaws open while the arm arrives around the box.
 */
function transfer(from: Point, to: Point, prefix = ''): PlanStep[] {
  const name = (step: string) => `${prefix}${step}`
  return [
    { name: name('Above pick'), at: raise(from, CLEARANCE), grip: OPEN },
    { name: name('At pick'), at: from, grip: OPEN },
    { name: name('Grip'), at: null, grip: CLOSED },
    { name: name('Lift'), at: raise(from, CLEARANCE), grip: CLOSED },
    { name: name('Above place'), at: raise(to, CLEARANCE), grip: CLOSED },
    { name: name('Place'), at: to, grip: CLOSED },
    { name: name('Release'), at: null, grip: OPEN },
    { name: name('Retreat'), at: raise(to, CLEARANCE), grip: OPEN },
  ]
}

/**
 * Solves a plan into rail steps. Each pose is seeded from the one before, so
 * the arm keeps one shape through the whole flow instead of flipping between
 * configurations; a null `at` keeps the previous angles.
 */
function solve(plan: PlanStep[], seed: number[]): ProgramStep[] {
  let angles = seed
  return plan.map(({ name, at, grip }) => {
    if (at) {
      const result = solveToPose(fromValues([...at, ...DOWN]), angles)
      if (!result.reached) throw new Error(`Flow step "${name}" is out of reach`)
      angles = result.angles
    }
    return { name, angles, grip }
  })
}

/** Takes the box waiting at the pick point and sets it down on the bench. */
export function pickAndPlace(seed: number[]): ProgramStep[] {
  return solve(transfer(PICK_TCP, PLACE_TCP), seed)
}

export const FLOWS: Flow[] = [
  {
    id: 'pick-place',
    name: 'Pick & place',
    description: 'Belt stop to the bench. Run it twice to stack two.',
    boxes: 1,
    build: pickAndPlace,
  },
  {
    id: 'palletize',
    name: 'Palletize 2×2',
    description: 'Four boxes off the belt into a grid on the bench.',
    boxes: 4,
    build: (seed) =>
      // The next box rolls up to the stop while the arm is away placing.
      solve(
        PALLET_SLOTS.flatMap((slot, i) => transfer(PICK_TCP, slot, `Box ${i + 1} · `)),
        seed,
      ),
  },
  {
    id: 'return',
    name: 'Return to belt',
    description: 'Takes the pick & place box back onto the belt.',
    boxes: 1,
    build: (seed) =>
      solve(transfer([PLACE_TCP[0], PLACE_TCP[1], BENCH + HALF_BOX], RETURN_TCP), seed),
  },
]
