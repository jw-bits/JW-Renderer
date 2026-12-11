"use strict";

/*
    Physics Query Test - Phase 4 of docs/physics_plan.md: the PhysicsBatcher's
    queries on a small world of fixtures and falling boxes and balls.

        Click        pickAt() the pointer: the body under it is outlined white, and its
                     name and type are shown; clicking empty space clears it
        Drag         overlapArea() the dragged rectangle: every body whose shapes it
                     overlaps is outlined cyan (kept after letting go)
        Hold Q       rayCastClosest() from the emitter (top left) to the pointer: the
                     ray stops at the closest hit, with a dot there and its normal
        Delete       Removes the picked body, or else the area selection (Backspace too;
                     the ground and walls stay)

    Sensors are left out of the queries (the helpers' default) until S turns
    them in; the sensor box is there to show it.

    Upper-left: FPS (averaged over half a second), and the physics bodies of
    every type, with how many are dynamic.

    Keys:
        B / C        Drops a box / a ball at the pointer
        S            Sensors in the queries, or out
        Space        Pauses and resumes
        D            Toggles the debug lines
        R            Starts again
*/

const DESIGN_W = 1920;
const DESIGN_H = 1080;
const HUD_H = 60;
const MAX_DT = 0.1;
const HELP_SIZE = 22;
const STATUS_SIZE = 22;
const OVERLAY_SIZE = 22;
const OVERLAY_LINE = 28;
const FPS_WINDOW_MS = 500.0;
const GROUND_Y = HUD_H + 20;
const GROUND_H = 40;
const WALL_W = 40;
const START_BODIES = 14;
const BOX_SIZES = [[90, 90], [140, 70], [60, 120], [110, 110]];
const CIRCLE_RADII = [30, 45, 60];
const EMITTER_X = WALL_W + 80;           // Where the ray starts
const EMITTER_Y = DESIGN_H - 140;
const NORMAL_LENGTH = 60;
const PICK_WIDTH = 4.0;                  // Outline widths, design units
const SELECT_WIDTH = 3.0;
const LINE_WIDTH = 2.0;
const CIRCLE_SEGMENTS = 24;

const Colors = {
    kBackground: new Vector4(0.12, 0.13, 0.16, 1.0),
    kBoxes: [new Vector4(0.85, 0.45, 0.35, 1.0), new Vector4(0.35, 0.6, 0.85, 1.0), new Vector4(0.9, 0.75, 0.3, 1.0), new Vector4(0.5, 0.8, 0.5, 1.0)],
    kGround: new Vector4(0.3, 0.33, 0.38, 1.0),
    kFixture: new Vector4(0.45, 0.5, 0.9, 1.0),
    kZone: new Vector4(0.16, 0.26, 0.29, 1.0),
    kPicked: new Vector4(1.0, 1.0, 1.0, 1.0),
    kSelected: new Vector4(0.3, 0.95, 1.0, 1.0),
    kArea: new Vector4(1.0, 0.85, 0.3, 1.0),
    kRay: new Vector4(1.0, 0.4, 0.4, 1.0),
    kRayMiss: new Vector4(0.6, 0.4, 0.4, 1.0),
    kNormal: new Vector4(0.4, 1.0, 0.5, 1.0),
    kText: new Vector4(0.92, 0.92, 0.95, 1.0),
    kLabel: new Vector4(0.75, 0.77, 0.82, 1.0),
    kHelp: new Vector4(0.7, 0.72, 0.78, 1.0)
};

const Layers = {
    kWorld: 1,
    kDebug: 2,
    kMarks: 3,
    kText: 4
};

const kTypeNames = ["static", "kinematic", "dynamic"];

let gBatcher = null;
let gPhysics = null;
let gScene = null;
let gRects = new Map();
let gLine = null;            // A 1 x 1 white Rect2D stretched into lines
let gLineAt = new Transform2D();
let gHelp = null;
let gStatus = null;
let gFpsText = null;
let gObjectsText = null;
let gFps = { frames: 0, start: 0.0, fps: 0.0, frameMs: 0.0 };
let gIsPaused = false;
let gShowDebug = true;
let gSensors = false;        // Sensors in the queries
let gSpawned = 0;
let gPrevTS = 0.0;
let gFixed = new Set();      // The ground and walls: never deleted
let gPicked = null;          // pickAt()'s entity, or null
let gSelected = [];          // overlapArea()'s entities
let gArea = null;            // Bounds2D while dragging, or null
let gAreaShapes = [];
let gRayHit = new PhysicsRayHit();
let gRayResult = null;       // gRayHit, or null for a miss, while Q is held
let gRayEnd = new Vector2();

