import * as THREE from 'three'

/**
 * UFactory xArm 6 — a procedural model built from the published URDF joint
 * frames (xarm_description/urdf/xarm6.urdf.xacro). Every offset below is the
 * real one in metres, so link proportions, reach (~700 mm) and the joint axes
 * match the hardware; only the shell surfaces are stylised.
 *
 * Frames follow the URDF convention (Z up, X forward). `buildXArm6` rotates the
 * finished root into three.js' Y-up world so the numbers here stay readable.
 */

export type JointSpec = {
  /** Joint label as it appears in the xArm interface. */
  name: string
  /** Origin of this joint in the parent joint's frame, metres. */
  origin: [number, number, number]
  /** URDF roll (rotation about local X) applied before the joint angle. */
  roll: number
  /** Software limits, degrees. */
  limit: [number, number]
  /** Degrees, the pose the arm parks in. */
  home: number
}

export const JOINTS: JointSpec[] = [
  { name: 'J1', origin: [0, 0, 0.267], roll: 0, limit: [-360, 360], home: 0 },
  { name: 'J2', origin: [0, 0, 0], roll: -Math.PI / 2, limit: [-118, 120], home: -34 },
  { name: 'J3', origin: [0, -0.28949, 0], roll: 0, limit: [-225, 11], home: -46 },
  { name: 'J4', origin: [0.0775, -0.3425, 0], roll: Math.PI / 2, limit: [-360, 360], home: 0 },
  { name: 'J5', origin: [0, 0, 0], roll: Math.PI / 2, limit: [-97, 180], home: 80 },
  { name: 'J6', origin: [0.076, 0.097, 0], roll: -Math.PI / 2, limit: [-360, 360], home: 0 },
]

/** Gripper jaw travel, metres per finger (UFactory Gripper: 0–85 mm span). */
export const GRIPPER_STROKE = 0.0425

/**
 * How far each pad's gripping face sits from the tool's centre line with the
 * jaws fully closed, metres. The pads are drawn from this, and grasping
 * measures against it, so what touches a box is what you see touch it.
 */
export const PAD_FACE_CLOSED = 0.012
const PAD_THICKNESS = 0.005

/** Distance between the two pad faces at a given opening (0 closed … 1 open), metres. */
export function jawGap(opening: number): number {
  return 2 * (PAD_FACE_CLOSED + THREE.MathUtils.clamp(opening, 0, 1) * GRIPPER_STROKE)
}

/** The pads' extent along the tool's Z, relative to the TCP, metres. */
export const PAD_SPAN_Z: [number, number] = [-0.041, 0.009]
/** The pads' half-width along the tool's Y, metres. */
export const PAD_HALF_WIDTH = 0.023

/**
 * Tool centre point along the flange's +Z, metres — between the fingertips of
 * the closed jaws. `ik.ts` reproduces the chain analytically and has to end at
 * the same point, so both read this.
 */
export const TCP_OFFSET = 0.172

/** Materials are per-instance so `dispose` can't strand a second robot. */
type Materials = ReturnType<typeof makeMaterials>

function makeMaterials() {
  const accent = 0xaa3bff
  return {
    shell: new THREE.MeshStandardMaterial({
      color: 0xe9edf0,
      roughness: 0.42,
      metalness: 0.08,
    }),
    dark: new THREE.MeshStandardMaterial({
      color: 0x31353c,
      roughness: 0.55,
      metalness: 0.35,
    }),
    accent: new THREE.MeshStandardMaterial({
      color: accent,
      roughness: 0.3,
      metalness: 0.1,
      emissive: accent,
      emissiveIntensity: 0.25,
    }),
  }
}

const Y_AXIS = new THREE.Vector3(0, 1, 0)

function mesh(geometry: THREE.BufferGeometry, material: THREE.Material) {
  const m = new THREE.Mesh(geometry, material)
  m.castShadow = true
  m.receiveShadow = true
  return m
}

