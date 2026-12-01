import * as THREE from 'three'
import { describe, expect, it } from 'vitest'
import { FLOWS, PALLET_SLOTS, PLACE_TCP, RETURN_TCP } from './programs'
import { forward } from './ik'
import { buildXArm6, JOINTS } from './xarm6'
import { CONVEYOR, ROBOT_BASE } from './cell'
import { CONTACT_OPENING, RELEASE_MARGIN } from './grasp'

const HOME = JOINTS.map((j) => j.home)

/** Tool position in the base frame, millimetres. */
const tcpMm = (angles: number[]) => forward(angles).position.multiplyScalar(1000)

describe('FLOWS', () => {
  it('offers pick & place, palletize and return to belt', () => {
    expect(FLOWS.map((f) => f.id)).toEqual(['pick-place', 'palletize', 'return'])
    for (const flow of FLOWS) {
      expect(flow.name.length).toBeGreaterThan(0)
      expect(flow.description.length).toBeGreaterThan(0)
    }
  })

  for (const flow of FLOWS) {
    describe(flow.name, () => {
      const steps = flow.build(HOME)

      it('keeps every step inside the joint limits, with names that fit the rail', () => {
        expect(steps.length).toBeGreaterThan(0)
        for (const step of steps) {
          expect(step.name.length).toBeLessThanOrEqual(32)
          step.angles.forEach((a, i) => {
            expect(a).toBeGreaterThanOrEqual(JOINTS[i].limit[0])
            expect(a).toBeLessThanOrEqual(JOINTS[i].limit[1])
          })
        }
      })

      it('closes and opens the jaws only in steps that leave the arm still', () => {
        steps.forEach((step, i) => {
          if (i === 0) return
          const prev = steps[i - 1]
          const closes = prev.grip >= CONTACT_OPENING && step.grip < CONTACT_OPENING
          const opens = prev.grip < CONTACT_OPENING && step.grip > CONTACT_OPENING + RELEASE_MARGIN
          if (closes || opens) expect(step.angles).toEqual(prev.angles)
        })
      })

      it('takes as many boxes as it lets go', () => {
        const closes = steps.filter((s, i) => i > 0 && steps[i - 1].grip >= CONTACT_OPENING && s.grip < CONTACT_OPENING)
        const opens = steps.filter((s, i) => i > 0 && steps[i - 1].grip < CONTACT_OPENING && s.grip > CONTACT_OPENING)
        expect(closes.length).toBe(flow.boxes)
        expect(opens.length).toBe(flow.boxes)
      })
    })
  }
})

describe('palletize', () => {
  const steps = FLOWS.find((f) => f.id === 'palletize')!.build(HOME)

  it('sets four boxes down in four separate slots', () => {
    const places = steps.filter((s) => s.name.endsWith('Place'))
    expect(places).toHaveLength(4)
    const at = places.map((s) => tcpMm(s.angles))
    at.forEach((p, i) => expect(p.distanceTo(new THREE.Vector3(...PALLET_SLOTS[i]))).toBeLessThan(0.5))
    for (let i = 0; i < at.length; i++) {
      for (let j = i + 1; j < at.length; j++) {
        const dx = Math.abs(at[i].x - at[j].x)
        const dy = Math.abs(at[i].y - at[j].y)
        // Boxes are 50 mm: slots must not overlap.
        expect(Math.max(dx, dy)).toBeGreaterThanOrEqual(60)
      }
    }
  })
})

describe('return to belt', () => {
  const steps = FLOWS.find((f) => f.id === 'return')!.build(HOME)

  it('picks where pick & place sets the box down', () => {
    const at = tcpMm(steps.find((s) => s.name === 'At pick')!.angles)
    expect(at.x).toBeCloseTo(PLACE_TCP[0], 0)
    expect(at.y).toBeCloseTo(PLACE_TCP[1], 0)
  })

  it('lets go over the belt, upstream of the stop, so the belt carries it back', () => {
    const robot = buildXArm6()
    robot.root.position.set(...ROBOT_BASE)
    robot.setJoints(steps.find((s) => s.name === 'Place')!.angles)
    robot.root.updateMatrixWorld(true)
    const world = robot.tcp.getWorldPosition(new THREE.Vector3())
    robot.dispose()

    expect(Math.abs(world.z - CONVEYOR.z)).toBeLessThan(CONVEYOR.width / 2)
    expect(world.x).toBeGreaterThan(CONVEYOR.x - CONVEYOR.length / 2)
    expect(world.x).toBeLessThan(CONVEYOR.x + CONVEYOR.length / 2 - 0.15)
    expect(world.y).toBeGreaterThan(CONVEYOR.surface)
    expect(tcpMm(steps.find((s) => s.name === 'Place')!.angles).distanceTo(new THREE.Vector3(...RETURN_TCP))).toBeLessThan(0.5)
  })
})