const gInputListener = { onInputEvent: (e) => onInputEvent(e) };

// *** App ***

window.onload = () => {
    if (WGLV.init("wglCanvas") === false)
    {
        console.error("WebGL2 couldn't be initialized");
            return;
    }

    WGLV.setDesignResolution(DESIGN_W, DESIGN_H);
    WGLV.setBarColor(Colors.kBackground);
    WGLV.setClearColor(Colors.kBackground);
    WGLV.resizeToWindow();

    gBatcher = new RenderBatcher();
    gPhysics = new PhysicsBatcher();
    gPhysics.load();
    gPhysics.setDebugLineWidth(LINE_WIDTH);

    gLine = new Rect2D();
    gLine.load(TextureManager.getWhiteTexture(), 1, 1);
    gLine.setAlignment(Alignment.kMiddleCenter);

    gHelp = makeText("", HELP_SIZE, Colors.kHelp, DESIGN_W / 2, HUD_H / 2);
    gStatus = makeText(" ", STATUS_SIZE, Colors.kText, DESIGN_W / 2, DESIGN_H - 30);
    gFpsText = makeText(" ", OVERLAY_SIZE, Colors.kText, WALL_W + 16, DESIGN_H - 16);
    gObjectsText = makeText(" ", OVERLAY_SIZE, Colors.kText, WALL_W + 16, DESIGN_H - 16 - OVERLAY_LINE);
    gFpsText.getModel().setAlignment(Alignment.kTopLeft);
    gObjectsText.getModel().setAlignment(Alignment.kTopLeft);

    buildScene();

    InputManager.init();
    InputManager.addListener(gInputListener);

    gPrevTS = performance.now();
    gFps.start = gPrevTS;
    requestAnimationFrame(appMain);
};

window.onresize = () => WGLV.resizeToWindow();

function appMain(ts)
{
    const dt = MathUtil.clamp((ts - gPrevTS) * MathDefines.kSecondsPerMs, 0.0, MAX_DT);
    gPrevTS = ts;
    updateFPS(ts);

    InputManager.update();

    if (gIsPaused === false)
    {
        gScene.update(dt);
        gPhysics.update(dt);
    }

    updateRay();
    appRender();
    requestAnimationFrame(appMain);
}

function appRender()
{
    WGLV.beginFrame();
    ClipSpace.beginFrame();

    gScene.submit(gBatcher);

    if (gShowDebug === true)
        gPhysics.submitDebug(gBatcher, Layers.kDebug, { shapes: true, contacts: false });

    submitMarks();

    updateStatus();
    updateOverlay();
    gStatus.submit(gBatcher, Layers.kText);
    gFpsText.submit(gBatcher, Layers.kText);
    gObjectsText.submit(gBatcher, Layers.kText);
    gHelp.submit(gBatcher, Layers.kText);
    gBatcher.render();
}

// *** Scene ***

function buildScene()
{
    gScene = new Scene();
    gSpawned = 0;
    gFixed.clear();
    gPicked = null;
    gSelected = [];
    gArea = null;

    // The sensor first, so everything else is drawn over it
    const zone = new PhysicsEntity("sensor");
    zone.setModel(rectFor(300, 160));
    zone.setColor(Colors.kZone);
    zone.setPosition(1500, 680);
    zone.addBody(gPhysics, PhysicsBodyType.kStatic);
    zone.addBox(300, 160, { sensor: true });
    zone.addChild(makeText("sensor (S puts it in the queries)", 18, Colors.kLabel, 0, 0));
    gScene.add(zone, Layers.kWorld);

    // The ground and walls
    gFixed.add(addStatic("ground", DESIGN_W / 2, GROUND_Y, DESIGN_W, GROUND_H, Colors.kGround));
    gFixed.add(addStatic("left wall", WALL_W / 2, DESIGN_H / 2, WALL_W, DESIGN_H, Colors.kGround));
    gFixed.add(addStatic("right wall", DESIGN_W - (WALL_W / 2), DESIGN_H / 2, WALL_W, DESIGN_H, Colors.kGround));

    // Fixtures to hit: a tilted ledge and a peg
    addStatic("ledge", 650, 420, 420, 30, Colors.kFixture, -0.25);

    const peg = new PhysicsEntity("peg");
    peg.setPosition(1100, 380);
    peg.addBody(gPhysics, PhysicsBodyType.kStatic);
    peg.addCircle(60);
    gScene.add(peg, Layers.kWorld);

    // Something to query
    for (let i = 0; i < START_BODIES; ++i)
    {
        const x = 300 + ((i * 97) % (DESIGN_W - 600));
        const y = 650 + ((i * 53) % 300);

        if (i % 3 === 2)
            spawnCircle(x, y);
        else
            spawnBox(x, y);
    }

    updateHelp();
}

