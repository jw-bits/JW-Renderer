"use strict";

/*
    Spine Test - Phase 4 of docs/spine_plan.md: Spine skeletons played by
    Skeleton2D (js/spine/spine_model.js) on Entities, in a 4 x 2 grid (one cell
    free for later). Tap a
    skeleton to make it do something:

        Raptor       Walks; a tap jumps, the next roars, each mixing back into the walk
        Spineboy     Runs; a tap jumps, the next shoots on track 1 over the run. Its footstep events show
        Heroes       Runs; a tap changes skin
        Owl          Idles and blinks (track 1); it looks toward the pointer, four "add" tracks whose
                     alphas follow it (layering). Additive blending
        Tank         Drives over a rock, firing as its animation does; a tap starts it again. The view
                     follows it, as Spine's demo does: the ground and rock scroll past, clipped to its
                     cell. Multiply blending (its shadow)
        Dragon       Flies; a tap changes its Entity color (white, red, see-through)
        Alien        Plays "death" over and over; its eye and burst have dark colors (two-color
                     tint, phase 6), subtle as authored. A tap cycles them: as animated, off
                     (black), vivid (magenta, to see the tint plainly). Its "squish" event shows

    Keys:
        1 - 6        Time scale 0.1, 0.25, 0.5, 1, 1.5, 2 (for every skeleton)
        Up / Down    The next time scale up or down
        Space        Pauses and resumes
        Right        While paused: steps 1/30 s on
        Z            Zooms the skeleton under the pointer to fill the view, or back to the grid
        B            Shows or hides the bones (SpineSkeletonDebug)

    Each skeleton is fitted into its cell from its bounds over its main
    animation, through its Entity's position and scale (the skeleton stays at
    its own origin).
*/

const DESIGN_W = 1920;
const DESIGN_H = 1080;
const HUD_H = 80;                          // The help line along the bottom
const GRID_COLS = 4;
const GRID_ROWS = 2;
const CELL_W = DESIGN_W / GRID_COLS;
const CELL_H = (DESIGN_H - HUD_H) / GRID_ROWS;
const FIT_W = CELL_W - 80;                 // Each skeleton fits in this, centered...
const FIT_H = CELL_H - 110;                // ...above its labels
const LABEL_SIZE = 22;                     // Labels kept short to fit a 480-wide cell
const STATUS_SIZE = 22;
const HELP_SIZE = 24;
const MAX_DT = 0.1;
const DEFAULT_MIX = 0.2;                   // Seconds of crossfade between any two animations
const TIME_SCALES = [0.1, 0.25, 0.5, 1.0, 1.5, 2.0];
const STEP_SECONDS = 1.0 / 30.0;           // Right arrow while paused: one step this long (at time scale 1)
const STATUS_SECONDS = 1.2;                // How long a status (an event, a skin) stays lit
const BONE_LINE_WIDTH = 2.0;

const ASSETS = "./tools/Spine/demos/assets/";
const JSON_URL = ASSETS + "demos.json";

const Colors = {
    kBackground: new Vector4(0.13, 0.14, 0.17, 1.0),
    kCell: new Vector4(0.17, 0.18, 0.22, 1.0),
    kLabel: new Vector4(0.92, 0.92, 0.95, 1.0),
    kStatus: new Vector4(1.0, 0.8, 0.35, 1.0),
    kHelp: new Vector4(0.7, 0.72, 0.78, 1.0),
    kDragonTints: [Vector4.kWhite, new Vector4(1.0, 0.45, 0.45, 1.0), new Vector4(1.0, 1.0, 1.0, 0.45)]
};

const Layers = {
    kCells: 0,
    kSkeletons: 1,
    kBones: 2,
    kText: 3
};

// Each cell, in grid order (left to right, top row first)
const ITEMS = [
    { name: "raptor", atlas: "atlas1", main: "walk", label: "Raptor: tap to jump, then roar", setup: setupRaptor },
    { name: "spineboy", atlas: "atlas1", main: "run", label: "Spineboy: tap to jump, then shoot", setup: setupSpineboy },
    { name: "heroes", atlas: "heroes", main: "run", label: "Heroes: tap to change skin", setup: setupHeroes, skin: "Assassin" },
    { name: "owl", atlas: "atlas2", main: "idle", label: "Owl: looks at the pointer; additive", setup: setupOwl },
    { name: "tank", atlas: "atlas2", main: "drive", label: "Tank: tap restarts; multiply shadow", setup: setupTank,
      follow: "tankRoot", fitSkip: ["tank/ground", "tank/rock"], clip: true },
    { name: "dragon", atlas: "atlas1", main: "flying", label: "Dragon: tap to change its color", setup: setupDragon },
    { name: "alien", atlas: "atlas1", main: "death", label: "Alien: tap cycles two-color tint", setup: setupAlien }
];

