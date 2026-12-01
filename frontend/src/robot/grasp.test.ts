import * as THREE from 'three'
import { describe, expect, it } from 'vitest'
import { canGrasp, CONTACT_OPENING, uprightKeepingYaw } from './grasp'
import { BOX_SIZE } from './cell'
import { jawGap } from './xarm6'

/** A TCP pointing straight down (tool +Z = world -Y) at `at`, jaws along world X. */
function downwardTcp(at: THREE.Vector3, spin = 0): THREE.Object3D {
  const tcp = new THREE.Object3D()
  tcp.position.copy(at)
  tcp.quaternion
    .setFromAxisAngle(new THREE.Vector3(0, 1, 0), spin)
    .multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), Math.PI / 2))
  tcp.updateMatrixWorld(true)
  return tcp
}

function boxAt(at: THREE.Vector3, yaw = 0): THREE.Object3D {
  const box = new THREE.Object3D()
  box.position.copy(at)
  box.rotation.y = yaw
  box.updateMatrixWorld(true)
  return box
}

const centre = new THREE.Vector3(0.1, 0.925, -0.19)
const OPEN = 0.6

describe('CONTACT_OPENING', () => {
  it('is the opening at which the jaws touch a box', () => {
    expect(jawGap(CONTACT_OPENING)).toBeCloseTo(BOX_SIZE, 9)
  })
})

describe('canGrasp', () => {
  it('takes a box centred between open jaws', () => {
    expect(canGrasp(boxAt(centre), downwardTcp(centre), OPEN)).toBe(true)
  })

  it('takes it off-centre while the open jaws still clear it', () => {
    const slack = (jawGap(OPEN) - BOX_SIZE) / 2
    const tcp = downwardTcp(centre.clone().add(new THREE.Vector3(slack * 0.9, 0, 0)))
    expect(canGrasp(boxAt(centre), tcp, OPEN)).toBe(true)
  })

  it('refuses when the jaws were not open wide enough to go around it', () => {
    expect(canGrasp(boxAt(centre), downwardTcp(centre), CONTACT_OPENING * 0.9)).toBe(false)
  })

  it('refuses a box the jaws would land on rather than around', () => {
    const slack = (jawGap(OPEN) - BOX_SIZE) / 2
    const tcp = downwardTcp(centre.clone().add(new THREE.Vector3(slack + 0.005, 0, 0)))
    expect(canGrasp(boxAt(centre), tcp, OPEN)).toBe(false)
  })

  it('refuses a box beside the pads, or above or below them', () => {
    const tcp = (offset: THREE.Vector3) => downwardTcp(centre.clone().add(offset))
    expect(canGrasp(boxAt(centre), tcp(new THREE.Vector3(0, 0, 0.03)), OPEN)).toBe(false)
    expect(canGrasp(boxAt(centre), tcp(new THREE.Vector3(0, 0.04, 0)), OPEN)).toBe(false)
    // 40 mm low the pads still cover 26 mm of its lower side — a real grip.
    // 60 mm low they are clear of it.
    expect(canGrasp(boxAt(centre), tcp(new THREE.Vector3(0, -0.04, 0)), OPEN)).toBe(true)
    expect(canGrasp(boxAt(centre), tcp(new THREE.Vector3(0, -0.06, 0)), OPEN)).toBe(false)
  })

  it('refuses when the jaws meet the box on its corners', () => {
    expect(canGrasp(boxAt(centre), downwardTcp(centre, Math.PI / 4), OPEN)).toBe(false)
    // A box turned with the jaws is square to them again.
    expect(canGrasp(boxAt(centre, Math.PI / 4), downwardTcp(centre, Math.PI / 4), OPEN)).toBe(true)
    // Any quarter turn is square to the jaws, since a box is a cube.
    expect(canGrasp(boxAt(centre), downwardTcp(centre, Math.PI / 2), OPEN)).toBe(true)
  })
})

describe('uprightKeepingYaw', () => {
  it('stands a tilted box back up, keeping which way it faces', () => {
    const box = new THREE.Object3D()
    box.rotation.set(0.4, 0.7, -0.3, 'YXZ')
    const yawBefore = new THREE.Euler().setFromQuaternion(box.quaternion, 'YXZ').y
    uprightKeepingYaw(box)
    const up = new THREE.Vector3(0, 1, 0).applyQuaternion(box.quaternion)
    expect(up.distanceTo(new THREE.Vector3(0, 1, 0))).toBeLessThan(1e-9)
    expect(new THREE.Euler().setFromQuaternion(box.quaternion, 'YXZ').y).toBeCloseTo(yawBefore, 9)
  })
})