function resetScene()
{
    gPhysics.unload();
    gPhysics.load();
    buildScene();
}

function addStatic(name, x, y, w, h, color, angle = 0.0)
{
    const block = new PhysicsEntity(name);

    block.setModel(rectFor(w, h));
    block.setColor(color);
    block.setPosition(x, y);
    block.setRotation(angle);
    block.addBody(gPhysics, PhysicsBodyType.kStatic);
    block.addBox(w, h, { friction: 0.6 });
    gScene.add(block, Layers.kWorld);
        return block;
}

function spawnBox(x, y)
{
    const [w, h] = BOX_SIZES[gSpawned % BOX_SIZES.length];
    const box = new PhysicsEntity("box" + gSpawned);

    box.setModel(rectFor(w, h));
    box.setColor(Colors.kBoxes[gSpawned % Colors.kBoxes.length]);
    box.setPosition(x, y);
    box.setRotation((gSpawned * 0.37) % 1.0);
    box.addBody(gPhysics, PhysicsBodyType.kDynamic, { angularDamping: 0.1 });
    box.addBox(w, h);
    gScene.add(box, Layers.kWorld);
    ++gSpawned;
}

function spawnCircle(x, y)
{
    const ball = new PhysicsEntity("ball" + gSpawned);

    ball.setPosition(x, y);
    ball.addBody(gPhysics, PhysicsBodyType.kDynamic);
    ball.addCircle(CIRCLE_RADII[gSpawned % CIRCLE_RADII.length]);
    gScene.add(ball, Layers.kWorld);
    ++gSpawned;
}

// The picked body, or else the area selection, out of the world (not the ground and walls)
function deleteChosen()
{
    const doomed = (gPicked !== null) ? [gPicked] : gSelected.slice();

    for (const e of doomed)
    {
        if (gFixed.has(e) === true)
            continue;

        e.removeBody();
        gScene.remove(e);
    }

    gPicked = null;
    gSelected = gSelected.filter((e) => e.hasBody() === true);
}

// *** Queries ***

const queryOptions = () => ({ sensors: gSensors });

function pick(p)
{
    gPicked = gPhysics.pickAt(p.x, p.y, queryOptions());
    gSelected = [];
}

// The bodies whose shapes the dragged rectangle overlaps
function selectArea(from, to)
{
    if (gArea === null)
        gArea = new Bounds2D();

    gArea.setMinMax(Math.min(from.x, to.x), Math.min(from.y, to.y), Math.max(from.x, to.x), Math.max(from.y, to.y));

    const shapes = gPhysics.overlapArea(gArea, gAreaShapes, queryOptions()) ?? [];
    const entities = new Set();

    for (const shape of shapes)
        entities.add(shape.getEntity());

    gSelected = Array.from(entities);
    gPicked = null;
}

// While Q is held: the closest hit from the emitter to the pointer
function updateRay()
{
    if (InputManager.isKeyHeld(KeyCode.kQ) === false || InputManager.hasPosition() === false)
    {
        gRayResult = null;
            return;
    }

    const p = InputManager.getPosition();
    gRayEnd.setXY(p.x, p.y);
    gRayResult = gPhysics.rayCastClosest({ x: EMITTER_X, y: EMITTER_Y }, gRayEnd, gRayHit, queryOptions());
}

// *** Marks: outlines, the area and the ray ***

