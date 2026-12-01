import * as THREE from 'three'
import { describe, expect, it } from 'vitest'
import { isRiding, stepBoxes, type Box, type Layout } from './boxes'

const SIZE = 0.05
const half = SIZE / 2

const layout: Layout = {
  size: SIZE,
  gap: 0.012,
  table: { top: 0.75, halfX: 0.85, halfZ: 0.35 },
  belt: { minX: -0.75, maxX: 0.09, z: -0.19, halfWidth: 0.11, surface: 0.9, stopX: 0.01 },
}

function box(x: number, y: number, z: number, held = false): Box {
  const mesh = new THREE.Object3D()
  mesh.position.set(x, y, z)
  return { mesh, held, vy: 0 }
}

/** Runs the world for `seconds` at 60 fps. */
function run(boxes: Box[], seconds: number, speed = 0.09) {
  for (let t = 0; t < seconds; t += 1 / 60) stepBoxes(boxes, 1 / 60, speed, layout)
}

describe('stepBoxes', () => {
  it('drops a released box onto the bench and leaves it there', () => {
    const b = box(0.3, 1.2, 0.1)
    run([b], 2)
    expect(b.mesh.position.y).toBeCloseTo(0.75 + half, 9)
    expect(b.mesh.position.x).toBe(0.3)
    expect(b.vy).toBe(0)
  })

  it('drops a box released over the belt onto the belt, which carries it to the stop', () => {
    const b = box(-0.4, 1.1, -0.19)
    run([b], 8)
    expect(b.mesh.position.y).toBeCloseTo(0.9 + half, 9)
    expect(b.mesh.position.x).toBeCloseTo(0.01, 9)
  })

  it('stacks a box released over another one', () => {
    const below = box(0.3, 0.75 + half, 0.1)
    const above = box(0.31, 1.2, 0.1)
    run([below, above], 2)
    expect(above.mesh.position.y).toBeCloseTo(0.75 + half + SIZE, 9)
    expect(below.mesh.position.y).toBeCloseTo(0.75 + half, 9)
  })

  it('never moves a held box', () => {
    const b = box(-0.4, 1.1, -0.19, true)
    run([b], 2)
    expect(b.mesh.position.toArray()).toEqual([-0.4, 1.1, -0.19])
  })

  it('does not carry a box resting on the bench, even beside the belt', () => {
    const b = box(-0.4, 0.75 + half, 0.1)
    run([b], 2)
    expect(b.mesh.position.x).toBe(-0.4)
  })

  it('queues riding boxes behind the one at the stop, never overlapping', () => {
    const boxes = [box(-0.7, 0.9 + half, -0.19), box(-0.6, 0.9 + half, -0.19), box(-0.5, 0.9 + half, -0.19)]
    run(boxes, 12)
    const xs = boxes.map((b) => b.mesh.position.x).sort((a, b) => b - a)
    expect(xs[0]).toBeCloseTo(0.01, 9)
    expect(xs[0] - xs[1]).toBeCloseTo(SIZE + 0.012, 9)
    expect(xs[1] - xs[2]).toBeCloseTo(SIZE + 0.012, 9)
  })

  it('keeps the queue waiting while a gripped box is still on the belt, until it is lifted clear', () => {
    const gripped = box(0.01, 0.9 + half, -0.19, true)
    const next = box(-0.3, 0.9 + half, -0.19)
    run([gripped, next], 6)
    // Jaws shut but the box not lifted yet: it still fills the stop.
    expect(next.mesh.position.x).toBeCloseTo(0.01 - SIZE - 0.012, 9)

    gripped.mesh.position.y += SIZE + 0.01
    run([gripped, next], 2)
    expect(next.mesh.position.x).toBeCloseTo(0.01, 9)
  })

  it('never drags a box set down past the stop back upstream', () => {
    const b = box(0.05, 0.9 + half, -0.19)
    run([b], 1)
    expect(b.mesh.position.x).toBe(0.05)
  })

  it('still lets boxes fall while the belt is stopped', () => {
    const b = box(0.3, 1.2, 0.1)
    run([b], 2, 0)
    expect(b.mesh.position.y).toBeCloseTo(0.75 + half, 9)
  })
})

describe('isRiding', () => {
  it('is true only for a free box sitting on the belt', () => {
    expect(isRiding(box(-0.4, 0.9 + half, -0.19), layout)).toBe(true)
    expect(isRiding(box(-0.4, 0.9 + half, -0.19, true), layout)).toBe(false)
    expect(isRiding(box(-0.4, 1.1, -0.19), layout)).toBe(false)
    expect(isRiding(box(-0.4, 0.75 + half, 0.1), layout)).toBe(false)
  })
})
