import * as THREE from 'three'
import { JOINTS, TCP_OFFSET } from './xarm6'

/**
 * Inverse kinematics for the xArm 6: given where you want the tool, work out
 * the six joint angles that put it there.
 *
 * ## Why this is numerical
 *
 * The textbook shortcut is a spherical wrist — if the last three axes meet at a
 * point, position and orientation decouple and the whole thing falls out in
 * closed form. The xArm 6 does not have one. J4 and J5 do intersect, but J6's
 * origin sits 76 mm off that point (`JOINTS[5].origin`), and the perpendicular
 * distance between the J5 and J6 axes stays 76 mm in *every* pose. Its wrist is
 * offset, so there is no exact decoupling to exploit.
 *
 * So this is damped least squares instead: start from the pose the arm is
 * already in, take the Jacobian, and step downhill until the tool lands on the
 * target. For dragging a handle around that is the better tool anyway —
 *
 * - seeding from the current pose is what stops the elbow flipping mid-drag,
 *   where a closed-form solver would hand back up to eight branches and need a
 *   tie-breaker;
 * - the damping term keeps the step finite through singularities (arm straight
 *   out, wrist lined up) instead of demanding infinite joint rates;
 * - joint limits clamp per iteration, so a solution never leaves the envelope;
 * - out of reach degrades into "stretch as far as you can", which is what an
 *   operator expects, rather than into no answer at all.
 *
 * The cost is that it is iterative and seed-dependent, and that is a real limit,
 * not a formality. Seeded a step away from the answer — every frame of a drag —
 * it converges in a handful of iterations, measured at about 4 µs a frame.
 * Seeded somewhere unrelated it lands in a local minimum roughly a quarter of
 * the time: the tool stalls against a joint limit or a singularity with the
 * target still metres away, and `reached` comes back false.
 *
 * That is deliberate. Retrying from a spread of far-apart seeds recovers almost
 * all of those, but a retry is free to come back in a completely different arm
 * configuration, which is exactly what must not happen while someone is
 * dragging the tool. So this solver only ever answers near the seed it was
 * given, and a caller that wants a pose found from cold — planning a move to a
 * point rather than following a hand — needs to own that retry itself.
 */

const N = JOINTS.length

const X_AXIS = new THREE.Vector3(1, 0, 0)
const Z_AXIS = new THREE.Vector3(0, 0, 1)

/** The fixed part of each joint's transform, hoisted out of the solver loop. */
const ORIGIN = JOINTS.map((joint) => new THREE.Vector3(...joint.origin))
const ROLL = JOINTS.map((joint) =>
  new THREE.Quaternion().setFromAxisAngle(X_AXIS, joint.roll),
)

/** Converged once the tool is within this of the target. */
const POSITION_TOLERANCE = 5e-4
const ROTATION_TOLERANCE = 0.0087

const MAX_ITERATIONS = 120

/**
 * How far the solver lets itself aim in one iteration, in the weighted units of
 * the error vector below. The Jacobian is a linear picture of a curved
 * relationship and it only holds locally, so on a distant target we walk
 * towards it a step at a time instead of trusting one huge extrapolation.
 */
const MAX_ERROR_STEP = 0.05

/**
 * Metres per radian. Position error is in metres and orientation error in
 * radians; without a scale factor the solver would trade a whole radian of
 * twist for a millimetre of travel. 0.3 is roughly the wrist-to-tool length, so
 * a radian of tool rotation counts for about as much as the arc it sweeps.
 */
const ROTATION_WEIGHT = 0.3

/**
 * Damping (λ). Larger is steadier near singularities and slower elsewhere; this
 * is the usual compromise for an arm of this scale.
 */
const DAMPING = 0.08

/**
 * Ceiling on any one joint's movement per iteration, radians. When a step
 * breaches it the whole step is scaled down together rather than each joint
 * being clipped on its own — clipping one joint of six turns a step towards the
 * target into a step sideways, which is how a solver ends up zigzagging.
 */
const MAX_STEP = 0.3

/** A tool pose in the robot's own base frame — URDF convention, Z up, metres. */
export type ToolPose = {
  position: THREE.Vector3
  quaternion: THREE.Quaternion
}

export type IkResult = {
  /** Six angles in degrees, inside the `JOINTS` limits. */
  angles: number[]
  /** False when the solver ran out of iterations or the target is unreachable. */
  reached: boolean
  /** Distance still separating tool and target, metres. */
  positionError: number
  /** Angle still separating tool and target, radians. */
  rotationError: number
}

