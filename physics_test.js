"use strict";

/*
    Physics Test - Phase 1 to Phase 3 of docs/physics_plan.md: bodies stepped
    by the PhysicsBatcher, held in a Scene, with debug lines over them.
    Contacts are found and reported (Phase 2) and push (Phase 3A: friction
    and bounce); overlaps are pushed apart, and still islands fall asleep,
    their debug lines grey (Phase 3B); the solve hooks run a one-way
    platform, a conveyor belt and impact flashes (Phase 3C). Anything that
    drops below the view is teleported back up top (a setPosition()).

    It starts with only the fixtures below; spawn boxes and balls (B / C)
    at the pointer, above, on, in or below them, to test.

        Ground       Static, with a wall at each side
        Moving       A kinematic platform at its own velocity (setLinearVelocity()),
                     side to side, reversed at the edges: carries what's on it
        Sensor       A static sensor (SensorZone): counts what's inside it from its
                     _onContactBegin() / _onContactEnd(), and lights up while anything is
        One-way      A static platform (DropPlatform, the shape's oneWay option): things
                     land on it from above and pass up through it from below; holding Down
                     lets what's on it drop through (its _onPreSolve())
        Belt         A static conveyor (ConveyorBelt), solid: _onPreSolve() sets the
                     contact's tangent speed, so it carries things to the right
        Boxes        Dynamic (FlashBox), each a Rect2D drawn on its PhysicsEntity; they
                     flash white when hit hard (_onPostSolve() reads the push)
        Balls        Dynamic, debug lines only (the line from the center shows them turn)

    Debug lines: shapes yellow while touching something, sensors cyan, and
    grey while asleep (touching or not); each contact point a red dot with a
    line along its normal.

    Upper-left: FPS (averaged over half a second), and the physics bodies of
    every type, with how many are dynamic.

    Keys:
        B / C        Drops a box / a ball at the pointer (or the top middle)
        T            Builds a 12-box tower on the ground under the pointer
        O            Drops a bouncy ball (restitution 0.85) from the pointer
        X            Drops two boxes sunk into each other at the pointer, to watch position
                     correction push them apart
        Down         Held: things on the one-way platform drop through it
        Space        Pauses and resumes
        Right        While paused: one 1/60 s frame
        D            Toggles the debug lines (shapes and contacts)
        A            Toggles the broad-phase boxes
        G            Toggles gravity (the status line at the top shows whether it's on)
        R            Starts again
*/

const DESIGN_W = 1920;
const DESIGN_H = 1080;
const HUD_H = 60;
const MAX_DT = 0.1;
const STEP_SECONDS = 1.0 / 60.0;
const HELP_SIZE = 22;
const STATUS_SIZE = 22;
const OVERLAY_SIZE = 22;                 // FPS and object counts, upper-left
const OVERLAY_LINE = 28;
const FPS_WINDOW_MS = 500.0;             // FPS is averaged over this long
const BOX_SIZES = [[90, 90], [140, 70], [60, 120], [110, 110]];
const CIRCLE_RADII = [30, 45, 60];
const FLOOR_Y = -150;                    // Below this a body goes back to the top
const GROUND_Y = HUD_H + 20;             // The ground's center; its top is GROUND_Y + GROUND_H / 2
const GROUND_H = 40;
const WALL_W = 40;
const TOWER_BOX = 50;
const TOWER_COUNT = 12;
const BALL_RADIUS = 35;
const BELT_SPEED = 220;                  // Units / s, to the right
const FLASH_SPEED = 250;                 // A hit that changes a box's speed by this much (units / s) flashes it
const FLASH_SECONDS = 0.25;
const MOVER_MIN_X = 350;                 // The moving platform turns round past these
const MOVER_MAX_X = 850;
const MOVER_SPEED = 200;

