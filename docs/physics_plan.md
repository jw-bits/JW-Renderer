# Physics Plan: our own, ported from Box2D via Planck.js

**Status:** Phase 0 is done. The decision is to build our own physics in `js/physics`, porting Box2D's methods from Planck.js one phase at a time. Downloaded Planck.js stays in `tools/Planck` as the reference to read and to test against.

**Where we are (2026-11-27):**
- The design below is agreed: `PhysicsBatcher`, `PhysicsEntity` and the frame order.
- **Phase 1a, Scene,** is written: `js/scenes/scene.js`, tested by `tools/Physics/tests/test_scene.js`. All 49 checks pass.
- **Phase 1b, physics foundations,** is written:
  - `js/physics/` (defines, shapes, body, batcher, entity);
  - `tools/Physics/tests/test_foundations.js`, checked against Planck.js. All checks pass;
  - the new `physics_test.html` / `physics_test.js` page.
- **Checked:** the user checked `physics_test` in the browser on 2026-11-27, and it works.
- **Phase 2a, collision detection,** is written (2026-11-27): `js/physics/physics_collision.js`, tested by `tools/Physics/tests/test_collision.js` against Planck.js. All 4,759 checks pass. See "As built (2a)" under Phase 2.
- **Phase 2b, filters, sensors and events,** is written (2026-11-27): GJK, `js/physics/physics_contact.js`, the contact handlers, debug options and the test page. `tools/Physics/tests/test_contacts.js` passes all 61 checks. See "As built (2b)" under Phase 2.
- **Not yet done:**
  - Nothing is committed.
  - Phase 3, the solver: how to do it is agreed (2026-11-28), split into 3A, 3B and 3C. See "Agreed for Phase 3".
- **Checked:** the user checked the Phase 2b page in Chrome on 2026-11-28, and it passed.
- **Phase 3A, the solver, friction and bounce,** is written (2026-11-28): `js/physics/physics_solver.js`. `tools/Physics/tests/test_solver.js` passes all 25 checks and matches Planck bit for bit. The other tests still pass: foundations 132, scene 49, collision 4,760, contacts 61. See "As built (3A)" under Phase 3.
- **Checked:** the user checked the Phase 3A page on 2026-11-28, and it passed.
- **Phase 3B, position correction and sleeping,** is written (2026-11-28). `test_solver.js` passes all 98 checks, bit for bit with Planck, including when each body falls asleep. The other tests still pass: foundations 132, scene 49, collision 4,760, contacts 61. See "As built (3B)" under Phase 3.
- **Checked:** the user checked the Phase 3B page on 2026-11-28, and it passed, with the grey fix.
- **Settled (2026-11-28):** a ball resting on two boxes switched between awake and asleep without visibly moving.
  - The user judged it most likely a new pair: a nearby moving body's broad-phase box reaching theirs wakes the island before anything touches.
  - That's Box2D's behavior, so nothing was changed and no wake readout was added.
- **Phase 3C, the solve hooks and one-way shapes,** is written (2026-11-28). The new `tools/Physics/tests/test_presolve.js` passes all 40 checks, bit for bit with Planck's pre-solve and post-solve listeners. The other tests still pass: solver 98, contacts 61, collision 4,760, foundations 132, scene 49. See "As built (3C)" under Phase 3.
- **Checked:** the user checked the Phase 3C page on 2026-11-28, and it passed.
- **`physics_test` overlay (2026-11-28):** the upper-left shows FPS (averaged over half a second, as `perf_test`) and "Objects N (dynamic M)". The bottom status line stays.
- **Phase 4's approach is agreed (2026-11-28).** See "Agreed for Phase 4" under Phase 4.
- **Phase 4, the queries,** is written (2026-11-28). The new `tools/Physics/tests/test_queries.js` passes all 67 checks; every comparison with Planck's `queryAABB`, `rayCast`, `testPoint` and `testOverlap` is exact. The other tests still pass: foundations 132, scene 49, collision 4,760, contacts 61, solver 98, presolve 40. See "As built (Phase 4)" under Phase 4.
- **Next:** the user checks the new `physics_query_test` page. Then Phase 5 (joints). Ask how before starting it.

## Decisions

- **Build, don't vendor.**
  - Port Box2D's methods, as Planck.js 1.5.1 implements them, into house style using the engine's own types (`Vector2`, `Transform2D`, `Bounds2D`).
  - Don't load Planck.js in the engine, and don't wrap it.
  - Port only what's used, phase by phase.
- **The reference.** Planck.js 1.5.1 in `tools/Planck`:
  - `planck.js` and `planck.min.js`;
  - `planck.d.ts`, the API with doc comments;
  - `LICENSE.txt`, MIT;
  - `CHANGELOG.md` and `package.json`.

  Each phase's tests run the same scene in both and compare.
- **License.** Planck.js is MIT, copyright Erin Catto and Ali Shakiba. Ported files keep that notice in their header comment.
- **Matter.js was considered and dropped.** It has no fast-body collision, one joint type, no edge or chain shapes, a y-down axis and no release since mid-2024. The side-by-side numbers are under "Phase 0 results". `tools/Matter` was deleted.
- **Spine stays separate** in `js/spine`, because it follows an outside file format. Physics has no outside format, so owning the code costs little upkeep.
- **Batchers drive their domains.**
  - The render `RenderBatcher` draws.
  - The `PhysicsBatcher` simulates.
  - `Entity` is what they share: physics writes an Entity's transform, and the render RenderBatcher reads it.
- **Physics isn't tied to drawing.**
  - Physics doesn't depend on render layers, submission, culling or cameras.
  - A body that's culled or hidden keeps simulating.
  - Physics groups are collision filters (category, mask and group bits), separate from render layers.

## Design

### PhysicsBatcher

The simulation: one per app session.

**Single instance:**
- The app constructs it, the same way it constructs a render RenderBatcher.
- A second construction fails with `console.error` while the first is loaded.
- `unload()` frees the slot, so a test page or a perf_test page can make a fresh one.

**What it holds:**
- the bodies, in the order they were added;
- the broad-phase;
- the contacts, with the push carried over from the last step (warm starting);
- the joints;
- the settings: gravity, step length and iteration counts;
- the fixed-step time left over;
- the blend value for smoothing;
- the queue of contact events.

**Settings, with Box2D's defaults:** setters on the batcher, for:
- the fixed step: 1/60 s;
- the most steps in one frame: 4. Time beyond that is dropped, so a long frame slows the simulation rather than piling up steps;
- the solver iterations: 8 velocity, 3 position;
- gravity.

