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

## Tests

```sh
npm --prefix frontend test   # vitest: kinematics in src/robot/ik.test.ts
```

The IK tests pin `forward()` to the three.js model's TCP, round-trip
`solveIk()` from nearby seeds, check the joint limits always hold, and
reproduce the ~43 mm level lift from `home` described below.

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
those from anywhere — the sliders in `Viewport.tsx` are just one caller, the
drag handle below is another, and a backend endpoint streaming live joint states
would be a third.

Geometry is authored in the URDF's Z-up frame and the root is rotated into
three.js' Y-up world, so every number in `xarm6.ts` can be compared directly
against the vendor's spec.

## Saved positions, and running them

Teach a position and it goes on the rail. **Play** then runs the rail from the
top, one position after the next, holding a beat at each arrival before setting
off again — a list of positions plus a move between them is most of what a robot
program is.

A run is a snapshot of the rail taken when Play was pressed, so editing the list
mid-run can't derail what's already going. The position being travelled to is
lit, and the counter reads `2 of 5`. **Stop** leaves the arm exactly where it
got to; so does touching a slider or the drag handle, since a hand on the
controls always wins over anything scripted.

## Moving the arm by hand

Two ways in, on top of the six joint sliders.

**Drag tool** puts a gizmo on the gripper. Pull it and the arm follows —
`src/robot/ik.ts` solves the joint angles for wherever the handle went, once per
frame. *Move* translates the tool, *Rotate* turns it on the spot, and the
*Base*/*Tool* switch picks whose axes you drag along: the cell's, or the
gripper's own. Tool axes are the ones an approach and a retreat are written in.

The readout says **Out of reach** when the arm can't get to the handle, with how
far short it stopped. That is a real answer, not a failure — the arm keeps
stretching towards the handle and the gap between the two is the shortfall. It
turns up sooner than you'd expect near full extension: from `home`, with the
tool held level, there is only about 43 mm of lift available, because the wrist
is already 614 mm out along a 641 mm two-link span. Fold the elbow in first and
the same drag gets 300 mm.

### Jog and typed poses

Under the sliders, as on the real pendant:

**Jog** steps the tool 1, 5 or 10 mm along X/Y/Z, or turns it that many
degrees about them on the spot. *Base* uses the robot base's axes — the same
ones the TCP readout quotes — and *Tool* the gripper's own. Click for one step,
hold to repeat. A step the arm can't complete is refused ("Can't go further in
+Z") instead of half-taken. Consecutive steps chain off the pose last
*commanded*, not the pose reached, so the solver's 0.5 mm / 0.5° slack doesn't
add up into a visible tilt over many presses.

**Typed pose**: the six fields show the live TCP as X/Y/Z mm and
roll/pitch/yaw degrees (fixed axes X, then Y, then Z, as the xArm quotes them).
Edit any of them and **Go** makes a joint move there; **Reset** goes back to the
live values. The target may be nowhere near the arm, so `solveToPose()` in
`src/robot/cartesian.ts` tries the current pose first and then restarts from a
spread of postures facing the target — it owns the retry `ik.ts` leaves to its
callers. If nothing reaches, the arm stays put and the readout says how far
short it fell.

### Inverse kinematics

`ik.ts` is a damped-least-squares solver, not the closed form. The xArm 6 has no
spherical wrist to make the closed form available: J4 and J5 do intersect, but
J6's axis stays 76 mm off that point in every pose, so position and orientation
never decouple. Iterating suits a drag better anyway — it seeds from the pose
the arm is standing in, which is what stops the elbow flipping to a mirror
configuration halfway through a drag.

`solveIk(target, seed)` always returns angles inside the joint limits; check
`reached` before trusting them. It answers near the seed by design, so from an
unrelated seed it settles into a local minimum for a minority of targets — see
the comment at the top of the file before reusing it to plan a move from cold.
`forward(angles)` is the other half, and the TCP readout in the corner of the
viewport is just that function.

Known wart, inherited from three.js `TransformControls`: grabbing the gizmo
nudges the tool about 10 mm before you have moved the pointer at all. The
control measures the drag against a plane that is still oriented for the
previous frame, and it happens with any object, not just this arm.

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

Boxes are kinematic, not physical — `src/robot/boxes.ts` is a few rules, not an
engine. A free box falls straight down onto the highest thing under it: the
bench, the belt, or another box, so boxes stack. Only boxes sitting on the belt
ride it; they queue behind one another and stop at `PICK_POINT`. A box set down
past the stop waits there rather than being dragged back upstream. A gripped box
keeps blocking the queue until it is lifted clear of the belt — closing the jaws
doesn't free the stop, taking the box out does.

**Add box** orders a box: it goes onto the head of the belt when there is room,
so a burst of clicks waits in `cell.queued` and is fed on one at a time instead
of being set down off the end of the belt.

### Flows

The **Flows** section at the top of the rail holds ready-made programs. **Load**
appends a flow's steps to the rail (the button confirms with *Added ✓*), and
**Clear** next to Play empties the rail in one go.

| Flow | What it does | Boxes |
| --- | --- | --- |
| Pick & place | Belt stop to the bench; run it twice to stack two | 1 |
| Palletize 2×2 | Four boxes off the belt into a 70 mm grid on the bench | 4 |
| Return to belt | Takes the pick & place box back onto the belt, upstream | 1 |

`src/robot/programs.ts` builds them from the layout, not from taught angles:
every flow is a chain of `transfer(from, to)` — *Above pick, At pick, Grip,
Lift, Above place, Place, Release, Retreat* — solved with `solveToPose`, each
pose seeded from the one before so the arm keeps one shape throughout. *Grip*
and *Release* reuse the previous step's angles so the jaws close and open on
their own, and the tool points down with the jaws across the belt, squeezing a
box's sides rather than its front and back, where the next box queues 12 mm
behind. Add a new flow by appending to `FLOWS`; `flows.test.ts` checks every
entry for reach, joint limits and matched grips and releases.

### Picking boxes up

Close the gripper around a box and it takes it. `src/robot/grasp.ts` decides
whether the jaws closed *on* it, the way a real gripper would have:

- the jaws were open wide enough to go around it while the arm was put in place,
- the box is between the pads, not under a jaw,
- the pads cover at least 20 mm of its sides, and
- the jaws meet a pair of faces square, within 15°, not corner-on.

The jaws then stop on the box instead of closing through it, the box is
centred between them, and the Grip readout says `box`. Open past the box's width
and it is let go: it stands back up on a face and falls onto whatever is below.

Taken boxes hang off `robot.tcp`, so they follow the arm through sliders, the
drag handle, jogs and programs alike. A program can pick and place: teach a pose
above the box with the jaws open, one around it, the same pose closed, then the
drop-off. Closing in its own step matters — the grasp checks how wide the jaws
were when the arm arrived, and a leg that moves and closes at once arrives with
them half shut.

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