const Colors = {
    kBackground: new Vector4(0.12, 0.13, 0.16, 1.0),
    kBoxes: [new Vector4(0.85, 0.45, 0.35, 1.0), new Vector4(0.35, 0.6, 0.85, 1.0), new Vector4(0.9, 0.75, 0.3, 1.0), new Vector4(0.5, 0.8, 0.5, 1.0)],
    kPlatform: new Vector4(0.45, 0.5, 0.9, 1.0),
    kZone: new Vector4(0.16, 0.26, 0.29, 1.0),
    kZoneLit: new Vector4(0.2, 0.5, 0.55, 1.0),
    kGround: new Vector4(0.3, 0.33, 0.38, 1.0),
    kOneWay: new Vector4(0.85, 0.55, 0.8, 1.0),
    kBelt: new Vector4(0.75, 0.7, 0.3, 1.0),
    kFlash: new Vector4(1.0, 1.0, 1.0, 1.0),
    kTower: [new Vector4(0.8, 0.55, 0.4, 1.0), new Vector4(0.7, 0.45, 0.35, 1.0)],
    kText: new Vector4(0.92, 0.92, 0.95, 1.0),
    kLabel: new Vector4(0.75, 0.77, 0.82, 1.0),
    kHelp: new Vector4(0.7, 0.72, 0.78, 1.0)
};

const Layers = {
    kWorld: 1,
    kDebug: 2,
    kText: 3
};

let gBatcher = null;
let gPhysics = null;
let gScene = null;
let gRects = new Map();      // "w x h" -> a centered white Rect2D, shared (see rectFor())
let gHelp = null;
let gStatus = null;
let gFpsText = null;
let gObjectsText = null;
let gFps = { frames: 0, start: 0.0, fps: 0.0, frameMs: 0.0 };
let gPlatform = null;
let gTime = 0.0;
let gIsPaused = false;
let gShowDebug = true;
let gShowBoxes = false;
let gHasGravity = true;
let gSpawned = 0;
let gPrevTS = 0.0;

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
    gPhysics = new PhysicsBatcher();         // 100 design units per meter
    gPhysics.load();
    gPhysics.setDebugLineWidth(2.0);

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
        appUpdate(dt);

    appRender();
    requestAnimationFrame(appMain);
}

// One frame: the game logic (the Scene's update), then physics, as docs/physics_plan.md's frame order
function appUpdate(dt)
{
    gTime += dt;

    // The moving platform: at its own velocity, turned round at the edges
    const px = gPlatform.getBodyPosition().x;
    const vx = gPlatform.getLinearVelocity().x;

    if ((px > MOVER_MAX_X && vx > 0) || (px < MOVER_MIN_X && vx < 0))
        gPlatform.setLinearVelocity(-vx, 0);

    gScene.update(dt);

    // Anything that fell out of view goes back to the top
    for (let i = 0; i < gScene.getCount(); ++i)
    {
        const e = gScene.getEntity(i);

        if (e instanceof PhysicsEntity && e.getBodyType() === PhysicsBodyType.kDynamic && e.getBodyPosition().y < FLOOR_Y)
            e.setPosition(300 + Math.random() * (DESIGN_W - 600), DESIGN_H + 100);
    }

    gPhysics.update(dt);
}

function appRender()
{
    WGLV.beginFrame();
    ClipSpace.beginFrame();

    gScene.submit(gBatcher);

    if (gShowDebug === true || gShowBoxes === true)
        gPhysics.submitDebug(gBatcher, Layers.kDebug, { shapes: gShowDebug, contacts: gShowDebug, boxes: gShowBoxes });

    updateStatus();
    gStatus.submit(gBatcher, Layers.kText);
    updateOverlay();
    gFpsText.submit(gBatcher, Layers.kText);
    gObjectsText.submit(gBatcher, Layers.kText);
    gHelp.submit(gBatcher, Layers.kText);
    gBatcher.render();
}

// *** Scene ***