**`update(dt)`,** once per frame, after `root.update(dt)` and before submitting:
1. Runs as many fixed steps as `dt` needs, up to the cap.
2. Hands out the queued contact events, after the steps.
3. Writes each moving `PhysicsEntity`'s transform, blended between the last two steps.

**Order:**
- Bodies are processed in the order they were added.
- That order is stable across frames, so repeated runs give identical results.
- Submission order doesn't affect it.

**Changes during a step:**
- Adding or removing a body while a step or an event handler is running is deferred until the step ends.
- That covers removing an entity from inside a contact event.

**`submitDebug(batcher, layer)`:**
- Queues debug lines on a render RenderBatcher:
  - shapes, colored by body type and whether the body is asleep;
  - joints;
  - contact points;
  - optionally, the broad-phase boxes.
- It draws them like `SpineSkeletonDebug`: one shared 1 × 1 `Rect2D`, stretched into each line.
- It grows with each phase.

### PhysicsEntity extends Entity

**The rule:** only a `PhysicsEntity` has a body, so a plain Entity carries no physics cost.
- It joins the `PhysicsBatcher` when its body is made and leaves when removed.
- It keeps a link to the batcher. Neither owns the other's lifetime: unloading is the caller's job.

**Body types:**
- **Dynamic:** the simulation sets its transform. `setPosition()` and `setRotation()` teleport the body, waking it.
- **Kinematic:** its transform moves the body. A MotionController can drive it. The batcher turns the change into a velocity, so contacts behave.
- **Static:** placed once, and re-placed if moved.

The existing `_onTransformChanged()` hook tells it when the app moved it.

**The batcher's writes vs. the app's moves:**
- The `PhysicsBatcher` writes each moving body's blended pose through `PhysicsEntity._writePose(x, y, rotation)`.
- That copies the current local transform into a scratch `Transform2D` so the scale is kept, sets the position and rotation, then calls `setTransform()` once while a private `#writing` flag is set.
- The override of `_onTransformChanged()` returns at once while `#writing` is set. Any other call is the app moving it:
  - dynamic: teleport and wake;
  - kinematic: a new target;
  - static: re-place.
- `setTransform()` still counts as a change, so world transforms and children follow. Only the physics response is skipped.
- Dynamic bodies are always roots (see Hierarchy), so the pose is written as is.
- This needs no change to `entity.js`.

```js
class PhysicsEntity extends Entity
{
    #writing = false;
    #scratch = new Transform2D();

    // Called by the PhysicsBatcher after its steps: the blended pose
    _writePose(x, y, rotation)
    {
        this.#scratch.copy(this.getTransform());        // Keeps the scale
        this.#scratch.setPosition(x, y);
        this.#scratch.setRotation(rotation);

        this.#writing = true;
        this.setTransform(this.#scratch);               // One change: children and world transforms follow
        this.#writing = false;
    }

    _onTransformChanged()
    {
        if (this.#writing === true)
            return;                                     // The batcher's own write

        // The app moved it: dynamic → teleport and wake; kinematic → new target; static → re-place
    }
}
```

A `BaseEntity` split was considered and dropped. Entity's `#` fields can't be reached from a subclass either way, so it wouldn't help with this. A drawn physics body needs the model, `update()` and `submit()`, which would make the base today's Entity again.

**Shapes:**
- Shapes are added to a `PhysicsEntity` in its own local space.
- The scale is built into the shapes when they're added.
- **A later scale change rebuilds them.**
  - Each shape is resized by the new scale against the one it was built at.
  - The mass is worked out again, and the body wakes.
  - That's fine now and then. Changing the scale every frame costs a rebuild each time and resets the body's contacts.
- Shear isn't supported, which matches what the 2D shaders already don't draw.

**Hierarchy:**
- **A dynamic `PhysicsEntity` is always a root.**
  - Its `setParent()` override refuses a parent with `console.error`, and so do `addChild()` and `removeChild()`, which go through it.
  - A dynamic body that already has a parent can't have a body made.
- **Kinematic and static ones may have parents and follow them.** After the app's update, the batcher compares each one's `getWorldVersion()`. A parent's move changes the child's world transform without calling the child's `_onTransformChanged()`.
- **Plain Entity children ride on the body:** a sprite, a Spine skeleton or a label.
- **Updating and drawing dynamic bodies:** dynamic bodies go into a `Scene` as roots of their own (see below). The `Scene` reaches them and everything else, so nothing needs a separate loop.
- **A `PhysicsEntity` under another `PhysicsEntity`** is still its own body, and it can't be dynamic. Joints are always made explicitly.
- **Considered and dropped:** letting a dynamic body have a parent, and converting its pose through the parent each frame.
  - It cost two multiplies a frame per body, plus an invert whenever the parent moved.
  - It needed a "parent moved" warning, and a rule against a dynamic body under a dynamic body.
  - The parent wouldn't carry the body anyway.
  - With `Scene` holding the roots, every dynamic body is a root at no transform cost.

### Scene (`js/scenes/scene.js`)

The top-level container: a list of root Entities, not an Entity. It has no transform of its own. Each Entity still handles its own parents and children.

- **`add(entity, layer = 0)` / `remove(entity)`:**
  - Each root has its own render layer, so a HUD tree and a level tree can sit on different layers.
  - `add()` refuses an Entity that has a parent, or one that's already in the list.
- **`update(dt)`:** calls each root's `update(dt)` in the order added. Children are updated through their parents.
- **`submit(batcher)`:** calls each root's `submit(batcher, layer)` with that root's layer.
- **`find(name, recursive = false)`:** searches the roots, and with `recursive` their children too.
- **A root that later gets a parent** is skipped while its `getParent()` isn't null, so it's never updated or drawn twice. This needs no change to `entity.js`.
- **Adding and removing while the Scene is updating or submitting,** such as spawning from a contact event, is deferred until that pass ends.
- **Several Scenes are fine:** one for a level, one for a HUD, and so on.
- **The order is independent of physics.** The Scene's order is the update and draw order. The PhysicsBatcher keeps its own order, the order bodies were added. A `PhysicsEntity` joins each separately.

**Subclassing:**
- An app's own physics objects extend `PhysicsEntity`. For example, a `Ship` that needs physics extends `PhysicsEntity`, not `Entity`.
- Camera2D never has physics.

### Units

- **Design units throughout:** positions, sizes, velocities and gravity, with +Y up.
- **One setting:** `kUnitsPerMeter`, design units per meter, scales Box2D's tolerances, which are tuned for meters. Planck.js's `Settings` shows each one in meters. They include:
  - `linearSlop` (0.005 m) and `polygonRadius`;
  - `aabbExtension` (0.1 m);
  - `velocityThreshold`;
  - `maxLinearCorrection` and `maxTranslation`;
  - `linearSleepTolerance`.
