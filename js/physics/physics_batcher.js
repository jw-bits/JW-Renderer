"use strict";

/*
    PhysicsBatcher - The simulation: steps every PhysicsEntity's body at a
    fixed rate, then writes where each one is back to its Entity. It drives
    physics the way the Batcher drives drawing (docs/physics_plan.md), and
    there's one per app session.

    Ported from Planck.js 1.5.1 (MIT, Copyright (c) Erin Catto, Ali Shakiba),
    itself a port of Box2D: World's step and Solver's integration.

        let physics = new PhysicsBatcher();       // 100 design units per meter
        physics.load();                           // Takes the session's one slot

        let crate = new PhysicsEntity("crate");
        crate.setPosition(400, 600);
        crate.addBody(physics, PhysicsBodyType.kDynamic);
        crate.addBox(100, 100);
        scene.add(crate);

        // Each frame
        scene.update(dt);                         // Game logic: forces, impulses, kinematic moves
        physics.update(dt);                       // Fixed steps, then each body's pose to its Entity
        scene.submit(batcher);
        physics.submitDebug(batcher, 6);          // Optional: the shapes as lines

    One at a time: load() fails (console.error) while another PhysicsBatcher is
    loaded; unload() frees the slot (and drops every body from its Entity), so
    a test or a page can make a fresh one.

    Fixed steps: update(dt) adds dt to the time not yet stepped, and runs as
    many steps of getStep() (1/60 s) as it holds, at most getMaxSteps() (4).
    Time past that is dropped, so a long frame slows the simulation down
    rather than piling steps up. A frame within a millionth of a step of
    another step counts as one, so 1/60 s frames give one step each.

    Blending: what's left over (less than a step) is getAlpha() of a step,
    and each moving body's Entity is placed that far from its pose before the
    last step to its pose after it. So the Entity is drawn smoothly, up to one
    step behind the simulation; PhysicsEntity.getBodyPosition() is where the
    simulation has it.

    Order: bodies are stepped in the order they were added, whatever their
    Entities' layers or Scene order, so the same inputs give the same result
    every time. Bodies are added and removed with PhysicsEntity.addBody() and
    removeBody(); during an update() (from a subclass's _writePose(), and from
    Phase 2, a contact handler) that waits until the update ends. A body being
    removed is left out of the rest of the update at once.

    Forces: a force (PhysicsEntity.applyForce()) acts for the frame it's
    applied in: update(dt) spreads force x dt over the frame's steps, so a
    force applied every frame acts the same however many steps each frame
    runs (two 1/120 s frames make one 1/60 s step with the force they each
    applied). Forces are dropped after each update that steps. Impulses
    change the velocity at once.

    Collision (physics_collision.js): each shape of an added body has a fat
    box in the broad-phase. Each step, as Box2D's World.step() does: the
    contact pairs are checked (a pair whose boxes no longer overlap is
    dropped; one where neither body is awake and moving is left as it was),
    the bodies move, their boxes follow, and boxes that newly overlap make
    new pairs. A pair needs a dynamic body on one side. Teleports and moved
    static bodies are caught up at the start of update(). A pair starting or
    stopping touching wakes both bodies.

    Filters (PhysicsShape's category, mask and group) decide whether a pair is
    made; a sensor pair is checked by overlap (GJK) and has no points.

    Contact events: a pair starting or stopping touching (or a touching one
    dropped: its boxes parted, a filter changed, or a shape or body removed)
    queues a begin or an end. After the steps, before the poses are written,
    each goes to both entities' _onContactBegin() / _onContactEnd() with a
    PhysicsContact (see physics_contact.js), in order. A handler's adds and
    removes wait as usual, and the ends a removal makes go out in the same
    pass. Outside update(), a removal's ends go out at once. unload() makes
    none.

    Phase 2: gravity, velocities, forces, damping, kinematic moves, contacts
    and their events; bodies still pass through each other (the solver and
    sleeping are Phase 3).
*/
class PhysicsBatcher
{
    static #loaded = null;        // The PhysicsBatcher holding the slot, or null
    static #kStepEpsilon = 1e-6;  // A fraction of a step that still counts as a whole one
    static #kDebugAt = null;      // Scratch Transform2D for debug lines (made when first needed)

    // Debug colors (submitDebug())
    static kStaticColor = Object.freeze(new Vector4(0.5, 0.9, 0.5, 1.0));
    static kKinematicColor = Object.freeze(new Vector4(0.5, 0.6, 1.0, 1.0));
    static kDynamicColor = Object.freeze(new Vector4(1.0, 0.7, 0.6, 1.0));
    static kSleepingColor = Object.freeze(new Vector4(0.6, 0.6, 0.6, 1.0));
    static kSensorColor = Object.freeze(new Vector4(0.4, 0.85, 0.9, 1.0));
    static kTouchingColor = Object.freeze(new Vector4(1.0, 0.95, 0.35, 1.0));
    static kContactColor = Object.freeze(new Vector4(1.0, 0.3, 0.3, 1.0));
    static kBoxColor = Object.freeze(new Vector4(0.45, 0.45, 0.55, 1.0));
    static #kDotSize = 8.0;           // Contact points' dots, design units
    static #kNormalLength = 24.0;     // Their normal lines