function buildScene()
{
    gScene = new Scene();
    gTime = 0.0;
    gSpawned = 0;

    // The sensor first, so everything else is drawn over it
    const zone = new SensorZone(440, 170);
    zone.setPosition(1080, 560);
    gScene.add(zone, Layers.kWorld);

    // The ground and walls
    addStatic("ground", DESIGN_W / 2, GROUND_Y, DESIGN_W, GROUND_H);
    addStatic("left wall", WALL_W / 2, DESIGN_H / 2, WALL_W, DESIGN_H);
    addStatic("right wall", DESIGN_W - (WALL_W / 2), DESIGN_H / 2, WALL_W, DESIGN_H);

    // The moving platform: kinematic at its own velocity
    gPlatform = new PhysicsEntity("moving");
    gPlatform.setModel(rectFor(320, 24));
    gPlatform.setColor(Colors.kPlatform);
    gPlatform.setPosition((MOVER_MIN_X + MOVER_MAX_X) / 2, 420);
    gPlatform.addBody(gPhysics, PhysicsBodyType.kKinematic);
    gPlatform.addBox(320, 24, { friction: 0.6 });
    gPlatform.setLinearVelocity(MOVER_SPEED, 0);
    gPlatform.addChild(makeText("moving", 18, Colors.kLabel, 0, -30));
    gScene.add(gPlatform, Layers.kWorld);

    // The one-way platform (stationary)
    const platform = new DropPlatform(360, 20);
    platform.setPosition(1600, 380);
    platform.addChild(makeText("one-way (hold Down to drop through)", 18, Colors.kLabel, 0, -30));
    gScene.add(platform, Layers.kWorld);

    // The conveyor belt, raised so the gap under it (160) fits any box, tilted too: a smaller gap
    // let the pile wedge a box between it and the ground, two static bodies it couldn't escape
    const belt = new ConveyorBelt(420, 20);
    belt.setPosition(400, GROUND_Y + (GROUND_H / 2) + 170);
    belt.addChild(makeText("conveyor belt >>", 18, Colors.kLabel, 0, -30));
    gScene.add(belt, Layers.kWorld);

    updateHelp();
}

function resetScene()
{
    gPhysics.unload();                       // Drops every body; then a fresh start
    gPhysics.load();
    applyGravity();
    buildScene();
}

function spawnBox(x, y)
{
    const [w, h] = BOX_SIZES[gSpawned % BOX_SIZES.length];
    const box = new FlashBox("box" + gSpawned, Colors.kBoxes[gSpawned % Colors.kBoxes.length]);

    box.setModel(rectFor(w, h));
    box.setPosition(x, y);
    box.setRotation((gSpawned * 0.37) % 1.0);
    box.addBody(gPhysics, PhysicsBodyType.kDynamic, { angularDamping: 0.1 });
    box.addBox(w, h);
    box.setAngularVelocity(((gSpawned % 5) - 2) * 0.8);

    gScene.add(box, Layers.kWorld);
    ++gSpawned;
        return box;
}

function addStatic(name, x, y, w, h)
{
    const block = new PhysicsEntity(name);

    block.setModel(rectFor(w, h));
    block.setColor(Colors.kGround);
    block.setPosition(x, y);
    block.addBody(gPhysics, PhysicsBodyType.kStatic);
    block.addBox(w, h, { friction: 0.6 });
    gScene.add(block, Layers.kWorld);
        return block;
}

// TOWER_COUNT boxes stacked on the ground at x, their skins just touching (Box2D's polygon radius)
function spawnTower(x)
{
    const lo = WALL_W + TOWER_BOX;
    const hi = DESIGN_W - WALL_W - TOWER_BOX;
    const skin = gPhysics.getTolerances().polygonRadius;
    const gap = TOWER_BOX + (2.0 * skin) - 0.5;
    const baseY = GROUND_Y + (GROUND_H / 2) + (TOWER_BOX / 2) + skin;

    x = MathUtil.clamp(x, lo, hi);

    for (let i = 0; i < TOWER_COUNT; ++i)
    {
        const box = new FlashBox("tower" + i, Colors.kTower[i % 2]);

        box.setModel(rectFor(TOWER_BOX, TOWER_BOX));
        box.setPosition(x, baseY + (i * gap));
        box.addBody(gPhysics, PhysicsBodyType.kDynamic);
        box.addBox(TOWER_BOX, TOWER_BOX, { friction: 0.6 });
        gScene.add(box, Layers.kWorld);
    }
}

// A bouncy ball: restitution 0.85 against anything (a contact uses the larger restitution)
function spawnBall(x, y)
{
    const ball = new PhysicsEntity("bouncy" + gSpawned);

    ball.setPosition(x, y);
    ball.addBody(gPhysics, PhysicsBodyType.kDynamic);
    ball.addCircle(BALL_RADIUS, { restitution: 0.85 });
    ball.setAngularVelocity(1.5);

    gScene.add(ball, Layers.kWorld);
    ++gSpawned;
        return ball;
}

