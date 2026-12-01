import * as THREE from 'three'

/**
 * How loose boxes behave: they fall onto whatever is under them — bench, belt
 * or another box — and the belt carries the ones sitting on it to the stop.
 *
 * Deliberately not a physics engine. Boxes stay upright, fall straight down,
 * and land on the highest surface under their centre's footprint; that is
 * enough to set a box down, stack one on another, or put it back on the belt.
 *
 * Kept free of the scene so it can be tested without a canvas: `cell.ts` hands
 * in its layout.
 */

export type Box = {
  /** Positioned in world space while free. */
  mesh: THREE.Object3D
  /** Owned by something else (the gripper): left exactly where it is. */
  held: boolean
  /** Fall speed, m/s, downward negative. Zero once resting. */
  vy: number
}

export type Layout = {
  /** Box edge, metres. */
  size: number
  /** Gap left between boxes queueing at the stop. */
  gap: number
  /** Bench top, centred on the world origin. */
  table: { top: number; halfX: number; halfZ: number }
  /** Belt carrying surface, and the X it stops boxes at. */
  belt: {
    minX: number
    maxX: number
    z: number
    halfWidth: number
    surface: number
    stopX: number
  }
}

const GRAVITY = 9.81
/** Closer than this counts as touching. */
const CONTACT = 1e-6

const overBelt = (x: number, z: number, { belt }: Layout) =>
  x >= belt.minX && x <= belt.maxX && Math.abs(z - belt.z) <= belt.halfWidth

/** World Y of the highest surface under the box that its bottom is at or above. */
function supportUnder(box: Box, boxes: Box[], layout: Layout): number {
  const { x, y, z } = box.mesh.position
  const half = layout.size / 2
  const bottom = y - half
  let support = 0

  const { table } = layout
  if (Math.abs(x) <= table.halfX && Math.abs(z) <= table.halfZ) support = table.top
  if (overBelt(x, z, layout)) support = Math.max(support, layout.belt.surface)

  for (const other of boxes) {
    if (other === box || other.held) continue
    const p = other.mesh.position
    // Footprints overlap enough to rest on — a box sharing an edge doesn't.
    if (Math.abs(p.x - x) >= layout.size * 0.9 || Math.abs(p.z - z) >= layout.size * 0.9) continue
    const top = p.y + half
    if (top <= bottom + CONTACT) support = Math.max(support, top)
  }
  return support
}

/** A free box sitting on the belt — the belt moves these and only these. */
export function isRiding(box: Box, layout: Layout): boolean {
  if (box.held || box.vy !== 0) return false
  const { x, y, z } = box.mesh.position
  return (
    Math.abs(y - layout.size / 2 - layout.belt.surface) < 1e-4 && overBelt(x, z, layout)
  )
}

/** Advances falling boxes, then the belt by `speed` m/s along +X. */
export function stepBoxes(boxes: Box[], dt: number, speed: number, layout: Layout) {
  const half = layout.size / 2

  for (const box of boxes) {
    if (box.held) continue
    const position = box.mesh.position
    const support = supportUnder(box, boxes, layout)
    if (position.y - half <= support + CONTACT) {
      box.vy = 0
      continue
    }
    box.vy -= GRAVITY * dt
    position.y += box.vy * dt
    if (position.y - half <= support) {
      position.y = support + half
      box.vy = 0
    }
  }

  if (speed === 0) return
  const step = speed * dt

  // A gripped box still standing in the belt's lane blocks the queue like any
  // other: the jaws closing doesn't free the stop, lifting the box out does.
  // Held boxes hang off the gripper, so read where they are in the world.
  const blockers = boxes
    .filter((b) => b.held)
    .map((b) => b.mesh.getWorldPosition(scratch).clone())
    .filter(
      (p) =>
        overBelt(p.x, p.z, layout) && p.y - half < layout.belt.surface + layout.size,
    )
    .map((p) => p.x)

  // Downstream first, so each box knows where the one ahead came to rest.
  const riding = boxes
    .filter((b) => isRiding(b, layout))
    .sort((a, b) => b.mesh.position.x - a.mesh.position.x)

  const gap = layout.size + layout.gap
  let limit = layout.belt.stopX
  for (const box of riding) {
    const position = box.mesh.position
    for (const x of blockers) if (x >= position.x) limit = Math.min(limit, x - gap)
    // Never backwards: a box set down past the stop, or closer than the gap to
    // the one ahead, waits rather than jumping upstream.
    position.x = Math.min(position.x + step, Math.max(position.x, limit))
    limit = position.x - gap
  }
}

const scratch = new THREE.Vector3()
