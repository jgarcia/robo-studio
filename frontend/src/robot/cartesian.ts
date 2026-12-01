import * as THREE from 'three'
import { forward, solveIk, type IkResult, type ToolPose } from './ik'
import { JOINTS } from './xarm6'

/**
 * Cartesian control on top of the IK solver: step the tool along an axis, read
 * and write a tool pose as the six numbers an operator types, and find a pose
 * from cold for a typed-in target.
 *
 * Everything here is in the robot's own base frame (URDF, Z up) — the frame the
 * TCP readout quotes and the xArm interface uses.
 */

export type JogAxis = 'x' | 'y' | 'z' | 'rx' | 'ry' | 'rz'

/** `base` steps along the robot base's axes; `tool` along the gripper's own. */
export type JogFrame = 'base' | 'tool'

const AXES: Record<JogAxis, THREE.Vector3> = {
  x: new THREE.Vector3(1, 0, 0),
  y: new THREE.Vector3(0, 1, 0),
  z: new THREE.Vector3(0, 0, 1),
  rx: new THREE.Vector3(1, 0, 0),
  ry: new THREE.Vector3(0, 1, 0),
  rz: new THREE.Vector3(0, 0, 1),
}

/**
 * The pose one jog step away: `amount` is metres for x/y/z and radians for
 * rx/ry/rz. Rotations turn the tool on the spot — the TCP stays put — which is
 * what a jog button on the real pendant does. Returns a new pose.
 */
export function jogPose(
  pose: ToolPose,
  axis: JogAxis,
  amount: number,
  frame: JogFrame,
): ToolPose {
  const position = pose.position.clone()
  const quaternion = pose.quaternion.clone()
  const direction = AXES[axis].clone()

  if (axis === 'x' || axis === 'y' || axis === 'z') {
    if (frame === 'tool') direction.applyQuaternion(pose.quaternion)
    position.addScaledVector(direction, amount)
  } else {
    const turn = new THREE.Quaternion().setFromAxisAngle(direction, amount)
    // Pre-multiplying turns about a fixed base axis; post-multiplying about the
    // tool's own axis.
    if (frame === 'base') quaternion.premultiply(turn)
    else quaternion.multiply(turn)
  }

  return { position, quaternion }
}

/**
 * Roll, pitch and yaw as the xArm quotes them: fixed-axis rotations about X,
 * then Y, then Z, so R = Rz(yaw) · Ry(pitch) · Rx(roll). three.js spells that
 * product as intrinsic order 'ZYX'.
 */
const RPY_ORDER = 'ZYX'

/** A tool pose as `[x, y, z, roll, pitch, yaw]` — millimetres and degrees. */
export function toValues(pose: ToolPose): number[] {
  const e = new THREE.Euler().setFromQuaternion(pose.quaternion, RPY_ORDER)
  const toDeg = THREE.MathUtils.radToDeg
  return [
    pose.position.x * 1000,
    pose.position.y * 1000,
    pose.position.z * 1000,
    toDeg(e.x),
    toDeg(e.y),
    toDeg(e.z),
  ]
}

/** The inverse of `toValues`. */
export function fromValues([x, y, z, roll, pitch, yaw]: number[]): ToolPose {
  const toRad = THREE.MathUtils.degToRad
  return {
    position: new THREE.Vector3(x / 1000, y / 1000, z / 1000),
    quaternion: new THREE.Quaternion().setFromEuler(
      new THREE.Euler(toRad(roll), toRad(pitch), toRad(yaw), RPY_ORDER),
    ),
  }
}

const HOME = JOINTS.map((j) => j.home)

/** Which way the tool points from the base at home, about Z. */
const HOME_POSITION = forward(HOME).position
const HOME_AZIMUTH = Math.atan2(HOME_POSITION.y, HOME_POSITION.x)

/**
 * Arm shapes (J2, J3, J5) to restart from when the seed gets stuck: home, elbow
 * tucked, stretched out, and reaching high. Spread far enough apart that a
 * target one of them stalls on, another usually doesn't.
 */
const POSTURES: [number, number, number][] = [
  [HOME[1], HOME[2], HOME[4]],
  [0, -90, 90],
  [-60, -10, 70],
  [20, -120, 100],
  [-20, -60, 40],
]

const wrapDegrees = (a: number) => ((((a + 180) % 360) + 360) % 360) - 180

/**
 * Solves for a target that may be nowhere near the arm — a typed-in pose rather
 * than a hand dragging the tool.
 *
 * `solveIk` only answers near its seed, by design; `ik.ts` leaves restarting to
 * a caller that can afford a different arm configuration. This is that caller:
 * it tries the seed first, so a nearby target keeps the arm's current shape,
 * and only then restarts from a spread of postures turned to face the target.
 * Always returns in-limit angles; when nothing reaches, the closest miss.
 */
export function solveToPose(target: ToolPose, seed: number[]): IkResult {
  let best = solveIk(target, seed)
  if (best.reached) return best

  const facing = THREE.MathUtils.radToDeg(
    Math.atan2(target.position.y, target.position.x) - HOME_AZIMUTH,
  )
  const [lowJ1, highJ1] = JOINTS[0].limit
  const j1 = THREE.MathUtils.clamp(wrapDegrees(facing), lowJ1, highJ1)

  for (const [j2, j3, j5] of POSTURES) {
    for (const j6 of [0, 180, -180]) {
      const result = solveIk(target, [j1, j2, j3, 0, j5, j6])
      if (result.reached) return result
      if (result.positionError < best.positionError) best = result
    }
  }
  return best
}
