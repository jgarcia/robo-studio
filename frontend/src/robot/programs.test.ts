import * as THREE from 'three'
import { describe, expect, it } from 'vitest'
import { pickAndPlace, PICK_TCP, PLACE_TCP } from './programs'
import { forward } from './ik'
import { buildXArm6, JOINTS } from './xarm6'
import { PICK_POINT, ROBOT_BASE } from './cell'
import { canGrasp, CONTACT_OPENING, RELEASE_MARGIN } from './grasp'

const HOME = JOINTS.map((j) => j.home)

describe('pickAndPlace', () => {
  const steps = pickAndPlace(HOME)

  it('is eight named steps, all inside the joint limits', () => {
    expect(steps.map((s) => s.name)).toEqual([
      'Above pick',
      'At pick',
      'Grip',
      'Lift',
      'Above place',
      'Place',
      'Release',
      'Retreat',
    ])
    for (const step of steps) {
      step.angles.forEach((a, i) => {
        expect(a).toBeGreaterThanOrEqual(JOINTS[i].limit[0])
        expect(a).toBeLessThanOrEqual(JOINTS[i].limit[1])
      })
    }
  })

  it('closes and opens the jaws in steps of their own, without moving the arm', () => {
    const grip = steps.find((s) => s.name === 'Grip')!
    const release = steps.find((s) => s.name === 'Release')!
    const before = (s: typeof grip) => steps[steps.indexOf(s) - 1]
    expect(grip.angles).toEqual(before(grip).angles)
    expect(release.angles).toEqual(before(release).angles)
    expect(before(grip).grip).toBeGreaterThan(CONTACT_OPENING)
    expect(grip.grip).toBeLessThan(CONTACT_OPENING)
    expect(release.grip).toBeGreaterThan(CONTACT_OPENING + RELEASE_MARGIN)
  })

  it('carries the box with the jaws shut from grip to release', () => {
    const shut = steps.slice(2, 6)
    expect(shut.every((s) => s.grip < CONTACT_OPENING)).toBe(true)
  })

  it('puts the tool where each step says', () => {
    const atPick = forward(steps[1].angles).position.multiplyScalar(1000)
    expect(atPick.distanceTo(new THREE.Vector3(...PICK_TCP))).toBeLessThan(0.5)
    const atPlace = forward(steps[5].angles).position.multiplyScalar(1000)
    expect(atPlace.distanceTo(new THREE.Vector3(...PLACE_TCP))).toBeLessThan(0.5)
  })

  it('squeezes the box from the sides of the belt, not from front and back', () => {
    // Front and back is the belt's travel (world X), where the next box queues
    // 12 mm behind; the sides (world Z) are clear.
    const robot = buildXArm6()
    robot.root.position.set(...ROBOT_BASE)
    for (const step of [steps[1], steps[5]]) {
      robot.setJoints(step.angles)
      robot.root.updateMatrixWorld(true)
      const jaws = new THREE.Vector3(1, 0, 0).applyQuaternion(
        robot.tcp.getWorldQuaternion(new THREE.Quaternion()),
      )
      expect(Math.abs(jaws.z)).toBeGreaterThan(0.999)
    }
    robot.dispose()
  })

  it('closes on a box waiting at the pick point', () => {
    // The real scene arrangement: arm on its base, box where the belt stops it.
    const robot = buildXArm6()
    robot.root.position.set(...ROBOT_BASE)
    robot.setJoints(steps[1].angles)
    robot.root.updateMatrixWorld(true)

    const box = new THREE.Object3D()
    box.position.set(...PICK_POINT)
    box.updateMatrixWorld(true)

    expect(canGrasp(box, robot.tcp, steps[1].grip)).toBe(true)
    robot.dispose()
  })
})