- **Default gravity:** -10 m/s² × `kUnitsPerMeter`.
- **The reference in the same units:** Planck.js's own `Settings.lengthUnitsPerMeter` set to the same value lets it run test scenes in design units too.

### Frame order

```js
// Once, after WGLV.init()
let physics = new PhysicsBatcher();          // The one for this session
physics.load();

let crate = new PhysicsEntity("crate");
crate.setModel(crateRect);
crate.setPosition(400, 300);
crate.addBody(physics, PhysicsBodyType.kDynamic);
crate.addBox(64, 64, { density: 1, friction: 0.6 });

let scene = new Scene();
scene.add(level);                            // A plain Entity with its own children (walls, decor)
scene.add(crate);                            // A dynamic PhysicsEntity: a root, in the list
scene.add(hud, 5);                           // Its own layer

// Each frame
InputManager.update();
scene.update(dt);                            // Game logic, forces, motion, sprite frames; kinematic targets
physics.update(dt);                          // Fixed steps, events, then blended transforms
scene.submit(batcher);                       // Each root on its own layer
physics.submitDebug(batcher, debugLayer);    // Optional
batcher.render();
```

**Why the update comes first:**
- Forces and impulses applied during the update are used by this frame's steps.
- Kinematic bodies moved by motion reach the physics in the same frame, with no lag.
- The blended poses are written last, just before drawing.
- Game logic reads the last frame's physics results, which is the usual order.
- A contact event handler runs after the steps. Anything it adds or removes takes effect then, or on the next frame's step.

The method names are examples. They're settled in Phase 1.

### Files

| File | Contents |
| --- | --- |
| `js/physics/physics_defines.js` | body types, shape kinds, `kUnitsPerMeter` and the scaled tolerances, filter defaults |
| `js/physics/physics_shapes.js` | circle, convex polygon and box: mass, bounds, point test, ray cast; edge and chain later |
| `js/physics/physics_collision.js` | broad-phase, contact points, GJK distance |
| `js/physics/physics_utils.js` | `PhysicsPose` (a pose: origin, sine and cosine) and `PhysicsContact` (what contact handlers are given) |
| `js/physics/physics_solver.js` | contact solver, sleeping groups (islands) |
| `js/physics/physics_joints.js` | joints |
| `js/physics/physics_body.js` | `PhysicsBody`: a body's mass, pose and motion; internal, with plain fields like a port's runtime data |
| `js/physics/physics_entity.js` | `PhysicsEntity` |
| `js/physics/physics_batcher.js` | `PhysicsBatcher` |
| `js/scenes/scene.js` | `Scene`: the top-level list of root Entities, an engine class, not physics-only |
| `tools/Physics/tests/` | Electron-run tests like the Spine ones, loading `tools/Planck/planck.js` as the reference |

## Phases

Each phase is tested against Planck.js running the same scene, using `planck.js` and `Settings.lengthUnitsPerMeter`.

### Phase 0: Reference and decision (done)

Planck.js was downloaded and measured, Matter.js was compared, and we decided to build our own. Results are below.

### Phase 1: Foundations

**Agreed on 2026-11-27:**
- **Phase 1a, Scene,** comes first as its own step, checked before **Phase 1b, physics,** is started.
- **Units:** `PhysicsBatcher` takes the units per meter when it's constructed, defaulting to 100. The tolerances are worked out from it then.
- **Bodies and shapes** are made by methods on `PhysicsEntity`:
  - `addBody(physics, PhysicsBodyType.kDynamic)` makes the body;
  - `addBox(w, h, options)`, `addCircle(r, options)` and `addPolygon(points, options)` add shapes.

  Each shape method returns a handle, for changing friction, filters and so on later.
- **A new page, `physics_test.html` / `physics_test.js`,** like `spine_test`:
  - boxes and circles falling under gravity, with no collision yet;
  - debug drawing on;
  - keys to spawn and pause.

**What goes in:**
- `Scene` in `js/scenes/scene.js`:
  - add and remove, with a layer for each root;
  - update and submit in order, skipping roots that have since gained a parent;
  - `find()`;
  - changes made during a pass are deferred.

  Its tests run without physics.
- `physics_defines.js`, with the units scale.
- `PhysicsBatcher`:
  - single instance;
  - add and remove in order, deferred during a step;
  - fixed steps and blending;
  - `unload()`.
- `PhysicsEntity`:
  - body types, mass, velocity, forces, impulses and damping;
  - gravity and moving between steps, with no collision yet.
- Shapes: circles and convex polygons and boxes, checked to be convex, counter-clockwise and at most 12 vertices.
  - Mass, center and rotational inertia.
  - Local bounds.
- `submitDebug()` draws the shapes.
- **Tests:**
  - mass and inertia match Planck.js;
  - free fall matches Planck.js step for step;
  - N frames of varying `dt` give the expected step count and blend;
  - a second `PhysicsBatcher` is refused;
  - removal during a step is deferred;
  - the batcher's pose writes don't count as moves, and the app's moves do;
  - a dynamic body refuses a parent, and a kinematic one follows its parent;
  - a scale change rebuilds the shapes and the mass;
  - the step, cap and iteration settings.

**As built (2026-11-27):**
- **Physics files:** `physics_defines.js`, `physics_shapes.js`, `physics_body.js`, `physics_batcher.js` and `physics_entity.js` in `js/physics`.
- **Tests:** `tools/Physics/tests/test_foundations.js`, with `engine.js` loading Planck.js at 100 units per meter as the reference.
  - Mass, center and inertia match Planck.js.
  - 120 steps match Planck.js step for step, within 1e-9. The cases are free fall; damping, spin and gravity scale; forces and torque; impulses; and movement past Box2D's per-step limits. Kinematic velocity matches too.
  - Also covered:
    - fixed steps, the cap and alpha;
    - blending;
    - one batcher at a time;
    - changes during an update;
    - writes vs. moves and teleports;
    - parents;
    - kinematic targets;
    - scale rebuilds;
    - option checks.
- **The page:** `physics_test.html` / `physics_test.js` has dynamic boxes and circles, a kinematic platform at its own velocity, a kinematic swinger moved by its Entity, and a static ledge under a turning plain Entity. Its keys:
  - B / C: drop a box / circle;
  - Space: pause;
  - Right: step;
  - D: debug lines;
  - G: gravity;
  - R: restart.
