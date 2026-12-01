import * as THREE from 'three'
import { stepBoxes, type Box, type Layout } from './boxes'

/**
 * The workcell the arm lives in: a bench, a small belt conveyor bolted to it,
 * and the boxes that ride the belt up to the pick point.
 *
 * Unlike `xarm6.ts` — which is authored in the URDF's Z-up frame and rotated on
 * assembly — everything here is authored directly in three.js' Y-up world, in
 * metres. The constants below are the single source of truth for the layout,
 * so a picking routine can ask where the belt stops a box instead of guessing.
 */

export const TABLE = {
  /** X extent. */
  width: 1.7,
  /** Z extent. */
  depth: 0.7,
  /** World Y of the top surface — the plane the robot is bolted to. */
  height: 0.75,
  thickness: 0.04,
}

/**
 * The arm and the belt share this Z, so the belt feeds straight down the arm's
 * own X axis. It is set back towards the rear of the bench to leave the front
 * clear — see PALLET_AREA.
 */
export const WORK_LINE_Z = -0.19

/**
 * Where the robot's base plate sits on the bench. The arm's home pose reaches
 * along its own -X, so it is mounted at the +X end and works back down the
 * bench — which is where the belt runs.
 */
export const ROBOT_BASE: [number, number, number] = [0.42, TABLE.height, WORK_LINE_Z]

export const CONVEYOR = {
  /** Travel direction is +X — boxes are fed towards the robot. */
  length: 0.84,
  width: 0.22,
  /** Centre of the belt along its travel axis. */
  x: -0.33,
  /** Centre line in Z — in line with the base, so the arm feeds straight on. */
  z: WORK_LINE_Z,
  /** World Y of the belt's carrying surface. */
  surface: TABLE.height + 0.15,
  /** Belt speed, m/s. */
  speed: 0.09,
  rollerRadius: 0.03,
}

/** Boxes are 50 mm cubes — comfortably inside the gripper's 85 mm span. */
export const BOX_SIZE = 0.05

/** Gap the queue leaves between boxes once they bunch up at the stop. */
const BOX_GAP = 0.012

/**
 * X the belt stops a box at: the discharge end, ~440 mm out from the base and
 * well inside the arm's 700 mm envelope.
 */
export const PICK_X = CONVEYOR.x + CONVEYOR.length / 2 - 0.08

/** Centre of a box resting at the pick point, world space. */
export const PICK_POINT: [number, number, number] = [
  PICK_X,
  CONVEYOR.surface + BOX_SIZE / 2,
  CONVEYOR.z,
]

/** X a new box enters the belt at. */
const SPAWN_X = CONVEYOR.x - CONVEYOR.length / 2 + 0.07

/**
 * The clear strip of bench in front of the belt — where a palletizing surface
 * goes. This is the free *space*; only part of it is inside the arm's envelope
 * (see the README for the reachable footprint).
 */
export const PALLET_AREA = {
  y: TABLE.height,
  minX: -TABLE.width / 2 + 0.04,
  maxX: TABLE.width / 2 - 0.04,
  /** Clear of the conveyor's side rail. */
  minZ: CONVEYOR.z + CONVEYOR.width / 2 + 0.04,
  maxZ: TABLE.depth / 2 - 0.04,
}

/** Length of one belt cleat, metres — sets the scrolling texture's period. */
const CLEAT = 0.06

function makeMaterials() {
  return {
    /** Bench top and conveyor frame. */
    steel: new THREE.MeshStandardMaterial({
      color: 0xb9bec6,
      roughness: 0.38,
      metalness: 0.75,
    }),
    /** Legs, rollers, mounting plate. */
    dark: new THREE.MeshStandardMaterial({
      color: 0x31353c,
      roughness: 0.55,
      metalness: 0.35,
    }),
    /** Belt carcass under the printed surface. */
    rubber: new THREE.MeshStandardMaterial({
      color: 0x24272d,
      roughness: 0.85,
      metalness: 0.05,
    }),
  }
}

type Materials = ReturnType<typeof makeMaterials>

function mesh(geometry: THREE.BufferGeometry, material: THREE.Material) {
  const m = new THREE.Mesh(geometry, material)
  m.castShadow = true
  m.receiveShadow = true
  return m
}

function box(
  size: [number, number, number],
  at: [number, number, number],
  material: THREE.Material,
) {
  const m = mesh(new THREE.BoxGeometry(...size), material)
  m.position.set(...at)
  return m
}

