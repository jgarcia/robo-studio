import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import * as THREE from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { TransformControls } from 'three/addons/controls/TransformControls.js'
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js'
import { buildXArm6, JOINTS, type XArm6 } from './xarm6'
import { buildCell, ROBOT_BASE, TABLE, type Cell, type CellBox } from './cell'
import { canGrasp, CONTACT_OPENING, RELEASE_MARGIN, uprightKeepingYaw } from './grasp'
import { FLOWS, type Flow } from './programs'
import { forward, solveIk, type ToolPose } from './ik'
import {
  fromValues,
  jogPose,
  solveToPose,
  toValues,
  type JogAxis,
  type JogFrame,
} from './cartesian'
import './Viewport.css'

const HOME = JOINTS.map((j) => j.home)
const HOME_GRIP = 0.5

/** Nominal speed of a scripted move, degrees per second on the fastest joint. */
const JOINT_SPEED = 90
/** Jaw speed, fractions of the full 85 mm span per second. */
const GRIP_SPEED = 2.2
const MIN_DURATION = 0.4
/** Below these the arm is already there; skip the ramp. */
const EPSILON = 0.5
const GRIP_EPSILON = 0.01
/** Beat held at each taught position while a program runs, seconds. */
const DWELL = 0.45

/** Jog increments on offer: millimetres for a move, degrees for a turn. */
const JOG_STEPS = [1, 5, 10]
const JOG_AXES: { axis: JogAxis; label: string }[] = [
  { axis: 'x', label: 'X' },
  { axis: 'y', label: 'Y' },
  { axis: 'z', label: 'Z' },
  { axis: 'rx', label: 'Rx' },
  { axis: 'ry', label: 'Ry' },
  { axis: 'rz', label: 'Rz' },
]
/** Hold a jog button this long and it starts repeating, then every REPEAT. */
const JOG_HOLD_MS = 350
const JOG_REPEAT_MS = 90

/** The typed pose fields, in `toValues` order. */
const POSE_FIELDS = [
  { label: 'X', unit: 'mm' },
  { label: 'Y', unit: 'mm' },
  { label: 'Z', unit: 'mm' },
  { label: 'Roll', unit: '°' },
  { label: 'Pitch', unit: '°' },
  { label: 'Yaw', unit: '°' },
]

/**
 * A readout number without the noise: "-0.0" reads as 0, and ±180° — the same
 * angle — always reads as 180 so a tool pointing straight down doesn't flicker
 * between the two.
 */
function formatValue(value: number, digits: number): string {
  const text = value.toFixed(digits)
  const zero = (0).toFixed(digits)
  const half = (180).toFixed(digits)
  if (text === `-${zero}`) return zero
  if (text === `-${half}`) return half
  return text
}

/**
 * A jog button: a click steps once, holding it keeps stepping, the way a
 * pendant's jog keys behave. Keyboard activation (Enter/Space) steps once.
 */
function JogButton({
  onStep,
  label,
  children,
}: {
  onStep: () => void
  label: string
  children: React.ReactNode
}) {
  const stepRef = useRef(onStep)
  stepRef.current = onStep
  const timer = useRef<number | undefined>(undefined)

  const stop = useCallback(() => {
    window.clearTimeout(timer.current)
    window.clearInterval(timer.current)
    timer.current = undefined
  }, [])
  useEffect(() => stop, [stop])

  return (
    <button
      type="button"
      aria-label={label}
      onPointerDown={(e) => {
        if (e.button !== 0) return
        stepRef.current()
        timer.current = window.setTimeout(() => {
          timer.current = window.setInterval(() => stepRef.current(), JOG_REPEAT_MS)
        }, JOG_HOLD_MS)
      }}
      onPointerUp={stop}
      onPointerLeave={stop}
      onPointerCancel={stop}
      // Pointer presses already stepped on pointerdown; detail is 0 only for a
      // keyboard-triggered click.
      onClick={(e) => {
        if (e.detail === 0) stepRef.current()
      }}
    >
      {children}
    </button>
  )
}

/**
 * A taught pose: the full arm state, named so it can be recalled. Kept in React
 * state for the session — nothing is persisted yet.
 */
type Pose = {
  id: number
  name: string
  angles: number[]
  grip: number
}

/** A scripted joint-space move, stepped by the render loop. */
type Move = {
  fromAngles: number[]
  toAngles: number[]
  fromGrip: number
  toGrip: number
  /** Progress, 0→1. */
  t: number
  duration: number
}

/**
 * A run down the rail, driven by the same render loop as a single move: one leg
 * in flight at a time, with a beat held at each position it arrives at.
 */
type Program = {
  /** Snapshot taken when Play was pressed, so editing the rail mid-run can't derail it. */
  poses: Pose[]
  /** Which position the arm is currently travelling to. */
  index: number
  /** Seconds left of the pause at the position just reached. */
  dwell: number
}