let gBatcher = null;
let gDebug = null;     // SpineSkeletonDebug: bones, when gShowBones
let gShowBones = false;
let gCellRect = null;  // Rect2D: one cell's background, drawn in each
let gHelp = null;      // Entity holding the help line
let gTimeScale = 3;    // Index into TIME_SCALES (1x)
let gZoomed = null;    // The item shown alone, filling the view (Z), or null for the grid
let gIsPaused = false;
let gItems = [];       // { item, data, model, entity, label, status, statusTime, cellX, cellY, onTap, onUpdate, clipDraw }
let gPrevTS = 0.0;
let gPlace = new Transform2D(); // Scratch: the batcher copies it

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
    loadAssets().then(appOnAssetsLoaded);
};

window.onresize = () => WGLV.resizeToWindow();

async function loadAssets()
{
    gBatcher = new RenderBatcher();

    gDebug = new SpineSkeletonDebug();
    gDebug.load();
    gDebug.setLineWidth(BONE_LINE_WIDTH);
    gDebug.setRegions(false);
    gDebug.setMeshes(false);
    gDebug.setOthers(false);

    gCellRect = new Rect2D();
    gCellRect.load(TextureManager.getWhiteTexture(), CELL_W - 12, CELL_H - 12);

    const datas = await Promise.all(ITEMS.map((item) => SpineSkeletonData.load(JSON_URL, item.name, ASSETS + item.atlas + ".atlas")));

    ITEMS.forEach((item, i) => {
        if (datas[i] === null)
            return; // Reported by load()

        const cellX = (i % GRID_COLS) * CELL_W;
        const cellY = HUD_H + ((GRID_ROWS - 1 - Math.floor(i / GRID_COLS)) * CELL_H);
        const s = makeItem(item, datas[i], cellX, cellY);

        if (s !== null)
            gItems.push(s);
    });
}

function appOnAssetsLoaded()
{
    gHelp = makeText("1 - 5 or Up / Down: time scale    Space: pause    B: bones", HELP_SIZE, Colors.kHelp, DESIGN_W / 2, HUD_H / 2);
    updateHelp();

    InputManager.init();
    InputManager.addListener(gInputListener);

    gPrevTS = performance.now();
    requestAnimationFrame(appMain);
}

function appMain(ts)
{
    const dt = MathUtil.clamp((ts - gPrevTS) * MathDefines.kSecondsPerMs, 0.0, MAX_DT);
    gPrevTS = ts;

    appUpdate(dt);
    appRender();

    requestAnimationFrame(appMain);
}

function appUpdate(dt)
{
    InputManager.update();

    for (const s of gItems)
    {
        s.entity.update(dt); // Its Skeleton2D's update(dt): the state moves on and poses the skeleton
        s.onUpdate?.(dt);

        if (s.statusTime > 0.0)
        {
            s.statusTime -= dt;

            if (s.statusTime <= 0.0)
                s.status.getModel().setText(" ");
        }
    }
}

function appRender()
{
    WGLV.beginFrame();
    ClipSpace.beginFrame();

    for (const s of gItems)
    {
        if (gZoomed !== null && s !== gZoomed)
            continue; // Zoomed: that one alone

        if (gZoomed === null)
        {
            gBatcher.submit(gCellRect, gPlace.setPosition(s.cellX + 6, s.cellY + 6), Layers.kCells, null, Colors.kCell);
            s.label.submit(gBatcher, Layers.kText);
            s.status.submit(gBatcher, Layers.kText);
        }

        if (s.clipDraw !== null)
            gBatcher.submitDrawable(s.clipDraw, Layers.kSkeletons); // Clipped to its cell (see drawClipped())
        else
            s.entity.submit(gBatcher, Layers.kSkeletons);

        if (gShowBones === true)
            submitBones(s);
    }

    gHelp?.submit(gBatcher, Layers.kText);
    gBatcher.render();
}

// *** Items ***