function submitMarks()
{
    for (const e of gSelected)
        submitOutline(e, Colors.kSelected, SELECT_WIDTH);

    if (gPicked !== null)
        submitOutline(gPicked, Colors.kPicked, PICK_WIDTH);

    if (gArea !== null && InputManager.isDragging() === true)
    {
        const a = gArea;
        submitLine(a.minX, a.minY, a.maxX, a.minY, Colors.kArea, LINE_WIDTH);
        submitLine(a.maxX, a.minY, a.maxX, a.maxY, Colors.kArea, LINE_WIDTH);
        submitLine(a.maxX, a.maxY, a.minX, a.maxY, Colors.kArea, LINE_WIDTH);
        submitLine(a.minX, a.maxY, a.minX, a.minY, Colors.kArea, LINE_WIDTH);
    }

    // The emitter, always; the ray while Q is held
    submitLine(EMITTER_X, EMITTER_Y, EMITTER_X, EMITTER_Y, Colors.kRay, 14);

    if (InputManager.isKeyHeld(KeyCode.kQ) === true && InputManager.hasPosition() === true)
    {
        if (gRayResult === null)
            submitLine(EMITTER_X, EMITTER_Y, gRayEnd.x, gRayEnd.y, Colors.kRayMiss, LINE_WIDTH);
        else
        {
            const h = gRayResult;
            submitLine(EMITTER_X, EMITTER_Y, h.point.x, h.point.y, Colors.kRay, LINE_WIDTH);
            submitLine(h.point.x, h.point.y, h.point.x, h.point.y, Colors.kRay, 10);
            submitLine(h.point.x, h.point.y, h.point.x + (h.normal.x * NORMAL_LENGTH), h.point.y + (h.normal.y * NORMAL_LENGTH), Colors.kNormal, LINE_WIDTH);
        }
    }
}

// e's shapes as lines, where e is drawn
function submitOutline(e, color, width)
{
    const t = e.getWorldTransform();
    const x = t.getX(), y = t.getY();
    const s = Math.sin(t.getRotation()), c = Math.cos(t.getRotation());
    const toX = (px, py) => x + (c * px) - (s * py);
    const toY = (px, py) => y + (s * px) + (c * py);

    for (const shape of e.getShapes())
    {
        if (shape instanceof PhysicsPolygon)
        {
            const v = shape.vertices;

            for (let i = 0; i < shape.count; ++i)
            {
                const a = v[i], b = v[(i + 1) % shape.count];
                submitLine(toX(a.x, a.y), toY(a.x, a.y), toX(b.x, b.y), toY(b.x, b.y), color, width);
            }
        }
        else if (shape instanceof PhysicsCircle)
        {
            const cx = shape.center.x, cy = shape.center.y, r = shape.radius;

            for (let i = 0; i < CIRCLE_SEGMENTS; ++i)
            {
                const a0 = (i / CIRCLE_SEGMENTS) * MathDefines.kTwoPi;
                const a1 = ((i + 1) / CIRCLE_SEGMENTS) * MathDefines.kTwoPi;
                const ax = cx + (r * Math.cos(a0)), ay = cy + (r * Math.sin(a0));
                const bx = cx + (r * Math.cos(a1)), by = cy + (r * Math.sin(a1));
                submitLine(toX(ax, ay), toY(ax, ay), toX(bx, by), toY(bx, by), color, width);
            }
        }
    }
}

// The line model stretched from (x1, y1) to (x2, y2); the same two points make a square dot
function submitLine(x1, y1, x2, y2, color, width)
{
    const dx = x2 - x1;
    const dy = y2 - y1;
    const length = Math.sqrt((dx * dx) + (dy * dy));

    gLineAt.set((x1 + x2) * 0.5, (y1 + y2) * 0.5, length + width, width, Math.atan2(dy, dx));
    gBatcher.submit(gLine, gLineAt, Layers.kMarks, null, color);
}

// *** HUD ***

function updateHelp()
{
    const pause = gIsPaused ? "Space: resume" : "Space: pause";
    gHelp.getModel().setText(`Click: pick   Drag: area select   Hold Q: ray   Delete: remove   B / C: box / ball   S: sensors ${gSensors ? "out" : "in"}   ${pause}   D: debug   R: restart`);
}