/**
 * Forward kinematics, kept as one flat pass because the solver needs the joint
 * origins and axes it produces along the way, not just the tool pose.
 */
type Chain = {
  origin: THREE.Vector3[]
  axis: THREE.Vector3[]
  position: THREE.Vector3
  quaternion: THREE.Quaternion
}

/** Reused across iterations — a drag runs this a few hundred times a second. */
const chainScratch: Chain = {
  origin: JOINTS.map(() => new THREE.Vector3()),
  axis: JOINTS.map(() => new THREE.Vector3()),
  position: new THREE.Vector3(),
  quaternion: new THREE.Quaternion(),
}

const spin = new THREE.Quaternion()
const offset = new THREE.Vector3()

/**
 * Walks the chain, accumulating `Trans(origin) · RotX(roll) · RotZ(angle)` per
 * joint — the same composition `buildXArm6` assembles out of nested groups.
 */
function chain(degrees: number[]): Chain {
  const out = chainScratch
  const q = out.quaternion.identity()
  const p = out.position.set(0, 0, 0)

  for (let i = 0; i < N; i++) {
    // The origin is expressed in the parent's frame, so it rotates by the
    // orientation we have *before* this joint's own roll and angle.
    p.add(offset.copy(ORIGIN[i]).applyQuaternion(q))
    q.multiply(ROLL[i]).multiply(
      spin.setFromAxisAngle(Z_AXIS, THREE.MathUtils.degToRad(degrees[i] ?? 0)),
    )
    out.origin[i].copy(p)
    // Every joint turns about its own local Z, which its angle leaves fixed.
    out.axis[i].copy(Z_AXIS).applyQuaternion(q)
  }

  p.add(offset.set(0, 0, TCP_OFFSET).applyQuaternion(q))
  return out
}

/** Where the tool ends up for a given set of angles, in the robot's base frame. */
export function forward(degrees: number[]): ToolPose {
  const c = chain(degrees)
  return { position: c.position.clone(), quaternion: c.quaternion.clone() }
}

/** Jacobian, 6 rows (3 position, 3 orientation) × 6 joints, row-major. */
const jacobian = new Float64Array(6 * N)
/** J·Jᵀ + λ²I. */
const normal = new Float64Array(6 * 6)
/** Error vector going in, the solved multipliers coming out. */
const residual = new Float64Array(6)
/** This iteration's joint step, radians. */
const delta = new Float64Array(N)

const positionError = new THREE.Vector3()
const rotationError = new THREE.Vector3()
const attitudeError = new THREE.Quaternion()
const inverseTool = new THREE.Quaternion()
const lever = new THREE.Vector3()
const moment = new THREE.Vector3()

/**
 * Gaussian elimination with partial pivoting, solving `a · x = b` in place; the
 * answer lands in `b`. The damping term keeps `a` positive definite, so no
 * pivot can come out zero.
 */
function solveLinear(a: Float64Array, b: Float64Array, n: number) {
  for (let col = 0; col < n; col++) {
    let pivot = col
    for (let row = col + 1; row < n; row++) {
      if (Math.abs(a[row * n + col]) > Math.abs(a[pivot * n + col])) pivot = row
    }
    if (pivot !== col) {
      for (let k = col; k < n; k++) {
        const swap = a[col * n + k]
        a[col * n + k] = a[pivot * n + k]
        a[pivot * n + k] = swap
      }
      const swap = b[col]
      b[col] = b[pivot]
      b[pivot] = swap
    }

    const diagonal = a[col * n + col]
    for (let row = col + 1; row < n; row++) {
      const factor = a[row * n + col] / diagonal
      if (factor === 0) continue
      for (let k = col; k < n; k++) a[row * n + k] -= factor * a[col * n + k]
      b[row] -= factor * b[col]
    }
  }

  for (let row = n - 1; row >= 0; row--) {
    let sum = b[row]
    for (let k = row + 1; k < n; k++) sum -= a[row * n + k] * b[k]
    b[row] = sum / a[row * n + row]
  }
}

/**
 * Solves for the angles that put the tool on `target`, starting from `seed` —
 * normally wherever the arm is standing right now, which is what keeps the
 * solution in the same arm configuration instead of flipping to a mirror pose.
 *
 * Always returns angles. Check `reached` before treating them as the answer: on
 * an unreachable target they are the closest the arm can get.
 */