/** Capsule spanning a→b, with hemispherical caps that blend into neighbours. */
function tube(
  a: [number, number, number],
  b: [number, number, number],
  radius: number,
  material: THREE.Material,
) {
  const from = new THREE.Vector3(...a)
  const to = new THREE.Vector3(...b)
  const dir = new THREE.Vector3().subVectors(to, from)
  const m = mesh(new THREE.CapsuleGeometry(radius, dir.length(), 6, 24), material)
  m.quaternion.setFromUnitVectors(Y_AXIS, dir.clone().normalize())
  m.position.copy(from).add(to).multiplyScalar(0.5)
  return m
}

/** Cylinder of `length` centred on `at`, its axis along local X, Y or Z. */
function band(
  radius: number,
  length: number,
  axis: 'x' | 'y' | 'z',
  at: [number, number, number],
  material: THREE.Material,
) {
  const m = mesh(new THREE.CylinderGeometry(radius, radius, length, 32), material)
  if (axis === 'x') m.rotation.z = Math.PI / 2
  if (axis === 'z') m.rotation.x = Math.PI / 2
  m.position.set(...at)
  return m
}

/**
 * Shell for each link, drawn in the frame of the joint that drives it. The
 * child joint's origin (see JOINTS) is the far end of every tube, which is what
 * keeps the proportions honest.
 */
const LINKS: ((m: Materials) => THREE.Object3D[])[] = [
  // Shoulder: rotates about the vertical J1 axis, carries the J2 housing.
  (m) => [
    band(0.056, 0.1, 'z', [0, 0, -0.05], m.shell),
    band(0.054, 0.128, 'y', [0, 0, 0], m.dark),
    band(0.058, 0.104, 'y', [0, 0, 0], m.shell),
  ],
  // Upper arm: J2 → J3, 289.5 mm.
  (m) => [
    band(0.05, 0.108, 'z', [0, 0, 0], m.shell),
    tube([0, -0.012, 0], [0, -0.2775, 0], 0.0445, m.shell),
    band(0.048, 0.104, 'z', [0, -0.28949, 0], m.dark),
  ],
  // Forearm: J3 → J4. Cranks 77.5 mm sideways before running 342.5 mm down.
  (m) => [
    band(0.05, 0.1, 'z', [0, 0, 0], m.shell),
    tube([0, 0, 0], [0.0775, -0.062, 0], 0.047, m.shell),
    tube([0.0775, -0.05, 0], [0.0775, -0.3125, 0], 0.0425, m.shell),
    band(0.044, 0.096, 'z', [0.0775, -0.3425, 0], m.dark),
  ],
  // Wrist roll: J4 spins about the forearm axis, J5 sits across it.
  (m) => [
    band(0.045, 0.096, 'z', [0, 0, -0.048], m.shell),
    band(0.042, 0.104, 'y', [0, 0, 0], m.dark),
    band(0.046, 0.082, 'y', [0, 0, 0], m.shell),
  ],
  // Wrist pitch: J5 → J6.
  (m) => [
    band(0.043, 0.086, 'z', [0, 0, 0], m.shell),
    tube([0, 0.008, 0], [0.076, 0.09, 0], 0.04, m.shell),
    band(0.04, 0.082, 'z', [0.076, 0.097, 0], m.dark),
  ],
  // Tool flange: J6 rotates the 50 mm bolt circle the gripper mounts to.
  (m) => [
    band(0.0385, 0.07, 'z', [0, 0, -0.028], m.shell),
    band(0.0375, 0.014, 'z', [0, 0, 0.007], m.dark),
    band(0.0125, 0.004, 'z', [0, 0, 0.016], m.accent),
  ],
]

function buildBase(m: Materials) {
  const g = new THREE.Group()
  g.add(band(0.077, 0.028, 'z', [0, 0, 0.014], m.dark))
  const plinth = mesh(new THREE.CylinderGeometry(0.062, 0.072, 0.13, 40), m.shell)
  plinth.position.z = 0.093
  plinth.rotation.x = Math.PI / 2
  g.add(plinth)
  g.add(band(0.06, 0.06, 'z', [0, 0, 0.19], m.shell))
  g.add(band(0.0605, 0.012, 'z', [0, 0, 0.226], m.dark))
  return g
}