- **Decided while building:**
  - **Forces act for the frame they're applied in.** `update(dt)` spreads force × dt over the frame's steps, so two 1/120 s frames give one 1/60 s step the same push as Planck.js applying the force once. Impulses act at once.
  - **Kinematic bodies moved by their Entity** get the velocity that reaches the target over the update's steps. They land exactly on it, then return to their own velocity. A target set in a frame with no steps waits for the next step.
  - **A kinematic body with a parent** is placed only by its parent and transform. `setLinearVelocity()` is refused for it, and its pose isn't written back.
  - **Polygons:** Box2D's hull is computed, and a point it would drop is refused, so concave shapes and three points in a line are errors. Either winding is fine.
  - **Circles** under an uneven scale use the larger of the two scales.
  - **Density** is mass per square design unit.
  - **Angles are normalized** to -π – π by a teleport or a new body, as Box2D does.
  - **The first update after a body is made** writes nothing. One whole step leaves alpha at 0, which puts the Entity where the step started.
  - **Debug drawing** follows each Entity's drawn (blended) world transform.

### Phase 2: Collision detection

**Agreed on 2026-11-27:**
- **Split:** Phase 2a covers world boxes, the sort-and-sweep broad-phase, and the three contact checks with ids, tested against Planck.js. Phase 2b covers filters, sensors, contacts and events, and the test page. You check 2a before 2b starts.
- **Events:** `PhysicsEntity` gets `_onContactBegin(other, contact)` / `_onContactEnd(other, contact)`.
  - They're empty by default, for subclasses to override.
  - They're called on both entities after the steps.
- **Contact data:** a reused `PhysicsContact`, valid only during the call, as in Box2D.
  - It holds both shapes and entities, plus `isTouching()`.
  - World points and the normal are worked out only when asked for, as `getWorldPoints(out)` and `getNormal(out)`.
  - A handler copies anything it wants to keep, as with `Entity.getWorldTransform()`.
  - Chosen over a fresh copy per event, to avoid garbage when there are thousands of contacts a second.
- **Test page:**
  - touching shapes change debug color;
  - contact points show as dots with a short normal line;
  - a sensor zone lights up while something is in it;
  - the status line counts contacts.

  Bodies still pass through each other until Phase 3.

**What goes in:**

- **Bounds and broad-phase:** fattened bounding boxes, and a sort-and-sweep broad-phase. A dynamic tree comes in Phase 8 if needed.
- **Contact points** for circle–circle, polygon–circle and polygon–polygon. Polygon–polygon uses Box2D's separating axis plus clipping, with contact ids so the next step can match them.
- **Collision filters:** category, mask and group.
- **Sensors.**
- **`begin-contact` / `end-contact` events,** queued until after the steps.
- **Debug drawing** adds contact points.
- **Tests:** contact points and their ids match Planck.js across pairs, filters and sensors.

**As built (2a, 2026-11-27):**
- **`physics_collision.js`:**
  - `PhysicsManifold` (with `getWorldManifold()`), `PhysicsManifoldPoint` and Box2D's contact id keys;
  - `PhysicsCollide.circles()`, `polygonCircle()` and `polygons()`, ported operation for operation;
  - `PhysicsBroadPhase`: fat boxes fattened as Box2D's tree does (the extension, plus twice the step's movement ahead), an insertion sort along x and a sweep. It's skipped in steps where no box was fattened again. A pair is reported only if one of its boxes moved.
  - `PhysicsContactPair`: two shapes, their manifold and whether they touch. The solver's pushes are carried over by id, ready for Phase 3.
- **Shapes:** `computeAABB()`, a `proxy`, and polygons have Box2D's skin, `radius` (2 × linearSlop).
- **The batcher, each step, in Planck's `World.step()` order:**
  1. new pairs, if a shape was added or a body placed;
  2. each pair checked: dropped if its fat boxes part, left alone if neither body is awake and moving, otherwise its manifold worked out again;
  3. the bodies move;
  4. their boxes follow, over the whole step;
  5. new pairs.
- **Rules, as Box2D:**
  - A pair needs a dynamic body, and two different bodies.
  - Against a circle, the polygon is A. Otherwise A is the older shape.
  - Starting or stopping touching wakes both bodies.
  - Teleports and moved static bodies are caught up at the start of `update()`.
  - Removing a shape or body drops its pairs at once.
  - A scale change starts the body's pairs over.
- **New:** `PhysicsBatcher.getContactCount()`.
- **Tests (`test_collision.js`):**
  - World boxes match Planck's `computeAABB`.
  - 3,000 random poses match Planck's own `CollideCircles`, `CollidePolygonCircle` and `CollidePolygons`: points, ids, normal and separations, covering 0, 1 and 2 points and B's face as the reference.
  - A 240-step scene matches a Planck world whose fixtures are sensors, so its bodies pass through too: every fat box, the same pairs the same way round, touching, and each pair's manifold.
  - The sweep finds every overlapping pair.
  - Lifecycle: removing shapes and bodies, adding during an update, teleports, scale changes, waking, and `unload()`.
- **Found:** Planck.js 1.5.1 doesn't scale its polygon skin by `lengthUnitsPerMeter`. It stays 0.01 units, where Box2D's is 2 × linearSlop, 1 unit at 100 units per meter. Ours follows Box2D. The tests give Planck's polygons our skin.
- Nothing is drawn yet, and the page is unchanged.

**Agreed for 2b (2026-11-27):**
- **Sensors** use GJK distance, ported from Planck's `Distance` / `testOverlap()`. Phase 4 queries and Phase 6 fast-body collision need it too.
- **The contact is turned to the receiver:** on each entity's call, `getMyShape()` / `getOtherShape()`, and the normal points from this entity out to the other.
- **Removing a touching shape or body** fires `_onContactEnd`: queued during `update()`, at once outside it. `unload()` fires nothing.
- **The test page** adds a key (A) for the broad-phase boxes, beside the contact dots and normals on D.
- **As Box2D, unless changed:**
  - Filters: a shared non-zero group decides (positive: always collide, negative: never); otherwise each mask must include the other's category. Changing a live shape's filter rechecks its pairs at the next step.
  - Sensors report begin and end with no points, never wake bodies, and need a dynamic body on one side.
  - Events are per shape pair.
  - Begin and end within one frame are both delivered, in order.
  - Each queued event keeps a copy of its manifold. World points and the normal are worked out when asked for.
  - `submitDebug(batcher, layer, options)` takes `{ contacts, boxes }`.