export function solveIk(target: ToolPose, seed: number[]): IkResult {
  const angles = Array.from({ length: N }, (_, i) => seed[i] ?? 0)

  for (let iteration = 0; ; iteration++) {
    const tool = chain(angles)

    positionError.subVectors(target.position, tool.position)

    // Orientation error as a rotation vector: the turn that takes the tool onto
    // the target, scaled by how far it has to turn.
    attitudeError
      .copy(target.quaternion)
      .multiply(inverseTool.copy(tool.quaternion).invert())
      .normalize()
    // -q and q are the same rotation, but only one of them reads as the short
    // way round once we take the arc cosine.
    if (attitudeError.w < 0) {
      attitudeError.set(
        -attitudeError.x,
        -attitudeError.y,
        -attitudeError.z,
        -attitudeError.w,
      )
    }
    const half = Math.acos(THREE.MathUtils.clamp(attitudeError.w, -1, 1))
    const sine = Math.sin(half)
    const turn = 2 * half
    if (sine > 1e-9) {
      rotationError
        .set(attitudeError.x, attitudeError.y, attitudeError.z)
        .multiplyScalar(turn / sine)
    } else {
      rotationError.set(0, 0, 0)
    }

    const distance = positionError.length()
    if (distance < POSITION_TOLERANCE && turn < ROTATION_TOLERANCE) {
      return { angles, reached: true, positionError: distance, rotationError: turn }
    }
    if (iteration === MAX_ITERATIONS) {
      return { angles, reached: false, positionError: distance, rotationError: turn }
    }

    // Each column is what one radian on that joint does to the tool: it sweeps
    // the tool around the joint axis, and turns it about that same axis.
    for (let i = 0; i < N; i++) {
      const axis = tool.axis[i]
      lever.subVectors(tool.position, tool.origin[i])
      moment.crossVectors(axis, lever)
      jacobian[i] = moment.x
      jacobian[N + i] = moment.y
      jacobian[N * 2 + i] = moment.z
      jacobian[N * 3 + i] = axis.x * ROTATION_WEIGHT
      jacobian[N * 4 + i] = axis.y * ROTATION_WEIGHT
      jacobian[N * 5 + i] = axis.z * ROTATION_WEIGHT
    }

    residual[0] = positionError.x
    residual[1] = positionError.y
    residual[2] = positionError.z
    residual[3] = rotationError.x * ROTATION_WEIGHT
    residual[4] = rotationError.y * ROTATION_WEIGHT
    residual[5] = rotationError.z * ROTATION_WEIGHT

    // Aim at a point along the way when the target is far off, keeping the
    // linearisation honest. Scaled as one vector, so the direction survives.
    let magnitude = 0
    for (let row = 0; row < 6; row++) magnitude += residual[row] * residual[row]
    magnitude = Math.sqrt(magnitude)
    if (magnitude > MAX_ERROR_STEP) {
      const shrink = MAX_ERROR_STEP / magnitude
      for (let row = 0; row < 6; row++) residual[row] *= shrink
    }

    // Δθ = Jᵀ(J·Jᵀ + λ²I)⁻¹ e — least squares with a leash, so a direction the
    // arm can barely move in gets a modest push instead of an infinite one.
    for (let row = 0; row < 6; row++) {
      for (let col = 0; col < 6; col++) {
        let sum = 0
        for (let k = 0; k < N; k++) sum += jacobian[row * N + k] * jacobian[col * N + k]
        normal[row * 6 + col] = sum + (row === col ? DAMPING * DAMPING : 0)
      }
    }
    solveLinear(normal, residual, 6)

    let longest = 0
    for (let i = 0; i < N; i++) {
      let sum = 0
      for (let row = 0; row < 6; row++) sum += jacobian[row * N + i] * residual[row]
      delta[i] = sum
      longest = Math.max(longest, Math.abs(sum))
    }

    const rein = longest > MAX_STEP ? MAX_STEP / longest : 1
    for (let i = 0; i < N; i++) {
      const [low, high] = JOINTS[i].limit
      angles[i] = THREE.MathUtils.clamp(
        angles[i] + THREE.MathUtils.radToDeg(delta[i] * rein),
        low,
        high,
      )
    }
  }
}