// Two boxes overlapping by about half, so position correction pushes them apart over a few steps
function spawnOverlap(x, y)
{
    for (let i = 0; i < 2; ++i)
    {
        const box = new FlashBox("overlap" + gSpawned, Colors.kBoxes[(gSpawned + i) % Colors.kBoxes.length]);

        box.setModel(rectFor(100, 100));
        box.setPosition(x + (i * 50), y + (i * 20));
        box.setRotation(i * 0.2);
        box.addBody(gPhysics, PhysicsBodyType.kDynamic);
        box.addBox(100, 100);
        gScene.add(box, Layers.kWorld);
        ++gSpawned;
    }
}

function spawnCircle(x, y)
{
    const r = CIRCLE_RADII[gSpawned % CIRCLE_RADII.length];
    const ball = new PhysicsEntity("ball" + gSpawned);

    ball.setPosition(x, y);
    ball.addBody(gPhysics, PhysicsBodyType.kDynamic);
    ball.addCircle(r);
    ball.setLinearVelocity(((gSpawned % 3) - 1) * 120, 200);
    ball.setAngularVelocity(((gSpawned % 4) - 1.5) * 2.0);

    gScene.add(ball, Layers.kWorld);
    ++gSpawned;
        return ball;
}

/*
    SensorZone - A static sensor box that counts the shapes inside it: its
    contact handlers are called as shapes start and stop overlapping it
    (sensors have no points, and nothing is pushed). Lit while it holds any.
*/
class SensorZone extends PhysicsEntity
{
    #inside;
    #label;