/**
 * The ramp between two poses, or null when they are effectively the same pose.
 *
 * The longest-travelling joint sets the pace and the rest arrive with it. The
 * jaws get their own speed rather than riding the joints' clock, so a leg that
 * only opens or closes the gripper still ramps instead of snapping shut.
 */
function planMove(
  fromAngles: number[],
  fromGrip: number,
  toAngles: number[],
  toGrip: number,
): Move | null {
  const jointSpan = Math.max(
    ...toAngles.map((target, i) => Math.abs(target - fromAngles[i])),
  )
  const gripSpan = Math.abs(toGrip - fromGrip)
  if (jointSpan < EPSILON && gripSpan < GRIP_EPSILON) return null
  return {
    fromAngles,
    toAngles,
    fromGrip,
    toGrip,
    t: 0,
    duration: Math.max(MIN_DURATION, jointSpan / JOINT_SPEED, gripSpan / GRIP_SPEED),
  }
}

/** Reads a CSS custom property off :root so the scene tracks the page theme. */
const cssColor = (name: string, fallback: string) =>
  new THREE.Color(
    getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback,
  )

/**
 * How the drag handle behaves: which of the tool's six degrees of freedom it
 * offers, and whose axes it offers them along.
 */
export type Handle = {
  on: boolean
  mode: 'translate' | 'rotate'
  /**
   * `world` drags along the cell's axes; `local` drags along the tool's own,
   * which is the frame approach and retreat are naturally expressed in.
   */
  space: 'world' | 'local'
}

type Scene = {
  dispose: () => void
  robot: XArm6
  cell: Cell
  /** The handle's pose, expressed in the robot's base frame for the solver. */
  readHandle: () => ToolPose
  /** Puts the handle back on the tool — after a slider move, or a failed reach. */
  syncHandle: () => void
  setHandle: (handle: Handle) => void
}

/** Centre of interest: the working span between the belt and the arm. */
const LOOK_AT = new THREE.Vector3(-0.05, TABLE.height + 0.18, -0.06)