**As built (2b, 2026-11-27):**
- **GJK:** `PhysicsDistance` in `physics_collision.js`: `distance()` with its simplex cache, `testOverlap()` and `makeProxy()`. Where radii overlap it uses Box2D's midpoint for the witness points; Planck subtracts them. The distance is the same.
- **Filters:** `PhysicsShape._shouldCollide()` is Box2D's rule. Pairs are filtered when made. Changing a filter flags the shape's pairs and touches its proxy, so they're rechecked at the next step and new pairs are found.
- **Sensors:** a pair is a sensor if either shape is. It's checked with `testOverlap()`, has no points and never wakes bodies. `setSensor()` wakes the body, as Box2D does.
- **Events:**
  - A pair starting or stopping touching, or a touching pair dropped (boxes parted, filtered, a shape or body removed), queues an event with a copy of its manifold.
  - After the steps and before the poses are written, each event goes to A's entity, then B's.
  - Events a handler causes go out in the same pass. Anything left (from `_writePose()`) goes out when `update()` ends.
  - Outside `update()`, removals send theirs at once, once the removal is complete.
  - `unload()` drops the queue.
  - Dropping a pair that has points wakes both bodies (Box2D's `Contact.destroy()`).
- **`PhysicsContact`** (`physics_utils.js`; first written as `physics_contact.js`): `getMyShape()`, `getOtherShape()`, `getMyEntity()`, `getOtherEntity()`, `isTouching()`, `isSensor()`, `getPointCount()`, `getWorldPoints(out)`, `getNormal(out)` and `getSeparation(i)`. Points come from the event's manifold, at the bodies' current poses. An end has no points.
- **`PhysicsEntity`:** `_onContactBegin(other, contact)` and `_onContactEnd(other, contact)`, empty by default.
- **Debug drawing:** `submitDebug(batcher, layer, { shapes, contacts, boxes })`. Touching shapes are yellow and sensors cyan. Contact points are red dots with a 24-unit normal line, placed at the drawn transforms. Boxes are grey.
- **The page:**
  - a `SensorZone` (a static sensor) counts what's inside and lights up;
  - "Contacts" in the status line;
  - A toggles the boxes;
  - the help line says nothing pushes until Phase 3.
- **Tests (`test_contacts.js`):**
  - GJK distances, points, iterations and warm caches against Planck's `Distance`, and `testOverlap()` against Planck's.
  - A 300-step sensor scene with random filters, changed partway, against Planck: the pairs, touching, and the begin and end events, step for step.
  - The filter rules.
  - Events: both sides, the contact turned to each, points and separation, begin and end within one update, ends on removal (at once, and from inside a handler), none on `unload()`, a filter change ending and beginning again, and waking.
- **Not covered by tests:** the debug drawing (the test harness has no Rect2D). It's checked on the page.

### Phase 3: The solver

- **Sequential impulses** with warm starting, friction and bounce (restitution).
- **Position correction.**
- **`pre-solve` / `post-solve`.** Pre-solve allows one-way platforms.
- **Sleeping groups (islands):** sleeping, and waking.
- **Tests:**
  - a pile and a 12-box tower match Planck.js within a tolerance;
  - sleeping matches;
  - two identical runs give identical results.

After this phase it's usable in games.

**Agreed for Phase 3 (2026-11-28):**
- **Three groups, each tested and checked on the page before the next:**
  - **3A:** the solver (sequential impulses, warm starting, Box2D's two-point block solver), friction and bounce. It includes the island walk, but only to get Planck's solve order; sleeping stays off.
  - **3B:** position correction, islands proper, sleeping and waking.
  - **3C:** pre-solve and post-solve, and one-way platforms.
- **Tests match Planck.js exactly,** operation for operation, to rounding, as in Phase 2. Planck runs with fast-body collision off (Phase 6). In 3A it also runs with sleeping off and no position iterations. In 3B those are turned back on.
- **Pre-solve and post-solve are `PhysicsEntity` hooks** that run during the step, up to once a step for each touching pair: `_onPreSolve(other, contact)` and `_onPostSolve(other, contact)`.
  - In pre-solve, `contact.setEnabled(false)` skips the contact for that step.
  - Post-solve can read the impulses.
  - Adding and removing inside them is deferred, as now.
- **Plus a built-in one-way shape option,** for example `{ oneWay: true }` with a direction in the shape's own space.
  - The common case then needs no code.
  - It handles the "stays off until the contact ends" rule, so an object halfway through doesn't pop up.
  - Box2D has no such option, so its test compares it against the same platform written as a hook.
- **As Box2D, unless changed:**
  - friction mixes as `sqrt(fA × fB)`, and bounce as `max(rA, rB)`;
  - bounce only above `velocityThreshold`.
- **The page adds:**
  - a key for a 12-box tower;
  - a key for a bouncy ball;
  - a one-way platform (3C);
  - "Awake N" in the status line (3B).

**As built (3A, 2026-11-28):**
- **`physics_solver.js`:**
  - `PhysicsStep` is Box2D's TimeStep. Its step ratio scales the pushes carried over from the last step, and is 0 on a batcher's first step.
  - `PhysicsContactConstraint` holds the solver's data for one touching pair. It is pooled, one per pair in an island.
  - `PhysicsSolver.solveWorld()`:
    - walks the islands;
    - for each one: velocities (gravity, forces, damping), the constraints set up, warm starting, the velocity iterations, the pushes stored, then the moves.
  - The two-point block solver is included, falling back to one point when its matrix is badly conditioned.
  - Each line keeps Planck's order of operations.
- **The island walk follows Box2D's list order:**
  - Box2D keeps its body list and each body's contact list newest first. So islands are seeded from the newest body, and each body's pairs are walked from newest to oldest.
  - The order contacts are solved in changes the result, and this is what makes the match exact.
  - Static bodies join islands without joining them together.
- **New pairs are reported sorted** by (A's proxy id, B's), as Box2D's C++ broad-phase sorts them.
  - Before this, the order depended on how the boxes lay.
  - Planck 1.5.1 doesn't sort: its order comes from its tree. So the test makes Planck's broad-phase sort too.
- **The batcher's step** in World.step()'s order:
  1. new pairs;
  2. the pairs checked;
  3. the pose before the step kept, for blending;
  4. `solveWorld()`;
  5. the solved bodies' boxes moved;
  6. new pairs.
- **Pairs:**
  - `friction` and `restitution` are mixed when a pair is made: `sqrt(fA × fB)` and the larger restitution.
  - Changing a live shape's friction or restitution mixes its pairs again at once (`_remix()`). Box2D only mixes when a contact is made.
  - Also `isEnabled` (reset on each check, for 3C's pre-solve), `islandFlag` and `tangentSpeed` (0).
  - A new solid pair wakes both bodies, as Planck's `Contact.create()` does. Before 3A the bodies woke only when the pair started touching.
- **Tests:**
  - `test_solver.js`: a 41-body pile (boxes, circles, polygons, mixed friction, bounce and density, a kinematic paddle, a static post) over 6 s, and a 12-box tower over 10 s. Every body's position, angle and velocities, and every contact point's pushes, match Planck bit for bit at each step.
  - Planck runs with 0 position iterations, sleeping off and fast-body collision off.
  - Bounce above and below the velocity threshold, friction stopping a slide and none keeping it, two identical runs, and the mixing.
  - Breaking the match on purpose (Planck without the block solver) fails at once, so the comparison is real.
  - `_setSolveContacts(false)`, for tests only, leaves contacts unsolved. `test_foundations` (motion alone) and `test_collision` (detection alone) use it.
  - `test_collision`'s waking check now expects the wake when the pair is made.
- **The page:**
  - a static ground and two walls;
  - T builds a 12-box tower under the pointer;
  - O drops a bouncy ball (restitution 0.85);
  - the help line no longer says nothing pushes.
- **Until 3B:**
  - Overlaps aren't pushed apart, so a body dropped into another stays sunk in it.
  - The tower stands on the velocity solver alone.
  - Nothing sleeps, and `setIterations()`'s position count isn't used yet.

**Agreed for 3B (2026-11-28):**
- **Position correction is Box2D's:**
  - Contacts are solved for position after the moves: Baumgarte 0.2, within `linearSlop`, at most `maxLinearCorrection` a step.
  - Up to `setIterations()`'s position count (3) a step, stopping early once the overlaps are within 3 × `linearSlop`.
- **Sleeping is Box2D's,** per island: an island sleeps once every body in it has been still (within the sleep tolerances) for `timeToSleep` (0.5 s), and its positions were solved that step.
- **Controls, as Box2D's:**
  - `PhysicsBatcher.setAllowSleep(on)` for the whole simulation;
  - a per-body `allowSleep` option in `addBody()`, plus `PhysicsEntity.setAllowSleep()`, for a body that should never sleep, such as a player.
  - Both default to on.
- **No sleep or wake events,** as Box2D: an entity asks `isAwake()`.
- **Tests:** Planck with its position iterations and sleeping on. The pile and the tower match bit for bit, including the step each body falls asleep, waking by touch and the controls.
- **The page:**
  - "Awake N" in the status line;
  - a key that drops a box into another, to watch position correction push them apart.
- **Moved to Phase 8:** sleeping off-screen bodies (see the active region there).

**As built (3B, 2026-11-28):**
- **Position correction** (`PhysicsSolver.#solvePosition()`) is Planck's `solvePositionConstraint()`. Each constraint keeps the manifold's local points, normal, type and both local centers from the step's start, as Box2D's p_ fields do. The block solver can drop the velocity point count to 1, but position correction keeps both points.
- **Sleeping** comes at the end of `#solveIsland()`, as Box2D's.
  - Every body has `sleepTime` and `allowSleep`.
  - `setAwake()`, either way, starts `sleepTime` again.
  - When an island sleeps, every body in it, static ones included, goes through `setAwake(false)`, as Planck does.
- **Controls:**
  - `PhysicsBatcher.setAllowSleep()` / `getAllowSleep()`: turning it off wakes every body.
  - `addBody()`'s `allowSleep` option.
  - `PhysicsEntity.setAllowSleep()` / `isSleepAllowed()`: false wakes that body.
  - `getAwakeCount()` counts the moving bodies that are awake.
- **Pairs are checked newest first,** as Box2D's contact list runs.
  - A pair that wakes a body decides whether that body's older pairs are checked in the same step. Checking oldest first drifted from Planck once things slept and woke.
  - The list itself keeps the order the pairs were made in.
- **Planck's order for squared tolerances:** `linearSlopSquared`, `maxTranslationSquared` and the new `linearSleepToleranceSquared` are worked out as `t × u × t × u`, Planck's order, not `(t × u)²`. Otherwise the last bit could differ.
- **A kinematic body moved by its Entity** now wakes with `setAwake(true)`, which also starts its sleep timer again.
- **Tests (`test_solver.js`, against Planck with 3 position iterations and sleeping on):**
  - The pile over 6 s and 15 s, and the tower over 10 s.
  - The tower sleeps, a box dropped on it wakes it when its pair is made, and it sleeps again.
  - `allowSleep` per body (its island kept awake), and back on.
  - `setAllowSleep()` for the simulation.
  - An impulse waking a sleeper.
  - Overlapping boxes and circles pushed apart to within 3 × `linearSlop`.
  - Each step compares every body's awake state and `sleepTime` too. Planck with sleeping off fails at once.
  - `test_contacts`' points-and-normal check now runs with contacts unsolved, since position correction would move the crate it measures.
- **The page:**
  - "Awake N" in the status line;
  - X drops two boxes sunk into each other.
**Agreed for 3C (2026-11-28):**
- **Hooks:**
  - `PhysicsEntity._onPreSolve(other, contact)` runs each step for each touching solid pair, before solving.
  - `_onPostSolve(other, contact)` runs after the island is solved.
  - Both entities are called, A first, with the contact turned to each, as contact events are.
  - Only entities that override a hook are called.
  - Planck's pre-solve and post-solve listeners are the reference.
- **What a pre-solve contact can change, Box2D's full set:**
  - `setEnabled(false)` skips it for that step;
  - `setFriction()` / `resetFriction()`;
  - `setRestitution()` / `resetRestitution()`;
  - `setTangentSpeed()`, for conveyor belts.

  Friction, restitution and tangent speed last for the contact's life until reset, as in Box2D. Post-solve reads each point's normal and tangent push.
- **One-way shapes:** `{ oneWay: true }`, with an optional direction in the shape's own space (up by default).
  - It's decided when a pair starts touching: solid if the contact normal, from the platform to the other, is within 60° of the direction. Otherwise the pair passes through until the contact ends.
  - It works for any shape, and nothing pops up halfway through.
  - The test compares it with the same rule written as a hook.
- **Inside the hooks (mid-step), locked as Box2D's world is:**
  - Teleports, density changes and scale changes (which rebuild the shapes) are refused with `console.error`.
  - Velocities, forces, impulses and the contact's friction and restitution are allowed.
  - Adding and removing bodies and shapes stays deferred.
  - A teleport on an impact belongs in `_onContactBegin()` / `_onContactEnd()`, after the steps.
- **The page:**
  - a one-way platform;
  - a conveyor belt (tangent speed);
  - a key that lets things on the one-way platform drop through while held;
  - impact flashes: post-solve flashes a body that's hit hard.

**As built (3C, 2026-11-28):**
- **Pre-solve** runs in `#updatePairs()`, after each touching solid pair is checked, where Planck's `Contact.update()` calls it:
  - one-way shapes first;
  - then A's entity, then B's;
  - only entities whose `_onPreSolve` differs from `PhysicsEntity`'s are called.
- **Post-solve** comes from `PhysicsSolver`, as Planck's `postSolveIsland()`: after the island's poses are written back, before the sleep check. It calls the batcher for each live pair in the island.
- **`PhysicsContact`** has a hook mode on the live pair.
  - Its setters: `setEnabled()`, `setFriction()` / `resetFriction()`, `setRestitution()` / `resetRestitution()` and `setTangentSpeed()`. Outside the hooks they're refused with `console.error`.
  - `getNormalImpulse(i)` and `getTangentImpulse(i)`: in pre-solve the push carried over from the last step; in post-solve the solver's just-solved push, as Planck's `ContactImpulse`. The tangent push is turned to the receiver.
  - `isEnabled()`, `getFriction()`, `getRestitution()` and `getTangentSpeed()`.
  - A tangent speed carries the other the same way whichever side sets it, since the receiver's flipped normal and flipped relative velocity cancel. So it's stored as Box2D's.
- **Pairs:**
  - `oneWayPass` is decided when the pair begins touching, and cleared once it parts.
  - `resetFriction()` and `resetRestitution()` are separate.
  - `isEnabled` is turned back on by each `update()`, as Planck's is.
- **One-way shapes:**
  - The options are `oneWay` and `oneWayDirection` (`{ x, y }`, made unit length); `isOneWay()` and `getOneWayDirection()` read them.
  - `_getOneWayWorld()` turns the direction through the built scale, as a normal (so a flip flips it), and the body's angle.
  - The rule is `PhysicsShape.kOneWayCos` (cos 60°) against the normal from the one-way shape to the other. Either shape being one-way can let the other through.
- **The lock:** `PhysicsBatcher._isLocked()` is true while a hook runs. Refused with `console.error`:
  - a move or scale change of a root body: the Entity is put back on its body's pose and built scale;
  - a child's move: it's read at the next update instead, as a parent's moves are;
  - `setOptions()` density, `setFixedRotation()`, and adding or removing shapes. Shapes aren't deferred, so refusing them is the safe choice.

  Removing a body inside post-solve works.
- **Tests (`test_presolve.js`):**
  - **Pre-solve:** a 35-body pile, with contacts turned off, other friction and bounce, and a conveyor, against Planck's "pre-solve" listener doing the same. Bit for bit, including sleep, and a box carried along the belt.
  - **Post-solve:** the same calls in the same order with the same pushes as Planck's, for 300 steps.
  - **One-way:** landing from above, passing up through and landing on top, a circle, from the side, and a downward platform. Compared bit for bit with Planck running the same rule as begin-contact, pre-solve and end-contact handlers. The direction turns with the body and flips with the scale. Bad options are refused.
  - **The hooks:** both sides and only hooked entities are called, the contact is turned to each, the pushes are there, and the setters are refused in `_onContactBegin()`.
  - **The lock:** each refusal and put-back, the allowed changes, and a removal inside post-solve.
  - A conveyor speed off by 1 in Planck fails at once.
- **The page:**
  - `DropPlatform`, a one-way platform. Holding Down turns contacts off until they end, and pressing it wakes every dynamic body, since a sleeping one gets no pre-solve calls.
  - `ConveyorBelt` carries things right at 220 units/s.
  - `FlashBox`: post-solve flashes a box white when a push would change its speed by 250 units/s or more. The page's boxes, tower and overlap boxes all use it.
- **Page layout changed after the user's first look (2026-11-28):**
  - It now starts with only the fixtures, each labelled: the ground and walls, a moving platform (kinematic, side to side), the one-way platform, the sensor and the conveyor belt.
  - The user spawns boxes and balls (B / C) at the pointer, above, on, in or below them. T, O, X and the flashes stay.
  - The swinger, the turning arm with its ledge, and the starting boxes and balls are gone.
  - The belt being solid (Down only drops through the one-way platform) was confirmed as intended.
  - The belt was raised (2026-11-28): a 30-unit gap under it let the pile wedge a 50-unit box between it and the ground. Two static bodies can't both be cleared, so the box rested overlapping (Box2D does the same). The gap is now 160, enough for any box, tilted too.
  - Boxes resting inside the one-way platform were explained, and the platform was left as it is: pushed in from below or from the side, a box passes and keeps passing until the pair parts (Box2D's sample does the same).

**Debug colors (fixed after the user's check, 2026-11-28):**
  - Asleep is now grey even while touching.
  - It used to come after touching, so a sleeping body, which always rests on something, stayed yellow.

### Phase 4: Queries

- Point, area and ray casts, giving the hit point, normal and fraction.
- Picking with the mouse through `input_manager`.
- `PhysicsEntity.containsPoint()` uses its shapes.
- **Tests:** results match Planck.js's `queryAABB` and `rayCast`.

**Agreed for Phase 4 (2026-11-28):**
- **API: both layers.**
  - Box2D-style callbacks, matched to Planck: `queryAABB(bounds, callback)`, called once per shape whose broad-phase box overlaps; and `rayCast(p1, p2, callback)`, where the callback's returned fraction clips the ray (0 stops, 1 goes on, -1 skips the shape).
  - Helpers on top: `queryPoint` and `queryArea` fill an array; `rayCastClosest` returns one hit or null.
  - The helpers take an optional category mask and a skip-sensors flag.
- **Picking: pick and report.** `PhysicsBatcher.pickAt(x, y)` returns the topmost entity under a point (via `containsPoint`), using `input_manager`'s pointer in design units. Dragging waits for the mouse joint in Phase 5.
- **A new test page** for queries, separate from `physics_test`, with all four:
  - a ray from a fixed point to the pointer, drawing the closest hit point and normal;
  - area select: a dragged rectangle highlights every body it overlaps;
  - click highlight: clicking a body outlines it and shows its name and type, and clicking empty space clears it;
  - a key deletes the picked body.
- **Names (the user's, 2026-11-28):** the area and point queries are `overlap…`, as in Box2D v3. The one that only compares broad-phase boxes says so: `overlapBoxesAABB()`.

**As built (Phase 4, 2026-11-28):**
- **Shapes:** `PhysicsCircle.rayCast()` and `PhysicsPolygon.rayCast()` are Planck's `CircleShape.rayCast()` and `PolygonShape.rayCast()`, in their operation order. A ray starting inside a shape misses it, and polygons' skins aren't counted, as in Box2D.
- **`PhysicsBatcher`** (a "Queries" section):
  - `overlapBoxesAABB(bounds, callback)` is Box2D's `queryAABB()`: each shape whose fat broad-phase box overlaps `bounds` (a `Bounds2D`), sensors included. Returning false stops.
  - `rayCast(p1, p2, callback)` is Box2D's `rayCast()`, with `DynamicTree.rayCast()`'s culling (the segment's box, then the separating axis along the ray). The callback gets `(shape, point, normal, fraction)`, and its return works as in Box2D: -1 ignore, 0 stop, a fraction clips, 1 goes on.
  - Our broad-phase is a sorted list, not a tree, so shapes come in a different order from Planck's. Box2D promises no order, and the results (the shapes, every hit, the closest hit) are identical.
  - Helpers: `overlapPoint(point, out, options)`, `overlapArea(bounds, out, options)` (outlines checked with GJK against a box polygon) and `rayCastClosest(p1, p2, out, options)`, which returns a `PhysicsRayHit` (shape, entity, point, normal, fraction) or null. `options` is `{ mask, sensors }`: the category must share a bit with `mask` (0xFFFF by default), and sensors are left out unless `sensors` is true.
  - `pickAt(x, y, options)`: the entity whose shapes hold the point; of several, the one added last.
  - Queries first catch up bodies placed since the last update (teleports), as `update()` would, so they see them where they are.
- **`PhysicsEntity.containsPoint(point)`** checks its shapes (sensors too) at the simulation's pose; without a body it is Entity's (the model).
- **`KeyCode.kDelete`** was added to `input_defines.js`.
- **Tests:** `test_queries.js` steps a world of 45 bodies side by side with Planck (bit for bit over 90 steps), then compares 300 boxes, 500 rays (every hit, and the closest), and 400 points and areas, plus the options, `pickAt()`, `containsPoint()`, a teleport seen before the next update, a query inside a contact handler, and refused arguments.
- **Page:** `physics_query_test.html` / `.js`:
  - click picks (white outline; the name and type show in the status line), drag selects an area (cyan outlines), hold Q casts a ray from the emitter to the pointer (hit dot and green normal), and Delete or Backspace removes the picked body, or else the selection;
  - S puts sensors in the queries; B / C spawn; Space, D and R as on `physics_test`;
  - the same FPS and object-count overlay.

### Phase 5: Joints

- Revolute (with motor and limits), distance, prismatic, weld and mouse, for dragging.
- The others only when needed: wheel, rope, pulley, gear, motor and friction.
- **Debug drawing** adds joints.
- **Tests:** joint behavior matches Planck.js.

### Phase 6: Fast-body collision

- Time of impact, so dynamic bodies don't pass through static ones.
- `bullet` bodies get the same against dynamic ones too.
- **Tests:** the fast ball against the thin wall from Phase 0 is stopped, and its time of impact matches Planck.js.

### Phase 7: Terrain and Spine

- Edge and chain shapes.
- Spine bounding-box attachments as shapes, split into convex pieces when concave.
- Optionally later: physics-driven Spine bones, such as ragdolls.

### Phase 8: Performance

- A perf_test page 6: N falling boxes and circles on chain ground.
- HUD lines shown only on that page: Bodies, Awake, Contacts, Steps per frame and Step ms.
- A dynamic tree broad-phase if sort and sweep isn't enough.
- **An active region (agreed 2026-11-28),** for bodies still moving off-screen. Box2D's sleeping already makes settled ones nearly free.
  - `physics.setActiveRegion(bounds, margin, delay)`, given a `Bounds2D` each frame, such as the camera's view. It isn't given a camera, so physics stays independent of drawing.
  - An island wholly outside the region, grown by the margin, for `delay` seconds is suspended. Unlike Box2D's sleep, it keeps its velocities and isn't stepped.
  - It resumes when the region reaches it, or when something awake touches it.
  - The delay and margin stop it switching at the edges.
  - Off by default: with it on, results depend on the camera path, and Planck can't check them.
  - Measured on the perf page.
- Check that a step allocates close to nothing. Planck.js allocated ~150 KB a step at 500 bodies.

## Phase 0 results

### Planck.js 1.5.1

**Downloaded into `tools/Planck`:**

| File | Size |
| --- | --- |
| `planck.js` | 429,115 bytes |
| `planck.min.js` | 297,211 bytes |
| `planck.d.ts` | 138,832 bytes |

1.5.1 is the published version. The master `package.json` says 1.6.0, which isn't released.

**Loading:**
- It loads as a plain script in about 5 ms. It adds one global, `planck`, with 85 exports.
- It changes no built-in prototypes, and none of the engine's 205 top-level names clash with it.

**Also in `planck.d.ts`:**
- `Serializer.toJson()` / `fromJson()`;
- `world.queueUpdate()`;
- `add-*` / `remove-*` events;
- `Settings.maxPolygonVertices` = 12.

**Results:** two identical runs give bit-identical positions.

### Measured side by side

Same scenes in both, Matter.js at 50 px a meter, sleeping on in both. Steps of 1/60 s; Planck.js at 8 velocity / 3 position iterations.

| Check | Planck.js | Matter.js 0.20.0 |
| --- | --- | --- |
| 100-body pile, average / settled step | 0.09 / 0.01 ms | 0.12 / 0.06 ms |
| 500-body pile, average / settled step | 1.0 / 0.04 ms | 1.5 / 0.29 ms |
| 1000-body pile, average / last 2 s | 4.4 / 4.7 ms, all awake | 4.2 / 1.3 ms, 144 awake |
| Memory a step (500 bodies) | ~150 KB | ~65 KB |
| 12-box tower after 10 s | standing, 0.11 m taller (polygon skin) | standing, 0.19 m shorter (overlap) |
| 0.2 m ball at 100 m/s at a 0.1 m wall | stopped | passed through |
| Same results twice | yes | yes |

Measuring overhead was ~1.8 KB a step. These were measured outside the browser, in Electron's Node.

The scratch scripts were `planck_check.js` and `compare_check.js`, in the session scratchpad. They aren't kept.

## Settled questions (2026-11-27)

- **RenderBatcher writes vs. app moves:** the `#writing` flag in `PhysicsEntity` (see Design). No change to `entity.js`.
- **Scale after shapes are added:** the shapes are rebuilt.
- **Frame order:** update first, then physics, then submit. Kinematic bodies have no lag.
- **Parents:** dynamic bodies are roots only. Kinematic and static bodies may have parents and follow them.
- **The top-level container:** a `Scene`, a list of root Entities with a layer each, and not an Entity. Dynamic bodies go in it as roots. The parent-conversion option was dropped.
- **Fixed step, cap and iterations:** settings on the batcher, defaulting to 1/60 s, 4 steps a frame, and 8 velocity / 3 position iterations.
