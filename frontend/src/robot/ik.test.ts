import * as THREE from 'three'
import { describe, expect, it } from 'vitest'
import { forward, solveIk, type ToolPose } from './ik'
import { buildXArm6, JOINTS } from './xarm6'

const HOME = JOINTS.map((j) => j.home)

/** Deterministic PRNG so a failing pose can be reproduced. */
function rng(seed: number) {
  let s = seed >>> 0
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 2 ** 32
  }
}

/** A pose inside the limits, kept away from them so a nearby seed stays legal. */
function randomAngles(next: () => number): number[] {
  return JOINTS.map(({ limit: [low, high] }) => {
    const lo = Math.max(low, -170) + 15
    const hi = Math.min(high, 170) - 15
    return lo + next() * (hi - lo)
  })
}

function within(a: number[]) {
  a.forEach((deg, i) => {
    const [low, high] = JOINTS[i].limit
    expect(deg).toBeGreaterThanOrEqual(low)
    expect(deg).toBeLessThanOrEqual(high)
  })
}

describe('forward', () => {
  it('lands on the same TCP as the three.js model', () => {
    const robot = buildXArm6()
    const next = rng(1)
    for (let n = 0; n < 50; n++) {
      const angles = randomAngles(next)
      robot.setJoints(angles)
      robot.root.updateMatrixWorld(true)

      // The model's root is rotated Z-up → Y-up; undo that to compare in the
      // URDF base frame `forward` works in.
      const expected = robot.root.worldToLocal(robot.tcp.getWorldPosition(new THREE.Vector3()))
      const pose = forward(angles)
      expect(pose.position.distanceTo(expected)).toBeLessThan(1e-9)

      const rootQ = robot.root.getWorldQuaternion(new THREE.Quaternion())
      const tcpQ = robot.tcp.getWorldQuaternion(new THREE.Quaternion())
      const expectedQ = rootQ.invert().multiply(tcpQ)
      // angleTo goes through acos, which is noisy near zero; 1e-6 rad is
      // still far below anything visible.
      expect(pose.quaternion.angleTo(expectedQ)).toBeLessThan(1e-6)
    }
    robot.dispose()
  })
})

describe('solveIk', () => {
  it('recovers a pose when seeded a few degrees away', () => {
    const next = rng(2)
    for (let n = 0; n < 100; n++) {
      const truth = randomAngles(next)
      const seed = truth.map((a) => a + (next() - 0.5) * 10)
      const target = forward(truth)

      const result = solveIk(target, seed)

      expect(result.reached).toBe(true)
      within(result.angles)
      const landed = forward(result.angles)
      expect(landed.position.distanceTo(target.position)).toBeLessThan(5e-4)
      expect(landed.quaternion.angleTo(target.quaternion)).toBeLessThan(0.0087)
    }
  })

  it('returns the seed untouched when the tool is already on target', () => {
    const result = solveIk(forward(HOME), HOME)
    expect(result.reached).toBe(true)
    expect(result.angles).toEqual(HOME)
  })

  it('stretches towards an unreachable target and reports the shortfall', () => {
    const home = forward(HOME)
    const target: ToolPose = {
      position: new THREE.Vector3(-2, 0, 0.3),
      quaternion: home.quaternion.clone(),
    }

    const result = solveIk(target, HOME)

    expect(result.reached).toBe(false)
    within(result.angles)
    const landed = forward(result.angles)
    expect(result.positionError).toBeCloseTo(landed.position.distanceTo(target.position), 9)
    expect(result.positionError).toBeGreaterThan(1)
  })

  it('never leaves the joint limits, even from a seed outside them', () => {
    const seed = JOINTS.map(({ limit: [, high] }) => high + 50)
    const result = solveIk(forward(HOME), seed)
    within(result.angles)
  })

  it('lifts about 43 mm from home with the tool held level, as a drag does', () => {
    // Follow a handle raised 1 mm per frame, seeding each frame from the last —
    // the same way Viewport drives the solver during a drag.
    const home = forward(HOME)
    let seed = HOME
    let lift = 0
    for (let mm = 1; mm <= 200; mm++) {
      const target: ToolPose = {
        position: home.position.clone().add(new THREE.Vector3(0, 0, mm / 1000)),
        quaternion: home.quaternion.clone(),
      }
      const result = solveIk(target, seed)
      if (!result.reached) break
      seed = result.angles
      lift = mm
    }
    expect(lift).toBeGreaterThanOrEqual(38)
    expect(lift).toBeLessThanOrEqual(48)
  })
})