function buildTable(m: Materials) {
  const g = new THREE.Group()
  const { width, depth, height, thickness } = TABLE

  g.add(box([width, thickness, depth], [0, height - thickness / 2, 0], m.steel))

  // Apron under the lip, so the top doesn't read as a floating slab.
  const apron = 0.05
  const inset = 0.06
  g.add(box([width - inset * 2, apron, 0.02], [0, height - thickness - apron / 2, depth / 2 - inset], m.dark))
  g.add(box([width - inset * 2, apron, 0.02], [0, height - thickness - apron / 2, -(depth / 2 - inset)], m.dark))

  const leg = 0.05
  const legY = (height - thickness) / 2
  for (const sx of [1, -1]) {
    for (const sz of [1, -1]) {
      g.add(
        box(
          [leg, height - thickness, leg],
          [sx * (width / 2 - 0.09), legY, sz * (depth / 2 - 0.09)],
          m.dark,
        ),
      )
    }
  }

  // Bolt-down plate the robot's own base sits on.
  const plate = mesh(new THREE.CylinderGeometry(0.095, 0.095, 0.012, 40), m.dark)
  plate.position.set(ROBOT_BASE[0], height + 0.006, ROBOT_BASE[2])
  g.add(plate)

  return g
}

/**
 * Belt surface texture: cleats running across the belt. Scrolling `offset.x` by
 * one unit advances the pattern exactly one cleat, which is what `update` uses
 * to tie the visible motion to `speed`.
 */
function beltTexture(): THREE.Texture {
  // No DOM under the test runner; a blank texture keeps the rest of the cell
  // — boxes, belt, feeder — testable there.
  if (typeof document === 'undefined') {
    const blank = new THREE.Texture()
    blank.wrapS = blank.wrapT = THREE.RepeatWrapping
    return blank
  }
  const c = document.createElement('canvas')
  c.width = 32
  c.height = 8
  const ctx = c.getContext('2d')!
  ctx.fillStyle = '#2c3037'
  ctx.fillRect(0, 0, 32, 8)
  ctx.fillStyle = '#3d434d'
  ctx.fillRect(0, 0, 6, 8)
  const t = new THREE.CanvasTexture(c)
  t.wrapS = t.wrapT = THREE.RepeatWrapping
  t.repeat.set(CONVEYOR.length / CLEAT, 1)
  t.colorSpace = THREE.SRGBColorSpace
  return t
}

function buildConveyor(m: Materials, belt: THREE.Material) {
  const g = new THREE.Group()
  const { length, width, surface, x, z, rollerRadius: r } = CONVEYOR

  // Carcass: a slab between two end rollers, so the belt reads as a loop.
  g.add(box([length - r * 2, r * 2, width], [x, surface - r, z], m.rubber))
  for (const sx of [1, -1]) {
    const roller = mesh(new THREE.CylinderGeometry(r, r, width, 24), m.rubber)
    roller.rotation.x = Math.PI / 2
    roller.position.set(x + sx * (length / 2 - r), surface - r, z)
    g.add(roller)
  }

  // Carrying surface, a hair above the carcass to avoid z-fighting.
  const top = mesh(new THREE.PlaneGeometry(length, width), belt)
  top.rotation.x = -Math.PI / 2
  top.position.set(x, surface + 0.0008, z)
  top.castShadow = false
  g.add(top)

  // Side rails guiding the boxes.
  const rail = 0.012
  for (const sz of [1, -1]) {
    g.add(
      box(
        [length + 0.02, 0.058, rail],
        [x, surface - 0.006, z + sz * (width / 2 + rail / 2)],
        m.steel,
      ),
    )
  }

  // Legs down to the bench.
  const legTop = surface - 0.06
  for (const sx of [1, -1]) {
    for (const sz of [1, -1]) {
      g.add(
        box(
          [0.026, legTop - TABLE.height, 0.026],
          [
            x + sx * (length / 2 - 0.09),
            (legTop + TABLE.height) / 2,
            z + sz * (width / 2 - 0.03),
          ],
          m.dark,
        ),
      )
    }
  }

  return g
}

/**
 * A box on the belt, in the gripper, or set down somewhere. Free boxes fall
 * onto whatever is under them and only the ones sitting on the belt ride it —
 * see `boxes.ts`.
 */