    #isLoaded;
    #tolerances;      // PhysicsTolerances for the units per meter
    #step;            // Seconds per step
    #maxSteps;
    #velocityIterations;
    #positionIterations;
    #gravity;         // Vector2, units / s^2
    #bodies;          // PhysicsBodys, in the order added
    #pending;         // [isAdd, body], waiting for the update to end
    #passes;          // update() calls running
    #accumulator;     // Seconds not yet stepped
    #alpha;           // getAlpha()
    #lastSteps;       // Steps the last update() ran
    #debugLine;       // Rect2D for submitDebug(), made when first needed
    #debugLineWidth;
    #broadPhase;      // PhysicsBroadPhase
    #pairs;           // PhysicsContactPairs, in the order made (dropped ones are taken out at the next step)
    #findPairs;       // A shape was added or placed: look for new pairs before the next step's checks
    #aabb1;           // Scratch boxes for the broad-phase
    #aabb2;
    #xf0;             // Scratch pose (#sweepStart())
    #onNewPair;       // The broad-phase's addPair callback
    #events;          // Contact events waiting to be handed out: { isBegin, shapeA, shapeB, bodyA, bodyB, manifold, isSensor }
    #eventPool;       // Spent events, for reuse
    #contact;         // The PhysicsContact handed to handlers
    #dispatching;     // Handing events out now
    #holds;           // Calls holding events back until they finish (see #detachCollision())
    #debugTouching;   // Scratch Set for submitDebug()
    #debugXfA;        // Scratch poses for submitDebug()
    #debugXfB;
    #debugWorld;

    // unitsPerMeter: design units per meter (above 0), 100 by default; Box2D's tolerances are scaled by it
    constructor(unitsPerMeter = PhysicsDefines.kDefaultUnitsPerMeter)
    {
        if (Number.isFinite(unitsPerMeter) === false || unitsPerMeter <= 0.0)
        {
            console.error(`PhysicsBatcher: unitsPerMeter must be above 0; using ${PhysicsDefines.kDefaultUnitsPerMeter}`);
            unitsPerMeter = PhysicsDefines.kDefaultUnitsPerMeter;
        }

        this.#isLoaded = false;
        this.#tolerances = new PhysicsTolerances(unitsPerMeter);
        this.#step = PhysicsDefines.kDefaultStep;
        this.#maxSteps = PhysicsDefines.kDefaultMaxSteps;
        this.#velocityIterations = PhysicsDefines.kDefaultVelocityIterations;
        this.#positionIterations = PhysicsDefines.kDefaultPositionIterations;
        this.#gravity = new Vector2(0.0, PhysicsDefines.kDefaultGravity * unitsPerMeter);
        this.#bodies = [];
        this.#pending = [];
        this.#passes = 0;
        this.#accumulator = 0.0;
        this.#alpha = 0.0;
        this.#lastSteps = 0;
        this.#debugLine = null;
        this.#debugLineWidth = 2.0;
        this.#broadPhase = new PhysicsBroadPhase(this.#tolerances);
        this.#pairs = [];
        this.#findPairs = false;
        this.#aabb1 = { minX: 0.0, minY: 0.0, maxX: 0.0, maxY: 0.0 };
        this.#aabb2 = { minX: 0.0, minY: 0.0, maxX: 0.0, maxY: 0.0 };
        this.#xf0 = { p: new Vector2(), qs: 0.0, qc: 1.0 };
        this.#onNewPair = (proxyA, proxyB) => this.#addPair(proxyA.shape, proxyB.shape);
        this.#events = [];
        this.#eventPool = [];
        this.#contact = new PhysicsContact();
        this.#dispatching = false;
        this.#holds = 0;
        this.#debugTouching = new Set();
        this.#debugXfA = { p: new Vector2(), qs: 0.0, qc: 1.0 };
        this.#debugXfB = { p: new Vector2(), qs: 0.0, qc: 1.0 };
        this.#debugWorld = PhysicsManifold.makeWorld();
    }

    // *** Loading ***