// A cell's skeleton on an Entity, fitted into the cell, with its label and status line; null if it can't load
function makeItem(item, data, cellX, cellY)
{
    let model = new Skeleton2D();

    if (model.load(data) === false)
        return null;

    if (item.skin !== undefined)
        model.setSkin(item.skin);

    model.setDefaultMix(DEFAULT_MIX);
    model.setTimeScale(TIME_SCALES[gTimeScale]);

    let entity = new Entity();
    entity.setModel(model);

    let s = {
        item: item, data: data, model: model, entity: entity, fit: fitBounds(data, item),
        label: makeText(item.label, LABEL_SIZE, Colors.kLabel, cellX + (CELL_W / 2), cellY + 52),
        status: makeText(" ", STATUS_SIZE, Colors.kStatus, cellX + (CELL_W / 2), cellY + 24),
        statusTime: 0.0, cellX: cellX, cellY: cellY, onTap: null, onUpdate: null, clipDraw: null
    };

    placeItem(s, false);

    if (item.clip === true)
        s.clipDraw = { render: () => drawClipped(s) };

    /*
        Followed bone, after the state has posed it: the skeleton's root moves the other way
        across, so that bone keeps its place across and the rest (the tank's ground and rock)
        scrolls past. Up and down it moves as animated.
    */
    const followed = (item.follow !== undefined) ? model.findBone(item.follow) : null;

    if (followed !== null)
    {
        const skeleton = model.getSkeleton();
        const root = skeleton.getRootBone();

        s.onUpdate = () => {
            root.x = root.data.x - (followed.x - followed.data.x);
            skeleton.updateWorldTransform();
            model.updateAttachments(); // Posed by hand: bounds stale
        };
    }

    model.setAnimation(0, item.main, true);
    item.setup(s);
    return s;
}

// Shows text in a cell's status line for a moment
function showStatus(s, text)
{
    s.status.getModel().setText(text);
    s.statusTime = STATUS_SECONDS;
}

function setupRaptor(s)
{
    let roar = false;

    s.onTap = () => {
        s.model.setAnimation(0, roar ? "roar" : "jump", false);
        s.model.addAnimation(0, "walk", true, 0.0);
        showStatus(s, roar ? "roar" : "jump");
        roar = !roar;
    };
}

function setupSpineboy(s)
{
    let shoot = false;

    s.model.setMix("run", "jump", 0.2);
    s.model.setMix("jump", "run", 0.2);

    s.onTap = () => {
        if (shoot === true)
        {
            s.model.setAnimation(1, "shoot", false);
            s.model.getAnimationState().addEmptyAnimation(1, 0.2, 0.0); // Mix track 1 back out after it
        }
        else
        {
            s.model.setAnimation(0, "jump", false);
            s.model.addAnimation(0, "run", true, 0.0);
        }

        shoot = !shoot;
    };

    // Keyed events (footsteps) and when each animation starts
    s.model.setEventCallback((model, entry, type, event) => {
        if (type === SpineEventType.event)
            showStatus(s, `event "${event.data.name}" (track ${entry.trackIndex}, ${entry.animation.name})`);
        else if (type === SpineEventType.start && entry.animation.name !== "<empty>")
            showStatus(s, `start ${entry.animation.name} (track ${entry.trackIndex})`);
    });
}

function setupHeroes(s)
{
    const skins = s.data.skins.map((skin) => skin.name).filter((name) => name !== "default");
    let index = Math.max(0, skins.indexOf(s.item.skin));

    s.onTap = () => {
        index = (index + 1) % skins.length;
        s.model.setSkin(skins[index]);
        showStatus(s, `skin "${skins[index]}"`);
    };
}

function setupOwl(s)
{
    s.model.setAnimation(1, "blink", true);

    // Looking: each direction on its own track, added over the idle, its alpha set from the pointer each frame
    const look = ["left", "right", "up", "down"].map((name, i) => {
        let entry = s.model.setAnimation(2 + i, name, true);
        entry.mixBlend = SpineMixBlend.add;
        entry.alpha = 0.0;
        return entry;
    });

    const [left, right, up, down] = look;
    const held = s.onUpdate;

    s.onUpdate = (dt) => {
        held?.(dt);

        if (InputManager.hasPosition() === false)
            return;

        // -1 - 1 across and up the cell; the owl's "right" is the viewer's left
        const p = InputManager.getPosition();
        const x = MathUtil.clamp((p.x - (s.cellX + (CELL_W / 2))) / (CELL_W / 2), -1.0, 1.0);
        const y = MathUtil.clamp((p.y - (s.cellY + (CELL_H / 2))) / (CELL_H / 2), -1.0, 1.0);

        left.alpha = Math.max(0.0, x);
        right.alpha = Math.max(0.0, -x);
        up.alpha = Math.max(0.0, y);
        down.alpha = Math.max(0.0, -y);
    };
}

