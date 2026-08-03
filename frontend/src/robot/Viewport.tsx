import { useCallback, useEffect, useRef, useState } from 'react'
import * as THREE from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js'
import { buildXArm6, JOINTS, type XArm6 } from './xarm6'
import { buildCell, ROBOT_BASE, TABLE, type Cell } from './cell'
import './Viewport.css'

const HOME = JOINTS.map((j) => j.home)

/** Reads a CSS custom property off :root so the scene tracks the page theme. */
const cssColor = (name: string, fallback: string) =>
  new THREE.Color(
    getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback,
  )

type Scene = {
  dispose: () => void
  robot: XArm6
  cell: Cell
  retheme: () => void
}

/** Centre of interest: the working span between the belt and the arm. */
const LOOK_AT = new THREE.Vector3(-0.05, TABLE.height + 0.18, -0.06)

function createScene(canvas: HTMLCanvasElement, mount: HTMLElement): Scene {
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
    cell.update(Math.min(dt, 0.1))
    controls.update()
    renderer.render(scene, camera)
  }
  tick()

  return {
    robot,
    cell,
    retheme,
    dispose: () => {
      cancelAnimationFrame(frame)
      ro.disconnect()
      io.disconnect()
      controls.dispose()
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
  const [grip, setGrip] = useState(0.5)
  const [tcp, setTcp] = useState<[number, number, number]>([0, 0, 0])
  const [boxCount, setBoxCount] = useState(0)

  useEffect(() => {
    const scene = createScene(canvasRef.current!, mountRef.current!)
    sceneRef.current = scene

    const media = window.matchMedia('(prefers-color-scheme: dark)')
    const onTheme = () => scene.retheme()
    media.addEventListener('change', onTheme)

    return () => {
      media.removeEventListener('change', onTheme)
      scene.dispose()
      sceneRef.current = null
    }
  }, [])

  useEffect(() => {
    const scene = sceneRef.current
    if (!scene) return
    scene.robot.setJoints(angles)
    scene.robot.setGripper(grip)
    scene.robot.root.updateMatrixWorld(true)
    const p = scene.robot.tcp.getWorldPosition(new THREE.Vector3())
    // World is Y-up and the base is up on the bench; report in the robot's own
    // Z-up base frame, millimetres.
    setTcp([
      (p.x - ROBOT_BASE[0]) * 1000,
      -(p.z - ROBOT_BASE[2]) * 1000,
      (p.y - ROBOT_BASE[1]) * 1000,
    ])
  }, [angles, grip])

  const setJoint = useCallback((i: number, value: number) => {
    setAngles((prev) => prev.map((v, j) => (j === i ? value : v)))
  }, [])

  const home = useCallback(() => {
    setAngles(HOME)
    setGrip(0.5)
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
      <div className="viewport-stage" ref={mountRef}>
        <canvas ref={canvasRef} />
        <div className="viewport-badge">
          <strong>UFactory xArm 6</strong>
          <span>+ parallel gripper</span>
        </div>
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
            onChange={(e) => setGrip(e.currentTarget.valueAsNumber)}
          />
          <span className="jv">{(grip * 85).toFixed(0)}mm</span>
        </label>
        <div className="viewport-actions">
          <button type="button" onClick={home}>
            Home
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
    </section>
  )
}