/**
 * UFactory Gripper: a 90 mm body on the flange with two parallel jaws that
 * travel along the tool X axis. Built pointing down +Z, matching the flange.
 */
function buildGripper(m: Materials) {
  const g = new THREE.Group()

  const body = mesh(new THREE.BoxGeometry(0.088, 0.074, 0.086), m.shell)
  body.position.z = 0.043
  g.add(body)
  const neck = mesh(new THREE.BoxGeometry(0.094, 0.08, 0.016), m.dark)
  neck.position.z = 0.09
  g.add(neck)

  const fingers: THREE.Object3D[] = []
  for (const side of [1, -1]) {
    const finger = new THREE.Group()
    const carriage = mesh(new THREE.BoxGeometry(0.022, 0.056, 0.03), m.dark)
    carriage.position.set(side * 0.024, 0, 0.11)
    finger.add(carriage)
    const jaw = mesh(new THREE.BoxGeometry(0.014, 0.05, 0.062), m.shell)
    jaw.position.set(side * 0.024, 0, 0.152)
    finger.add(jaw)
    const [padLow, padHigh] = PAD_SPAN_Z
    const pad = mesh(
      new THREE.BoxGeometry(PAD_THICKNESS, PAD_HALF_WIDTH * 2, padHigh - padLow),
      m.dark,
    )
    pad.position.set(
      side * (PAD_FACE_CLOSED + PAD_THICKNESS / 2),
      0,
      TCP_OFFSET + (padLow + padHigh) / 2,
    )
    finger.add(pad)
    g.add(finger)
    fingers.push(finger)
  }

  /** 0 = closed, 1 = fully open (85 mm span). */
  const setOpening = (t: number) => {
    const x = THREE.MathUtils.clamp(t, 0, 1) * GRIPPER_STROKE
    fingers[0].position.x = x
    fingers[1].position.x = -x
  }
  setOpening(0.5)

  return { group: g, setOpening }
}

export type XArm6 = {
  /** Add this to the scene; already rotated into Y-up world space. */
  root: THREE.Group
  /** Sets J1–J6 from an array of six angles in degrees. */
  setJoints: (degrees: number[]) => void
  /** 0 = closed, 1 = 85 mm span. */
  setGripper: (t: number) => void
  /** Tool centre point, for readouts. World transform is kept up to date. */
  tcp: THREE.Object3D
  dispose: () => void
}

export function buildXArm6(): XArm6 {
  const materials = makeMaterials()
  const root = new THREE.Group()
  // URDF is Z-up; three.js is Y-up.
  root.rotation.x = -Math.PI / 2
  root.add(buildBase(materials))

  const pivots: THREE.Group[] = []
  let parent: THREE.Object3D = root

  JOINTS.forEach((spec, i) => {
    // A fixed frame carries the URDF origin, so the pivot itself only ever
    // holds the joint angle about its local Z.
    const frame = new THREE.Group()
    frame.position.set(...spec.origin)
    frame.rotation.x = spec.roll
    parent.add(frame)

    const pivot = new THREE.Group()
    pivot.name = spec.name
    frame.add(pivot)
    for (const part of LINKS[i](materials)) pivot.add(part)

    pivots.push(pivot)
    parent = pivot
  })

  const gripper = buildGripper(materials)
  parent.add(gripper.group)

  const tcp = new THREE.Object3D()
  tcp.position.z = TCP_OFFSET
  gripper.group.add(tcp)

  const setJoints = (degrees: number[]) => {
    pivots.forEach((pivot, i) => {
      pivot.rotation.z = THREE.MathUtils.degToRad(degrees[i] ?? 0)
    })
  }
  setJoints(JOINTS.map((j) => j.home))

  const dispose = () => {
    root.traverse((o) => {
      if (o instanceof THREE.Mesh) o.geometry.dispose()
    })
    for (const m of Object.values(materials)) m.dispose()
  }

  return { root, setJoints, setGripper: gripper.setOpening, tcp, dispose }
}
