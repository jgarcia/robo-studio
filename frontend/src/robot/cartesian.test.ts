import * as THREE from 'three'
import { describe, expect, it } from 'vitest'
import { fromValues, jogPose, solveToPose, toValues } from './cartesian'
import { forward, type ToolPose } from './ik'
import { JOINTS } from './xarm6'

const HOME = JOINTS.map((j) => j.home)
const deg = THREE.MathUtils.degToRad

function rng(seed: number) {
  let s = seed >>> 0
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 2 ** 32
  }
}

function randomAngles(next: () => number): number[] {
  return JOINTS.map(({ limit: [low, high] }) => {
    const lo = Math.max(low, -170) + 15
    const hi = Math.min(high, 170) - 15
    return lo + next() * (hi - lo)
  })
}

const tilted: ToolPose = {
  position: new THREE.Vector3(0.3, -0.1, 0.25),
  quaternion: new THREE.Quaternion().setFromEuler(new THREE.Euler(0.4, -0.7, 1.1)),
}

describe('toValues / fromValues', () => {
  it('reads a pose as millimetres and roll-pitch-yaw degrees', () => {
    const identity = toValues({
      position: new THREE.Vector3(0.1, -0.2, 0.3),
      quaternion: new THREE.Quaternion(),
    })
    // `+ 0` folds -0 into 0; toEqual tells them apart.
    expect(identity.map((v) => Math.round(v * 1e6) / 1e6 + 0)).toEqual([100, -200, 300, 0, 0, 0])
  })

  it('applies roll about X, then pitch about Y, then yaw about Z, all fixed axes', () => {
    // Yaw 90° alone turns the tool's X onto the base Y.
    const yaw = fromValues([0, 0, 0, 0, 0, 90])
    const x = new THREE.Vector3(1, 0, 0).applyQuaternion(yaw.quaternion)
    expect(x.distanceTo(new THREE.Vector3(0, 1, 0))).toBeLessThan(1e-9)

    // Roll 90° then yaw 90° (fixed axes): tool Z goes to -Y under the roll,
    // then the yaw carries -Y onto +X.
    const both = fromValues([0, 0, 0, 90, 0, 90])
    const z = new THREE.Vector3(0, 0, 1).applyQuaternion(both.quaternion)
    expect(z.distanceTo(new THREE.Vector3(1, 0, 0))).toBeLessThan(1e-9)
  })

  it('round-trips any pose', () => {
    const back = fromValues(toValues(tilted))
    expect(back.position.distanceTo(tilted.position)).toBeLessThan(1e-9)
    expect(back.quaternion.angleTo(tilted.quaternion)).toBeLessThan(1e-6)
  })
})

describe('jogPose', () => {
  it('steps along a base axis and keeps the orientation', () => {
    const out = jogPose(tilted, 'y', 0.01, 'base')
    expect(out.position.clone().sub(tilted.position).distanceTo(new THREE.Vector3(0, 0.01, 0))).toBeLessThan(1e-12)
    expect(out.quaternion.angleTo(tilted.quaternion)).toBeLessThan(1e-9)
  })

  it("steps along the tool's own axis in the tool frame", () => {
    const out = jogPose(tilted, 'z', 0.01, 'tool')
    const toolZ = new THREE.Vector3(0, 0, 1).applyQuaternion(tilted.quaternion).multiplyScalar(0.01)
    expect(out.position.clone().sub(tilted.position).distanceTo(toolZ)).toBeLessThan(1e-12)
  })

  it('rotates on the spot, about the base axis or the tool axis', () => {
    for (const frame of ['base', 'tool'] as const) {
      const out = jogPose(tilted, 'rz', deg(5), frame)
      expect(out.position.distanceTo(tilted.position)).toBeLessThan(1e-12)
      expect(out.quaternion.angleTo(tilted.quaternion)).toBeCloseTo(deg(5), 9)
    }
    // About base Z the world Z direction of any vector is unchanged…
    const base = jogPose(tilted, 'rz', deg(5), 'base')
    const v = new THREE.Vector3(1, 2, 3)
    const before = v.clone().applyQuaternion(tilted.quaternion)
    const after = v.clone().applyQuaternion(base.quaternion)
    expect(after.z).toBeCloseTo(before.z, 9)
    // …about tool Z the tool's own Z axis is.
    const tool = jogPose(tilted, 'rz', deg(5), 'tool')
    const zBefore = new THREE.Vector3(0, 0, 1).applyQuaternion(tilted.quaternion)
    const zAfter = new THREE.Vector3(0, 0, 1).applyQuaternion(tool.quaternion)
    expect(zAfter.distanceTo(zBefore)).toBeLessThan(1e-9)
  })

  it('undoes itself with the opposite step', () => {
    for (const axis of ['x', 'y', 'z', 'rx', 'ry', 'rz'] as const) {
      for (const frame of ['base', 'tool'] as const) {
        const back = jogPose(jogPose(tilted, axis, 0.05, frame), axis, -0.05, frame)
        expect(back.position.distanceTo(tilted.position)).toBeLessThan(1e-9)
        expect(back.quaternion.angleTo(tilted.quaternion)).toBeLessThan(1e-6)
      }
    }
  })

  it('leaves the input pose untouched', () => {
    const before = tilted.position.clone()
    jogPose(tilted, 'x', 0.01, 'base')
    expect(tilted.position.equals(before)).toBe(true)
  })
})

describe('solveToPose', () => {
  it('prefers an answer near the seed when one exists', () => {
    const target = forward(HOME.map((a, i) => (i === 0 ? a + 3 : a)))
    const result = solveToPose(target, HOME)
    expect(result.reached).toBe(true)
    expect(Math.abs(result.angles[0] - 3)).toBeLessThan(0.5)
  })

  it('finds reachable poses from cold far more often than one solve does', () => {
    const next = rng(3)
    let reached = 0
    const total = 200
    for (let n = 0; n < total; n++) {
      const target = forward(randomAngles(next))
      const result = solveToPose(target, HOME)
      if (result.reached) {
        reached++
        const landed = forward(result.angles)
        expect(landed.position.distanceTo(target.position)).toBeLessThan(5e-4)
      }
    }
    expect(reached / total).toBeGreaterThan(0.95)
  })

  it('reports the closest miss when nothing reaches', () => {
    const target: ToolPose = {
      position: new THREE.Vector3(3, 0, 0),
      quaternion: new THREE.Quaternion(),
    }
    const result = solveToPose(target, HOME)
    expect(result.reached).toBe(false)
    expect(result.positionError).toBeGreaterThan(2)
    result.angles.forEach((a, i) => {
      expect(a).toBeGreaterThanOrEqual(JOINTS[i].limit[0])
      expect(a).toBeLessThanOrEqual(JOINTS[i].limit[1])
    })
  })
})