function createScene(
  canvas: HTMLCanvasElement,
  mount: HTMLElement,
  onFrame: (dt: number) => void,
  onHandleMoved: () => void,
): Scene {
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true })
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
  renderer.shadowMap.enabled = true
  renderer.shadowMap.type = THREE.PCFSoftShadowMap
  renderer.toneMapping = THREE.ACESFilmicToneMapping
  renderer.toneMappingExposure = 1.05

  const scene = new THREE.Scene()

  // Procedural studio environment — gives the shells believable reflections
  // without shipping an HDRI.
  const pmrem = new THREE.PMREMGenerator(renderer)
  const envRT = pmrem.fromScene(new RoomEnvironment(), 0.04)
  scene.environment = envRT.texture
  scene.environmentIntensity = 0.55

  const camera = new THREE.PerspectiveCamera(38, 1, 0.05, 100)
  camera.position.set(-0.8, 1.86, 2.0)

  const controls = new OrbitControls(camera, canvas)
  controls.target.copy(LOOK_AT)
  controls.enableDamping = true
  controls.dampingFactor = 0.06
  controls.minDistance = 0.7
  controls.maxDistance = 5
  // Stop short of horizontal so the arm never floats above an empty horizon.
  controls.maxPolarAngle = Math.PI / 2 - 0.04
  controls.update()

  const key = new THREE.DirectionalLight(0xffffff, 2.1)
  key.position.set(-2.2, 3.4, 2.4)
  key.castShadow = true
  key.shadow.mapSize.set(2048, 2048)
  key.shadow.radius = 3
  key.shadow.bias = -0.0012
  const cam = key.shadow.camera
  cam.near = 0.5
  cam.far = 14
  cam.left = cam.bottom = -2.2
  cam.right = cam.top = 2.2
  cam.updateProjectionMatrix()
  scene.add(key)

  const fill = new THREE.DirectionalLight(0xffffff, 0.45)
  fill.position.set(2.5, 1.2, -1.8)
  scene.add(fill)
  scene.add(new THREE.HemisphereLight(0xffffff, 0x505668, 0.7))

  const shadowMat = new THREE.ShadowMaterial({ opacity: 0.22 })
  const floor = new THREE.Mesh(new THREE.CircleGeometry(6, 64), shadowMat)
  floor.rotation.x = -Math.PI / 2
  floor.receiveShadow = true
  scene.add(floor)

  const grid = new THREE.GridHelper(6, 24)
  grid.material.transparent = true
  grid.material.opacity = 0.5
  scene.add(grid)

  const cell = buildCell()
  scene.add(cell.group)

  const robot = buildXArm6()
  robot.root.position.set(...ROBOT_BASE)
  scene.add(robot.root)

  // The drag handle. An empty object that rides on the tool: the gizmo moves
  // it, IK chases it, and it gets pinned back onto whatever the arm reached.
  const handle = new THREE.Object3D()
  scene.add(handle)

  const gizmo = new TransformControls(camera, canvas)
  gizmo.setSize(0.78)
  gizmo.attach(handle)
  gizmo.enabled = false
  const gizmoHelper = gizmo.getHelper()
  gizmoHelper.visible = false
  scene.add(gizmoHelper)

  // Orbiting while dragging the handle would spin the camera out from under the
  // pointer, so the two controls take turns.
  gizmo.addEventListener('dragging-changed', (e) => {
    controls.enabled = !e.value
  })
  gizmo.addEventListener('objectChange', onHandleMoved)

  const pinToTool = () => {
    robot.root.updateMatrixWorld(true)
    robot.tcp.getWorldPosition(handle.position)
    robot.tcp.getWorldQuaternion(handle.quaternion)
  }
  pinToTool()

  /**
   * While a drag is in flight the handle belongs to the gizmo alone.
   *
   * It is tempting to keep pulling the handle back onto the gripper so the two
   * never separate, but the gizmo measures a drag as an offset against a plane
   * it parks at the handle — move the handle and that plane moves too, so the
   * reading shifts under its own feet. Out past the envelope and back, the arm
   * then lands about a centimetre from where it started rather than exactly on
   * it. Leaving the handle alone keeps a drag reversible, and letting it pull
   * away from the gripper is the honest picture anyway: the gap is how far you
   * are asking for more arm than there is.
   */
  const syncHandle = () => {
    if (gizmo.dragging) return
    pinToTool()
  }

  // Let go and the handle comes back to the tool, wherever the arm got to.
  gizmo.addEventListener('mouseUp', pinToTool)

  const basePose: ToolPose = {
    position: new THREE.Vector3(),
    quaternion: new THREE.Quaternion(),
  }
  const toBase = new THREE.Matrix4()
  const discard = new THREE.Vector3()

  const readHandle = () => {
    handle.updateMatrixWorld(true)
    robot.root.updateWorldMatrix(true, false)
    // The solver works in the robot's own Z-up base frame; the handle lives in
    // the Y-up world, on a bench, 420 mm off centre.
    toBase.copy(robot.root.matrixWorld).invert().multiply(handle.matrixWorld)
    toBase.decompose(basePose.position, basePose.quaternion, discard)
    return basePose
  }

  const setHandle = ({ on, mode, space }: Handle) => {
    gizmo.enabled = on
    gizmoHelper.visible = on
    gizmo.setMode(mode)
    gizmo.setSpace(space)
    if (on) syncHandle()
  }

  // Pull the scene's colours off the stylesheet, so the palette lives in CSS
  // and the 3D view can't drift away from the page around it. Read once: the
  // palette no longer changes under us now that it does not follow the OS.
  {
    const bg = cssColor('--bg', '#ffffff')
    scene.background = bg
    scene.fog = new THREE.Fog(bg, 4, 9)
    grid.material.color = cssColor('--border', '#e5e4e7')
    // A dark page would need a heavier contact shadow to read at all; keep the
    // rule tied to the background rather than to today's palette.
    const hsl = { h: 0, s: 0, l: 0 }
    bg.getHSL(hsl)
    shadowMat.opacity = hsl.l > 0.5 ? 0.22 : 0.45
  }

  const resize = () => {
    const { clientWidth: w, clientHeight: h } = mount
    if (!w || !h) return
    renderer.setSize(w, h, false)
    camera.aspect = w / h
    camera.updateProjectionMatrix()
  }
  resize()
  const ro = new ResizeObserver(resize)
  ro.observe(mount)

  // Pause the loop when scrolled out of view or the tab is hidden.
  let visible = true
  const io = new IntersectionObserver(([e]) => {
    visible = e.isIntersecting
  })
  io.observe(mount)

  let frame = 0
  const clock = new THREE.Clock()
  const tick = () => {
    frame = requestAnimationFrame(tick)
    const dt = clock.getDelta()
    if (!visible || document.hidden) return
    // Clamp: a backgrounded tab resumes with a huge delta that would teleport
    // every box down the belt at once.
    const step = Math.min(dt, 0.1)
    onFrame(step)
    cell.update(step)
    controls.update()
    renderer.render(scene, camera)
  }
  tick()

  return {
    robot,
    cell,
    readHandle,
    syncHandle,
    setHandle,
    dispose: () => {
      cancelAnimationFrame(frame)
      ro.disconnect()
      io.disconnect()
      controls.dispose()
      scene.remove(gizmoHelper)
      gizmo.dispose()
      robot.dispose()
      cell.dispose()
      grid.geometry.dispose()
      grid.material.dispose()
      floor.geometry.dispose()
      shadowMat.dispose()
      envRT.dispose()
      pmrem.dispose()
      renderer.dispose()
    },
  }
}

