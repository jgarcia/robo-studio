# robo-studio

React (Vite + TypeScript) frontend with a Flask backend.

```
robo-studio/
├── mise.toml          # pinned toolchain + dev tasks
├── frontend/          # Vite + React + TypeScript
│   ├── src/api.ts     # typed fetch wrapper
│   ├── src/robot/     # three.js viewport, xArm 6 model, workcell
│   └── vite.config.ts # proxies /api -> backend
└── backend/           # Flask
    ├── app/__init__.py # create_app() factory
    ├── app/api.py      # /api blueprint
    └── requirements.txt
```

## Setup

The toolchain (Node 24.19.0, Python 3.13.14) is pinned in `mise.toml`; mise
creates and activates `backend/.venv` automatically when you enter the directory.

```sh
mise install     # install Node + Python
mise run install # install npm and pip dependencies
cp backend/.env.example backend/.env
```

## Running

Two terminals:

```sh
mise run frontend  # http://localhost:5173
mise run backend   # http://127.0.0.1:8000
```

Open http://localhost:5173 — the page reports whether it reached the backend.

## How the two connect

In dev, Vite proxies `/api/*` to the Flask server, so the browser sees a single
origin and there are no cross-origin requests. `flask-cors` is configured
separately for clients that call the API directly (a deployed frontend on
another domain, mobile, curl); set `CORS_ORIGINS` in `backend/.env` as a
comma-separated list.

Frontend calls go through `src/api.ts`, which reads `VITE_API_URL` and falls
back to `/api`. To point the built frontend at a deployed backend, set
`VITE_API_URL` at build time.

## Ports

The backend runs on **8000**, not Flask's default 5000: macOS Control Center
(AirPlay Receiver) occupies 5000, and 5001 is in use by another app on this
machine. Change it in `mise.toml` and `frontend/vite.config.ts` together.

## The 3D viewport

The home page renders a UFactory xArm 6 with a parallel gripper in three.js.
`src/robot/xarm6.ts` holds the kinematic chain: the `JOINTS` table is taken
straight from the published URDF (`xarm_description/urdf/xarm6.urdf.xacro`), so
the joint origins, axes, limits and the ~700 mm reach are the real ones. Only
the shells are stylised — they are capsules and cylinders sized to the link
offsets rather than the vendor's STL meshes, so there are no binaries in the
repo.

`buildXArm6()` returns `setJoints(degrees[6])` and `setGripper(0..1)`. Drive
those from anywhere — the sliders in `Viewport.tsx` are just one caller, and a
backend endpoint streaming live joint states would be another.

Geometry is authored in the URDF's Z-up frame and the root is rotated into
three.js' Y-up world, so every number in `xarm6.ts` can be compared directly
against the vendor's spec.

## The workcell

`src/robot/cell.ts` puts the arm in a place to work: a 1.7 × 0.7 m bench at
750 mm, a 840 mm belt conveyor bolted to it, and the 50 mm boxes that ride the
belt. `buildCell()` returns `addBox()`, `clearBoxes()`, `setBeltSpeed()` and an
`update(dt)` that the render loop drives.

Unlike `xarm6.ts`, this file is authored directly in the Y-up world, in metres.
Its exported constants are the layout — read them instead of hard-coding
positions:

| Constant | What it fixes |
| --- | --- |
| `TABLE` | Bench footprint and the top surface the arm is bolted to |
| `WORK_LINE_Z` | The Z the arm and the belt share |
| `ROBOT_BASE` | Where `robot.root` is placed |
| `CONVEYOR` | Belt span, height, centre line and speed |
| `PICK_POINT` | Centre of a box once the belt has stopped it |
| `PALLET_AREA` | The clear strip in front, for a palletizing surface |

The arm sits at the `+X` end because its home pose reaches along its own `-X`;
the belt runs the length of the bench towards it. Both sit on `WORK_LINE_Z`,
set back towards the rear edge, so the belt feeds straight down the arm's X axis
and the front 430 mm of the bench stays clear.

`PICK_POINT` lands 446 mm from the base, comfortably inside the 700 mm envelope.
The clear strip in front is reachable across its full depth for anything from
about `x = -0.30` rightwards — a box can be placed anywhere in
`X -0.30…0.80`, `Z -0.04…0.31`. Only the far-left corner of the bench is out of
range.

Boxes are kinematic, not physical. They advance at the belt speed, queue behind
one another, and stop at `PICK_POINT`. Each carries a `held` flag: set it and
the belt leaves that box alone and stops queueing behind it, which is the hook a
pick-and-place routine parents the box to the gripper through.

```ts
const box = cell.boxes.at(-1)!
box.held = true                       // belt lets go
gripper.attach(box.mesh)              // your grasp code owns it now
```

## Adding an endpoint

Add the route to `backend/app/api.py`:

```python
@api.get("/widgets")
def list_widgets():
    return jsonify(widgets=[])
```

Then add a typed caller in `frontend/src/api.ts`:

```ts
export type Widget = { id: number; name: string }

export const getWidgets = () => request<{ widgets: Widget[] }>('/widgets')
```
