import * as THREE from 'three'
import { BOX_SIZE } from './cell'
import { GRIPPER_STROKE, PAD_FACE_CLOSED, PAD_HALF_WIDTH, PAD_SPAN_Z, jawGap } from './xarm6'

/**
 * When closing the gripper takes hold of a box, and how to set one down.
 *
 * There is no contact physics. A box is taken when the jaws close on it from a
 * position where a real gripper would have closed on it too: open wide enough
 * to have gone around it, the box between the pads rather than under a jaw,
 * level with the pads, and square to them rather than corner-on.
 */

/** The opening (0 closed … 1 open) at which the pads meet a box's faces. */
export const CONTACT_OPENING = (BOX_SIZE - 2 * PAD_FACE_CLOSED) / (2 * GRIPPER_STROKE)

/** Opening past contact by this much and the box is let go. */
export const RELEASE_MARGIN = 0.02

/**
 * How far the box's centre may sit from the TCP along the tool's Z: the pads
 * must cover enough of its side to hold it, measured against their real span.
 */
const MIN_PAD_OVERLAP = 0.02

/** The jaws must meet a pair of faces within this angle of square. */
const SQUARE_TOLERANCE = Math.cos(THREE.MathUtils.degToRad(15))

const BOX_AXES = [
  new THREE.Vector3(1, 0, 0),
  new THREE.Vector3(0, 1, 0),
  new THREE.Vector3(0, 0, 1),
]

const local = new THREE.Vector3()
const inverseTcp = new THREE.Matrix4()
const jawAxis = new THREE.Vector3()
const boxAxis = new THREE.Vector3()
const boxQuaternion = new THREE.Quaternion()
const tcpQuaternion = new THREE.Quaternion()

/**
 * Whether closing from `openingBefore` takes hold of `box`. Both objects'
 * world matrices must be current.
 */
export function canGrasp(
  box: THREE.Object3D,
  tcp: THREE.Object3D,
  openingBefore: number,
): boolean {
  // The box's centre in the tool frame: jaws close along X, pads face along Y,
  // Z points out of the flange.
  inverseTcp.copy(tcp.matrixWorld).invert()
  local.setFromMatrixPosition(box.matrixWorld).applyMatrix4(inverseTcp)

  const halfBox = BOX_SIZE / 2
  // Between the open jaws, with room to spare on the side it is nearer.
  if (Math.abs(local.x) + halfBox > jawGap(openingBefore) / 2) return false
  // Pads overlap its side across their width…
  if (Math.abs(local.y) > PAD_HALF_WIDTH + halfBox - MIN_PAD_OVERLAP) return false
  // …and along the tool's Z.
  const [padLow, padHigh] = PAD_SPAN_Z
  const overlap = Math.min(padHigh, local.z + halfBox) - Math.max(padLow, local.z - halfBox)
  if (overlap < MIN_PAD_OVERLAP) return false

  // Square to the jaws: the closing axis runs along one of the box's edges.
  tcp.getWorldQuaternion(tcpQuaternion)
  box.getWorldQuaternion(boxQuaternion)
  jawAxis.set(1, 0, 0).applyQuaternion(tcpQuaternion)
  for (const axis of BOX_AXES) {
    boxAxis.copy(axis).applyQuaternion(boxQuaternion)
    if (Math.abs(jawAxis.dot(boxAxis)) >= SQUARE_TOLERANCE) return true
  }
  return false
}

const euler = new THREE.Euler()

/**
 * Stands a box upright, keeping only its turn about the vertical. A box let go
 * by a tilted gripper lands on a face, not balanced on an edge.
 */
export function uprightKeepingYaw(box: THREE.Object3D) {
  euler.setFromQuaternion(box.quaternion, 'YXZ')
  box.rotation.set(0, euler.y, 0, 'YXZ')
}