function updateStatus()
{
    let picked = "none";

    if (gPicked !== null)
        picked = `${gPicked.getName()} (${kTypeNames[gPicked.getBodyType()] ?? "?"}, ${gPicked.getShapes().length} shape${gPicked.getShapes().length === 1 ? "" : "s"})`;

    let ray = "hold Q";

    if (InputManager.isKeyHeld(KeyCode.kQ) === true)
        ray = (gRayResult === null) ? "no hit" : `${gRayResult.entity.getName()} at ${gRayResult.fraction.toFixed(3)}`;

    const text = `Picked: ${picked}   Selected: ${gSelected.length}   Ray: ${ray}   Sensors in queries: ${gSensors ? "yes" : "no"}${gIsPaused ? "   (paused)" : ""}`;

    if (gStatus.getModel().getText() !== text)
        gStatus.getModel().setText(text);
}

function updateFPS(ts)
{
    ++gFps.frames;

    const elapsed = ts - gFps.start;

    if (elapsed >= FPS_WINDOW_MS)
    {
        gFps.fps = (gFps.frames * 1000.0) / elapsed;
        gFps.frameMs = elapsed / gFps.frames;
        gFps.frames = 0;
        gFps.start = ts;
    }
}

function updateOverlay()
{
    let dynamic = 0;

    for (let i = 0; i < gScene.getCount(); ++i)
    {
        const e = gScene.getEntity(i);

        if (e instanceof PhysicsEntity && e.getBodyType() === PhysicsBodyType.kDynamic)
            ++dynamic;
    }

    const fps = `FPS ${gFps.fps.toFixed(1)} (${gFps.frameMs.toFixed(2)} ms)`;
    const objects = `Objects ${gPhysics.getBodyCount()} (dynamic ${dynamic})`;

    if (gFpsText.getModel().getText() !== fps)
        gFpsText.getModel().setText(fps);

    if (gObjectsText.getModel().getText() !== objects)
        gObjectsText.getModel().setText(objects);
}

// *** Input ***

function onInputEvent(e)
{
    if (e.hasBeenConsumed === true)
        return false;

    switch (e.type)
    {
        case InputEventType.kTap:
            pick(e.position);
                return true;

        case InputEventType.kDrag:
            selectArea(e.startPosition, e.position);
                return true;

        case InputEventType.kDragEnd:
        case InputEventType.kSwipe:
            selectArea(e.startPosition, e.position);
            gArea = null;
                return true;

        case InputEventType.kKeyDown:
            return (e.isRepeat === false) ? onKey(e.code) : false;

        default:
            return false;
    }
}

function onKey(code)
{
    const p = InputManager.hasPosition() ? InputManager.getPosition() : { x: DESIGN_W / 2, y: DESIGN_H - 200 };

    if (code === KeyCode.kB)
        spawnBox(p.x, p.y);
    else if (code === KeyCode.kC)
        spawnCircle(p.x, p.y);
    else if (code === KeyCode.kDelete || code === KeyCode.kBackspace)
        deleteChosen();
    else if (code === KeyCode.kS)
    {
        gSensors = !gSensors;
        updateHelp();
    }
    else if (code === KeyCode.kSpace)
    {
        gIsPaused = !gIsPaused;
        updateHelp();
    }
    else if (code === KeyCode.kD)
        gShowDebug = !gShowDebug;
    else if (code === KeyCode.kR)
        resetScene();
    else
        return false;

    return true;
}

// *** Helpers ***

// An Entity at (x, y) holding a centered Text2D in the default font
function makeText(text, size, color, x, y)
{
    let t = new Text2D(FontManager.getDefault(), size, "normal");
    t.setAlignment(Alignment.kMiddleCenter);
    t.setText(text.length > 0 ? text : " ");

    let e = new Entity();
    e.setModel(t);
    e.setPosition(Math.round(x), Math.round(y));
    e.setColor(color);
    return e;
}

// A centered white Rect2D of w x h, shared by every Entity of that size (each has its own color)
function rectFor(w, h)
{
    const key = `${w}x${h}`;
    let rect = gRects.get(key);

    if (rect === undefined)
    {
        rect = new Rect2D();
        rect.load(TextureManager.getWhiteTexture(), w, h);
        rect.setAlignment(Alignment.kMiddleCenter);
        gRects.set(key, rect);
    }

    return rect;
}