    // Takes the session's one slot. Returns false (with a console.error) if another PhysicsBatcher holds it.
    load()
    {
        if (this.#isLoaded === true)
            return true;

        if (PhysicsBatcher.#loaded !== null)
        {
            console.error("PhysicsBatcher.load(): another PhysicsBatcher is loaded; unload() it first (one per session)");
                return false;
        }

        PhysicsBatcher.#loaded = this;
        this.#isLoaded = true;
            return true;
    }

    isLoaded() { return this.#isLoaded; }

    // Drops every body (each PhysicsEntity is left without one) and frees the slot. Not during update().
    unload()
    {
        if (this.#passes > 0)
        {
            console.error("PhysicsBatcher.unload() can't be called during update()");
                return false;
        }

        for (const body of this.#bodies)
            this.#detach(body);

        for (const [, body] of this.#pending)
            this.#detach(body);

        this.#bodies.length = 0;
        this.#pending.length = 0;
        this.#pairs.length = 0;
        this.#broadPhase.clear();
        this.#findPairs = false;
        this.#events.length = 0;       // unload() ends no contacts
        this.#accumulator = 0.0;
        this.#alpha = 0.0;
        this.#lastSteps = 0;

        this.#debugLine?.unload();
        this.#debugLine = null;

        if (PhysicsBatcher.#loaded === this)
            PhysicsBatcher.#loaded = null;

        this.#isLoaded = false;
            return true;
    }

    // *** Settings ***

    getUnitsPerMeter() { return this.#tolerances.unitsPerMeter; }

    // Box2D's tolerances in design units (read-only)
    getTolerances() { return this.#tolerances; }

    // Seconds per fixed step, above 0 (1/60 by default)
    setStep(seconds)
    {
        if (Number.isFinite(seconds) === false || seconds <= 0.0)
        {
            console.error("PhysicsBatcher.setStep() needs seconds above 0");
                return false;
        }

        this.#step = seconds;
            return true;
    }

    getStep() { return this.#step; }

    // The most steps one update() runs, 1 or more (4 by default)
    setMaxSteps(count)
    {
        if (Number.isInteger(count) === false || count < 1)
        {
            console.error("PhysicsBatcher.setMaxSteps() needs a whole number, 1 or more");
                return false;
        }

        this.#maxSteps = count;
            return true;
    }

    getMaxSteps() { return this.#maxSteps; }

    // The solver's iterations per step, each 1 or more (8 and 3 by default; used from Phase 3)
    setIterations(velocity, position)
    {
        if (Number.isInteger(velocity) === false || velocity < 1 || Number.isInteger(position) === false || position < 1)
        {
            console.error("PhysicsBatcher.setIterations() needs whole numbers, 1 or more");
                return false;
        }

        this.#velocityIterations = velocity;
        this.#positionIterations = position;
            return true;
    }

    getVelocityIterations() { return this.#velocityIterations; }
    getPositionIterations() { return this.#positionIterations; }

    // Design units per second squared; (0, -10 m/s^2) by default
    setGravity(x, y)
    {
        if (Number.isFinite(x) === false || Number.isFinite(y) === false)
        {
            console.error("PhysicsBatcher.setGravity() needs finite numbers");
                return false;
        }

        this.#gravity.setXY(x, y);
            return true;
    }

    // Read-only; change it with setGravity()
    getGravity() { return this.#gravity; }

    // *** State ***

    // How far (0 - 1) Entities are placed between their bodies' poses before and after the last step
    getAlpha() { return this.#alpha; }

    // Steps the last update() ran
    getLastStepCount() { return this.#lastSteps; }

    // Bodies being simulated (not counting ones waiting to be added, or being removed)
    getBodyCount()
    {
        let n = 0;

        for (const body of this.#bodies)
        {
            if (body.isAdded === true)
                ++n;
        }

        return n;
    }

    // True during update()
    isUpdating() { return (this.#passes > 0); }

    // Pairs of shapes touching, as of the last step
    getContactCount()
    {
        let n = 0;

        for (const pair of this.#pairs)
        {
            if (pair.isAlive === true && pair.isTouching === true)
                ++n;
        }

        return n;
    }

    // *** Updating ***

    /*
        Moves the simulation dt seconds on (0 or more): reads what the app moved,
        runs the fixed steps, then writes each moving body's blended pose to its
        Entity. Returns false (doing nothing) if it isn't loaded or dt isn't valid.
    */
    update(dt)
    {
        if (this.#isLoaded === false)
        {
            console.error("PhysicsBatcher.update() needs load() first");
                return false;
        }

        if (Number.isFinite(dt) === false || dt < 0.0)
        {
            console.error("PhysicsBatcher.update() needs dt of 0 seconds or more");
                return false;
        }

        ++this.#passes;

        try
        {
            this.#run(dt);
        }
        finally
        {
            --this.#passes;

            if (this.#passes === 0)
            {
                this.#applyPending();
                this.#dispatchEvents();    // Any queued after the poses were written (e.g. a removal in _writePose())
            }
        }

        return true;
    }

    // *** Debug Drawing ***

    // Debug line width, design units (2 by default)
    setDebugLineWidth(width)
    {
        if (Number.isFinite(width) === false || width <= 0.0)
        {
            console.error("PhysicsBatcher.setDebugLineWidth() needs a width above 0");
                return false;
        }

        this.#debugLineWidth = width;
            return true;
    }

    /*
        Queues debug lines on batcher's layer. options: { shapes, contacts, boxes },
        each optional:
            shapes      true by default: every body's shapes, where their Entities are
                        drawn: static green, kinematic blue, dynamic orange, asleep grey,
                        sensors cyan, and yellow while touching something. A circle
                        shows a line from its center, to see it turn.
            contacts    true by default: each contact point as a red dot, with a short
                        line along the normal (from A to B)
            boxes       false by default: the broad-phase's fat boxes, grey
        Returns how many lines, or -1 (with a console.error) if batcher isn't a
        Batcher or the line model can't be built (it needs WGLV.init()).
    */
    submitDebug(batcher, layer = 0, options = null)
    {
        if ((batcher instanceof Batcher) === false)
        {
            console.error("PhysicsBatcher.submitDebug() needs a Batcher");
                return -1;
        }

        if (options !== null && typeof options !== "object")
        {
            console.error("PhysicsBatcher.submitDebug(): options must be an object, e.g. { boxes: true }, or left out");
                return -1;
        }

        if (this.#debugLine === null && this.#buildDebugLine() === false)
            return -1;

        const showShapes = (options?.shapes ?? true) === true;
        const showContacts = (options?.contacts ?? true) === true;
        const showBoxes = (options?.boxes ?? false) === true;
        let count = 0;

        if (showShapes === true)
            count += this.#submitShapes(batcher, layer);

        if (showContacts === true)
            count += this.#submitContacts(batcher, layer);

        if (showBoxes === true)
            count += this.#submitBoxes(batcher, layer);

        return count;
    }

    // *** Internal (js/physics) ***

    // PhysicsEntity.addBody(): into the list now, or once the update ends
    _addBody(body)
    {
        if (this.#passes > 0)
        {
            this.#pending.push([true, body]);
                return;
        }

        this.#bodies.push(body);
        body.isAdded = true;
        this.#attachCollision(body);
    }

    // PhysicsEntity.removeBody(): left out at once, out of the list now or once the update ends
    _removeBody(body)
    {
        if (body.isAdded === true)
            this.#detachCollision(body);

        body.isAdded = false;

        if (this.#passes > 0)
        {
            this.#pending.push([false, body]);
                return;
        }

        const i = this.#bodies.indexOf(body);

        if (i !== -1)
            this.#bodies.splice(i, 1);

        const j = this.#pending.findIndex(([, b]) => b === body);

        if (j !== -1)
            this.#pending.splice(j, 1);

        this.#dispatchIfIdle(); // Its contacts' ends, now it's gone
    }

    // PhysicsEntity: shape was put on body (already in body.shapes)
    _addShape(shape)
    {
        if (shape.body !== null && shape.body.isAdded === true)
            this.#createProxy(shape, shape.body);
    }

    // PhysicsEntity: shape is coming off its body (still in body.shapes): its pairs and box go
    _removeShape(shape)
    {
        if (shape.proxy === null)
            return;

        const body = shape.body;
        ++this.#holds;

        try
        {
            for (const pair of body.pairs.slice())
            {
                if (pair.shapeA === shape || pair.shapeB === shape)
                    this.#destroyPair(pair);
            }

            this.#broadPhase.destroyProxy(shape.proxy);
            shape.proxy = null;
        }
        finally
        {
            --this.#holds;
        }
    }

    // PhysicsEntity, once a change is complete (a shape removed): hands out any events it made, unless an update() is running
    _dispatchEvents() { this.#dispatchIfIdle(); }

    // PhysicsShape.setOptions(): shape's filter changed: its pairs are checked again, and its box looked at for new ones, at the next step (Fixture.refilter())
    _refilter(shape)
    {
        if (shape.body === null || shape.body.isAdded === false)
            return;

        for (const pair of shape.body.pairs)
        {
            if (pair.shapeA === shape || pair.shapeB === shape)
                pair.needsFilter = true;
        }

        if (shape.proxy !== null)
            this.#broadPhase.touchProxy(shape.proxy);
    }

    // PhysicsBody.rebuildShapes(): the shapes changed size, so the body's pairs start over and its boxes are made again
    _onShapesRebuilt(body)
    {
        if (body.isAdded === false)
            return;

        this.#detachCollision(body);
        this.#attachCollision(body);
        this.#dispatchIfIdle();
    }

    // Tests: the live contact pairs, in the order made
    _getPairs() { return this.#pairs.filter((pair) => pair.isAlive === true); }

    // Tests: the broad-phase
    _getBroadPhase() { return this.#broadPhase; }

    // *** Internal Methods ***

    #run(dt)
    {
        const bodies = this.#bodies;

        // What the app moved: parents moving kinematic and static children, scale changes
        for (const body of bodies)
        {
            if (body.isAdded === true)
                body.entity._readMoves();
        }

        // Bodies placed since the last update (teleports, re-placed static bodies, kinematic targets reached): their boxes follow
        for (const body of bodies)
        {
            if (body.isAdded === true && body.needsSync === true)
            {
                this.#synchronizeShapes(body, body, false);
                body.needsSync = false;
                this.#findPairs = true;
            }
        }

        // How many steps this frame
        const h = this.#step;
        let n = 0;

        this.#accumulator += dt;

        while (n < this.#maxSteps && this.#accumulator >= h * (1.0 - PhysicsBatcher.#kStepEpsilon))
        {
            this.#accumulator -= h;
            ++n;
        }

        if (this.#accumulator >= h)
            this.#accumulator -= Math.floor(this.#accumulator / h) * h; // Past the cap: dropped

        if (this.#accumulator < 0.0)
            this.#accumulator = 0.0;

        this.#lastSteps = n;

        // Forces: this frame's force x dt (plus any held from frames with no steps) spread over the steps
        for (const body of bodies)
        {
            if (body.isAdded === false || body.isDynamic() === false)
                continue;

            body.heldForce.x += body.force.x * dt;
            body.heldForce.y += body.force.y * dt;
            body.heldTorque += body.torque * dt;
            body.force.setXY(0.0, 0.0);
            body.torque = 0.0;

            if (n > 0)
            {
                const per = 1.0 / (n * h);
                body.stepForce.setXY(body.heldForce.x * per, body.heldForce.y * per);
                body.stepTorque = body.heldTorque * per;
                body.heldForce.setXY(0.0, 0.0);
                body.heldTorque = 0.0;
            }
        }

        // Kinematic bodies moved by their Entities: the velocity that gets there over the steps
        if (n > 0)
        {
            const per = 1.0 / (n * h);

            for (const body of bodies)
            {
                if (body.isAdded === true && body.hasTarget === true)
                {
                    body.v.setXY((body.targetX - body.c.x) * per, (body.targetY - body.c.y) * per);
                    const turn = body.targetA - body.a;
                    body.w = Math.atan2(Math.sin(turn), Math.cos(turn)) * per; // The shorter way round
                    body.awake = true;
                }
            }
        }

        for (let i = 0; i < n; ++i)
            this.#stepOnce(h);

        if (n > 0)
        {
            for (const body of bodies)
            {
                if (body.isAdded === false)
                    continue;

                body.stepForce.setXY(0.0, 0.0);
                body.stepTorque = 0.0;

                if (body.hasTarget === true)
                {
                    // There: exactly where the Entity put it, at its own velocity again
                    body.setPose(body.targetX, body.targetY, body.targetA);
                    body.v.setXY(body.ownVX, body.ownVY);
                    body.w = body.ownW;
                    body.hasTarget = false;
                }
            }
        }

        // The contact events, in the order they happened
        this.#dispatchEvents();

        this.#alpha = this.#accumulator / h;

        // Each moving body's blended pose to its Entity
        for (const body of bodies)
        {
            if (body.isAdded === true && body.isStatic() === false && body.hasTarget === false)
                body.entity._writeBlendedPose(this.#alpha);
        }
    }

    // One step of h seconds, in World.step()'s order: new pairs, the pairs checked, then Box2D's island integration (no solver yet), the boxes moved, and new pairs
    #stepOnce(h)
    {
        const gx = this.#gravity.x;
        const gy = this.#gravity.y;
        const tol = this.#tolerances;

        if (this.#findPairs === true)
        {
            this.#findNewPairs();
            this.#findPairs = false;
        }

        this.#updatePairs();

        for (const b of this.#bodies)
        {
            if (b.isAdded === false || b.type === PhysicsBodyType.kStatic)
                continue;

            b.prevX = b.p.x;
            b.prevY = b.p.y;
            b.prevA = b.a;

            if (b.awake === false)
                continue;

            b.c0.set(b.c);
            b.a0 = b.a;

            let vx = b.v.x;
            let vy = b.v.y;
            let w = b.w;

            if (b.type === PhysicsBodyType.kDynamic)
            {
                const hg = h * b.gravityScale;
                vx += hg * gx;
                vy += hg * gy;

                const hm = h * b.invMass;
                vx += hm * b.stepForce.x;
                vy += hm * b.stepForce.y;
                w += h * b.invI * b.stepTorque;

                const ld = 1.0 / (1.0 + (h * b.linearDamping));
                vx = ld * vx;
                vy = ld * vy;
                w *= 1.0 / (1.0 + (h * b.angularDamping));
            }

            // Box2D's limits on one step's movement
            const tx = h * vx;
            const ty = h * vy;
            const t2 = (tx * tx) + (ty * ty);

            if (t2 > tol.maxTranslationSquared)
            {
                const ratio = tol.maxTranslation / Math.sqrt(t2);
                vx *= ratio;
                vy *= ratio;
            }

            const r = h * w;

            if (r * r > tol.maxRotationSquared)
                w *= tol.maxRotation / Math.abs(r);

            b.c.x += h * vx;
            b.c.y += h * vy;
            b.a += h * w;
            b.v.setXY(vx, vy);
            b.w = w;
            b.synchronizeTransform();
        }

        // The moved bodies' boxes follow, over the whole step (Body.synchronizeFixtures())
        for (const b of this.#bodies)
        {
            if (b.isAdded === true && b.type !== PhysicsBodyType.kStatic && b.awake === true)
                this.#synchronizeShapes(b, this.#sweepStart(b), true);
        }

        this.#findNewPairs();
    }

    // *** Collision ***

    // body's shapes into the broad-phase (it was just added)
    #attachCollision(body)
    {
        for (const shape of body.shapes)
            this.#createProxy(shape, body);

        body.needsSync = false;
    }

    // body's pairs and boxes out (it's being removed, or its shapes rebuilt); the end events wait for the caller to finish
    #detachCollision(body)
    {
        ++this.#holds;

        try
        {
            for (const pair of body.pairs.slice())
                this.#destroyPair(pair);

            for (const shape of body.shapes)
            {
                if (shape.proxy !== null)
                {
                    this.#broadPhase.destroyProxy(shape.proxy);
                    shape.proxy = null;
                }
            }
        }
        finally
        {
            --this.#holds;
        }
    }

    #createProxy(shape, body)
    {
        const a = this.#aabb1;

        shape.computeAABB(a, body);
        shape.proxy = this.#broadPhase.createProxy(shape, a.minX, a.minY, a.maxX, a.maxY);
        this.#findPairs = true;
    }

    // body's boxes around its shapes from pose xf1 to its pose now (Fixture.synchronize()); swept: xf1 is where the step started
    #synchronizeShapes(body, xf1, swept)
    {
        const a1 = this.#aabb1;
        const a2 = this.#aabb2;
        const dx = swept ? body.p.x - xf1.p.x : 0.0;
        const dy = swept ? body.p.y - xf1.p.y : 0.0;

        for (const shape of body.shapes)
        {
            if (shape.proxy === null)
                continue;

            shape.computeAABB(a1, xf1);
            shape.computeAABB(a2, body);
            this.#broadPhase.moveProxy(shape.proxy, Math.min(a1.minX, a2.minX), Math.min(a1.minY, a2.minY),
                                       Math.max(a2.maxX, a1.maxX), Math.max(a2.maxY, a1.maxY), dx, dy);
        }
    }

    // Pairs for boxes that newly overlap (World.findNewContacts())
    #findNewPairs()
    {
        this.#broadPhase.updatePairs(this.#onNewPair);
    }

    // A pair for shapes a and b (a's proxy the older), unless they're on one body, already paired, or can't collide (World.createContact())
    #addPair(a, b)
    {
        const bodyA = a.body;
        const bodyB = b.body;

        if (bodyA === bodyB)
            return;

        const fewer = (bodyA.pairs.length < bodyB.pairs.length) ? bodyA.pairs : bodyB.pairs;

        for (const pair of fewer)
        {
            if ((pair.shapeA === a && pair.shapeB === b) || (pair.shapeA === b && pair.shapeB === a))
                return;
        }

        if (bodyA.type !== PhysicsBodyType.kDynamic && bodyB.type !== PhysicsBodyType.kDynamic)
            return; // Body.shouldCollide(): one must be dynamic

        if (b._shouldCollide(a) === false)
            return; // The filters

        // A polygon is A against a circle (Contact.create()'s registered order)
        const swap = (a.getType() === PhysicsShapeType.kCircle && b.getType() === PhysicsShapeType.kPolygon);
        const pair = swap ? new PhysicsContactPair(b, a) : new PhysicsContactPair(a, b);

        this.#pairs.push(pair);
        bodyA.pairs.push(pair);
        bodyB.pairs.push(pair);
    }

    // Drops pair (Contact.destroy()): a touching one ends, and one with points wakes its bodies
    #destroyPair(pair)
    {
        if (pair.isTouching === true)
        {
            pair.isTouching = false;
            this.#queueEvent(pair, false);
        }

        if (pair.manifold.pointCount > 0 && pair.isSensor() === false)
        {
            pair.bodyA.setAwake(true);
            pair.bodyB.setAwake(true);
        }

        pair.isAlive = false;

        for (const body of [pair.bodyA, pair.bodyB])
        {
            const i = body.pairs.indexOf(pair);

            if (i !== -1)
                body.pairs.splice(i, 1);
        }
    }

    // *** Contact Events ***

    // A begin (isBegin) or end for pair, with a copy of its points as they are now
    #queueEvent(pair, isBegin)
    {
        const event = (this.#eventPool.length > 0) ? this.#eventPool.pop() :
                      { isBegin: true, shapeA: null, shapeB: null, bodyA: null, bodyB: null, manifold: new PhysicsManifold(), isSensor: false };

        event.isBegin = isBegin;
        event.shapeA = pair.shapeA;
        event.shapeB = pair.shapeB;
        event.bodyA = pair.bodyA;
        event.bodyB = pair.bodyB;
        event.isSensor = pair.isSensor();
        event.manifold.set(pair.manifold);

        if (isBegin === false)
            event.manifold.pointCount = 0; // Parted, or removed

        this.#events.push(event);
    }

    // Outside update() (and once whatever queued them is done), events go out at once
    #dispatchIfIdle()
    {
        if (this.#passes === 0 && this.#holds === 0)
            this.#dispatchEvents();
    }

    // Each queued event to both entities, A's first, in order; events queued by a handler go out in the same pass
    #dispatchEvents()
    {
        if (this.#dispatching === true || this.#events.length === 0)
            return;

        this.#dispatching = true;
        const contact = this.#contact;

        try
        {
            while (this.#events.length > 0)
            {
                const batch = this.#events;
                this.#events = [];

                try
                {
                    for (const event of batch)
                    {
                        const a = event.bodyA.entity;
                        const b = event.bodyB.entity;

                        contact._set(event, true);

                        if (event.isBegin === true)
                            a._onContactBegin(b, contact);
                        else
                            a._onContactEnd(b, contact);

                        contact._set(event, false);

                        if (event.isBegin === true)
                            b._onContactBegin(a, contact);
                        else
                            b._onContactEnd(a, contact);
                    }
                }
                finally
                {
                    contact._clear();

                    for (const event of batch)
                    {
                        event.shapeA = event.shapeB = event.bodyA = event.bodyB = null;
                        this.#eventPool.push(event);
                    }
                }
            }
        }
        finally
        {
            this.#dispatching = false;
        }
    }

    // Each pair checked at the bodies' poses (World.updateContacts()); dropped pairs leave the list
    #updatePairs()
    {
        const pairs = this.#pairs;
        const tol = this.#tolerances;
        let n = 0;

        for (let i = 0; i < pairs.length; ++i)
        {
            const pair = pairs[i];

            if (pair.isAlive === false)
                continue;

            // A filter changed
            if (pair.needsFilter === true)
            {
                if (pair.shapeB._shouldCollide(pair.shapeA) === false)
                {
                    this.#destroyPair(pair);
                    continue;
                }

                pair.needsFilter = false;
            }

            const a = pair.bodyA;
            const b = pair.bodyB;
            const activeA = (a.awake === true && a.type !== PhysicsBodyType.kStatic);
            const activeB = (b.awake === true && b.type !== PhysicsBodyType.kStatic);

            if (activeA === true || activeB === true)
            {
                if (pair.shapeA.proxy.overlaps(pair.shapeB.proxy) === false)
                {
                    this.#destroyPair(pair);
                    continue;
                }

                const wasTouching = pair.isTouching;

                if (pair.update(tol) !== wasTouching)
                {
                    // Sensors never wake bodies
                    if (pair.isSensor() === false)
                    {
                        a.setAwake(true);
                        b.setAwake(true);
                    }

                    this.#queueEvent(pair, pair.isTouching);
                }
            }

            pairs[n++] = pair;
        }

        pairs.length = n;
    }

    // body's pose where its last step started (Sweep.getTransform(xf, 0)), into the scratch pose, which is returned
    #sweepStart(body)
    {
        const xf = this.#xf0;
        const lc = body.localCenter;

        xf.qs = Math.sin(body.a0);
        xf.qc = Math.cos(body.a0);
        xf.p.setXY(body.c0.x - ((xf.qc * lc.x) - (xf.qs * lc.y)), body.c0.y - ((xf.qs * lc.x) + (xf.qc * lc.y)));
            return xf;
    }

    #applyPending()
    {
        const pending = this.#pending;

        if (pending.length === 0)
            return;

        this.#pending = [];

        for (const [isAdd, body] of pending)
        {
            if (isAdd === true)
            {
                if (body.batcher === this && body.entity._hasBody(body) === true && this.#bodies.includes(body) === false)
                {
                    this.#bodies.push(body);
                    body.isAdded = true;
                    this.#attachCollision(body);
                }
            }
            else
            {
                const i = this.#bodies.indexOf(body);

                if (i !== -1)
                    this.#bodies.splice(i, 1);
            }
        }
    }

    #detach(body)
    {
        body.isAdded = false;
        body.batcher = null;
        body.entity._onBatcherUnloaded(body);
    }

    // *** Debug Drawing ***

    // Every body's shapes, at their Entities' drawn transforms
    #submitShapes(batcher, layer)
    {
        const touching = this.#debugTouching;
        let count = 0;

        touching.clear();

        for (const pair of this.#pairs)
        {
            if (pair.isAlive === true && pair.isTouching === true)
            {
                touching.add(pair.shapeA);
                touching.add(pair.shapeB);
            }
        }

        for (const body of this.#bodies)
        {
            if (body.isAdded === false)
                continue;

            const bodyColor = (body.isStatic() === true) ? PhysicsBatcher.kStaticColor :
                              (body.awake === false) ? PhysicsBatcher.kSleepingColor :
                              (body.isKinematic() === true) ? PhysicsBatcher.kKinematicColor : PhysicsBatcher.kDynamicColor;
            const t = body.entity.getWorldTransform();
            const x = t.getX(), y = t.getY();
            const s = Math.sin(t.getRotation()), c = Math.cos(t.getRotation());
            const toX = (px, py) => x + (c * px) - (s * py);
            const toY = (px, py) => y + (s * px) + (c * py);

            for (const shape of body.shapes)
            {
                const color = (touching.has(shape) === true) ? PhysicsBatcher.kTouchingColor :
                              (shape.isSensor() === true) ? PhysicsBatcher.kSensorColor : bodyColor;

                if (shape instanceof PhysicsPolygon)
                {
                    const v = shape.vertices;

                    for (let i = 0; i < shape.count; ++i)
                    {
                        const a = v[i], b = v[(i + 1) % shape.count];
                        this.#submitLine(batcher, toX(a.x, a.y), toY(a.x, a.y), toX(b.x, b.y), toY(b.x, b.y), layer, color);
                    }

                    count += shape.count;
                }
                else if (shape instanceof PhysicsCircle)
                {
                    const n = PhysicsDefines.kCircleDebugSegments;
                    const cx = shape.center.x, cy = shape.center.y, r = shape.radius;

                    for (let i = 0; i < n; ++i)
                    {
                        const a0 = (i / n) * MathDefines.kTwoPi;
                        const a1 = ((i + 1) / n) * MathDefines.kTwoPi;
                        const ax = cx + (r * Math.cos(a0)), ay = cy + (r * Math.sin(a0));
                        const bx = cx + (r * Math.cos(a1)), by = cy + (r * Math.sin(a1));
                        this.#submitLine(batcher, toX(ax, ay), toY(ax, ay), toX(bx, by), toY(bx, by), layer, color);
                    }

                    this.#submitLine(batcher, toX(cx, cy), toY(cx, cy), toX(cx + r, cy), toY(cx + r, cy), layer, color);
                    count += n + 1;
                }
            }
        }

        return count;
    }

    // Each touching pair's points, placed by the Entities' drawn transforms (so they sit on the drawn shapes)
    #submitContacts(batcher, layer)
    {
        const world = this.#debugWorld;
        const xfA = this.#debugXfA;
        const xfB = this.#debugXfB;
        const dot = PhysicsBatcher.#kDotSize;
        const length = PhysicsBatcher.#kNormalLength;
        const color = PhysicsBatcher.kContactColor;
        let count = 0;

        for (const pair of this.#pairs)
        {
            if (pair.isAlive === false || pair.isTouching === false || pair.manifold.pointCount === 0)
                continue;

            PhysicsBatcher.#drawnPose(pair.bodyA, xfA);
            PhysicsBatcher.#drawnPose(pair.bodyB, xfB);
            pair.manifold.getWorldManifold(world, xfA, pair.shapeA.radius, xfB, pair.shapeB.radius);

            for (let i = 0; i < world.pointCount; ++i)
            {
                const p = world.points[i];
                this.#submitLine(batcher, p.x, p.y, p.x, p.y, layer, color, dot);
                this.#submitLine(batcher, p.x, p.y, p.x + (world.normal.x * length), p.y + (world.normal.y * length), layer, color);
                count += 2;
            }
        }

        return count;
    }

    // The broad-phase's fat boxes
    #submitBoxes(batcher, layer)
    {
        const color = PhysicsBatcher.kBoxColor;
        let count = 0;

        for (const p of this.#broadPhase.getProxies())
        {
            if (p.shape === null)
                continue;

            this.#submitLine(batcher, p.minX, p.minY, p.maxX, p.minY, layer, color);
            this.#submitLine(batcher, p.maxX, p.minY, p.maxX, p.maxY, layer, color);
            this.#submitLine(batcher, p.maxX, p.maxY, p.minX, p.maxY, layer, color);
            this.#submitLine(batcher, p.minX, p.maxY, p.minX, p.minY, layer, color);
            count += 4;
        }

        return count;
    }

    // body's Entity's drawn (blended) world pose, into xf ({ p, qs, qc })
    static #drawnPose(body, xf)
    {
        const t = body.entity.getWorldTransform();

        xf.p.setXY(t.getX(), t.getY());
        xf.qs = Math.sin(t.getRotation());
        xf.qc = Math.cos(t.getRotation());
    }

    #buildDebugLine()
    {
        let line = new Rect2D();

        if (line.load(TextureManager.getWhiteTexture(), 1, 1) === false)
        {
            console.error("PhysicsBatcher.submitDebug() couldn't build its line model (after WGLV.init())");
                return false;
        }

        line.setAlignment(Alignment.kMiddleCenter);
        this.#debugLine = line;

        if (PhysicsBatcher.#kDebugAt === null)
            PhysicsBatcher.#kDebugAt = new Transform2D();

        return true;
    }

    // The line model stretched from (x1, y1) to (x2, y2), width wide (the debug line width by default); the same two points make a square dot
    #submitLine(batcher, x1, y1, x2, y2, layer, color, width = this.#debugLineWidth)
    {
        const dx = x2 - x1;
        const dy = y2 - y1;
        const length = Math.sqrt((dx * dx) + (dy * dy));
        const w = width;

        PhysicsBatcher.#kDebugAt.set((x1 + x2) * 0.5, (y1 + y2) * 0.5, length + w, w, Math.atan2(dy, dx));
        batcher.submit(this.#debugLine, PhysicsBatcher.#kDebugAt, layer, null, color);
    }
}