function setupTank(s)
{
    // The tank's one animation drives and fires; a tap starts it again from the shot
    s.onTap = () => {
        s.model.setAnimation(0, "drive", true);
        showStatus(s, "drive from the start");
    };
}

function setupDragon(s)
{
    let tint = 0;

    s.onTap = () => {
        tint = (tint + 1) % Colors.kDragonTints.length;
        s.entity.setColor(Colors.kDragonTints[tint]);
        showStatus(s, ["white", "red", "see-through"][tint]);
    };
}

function setupAlien(s)
{
    /*
        Two-color tint, three ways (a tap moves on): as animated (alien's dark colors are dark
        olives and greens, so the effect is subtle), off (every dark color black, which changes
        nothing), and vivid (every dark color magenta, so the texture's dark parts plainly take
        it on). Set after the state poses it each frame.
    */
    const darkSlots = s.model.getSkeleton().slots.filter((slot) => slot.darkColor !== null);
    const modes = [
        { name: "two-color tint as animated", dark: null },
        { name: "two-color tint off (dark colors black)", dark: [0.0, 0.0, 0.0] },
        { name: "two-color tint vivid (dark colors magenta)", dark: [1.0, 0.0, 1.0] }
    ];
    let mode = 0;

    s.onUpdate = () => {
        const dark = modes[mode].dark;

        if (dark !== null)
        {
            for (const slot of darkSlots)
                slot.darkColor.setXYZW(dark[0], dark[1], dark[2], slot.darkColor.w);
        }
    };

    s.onTap = () => {
        mode = (mode + 1) % modes.length;
        showStatus(s, modes[mode].name);
    };

    s.model.setEventCallback((model, entry, type, event) => {
        if (type === SpineEventType.event)
            showStatus(s, `event "${event.data.name}"`);
    });
}

// Fits s's skeleton into its cell, or (isZoomed) into the whole view above the help line, through its Entity
function placeItem(s, isZoomed)
{
    const f = s.fit;
    const w = isZoomed ? (DESIGN_W - 80) : FIT_W;
    const h = isZoomed ? (DESIGN_H - HUD_H - 40) : FIT_H;
    const cx = isZoomed ? (DESIGN_W / 2) : (s.cellX + (CELL_W / 2));
    const cy = isZoomed ? (HUD_H + ((DESIGN_H - HUD_H) / 2)) : (s.cellY + 70 + (FIT_H / 2));
    const scale = Math.min(w / f.width, h / f.height);

    s.entity.setScale(scale);
    s.entity.setPosition(cx - (f.centerX * scale), cy - (f.centerY * scale));
}

// For items with clip: draws s's skeleton right away, clipped to its cell, or to the view above the help line when zoomed
function drawClipped(s)
{
    if (gZoomed === s)
        ClipRectStack.push(0.0, HUD_H, DESIGN_W, DESIGN_H - HUD_H);
    else
        ClipRectStack.push(s.cellX + 6, s.cellY + 6, CELL_W - 12, CELL_H - 12);

    s.entity.render();
    ClipRectStack.pop();
}

/*
    The size and center of item's main animation's bounds (sampled), from a skeleton of
    its own (the model's isn't touched). A followed bone is held at its setup place, and
    item.fitSkip's attachments are left out.
*/
function fitBounds(data, item)
{
    let skeleton = new SpineSkeleton(data);
    const animation = data.findAnimation(item.main);
    const root = (item.follow !== undefined) ? (skeleton.findBone(item.follow) ?? skeleton.getRootBone()) : skeleton.getRootBone();
    let offset = new Vector2();
    let size = new Vector2();
    let min = new Vector2(Infinity, Infinity);
    let max = new Vector2(-Infinity, -Infinity);

    if (item.skin !== undefined)
        skeleton.setSkinByName(item.skin);

    for (let i = 0; i < 12; ++i)
    {
        skeleton.setToSetupPose();
        animation?.apply(skeleton, 0.0, (animation.duration * i) / 12, true, null, 1.0, SpineMixBlend.setup, SpineMixDirection.mixIn);
        root.x = root.data.x;
        root.y = root.data.y;

        for (const slot of skeleton.slots)
        {
            if (item.fitSkip?.includes(slot.getAttachment()?.name) === true)
                slot.setAttachment(null);
        }

        skeleton.updateWorldTransform();
        skeleton.getBounds(offset, size, []);

        if (Number.isFinite(offset.x) === true && size.x > 0.0)
        {
            min.setXY(Math.min(min.x, offset.x), Math.min(min.y, offset.y));
            max.setXY(Math.max(max.x, offset.x + size.x), Math.max(max.y, offset.y + size.y));
        }
    }

    if (min.x > max.x)
        return { width: FIT_W, height: FIT_H, centerX: 0.0, centerY: 0.0 };

    return {
        width: max.x - min.x,
        height: max.y - min.y,
        centerX: (min.x + max.x) / 2.0,
        centerY: (min.y + max.y) / 2.0
    };
}