    constructor(w, h)
    {
        super("zone");
        this.#inside = 0;
        this.setModel(rectFor(w, h));
        this.setColor(Colors.kZone);

        this.#label = makeText("sensor: 0 inside", 22, Colors.kText, 0, 0);
        this.addChild(this.#label);

        this.addBody(gPhysics, PhysicsBodyType.kStatic);
        this.addBox(w, h, { sensor: true });
    }

    _onContactBegin(other, contact)
    {
        ++this.#inside;
        this.#show();
    }

    _onContactEnd(other, contact)
    {
        --this.#inside;
        this.#show();
    }

    #show()
    {
        this.setColor((this.#inside > 0) ? Colors.kZoneLit : Colors.kZone);
        this.#label.getModel().setText(`sensor: ${this.#inside} inside`);
    }
}

/*
    DropPlatform - A static one-way platform (the shape's oneWay option does
    the landing and passing up through). Holding Down lets what's on it drop
    through: its _onPreSolve() turns those contacts off, and keeps them off
    (#dropping) until they end, so nothing pops back up halfway through.
*/
class DropPlatform extends PhysicsEntity
{
    #dropping;      // Other shapes let through until their contact ends

    constructor(w, h)
    {
        super("one-way");
        this.#dropping = new Set();
        this.setModel(rectFor(w, h));
        this.setColor(Colors.kOneWay);
        this.addBody(gPhysics, PhysicsBodyType.kStatic);
        this.addBox(w, h, { oneWay: true, friction: 0.6 });
    }

    _onPreSolve(other, contact)
    {
        const shape = contact.getOtherShape();

        if (InputManager.isKeyHeld(KeyCode.kDown) === true)
            this.#dropping.add(shape);

        if (this.#dropping.has(shape) === true)
            contact.setEnabled(false);
    }

    _onContactEnd(other, contact) { this.#dropping.delete(contact.getOtherShape()); }
}

// ConveyorBelt - A static belt: its _onPreSolve() gives each contact a tangent speed, which carries things right
class ConveyorBelt extends PhysicsEntity
{
    constructor(w, h)
    {
        super("belt");
        this.setModel(rectFor(w, h));
        this.setColor(Colors.kBelt);
        this.addBody(gPhysics, PhysicsBodyType.kStatic);
        this.addBox(w, h, { friction: 0.9 });
    }

    // Along my tangent (my normal turned clockwise): on my top face that's right
    _onPreSolve(other, contact) { contact.setTangentSpeed(BELT_SPEED); }
}

/*
    FlashBox - A dynamic box that flashes white when hit hard: _onPostSolve()
    reads the push, and a push that would change its speed by FLASH_SPEED or
    more starts the flash, which fades in update().
*/
class FlashBox extends PhysicsEntity
{
    #color;         // Its own color
    #shown;         // The color drawn (fading from white back to #color)
    #flash;         // Seconds of flash left

    constructor(name, color)
    {
        super(name);
        this.#color = color;
        this.#shown = new Vector4(color.x, color.y, color.z, color.w);
        this.#flash = 0.0;
        this.setColor(this.#shown);
    }

    _onPostSolve(other, contact)
    {
        const push = contact.getNormalImpulse(0) + contact.getNormalImpulse(1);

        if (push >= FLASH_SPEED * this.getMass())
            this.#flash = FLASH_SECONDS;
    }

    update(dt)
    {
        if (this.#flash > 0.0)
        {
            this.#flash = Math.max(0.0, this.#flash - dt);

            const t = this.#flash / FLASH_SECONDS;     // 1 just hit, 0 back to its own color
            const c = this.#color, f = Colors.kFlash;
            this.#shown.setXYZW(c.x + ((f.x - c.x) * t), c.y + ((f.y - c.y) * t), c.z + ((f.z - c.z) * t), 1.0);
            this.setColor(this.#shown);
        }

        super.update(dt);
    }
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

// Every dynamic body awake
function wakeAll()
{
    for (let i = 0; i < gScene.getCount(); ++i)
    {
        const e = gScene.getEntity(i);

        if (e instanceof PhysicsEntity && e.getBodyType() === PhysicsBodyType.kDynamic)
            e.setAwake(true);
    }
}

function applyGravity()
{
    gPhysics.setGravity(0.0, gHasGravity ? PhysicsDefines.kDefaultGravity * gPhysics.getUnitsPerMeter() : 0.0);
}

// *** HUD ***

function updateHelp()
{
    const pause = gIsPaused ? "Space: resume   Right: step" : "Space: pause";
    gHelp.getModel().setText(`B / C: box / ball at the pointer   T: tower   O: bouncy ball   X: overlap   Down: drop through   ${pause}   D: debug   A: boxes   G: gravity   R: restart`);
}

function updateStatus()
{
    const text = `Bodies ${gPhysics.getBodyCount()}   Awake ${gPhysics.getAwakeCount()}   Contacts ${gPhysics.getContactCount()}   Steps last frame ${gPhysics.getLastStepCount()}   Alpha ${gPhysics.getAlpha().toFixed(2)}` +
                 `   Gravity ${gHasGravity ? "on" : "off"}${gIsPaused ? "   (paused)" : ""}`;

    if (gStatus.getModel().getText() !== text)
        gStatus.getModel().setText(text);
}

// Frames per second over the last FPS_WINDOW_MS, counted on every frame (paused too)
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

// Upper-left: FPS, then the physics bodies (all types) and how many of them are dynamic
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
    if (e.hasBeenConsumed === true || e.type !== InputEventType.kKeyDown || e.isRepeat === true)
        return false;

    const p = InputManager.hasPosition() ? InputManager.getPosition() : { x: DESIGN_W / 2, y: DESIGN_H - 100 };

    if (e.code === KeyCode.kB)
        spawnBox(p.x, p.y);
    else if (e.code === KeyCode.kC)
        spawnCircle(p.x, p.y);
    else if (e.code === KeyCode.kT)
        spawnTower(p.x);
    else if (e.code === KeyCode.kO)
        spawnBall(p.x, p.y);
    else if (e.code === KeyCode.kX)
        spawnOverlap(p.x, p.y);
    else if (e.code === KeyCode.kDown)
        wakeAll();    // A body asleep on the platform gets no pre-solve calls; awake, the platform's hook lets it drop
    else if (e.code === KeyCode.kSpace)
    {
        gIsPaused = !gIsPaused;
        updateHelp();
    }
    else if (e.code === KeyCode.kRight && gIsPaused === true)
        appUpdate(STEP_SECONDS);
    else if (e.code === KeyCode.kD)
        gShowDebug = !gShowDebug;
    else if (e.code === KeyCode.kA)
        gShowBoxes = !gShowBoxes;
    else if (e.code === KeyCode.kG)
    {
        gHasGravity = !gHasGravity;
        applyGravity();
        updateHelp();
    }
    else if (e.code === KeyCode.kR)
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