export default function Viewport() {
  const mountRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const sceneRef = useRef<Scene | null>(null)

  const [angles, setAngles] = useState<number[]>(HOME)
  const [grip, setGrip] = useState(HOME_GRIP)
  const [boxCount, setBoxCount] = useState(0)
  const [moving, setMoving] = useState(false)
  const moveRef = useRef<Move | null>(null)

  const [handle, setHandleState] = useState<Handle>({
    on: false,
    mode: 'translate',
    space: 'world',
  })
  /**
   * How far short of the handle the arm came, metres — null while it is keeping
   * up. Non-null means the target left the envelope or the arm is against a
   * joint limit, which is the one thing a joint slider can never tell you.
   */
  const [shortfall, setShortfall] = useState<number | null>(null)
  /**
   * Why the last jog or typed pose was refused, tagged with the angles it was
   * refused at. A refusal leaves the arm where it is, so it stays on screen
   * until anything moves the arm — derived by comparing `at`, no effect needed.
   */
  const [refusal, setRefusal] = useState<{ text: string; at: number[] } | null>(null)

  /** The exact pose the last jog asked for, and the angles it got there with. */
  const jogTargetRef = useRef<{ pose: ToolPose; angles: number[] } | null>(null)
  const [jogFrame, setJogFrame] = useState<JogFrame>('base')
  const [jogStep, setJogStep] = useState(JOG_STEPS[1])
  /**
   * The typed pose while someone is editing it; null shows the live TCP. Kept
   * as strings so a half-typed "-" or "12." survives a render.
   */
  const [draft, setDraft] = useState<string[] | null>(null)
  /**
   * Where the arm is, readable outside React's render: the solver seeds from it
   * every drag frame, and a program reads it when planning its next leg.
   */
  const anglesRef = useRef(angles)
  const gripRef = useRef(grip)

  /** The box in the gripper, if any. */
  const heldRef = useRef<CellBox | null>(null)
  const [holding, setHolding] = useState(false)
  /**
   * How wide the jaws were while the arm was put in place — what a closing
   * stroke went around the box with. Not simply last frame's opening: a
   * program closes the jaws over many frames, and by the frame that reaches
   * the box they are nearly shut. Moving the arm resets it to the opening the
   * arm moved with; opening further raises it; closing leaves it alone.
   */
  const strokeOpeningRef = useRef(grip)
  /** Last synced state, to tell what changed. */
  const syncedRef = useRef({ angles, grip })

  const [poses, setPoses] = useState<Pose[]>([])
  const [poseName, setPoseName] = useState('')
  // Also numbers the unnamed poses, so "Pose 3" can't collide with an earlier one.
  const nextPoseId = useRef(1)

  /**
   * The run in progress, counted against the rail as it was when Play was
   * pressed — deleting a position mid-run can't renumber what's already going.
   * Null when nothing is running.
   */
  const [run, setRun] = useState<{ leg: number; total: number } | null>(null)
  /** Which position the arm is travelling to, so the rail can show its place. */
  const [activePose, setActivePose] = useState<number | null>(null)
  const programRef = useRef<Program | null>(null)

  /**
   * Advances the leg in flight, and when a program is running, starts the next
   * one. Only touches refs and setters, so it stays stable for the lifetime of
   * the scene's render loop.
   */
  const stepMove = useCallback((dt: number) => {
    const move = moveRef.current
    if (move) {
      move.t = Math.min(move.t + dt / move.duration, 1)
      // Smoothstep: the arm eases out of rest and settles instead of snapping.
      const k = move.t * move.t * (3 - 2 * move.t)
      setAngles(move.fromAngles.map((a, i) => a + (move.toAngles[i] - a) * k))
      setGrip(move.fromGrip + (move.toGrip - move.fromGrip) * k)
      if (move.t < 1) return
      moveRef.current = null
      // A program pauses on arrival before setting off again. A lone move is
      // simply over.
      if (programRef.current) programRef.current.dwell = DWELL
      else setMoving(false)
      return
    }

    const program = programRef.current
    if (!program) return
    program.dwell -= dt
    if (program.dwell > 0) return

    program.index += 1
    if (program.index >= program.poses.length) {
      programRef.current = null
      setMoving(false)
      setRun(null)
      setActivePose(null)
      return
    }

    const next = program.poses[program.index]
    setActivePose(next.id)
    setRun({ leg: program.index + 1, total: program.poses.length })
    moveRef.current = planMove(anglesRef.current, gripRef.current, next.angles, next.grip)
    // Two identical positions in a row have no ramp between them; hold the beat
    // again rather than falling through and skipping the rest of the rail.
    if (!moveRef.current) program.dwell = DWELL
  }, [])

  /** A hand on a slider always wins over anything in flight, program included. */
  const cancelMove = useCallback(() => {
    if (!moveRef.current && !programRef.current) return
    moveRef.current = null
    programRef.current = null
    setMoving(false)
    setRun(null)
    setActivePose(null)
  }, [])

  /**
   * Runs on every frame of a handle drag: solve the arm onto wherever the
   * handle has been dragged to, seeded from the pose it is standing in so it
   * follows rather than jumping to some other way of reaching the same point.
   */
  const dragHandle = useCallback(() => {
    const scene = sceneRef.current
    if (!scene) return
    cancelMove()

    const solution = solveIk(scene.readHandle(), anglesRef.current)
    anglesRef.current = solution.angles
    setAngles(solution.angles)
    setShortfall(solution.reached ? null : solution.positionError)

    // Straight into the scene as well as into state: a drag produces frames
    // faster than React commits them, and the arm should track the hand.
    scene.robot.setJoints(solution.angles)
  }, [cancelMove])

  useEffect(() => {
    const scene = createScene(canvasRef.current!, mountRef.current!, stepMove, dragHandle)
    sceneRef.current = scene
    return () => {
      scene.dispose()
      sceneRef.current = null
    }
  }, [stepMove, dragHandle])

  useEffect(() => {
    const scene = sceneRef.current
    if (!scene) return
    anglesRef.current = angles
    gripRef.current = grip
    scene.robot.setJoints(angles)

    const before = syncedRef.current
    syncedRef.current = { angles, grip }
    // By value: a scripted move hands over a fresh array every frame even when
    // only the jaws are moving.
    const armMoved = angles.some((a, i) => Math.abs(a - before.angles[i]) > 1e-6)
    if (armMoved) strokeOpeningRef.current = before.grip
    strokeOpeningRef.current = Math.max(strokeOpeningRef.current, grip)

    const { robot, cell } = scene
    const held = heldRef.current
    if (held && grip > CONTACT_OPENING + RELEASE_MARGIN) {
      // Let go: back into the cell, standing on a face, to fall onto whatever
      // is under it.
      robot.root.updateMatrixWorld(true)
      cell.group.attach(held.mesh)
      uprightKeepingYaw(held.mesh)
      held.held = false
      held.vy = 0
      heldRef.current = null
      setHolding(false)
    } else if (!held && grip < CONTACT_OPENING && before.grip >= CONTACT_OPENING) {
      // The jaws just closed past a box's width: take one if they closed on it.
      robot.root.updateMatrixWorld(true)
      cell.group.updateMatrixWorld(true)
      const box = cell.boxes.find(
        (b) => !b.held && canGrasp(b.mesh, robot.tcp, strokeOpeningRef.current),
      )
      if (box) {
        box.held = true
        box.vy = 0
        robot.tcp.attach(box.mesh)
        // Closing jaws centre what they grip.
        box.mesh.position.x = 0
        heldRef.current = box
        setHolding(true)
      }
    }
    // Jaws stop on the box instead of closing through it.
    robot.setGripper(heldRef.current ? Math.max(grip, CONTACT_OPENING) : grip)

    // Sliders, homing and pose recall all move the arm out from under the
    // handle; bring it along so the two never disagree.
    scene.syncHandle()
  }, [angles, grip])

  /**
   * Tool centre point in the robot's own base frame, millimetres — the frame
   * the xArm interface quotes and the one IK answers in.
   *
   * Derived rather than stored. A scripted move calls `setAngles` on every
   * animation frame, and answering each one from an effect with a `setTcp`
   * chains a state update per frame, which is a rendering loop as far as React
   * is concerned: past fifty frames it gives up and logs "maximum update depth
   * exceeded". Reading the pose during render breaks the chain, and it no
   * longer has to go via the scene graph to do it.
   */
  const tcp = useMemo(() => toValues(forward(angles)), [angles])

  useEffect(() => {
    sceneRef.current?.setHandle(handle)
  }, [handle])

  const setJoint = useCallback(
    (i: number, value: number) => {
      cancelMove()
      setShortfall(null)
      setAngles((prev) => prev.map((v, j) => (j === i ? value : v)))
    },
    [cancelMove],
  )

  const setGripper = useCallback(
    (value: number) => {
      cancelMove()
      setGrip(value)
    },
    [cancelMove],
  )

  /** Ramps the arm to a target pose. The joint-space move every button drives. */
  const moveTo = useCallback(
    (toAngles: number[], toGrip: number) => {
      setShortfall(null)
      const move = planMove(angles, grip, toAngles, toGrip)
      if (!move) {
        // Already there — nothing to ramp.
        setAngles(toAngles)
        setGrip(toGrip)
        return
      }
      moveRef.current = move
      setMoving(true)
    },
    [angles, grip],
  )

  const home = useCallback(() => moveTo(HOME, HOME_GRIP), [moveTo])

  /**
   * One jog step from wherever the arm is. A step the arm can't complete is
   * refused outright rather than half-taken: stretching sideways towards an
   * unreachable point is right for a drag, where the gap is visible, but a jog
   * key promising "+5 mm in X" must not deliver something else.
   */
  const jog = useCallback(
    (axis: JogAxis, label: string, sign: 1 | -1) => {
      cancelMove()
      setShortfall(null)
      const rotation = axis.startsWith('r')
      const amount = sign * (rotation ? THREE.MathUtils.degToRad(jogStep) : jogStep / 1000)
      const seed = anglesRef.current
      // Chain steps off the pose last commanded, not the pose reached: the
      // solver stops within 0.5 mm / 0.5° of its target, and stepping from the
      // reached pose would add that slack every press — ten presses of +Z and
      // the tool has visibly tilted. Anything else moving the arm breaks the
      // chain, since the angles no longer match.
      const from =
        jogTargetRef.current?.angles === seed ? jogTargetRef.current.pose : forward(seed)
      const target = jogPose(from, axis, amount, jogFrame)
      const solution = solveIk(target, seed)
      if (!solution.reached) {
        setRefusal({ text: `Can't go further in ${sign > 0 ? '+' : '−'}${label}`, at: seed })
        return
      }
      jogTargetRef.current = { pose: target, angles: solution.angles }
      // Ahead of the commit, so a held key's next step seeds from this one.
      anglesRef.current = solution.angles
      setAngles(solution.angles)
    },
    [cancelMove, jogFrame, jogStep],
  )

  const liveFields = useMemo(() => tcp.map((v) => formatValue(v, 1)), [tcp])
  const draftValid =
    draft !== null && draft.every((v) => v.trim() !== '' && Number.isFinite(Number(v)))

  const editField = useCallback(
    (i: number, value: string) => {
      setDraft((prev) => (prev ?? liveFields).map((v, j) => (j === i ? value : v)))
    },
    [liveFields],
  )

  /** Moves to the typed pose — a joint move, like recalling a saved position. */
  const goToPose = useCallback(
    (e: React.FormEvent) => {
      e.preventDefault()
      if (!draft || !draftValid) return
      const values = draft.map(Number)
      cancelMove()
      setShortfall(null)
      const result = solveToPose(fromValues(values), anglesRef.current)
      if (!result.reached) {
        const mm = result.positionError * 1000
        setRefusal({
          text:
            mm >= 1
              ? `Out of reach — ${mm.toFixed(0)} mm short`
              : "Can't hold that orientation there",
          at: anglesRef.current,
        })
        return
      }
      setDraft(null)
      moveTo(result.angles, grip)
    },
    [draft, draftValid, cancelMove, moveTo, grip],
  )

  /**
   * Runs the rail from the top, one taught position after the next. Chaining
   * recalls is most of what a robot program is — this is that, with the list on
   * the right as the program.
   */
  const play = useCallback(() => {
    if (poses.length === 0) return
    setShortfall(null)
    programRef.current = { poses, index: 0, dwell: 0 }
    const first = poses[0]
    setActivePose(first.id)
    moveRef.current = planMove(angles, grip, first.angles, first.grip)
    // Standing on the first position already: hold the beat, then carry on.
    if (!moveRef.current) programRef.current.dwell = DWELL
    setMoving(true)
    setRun({ leg: 1, total: poses.length })
  }, [poses, angles, grip])

  const toggleHandle = useCallback(() => {
    setShortfall(null)
    setHandleState((h) => ({ ...h, on: !h.on }))
  }, [])

  /** Captures wherever the arm is right now, named or auto-numbered. */
  const savePose = useCallback(
    (e: React.FormEvent) => {
      e.preventDefault()
      const id = nextPoseId.current++
      setPoses((prev) => [
        ...prev,
        { id, name: poseName.trim() || `Pose ${id}`, angles, grip },
      ])
      setPoseName('')
    },
    [angles, grip, poseName],
  )

  /** Which flow was just loaded, so its button can say so for a moment. */
  const [justLoaded, setJustLoaded] = useState<string | null>(null)
  const loadedTimer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(loadedTimer.current), [])

  /**
   * Appends a ready-made flow to the rail, solved from wherever the arm stands
   * so it starts in the arm's current shape.
   */
  const loadFlow = useCallback((flow: Flow) => {
    const steps = flow.build(anglesRef.current)
    setPoses((prev) => [
      ...prev,
      ...steps.map((step) => ({ id: nextPoseId.current++, ...step })),
    ])
    setJustLoaded(flow.id)
    window.clearTimeout(loadedTimer.current)
    loadedTimer.current = window.setTimeout(() => setJustLoaded(null), 1400)
  }, [])

  const clearPoses = useCallback(() => setPoses([]), [])

  const deletePose = useCallback((id: number) => {
    setPoses((prev) => prev.filter((p) => p.id !== id))
  }, [])

  const addBox = useCallback(() => {
    const cell = sceneRef.current?.cell
    if (!cell) return
    cell.addBox()
    // Ordered boxes count from the click, even while waiting to be fed on.
    setBoxCount(cell.boxes.length + cell.queued)
  }, [])

  const clearBoxes = useCallback(() => {
    const cell = sceneRef.current?.cell
    if (!cell) return
    cell.clearBoxes()
    heldRef.current = null
    setHolding(false)
    setBoxCount(0)
  }, [])

  return (
    <section className="viewport">
      <div className="viewport-main">
        <div className="viewport-stage" ref={mountRef}>
          <canvas ref={canvasRef} />
          <div className="viewport-badge">
            <strong>UFactory xArm 6</strong>
            <span>+ parallel gripper</span>
          </div>
          {shortfall !== null ? (
            <output className="viewport-reach">
              Out of reach — {(shortfall * 1000).toFixed(0)} mm short
            </output>
          ) : (
            refusal?.at === angles && (
              <output className="viewport-reach">{refusal.text}</output>
            )
          )}
          <output className="viewport-tcp">
            TCP&nbsp;
            {(['X', 'Y', 'Z'] as const).map((axis, i) => (
              <span key={axis}>
                {axis} {formatValue(tcp[i], 0)}
              </span>
            ))}
          </output>
        </div>

        <div className="viewport-controls">
          {JOINTS.map((joint, i) => (
            <label key={joint.name}>
              <span className="jl">{joint.name}</span>
              <input
                type="range"
                min={joint.limit[0]}
                max={joint.limit[1]}
                step={0.5}
                value={angles[i]}
                onChange={(e) => setJoint(i, e.currentTarget.valueAsNumber)}
              />
              <span className="jv">{angles[i].toFixed(0)}°</span>
            </label>
          ))}
          <label>
            <span className="jl">Grip</span>
            <input
              type="range"
              min={0}
              max={1}
              step={0.01}
              value={grip}
              onChange={(e) => setGripper(e.currentTarget.valueAsNumber)}
            />
            <span className="jv">{holding ? 'box' : `${(grip * 85).toFixed(0)}mm`}</span>
          </label>

          <div className="viewport-jog">
            <div className="jog-head">
              <span className="jog-title">Jog</span>
              {/* Base matches the TCP readout's axes; Tool is the gripper's
                  own, where an approach is a step in +Z. */}
              <div className="tool-seg" role="group" aria-label="Jog axes">
                <button
                  type="button"
                  aria-pressed={jogFrame === 'base'}
                  onClick={() => setJogFrame('base')}
                >
                  Base
                </button>
                <button
                  type="button"
                  aria-pressed={jogFrame === 'tool'}
                  onClick={() => setJogFrame('tool')}
                >
                  Tool
                </button>
              </div>
              <div className="tool-seg" role="group" aria-label="Jog step">
                {JOG_STEPS.map((step) => (
                  <button
                    key={step}
                    type="button"
                    aria-pressed={jogStep === step}
                    onClick={() => setJogStep(step)}
                  >
                    {step}
                  </button>
                ))}
              </div>
              <span className="tool-hint">mm · ° per step, hold to repeat</span>
            </div>
            <div className="jog-keys">
              {JOG_AXES.map(({ axis, label }) => {
                const unit = axis.startsWith('r') ? '°' : ' mm'
                return (
                  <div key={axis} className="tool-seg" role="group" aria-label={`Jog ${label}`}>
                    <JogButton
                      label={`${label} minus ${jogStep}${unit}`}
                      onStep={() => jog(axis, label, -1)}
                    >
                      {label}−
                    </JogButton>
                    <JogButton
                      label={`${label} plus ${jogStep}${unit}`}
                      onStep={() => jog(axis, label, 1)}
                    >
                      {label}+
                    </JogButton>
                  </div>
                )
              })}
            </div>
          </div>

          <form className="viewport-goto" onSubmit={goToPose}>
            {POSE_FIELDS.map(({ label, unit }, i) => (
              <label key={label}>
                <span>{label}</span>
                <input
                  type="text"
                  inputMode="decimal"
                  value={draft?.[i] ?? liveFields[i]}
                  aria-label={`${label}, ${unit === '°' ? 'degrees' : 'millimetres'}`}
                  onChange={(e) => editField(i, e.currentTarget.value)}
                />
                <span className="goto-unit">{unit}</span>
              </label>
            ))}
            <div className="goto-actions">
              <button type="submit" disabled={!draftValid || moving}>
                Go
              </button>
              {draft && (
                <button type="button" onClick={() => setDraft(null)}>
                  Reset
                </button>
              )}
            </div>
          </form>

          <div className="viewport-tool">
            <button
              type="button"
              className={handle.on ? 'tool-on' : undefined}
              aria-pressed={handle.on}
              onClick={toggleHandle}
            >
              Drag tool
            </button>
            {handle.on ? (
              <>
                <div className="tool-seg" role="group" aria-label="What the handle does">
                  <button
                    type="button"
                    aria-pressed={handle.mode === 'translate'}
                    onClick={() => setHandleState((h) => ({ ...h, mode: 'translate' }))}
                  >
                    Move
                  </button>
                  <button
                    type="button"
                    aria-pressed={handle.mode === 'rotate'}
                    onClick={() => setHandleState((h) => ({ ...h, mode: 'rotate' }))}
                  >
                    Rotate
                  </button>
                </div>
                {/* Base is the cell's axes, tool is the gripper's own — the
                    frame an approach or a retreat is naturally written in. */}
                <div className="tool-seg" role="group" aria-label="Axes to drag along">
                  <button
                    type="button"
                    aria-pressed={handle.space === 'world'}
                    onClick={() => setHandleState((h) => ({ ...h, space: 'world' }))}
                  >
                    Base
                  </button>
                  <button
                    type="button"
                    aria-pressed={handle.space === 'local'}
                    onClick={() => setHandleState((h) => ({ ...h, space: 'local' }))}
                  >
                    Tool
                  </button>
                </div>
              </>
            ) : (
              <span className="tool-hint">Pull the gripper where you want it.</span>
            )}
          </div>

          <div className="viewport-actions">
            {/* Just "Home": the button is busy for a pose recall and a whole
                program run too, and calling either of those "Homing…" is a
                lie. Being disabled already says it is busy, and the rail's
                counter says what it is busy with. */}
            <button type="button" onClick={home} disabled={moving}>
              Home
            </button>
            <button type="button" onClick={addBox}>
              Add box
            </button>
            <button type="button" onClick={clearBoxes} disabled={boxCount === 0}>
              Clear
            </button>
            <span className="count">
              {boxCount} {boxCount === 1 ? 'box' : 'boxes'}
              {holding && ' · 1 in the gripper'}
            </span>
          </div>
        </div>
      </div>

      <aside className="viewport-poses">
        <section className="flows" aria-labelledby="flows-title">
          <h2 id="flows-title">Flows</h2>
          <ul className="flows-list">
            {FLOWS.map((flow) => (
              <li key={flow.id} className="flow">
                <div className="flow-text">
                  <span className="flow-name">{flow.name}</span>
                  <span className="flow-desc">{flow.description}</span>
                  <span className="flow-meta">
                    Needs {flow.boxes} {flow.boxes === 1 ? 'box' : 'boxes'}
                  </span>
                </div>
                <button
                  type="button"
                  className={justLoaded === flow.id ? 'flow-load flow-loaded' : 'flow-load'}
                  onClick={() => loadFlow(flow)}
                  disabled={moving}
                  aria-label={`Load ${flow.name} into the program`}
                >
                  {justLoaded === flow.id ? 'Added ✓' : 'Load'}
                </button>
              </li>
            ))}
          </ul>
        </section>

        <h2>Saved positions</h2>

        <form className="poses-teach" onSubmit={savePose}>
          <input
            type="text"
            value={poseName}
            maxLength={32}
            placeholder="Name this position (optional)"
            onChange={(e) => setPoseName(e.currentTarget.value)}
          />
          <button type="submit">Save</button>
        </form>

        {poses.length > 0 && (
          <div className="poses-run">
            <button
              type="button"
              className={run ? 'poses-playing' : undefined}
              onClick={run ? cancelMove : play}
            >
              {run ? 'Stop' : 'Play'}
            </button>
            <span className="poses-run-note">
              {run ? `${run.leg} of ${run.total}` : `Run all ${poses.length} in order`}
            </span>
            <button
              type="button"
              className="poses-clear"
              onClick={clearPoses}
              disabled={run !== null}
            >
              Clear
            </button>
          </div>
        )}

        {poses.length === 0 ? (
          <p className="poses-empty">
            Pose the arm with the sliders or the drag handle, then save it here.
            Save a few and Play runs them in order.
          </p>
        ) : (
          <ul className="poses-list">
            {poses.map((pose) => (
              <li key={pose.id} className={pose.id === activePose ? 'pose-active' : undefined}>
                <button
                  type="button"
                  className="pose-go"
                  disabled={moving}
                  onClick={() => moveTo(pose.angles, pose.grip)}
                >
                  <span className="pose-name">{pose.name}</span>
                  <span className="pose-angles">
                    {pose.angles.map((a) => a.toFixed(0)).join(' ')}
                    <em>{(pose.grip * 85).toFixed(0)}mm</em>
                  </span>
                </button>
                <button
                  type="button"
                  className="pose-del"
                  aria-label={`Delete ${pose.name}`}
                  onClick={() => deletePose(pose.id)}
                >
                  ×
                </button>
              </li>
            ))}
          </ul>
        )}
      </aside>
    </section>
  )
}