// The bones, placed like the Entity draws the skeleton: the skeleton takes the Entity's position and scale for the moment
function submitBones(s)
{
    const skeleton = s.model.getSkeleton();
    const t = s.entity.getWorldTransform();

    skeleton.x = t.getX();
    skeleton.y = t.getY();
    skeleton.scaleX = t.getScaleX();
    skeleton.scaleY = t.getScaleY();
    skeleton.updateWorldTransform();

    gDebug.submit(gBatcher, skeleton, Layers.kBones);

    skeleton.x = 0.0;
    skeleton.y = 0.0;
    skeleton.scaleX = 1.0;
    skeleton.scaleY = 1.0;
    skeleton.updateWorldTransform();
}

// *** Time scale ***

function setTimeScale(index)
{
    gTimeScale = MathUtil.clamp(index, 0, TIME_SCALES.length - 1);
    applyTimeScale();
}

function applyTimeScale()
{
    for (const s of gItems)
        s.model.setTimeScale(gIsPaused ? 0.0 : TIME_SCALES[gTimeScale]);

    updateHelp();
}

function updateHelp()
{
    const scale = gIsPaused ? "paused (Right: step)" : `${TIME_SCALES[gTimeScale]}x`;
    gHelp?.getModel().setText(`Time scale ${scale}    1 - 6 or Up / Down: time scale    Space: pause    Z: zoom    B: bones    Tap a skeleton`);
}

// While paused: every skeleton STEP_SECONDS on, as at time scale 1
function stepFrame()
{
    for (const s of gItems)
    {
        s.model.setTimeScale(1.0);
        s.entity.update(STEP_SECONDS);
        s.onUpdate?.(STEP_SECONDS);
        s.model.setTimeScale(0.0);
    }
}

// Zooms the skeleton whose cell is under the pointer, or goes back to the grid
function toggleZoom()
{
    if (gZoomed !== null)
    {
        placeItem(gZoomed, false);
        gZoomed = null;
            return;
    }

    if (InputManager.hasPosition() === false)
        return;

    const p = InputManager.getPosition();
    const s = itemAt(p.x, p.y);

    if (s !== undefined)
    {
        gZoomed = s;
        placeItem(s, true);
    }
}

// The item whose cell holds (x, y), or undefined
function itemAt(x, y)
{
    return gItems.find((item) => x >= item.cellX && x < item.cellX + CELL_W && y >= item.cellY && y < item.cellY + CELL_H);
}

// *** Input ***

function onInputEvent(e)
{
    if (e.hasBeenConsumed === true)
        return false;

    if (e.type === InputEventType.kTap)
    {
        const s = (gZoomed !== null) ? gZoomed : itemAt(e.position.x, e.position.y);

        if (s === undefined || s.onTap === null)
            return false;

        s.onTap();
            return true;
    }

    if (e.type !== InputEventType.kKeyDown || e.isRepeat === true)
        return false;

    const digit = [KeyCode.k1, KeyCode.k2, KeyCode.k3, KeyCode.k4, KeyCode.k5, KeyCode.k6].indexOf(e.code);

    if (digit !== -1)
        setTimeScale(digit);
    else if (e.code === KeyCode.kUp)
        setTimeScale(gTimeScale + 1);
    else if (e.code === KeyCode.kDown)
        setTimeScale(gTimeScale - 1);
    else if (e.code === KeyCode.kSpace)
    {
        gIsPaused = !gIsPaused;
        applyTimeScale();
    }
    else if (e.code === KeyCode.kRight && gIsPaused === true)
        stepFrame();
    else if (e.code === KeyCode.kZ)
        toggleZoom();
    else if (e.code === KeyCode.kB)
        gShowBones = !gShowBones;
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
    t.setText(text);

    let e = new Entity();
    e.setModel(t);
    e.setPosition(Math.round(x), Math.round(y));
    e.setColor(color);
    return e;
}