export type CellBox = Box & {
  mesh: THREE.Mesh
  /**
   * Set true while something else owns the box — the gripper, say. Held boxes
   * are left exactly where their owner puts them, and stop blocking the queue.
   */
  held: boolean
}

/** The surfaces a free box can rest on, in the form `boxes.ts` takes them. */
export const LAYOUT: Layout = {
  size: BOX_SIZE,
  gap: BOX_GAP,
  table: { top: TABLE.height, halfX: TABLE.width / 2, halfZ: TABLE.depth / 2 },
  belt: {
    minX: CONVEYOR.x - CONVEYOR.length / 2,
    maxX: CONVEYOR.x + CONVEYOR.length / 2,
    z: CONVEYOR.z,
    halfWidth: CONVEYOR.width / 2,
    surface: CONVEYOR.surface,
    stopX: PICK_X,
  },
}

const BOX_COLORS = [0xc9a06a, 0xbf8f5c, 0xd2ad7c]

export type Cell = {
  /** Add this to the scene. Already in world space. */
  group: THREE.Group
  /** Live list, newest last. Mutated by `addBox`/`clearBoxes`. */
  boxes: CellBox[]
  /**
   * Orders a box. It goes onto the head of the belt as soon as there is room
   * there — straight away on a clear belt; a burst waits its turn in `queued`
   * rather than being set down off the end of the belt.
   */
  addBox: () => void
  /** Boxes ordered but not yet on the belt. */
  readonly queued: number
  clearBoxes: () => void
  /** Advance the belt and everything riding it. `dt` in seconds. */
  update: (dt: number) => void
  /** m/s along +X. 0 stops the belt without emptying it. */
  setBeltSpeed: (v: number) => void
  dispose: () => void
}

export function buildCell(): Cell {
  const materials = makeMaterials()
  const texture = beltTexture()
  const beltMaterial = new THREE.MeshStandardMaterial({
    map: texture,
    roughness: 0.9,
    metalness: 0.02,
  })

  const group = new THREE.Group()
  group.add(buildTable(materials))
  group.add(buildConveyor(materials, beltMaterial))

  const boxGeometry = new THREE.BoxGeometry(BOX_SIZE, BOX_SIZE, BOX_SIZE)
  const boxMaterials = BOX_COLORS.map(
    (color) => new THREE.MeshStandardMaterial({ color, roughness: 0.78, metalness: 0.02 }),
  )

  const boxes: CellBox[] = []
  let spawned = 0
  let speed = CONVEYOR.speed

  let queued = 0

  /** The head of the belt is free when no box there would overlap a new one. */
  const headClear = () =>
    !boxes.some(
      (b) =>
        !b.held &&
        Math.abs(b.mesh.position.z - CONVEYOR.z) < CONVEYOR.width / 2 &&
        b.mesh.position.x < SPAWN_X + BOX_SIZE + BOX_GAP &&
        b.mesh.position.y < CONVEYOR.surface + BOX_SIZE * 1.5,
    )

  /** Puts the next ordered box on the belt, if there is one and room for it. */
  const feed = () => {
    if (queued === 0 || !headClear()) return
    queued--
    const m = mesh(boxGeometry, boxMaterials[spawned++ % boxMaterials.length])
    m.position.set(SPAWN_X, CONVEYOR.surface + BOX_SIZE / 2, CONVEYOR.z)
    group.add(m)
    boxes.push({ mesh: m, held: false, vy: 0 })
  }

  const addBox = () => {
    queued++
    feed()
  }

  const clearBoxes = () => {
    // A held box hangs off the gripper, not the group; take it from wherever.
    for (const b of boxes) b.mesh.removeFromParent()
    boxes.length = 0
    queued = 0
  }

  const update = (dt: number) => {
    texture.offset.x -= (speed * dt) / CLEAT
    stepBoxes(boxes, dt, speed, LAYOUT)
    feed()
  }

  const dispose = () => {
    group.traverse((o) => {
      if (o instanceof THREE.Mesh) o.geometry.dispose()
    })
    boxGeometry.dispose()
    for (const m of boxMaterials) m.dispose()
    for (const m of Object.values(materials)) m.dispose()
    beltMaterial.dispose()
    texture.dispose()
  }

  return {
    group,
    boxes,
    addBox,
    clearBoxes,
    get queued() {
      return queued
    },
    update,
    setBeltSpeed: (v) => {
      speed = v
    },
    dispose,
  }
}
