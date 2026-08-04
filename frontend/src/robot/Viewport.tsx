import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import * as THREE from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { TransformControls } from 'three/addons/controls/TransformControls.js'
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js'
import { buildXArm6, JOINTS, type XArm6 } from './xarm6'
import { buildCell, ROBOT_BASE, TABLE, type Cell } from './cell'
import { forward, solveIk, type ToolPose } from './ik'
import './Viewport.css'

const HOME = JOINTS.map((j) => j.home)
const HOME_GRIP = 0.5

/** Nominal speed of a scripted move, degrees per second on the fastest joint. */
const JOINT_SPEED = 90
const MIN_DURATION = 0.4
/** Below this the arm is already parked; skip the ramp. */
const EPSILON = 0.5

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
  retheme: () => void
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

  const retheme = () => {
    const bg = cssColor('--bg', '#ffffff')
    scene.background = bg
    scene.fog = new THREE.Fog(bg, 4, 9)
    grid.material.color = cssColor('--border', '#e5e4e7')
    const hsl = { h: 0, s: 0, l: 0 }
    bg.getHSL(hsl)
    shadowMat.opacity = hsl.l > 0.5 ? 0.22 : 0.45
  }
  retheme()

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
    retheme,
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
  /** The solver seeds from the live pose, and reads it outside React's render. */
  const anglesRef = useRef(angles)

  const [poses, setPoses] = useState<Pose[]>([])
  const [poseName, setPoseName] = useState('')
  // Also numbers the unnamed poses, so "Pose 3" can't collide with an earlier one.
  const nextPoseId = useRef(1)

  /**
   * Advances the active move. Only touches refs and setters, so it stays stable
   * for the lifetime of the scene's render loop.
   */
  const stepMove = useCallback((dt: number) => {
    const move = moveRef.current
    if (!move) return
    move.t = Math.min(move.t + dt / move.duration, 1)
    // Smoothstep: the arm eases out of rest and settles instead of snapping.
    const k = move.t * move.t * (3 - 2 * move.t)
    setAngles(move.fromAngles.map((a, i) => a + (move.toAngles[i] - a) * k))
    setGrip(move.fromGrip + (move.toGrip - move.fromGrip) * k)
    if (move.t === 1) {
      moveRef.current = null
      setMoving(false)
    }
  }, [])

  /** A hand on a slider always wins over a move in flight. */
  const cancelMove = useCallback(() => {
    if (!moveRef.current) return
    moveRef.current = null
    setMoving(false)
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

    const media = window.matchMedia('(prefers-color-scheme: dark)')
    const onTheme = () => scene.retheme()
    media.addEventListener('change', onTheme)

    return () => {
      media.removeEventListener('change', onTheme)
      scene.dispose()
      sceneRef.current = null
    }
  }, [stepMove, dragHandle])

  useEffect(() => {
    const scene = sceneRef.current
    if (!scene) return
    anglesRef.current = angles
    scene.robot.setJoints(angles)
    scene.robot.setGripper(grip)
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
  const tcp = useMemo(() => {
    const { position } = forward(angles)
    return [position.x * 1000, position.y * 1000, position.z * 1000]
  }, [angles])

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
      const span = Math.max(...toAngles.map((target, i) => Math.abs(target - angles[i])))
      if (span < EPSILON) {
        // Already there — nothing to ramp, just close out the gripper travel.
        setAngles(toAngles)
        setGrip(toGrip)
        return
      }
      moveRef.current = {
        fromAngles: angles,
        toAngles,
        fromGrip: grip,
        toGrip,
        t: 0,
        // The longest-travelling joint sets the pace; the rest arrive with it.
        duration: Math.max(MIN_DURATION, span / JOINT_SPEED),
      }
      setMoving(true)
    },
    [angles, grip],
  )

  const home = useCallback(() => moveTo(HOME, HOME_GRIP), [moveTo])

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

  const deletePose = useCallback((id: number) => {
    setPoses((prev) => prev.filter((p) => p.id !== id))
  }, [])

  const addBox = useCallback(() => {
    const cell = sceneRef.current?.cell
    if (!cell) return
    cell.addBox()
    setBoxCount(cell.boxes.length)
  }, [])

  const clearBoxes = useCallback(() => {
    const cell = sceneRef.current?.cell
    if (!cell) return
    cell.clearBoxes()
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
          {shortfall !== null && (
            <output className="viewport-reach">
              Out of reach — {(shortfall * 1000).toFixed(0)} mm short
            </output>
          )}
          <output className="viewport-tcp">
            TCP&nbsp;
            {(['X', 'Y', 'Z'] as const).map((axis, i) => (
              <span key={axis}>
                {axis} {tcp[i].toFixed(0)}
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
            <span className="jv">{(grip * 85).toFixed(0)}mm</span>
          </label>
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
            <button type="button" onClick={home} disabled={moving}>
              {moving ? 'Homing…' : 'Home'}
            </button>
            <button type="button" onClick={addBox}>
              Add box
            </button>
            <button type="button" onClick={clearBoxes} disabled={boxCount === 0}>
              Clear
            </button>
            <span className="count">
              {boxCount} {boxCount === 1 ? 'box' : 'boxes'} on belt
            </span>
          </div>
        </div>
      </div>

      <aside className="viewport-poses">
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

        {poses.length === 0 ? (
          <p className="poses-empty">
            Pose the arm with the sliders, then save it here to recall it later.
          </p>
        ) : (
          <ul className="poses-list">
            {poses.map((pose) => (
              <li key={pose.id}>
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
