"use strict";

/*
    Physics solver - The pushes between touching bodies (sequential impulses
    with warm starting, friction and bounce), solved one island at a time.
    Internal to js/physics: the PhysicsBatcher runs it once per step, and its
    fields are plain (as a port's runtime data is).

    Ported from Planck.js 1.5.1 (MIT, Copyright (c) Erin Catto, Ali Shakiba),
    itself a port of Box2D: Solver.solveWorld() / solveIsland() and Contact's
    initConstraint(), initVelocityConstraint(), warmStartConstraint(),
    solveVelocityConstraint() (with the two-point block solver),
    storeConstraintImpulses() and solvePositionConstraint(). Each line keeps Box2D's order of operations, so
    the results match Planck's to the last bit.

    Islands: bodies joined by touching (non-sensor, enabled) contacts. Box2D's
    lists keep the newest first, so islands are seeded from the newest body
    and each body's contacts are walked newest first, as Box2D's are; the
    order contacts are solved in changes the result, and this keeps it
    Box2D's. Static bodies join islands but don't join them together.

    A step (PhysicsBatcher):
        1. each awake body's velocity: gravity, forces, damping;
        2. each contact: its points' arms, masses and bounce, then last step's
           pushes applied again (warm starting, scaled by the step ratio);
        3. velocity iterations: friction, then the push along the normal;
        4. each point's pushes kept for the next step, by contact id;
        5. each body moved by its velocity (Box2D's limits on one step);
        6. position iterations: overlaps pushed apart (Baumgarte), stopping
           early once they're all within 3 x linearSlop;
        7. post-solve: each contact to the batcher, with its pushes;
        8. sleeping: once every moving body in the island has been still
           (under the sleep tolerances) for timeToSleep, and step 6 finished
           early, the whole island falls asleep. A body with allowSleep false
           keeps its island awake.

    Friction mixes as sqrt(frictionA * frictionB), bounce as the larger
    restitution, set when the pair is made (and when a shape's options change).
    Bounce only happens when the bodies close faster than velocityThreshold.
*/

/*
    PhysicsStep - One step's settings (Box2D's TimeStep). reset(dt) keeps the
    ratio of this step to the last one, which scales the carried-over pushes.
*/
class PhysicsStep
{
    constructor()
    {
        this.dt = 0.0;
        this.invDt = 0.0;
        this.invDt0 = 0.0;
        this.dtRatio = 1.0;
        this.velocityIterations = 0;
        this.positionIterations = 0;
        this.warmStarting = true;
        this.blockSolve = true;
        this.allowSleep = true;
    }

    reset(dt)
    {
        if (this.dt > 0.0)
            this.invDt0 = this.invDt;

        this.dt = dt;
        this.invDt = (dt === 0.0) ? 0.0 : 1.0 / dt;
        this.dtRatio = dt * this.invDt0;
    }
}

// One point of a PhysicsContactConstraint (Box2D's VelocityConstraintPoint)
class PhysicsConstraintPoint
{
    constructor()
    {
        this.rAx = 0.0;            // From A's center of mass to the point
        this.rAy = 0.0;
        this.rBx = 0.0;            // From B's
        this.rBy = 0.0;
        this.normalImpulse = 0.0;
        this.tangentImpulse = 0.0;
        this.normalMass = 0.0;
        this.tangentMass = 0.0;
        this.velocityBias = 0.0;   // The bounce
    }

    reset()
    {
        this.rAx = 0.0;
        this.rAy = 0.0;
        this.rBx = 0.0;
        this.rBy = 0.0;
        this.normalImpulse = 0.0;
        this.tangentImpulse = 0.0;
        this.normalMass = 0.0;
        this.tangentMass = 0.0;
        this.velocityBias = 0.0;
    }
}

/*
    PhysicsContactConstraint - A touching pair as the solver sees it for one
    step (Box2D's Contact v_ fields). The solver keeps a pool of them.
*/
class PhysicsContactConstraint
{
    constructor()
    {
        this.pair = null;
        this.bodyA = null;
        this.bodyB = null;
        this.points = [new PhysicsConstraintPoint(), new PhysicsConstraintPoint()];
        this.pointCount = 0;
        this.normalX = 0.0;
        this.normalY = 0.0;
        this.friction = 0.0;
        this.restitution = 0.0;
        this.tangentSpeed = 0.0;
        this.invMassA = 0.0;
        this.invMassB = 0.0;
        this.invIA = 0.0;
        this.invIB = 0.0;
        this.radiusA = 0.0;
        this.radiusB = 0.0;

        // For position correction (Box2D's p_ fields): the manifold as it was when the step began, in the bodies' own spaces
        this.type = PhysicsManifoldType.kNone;
        this.positionPointCount = 0;     // The manifold's (the block solver can drop pointCount to 1; this keeps both)
        this.localCenterAX = 0.0;
        this.localCenterAY = 0.0;
        this.localCenterBX = 0.0;
        this.localCenterBY = 0.0;
        this.localNormalX = 0.0;
        this.localNormalY = 0.0;
        this.localPointX = 0.0;
        this.localPointY = 0.0;
        this.localPointsX = [0.0, 0.0];
        this.localPointsY = [0.0, 0.0];

        // The block solver's K matrix (ex = (k11, k12), ey = (k12, k22)) and its inverse
        this.k11 = 0.0;
        this.k12 = 0.0;
        this.k22 = 0.0;
        this.nmExX = 0.0;
        this.nmExY = 0.0;
        this.nmEyX = 0.0;
        this.nmEyY = 0.0;
    }
}

class PhysicsSolver
{
    static #kMaxConditionNumber = 1000.0;

    // The batcher's post-solve call, (pair, constraint) => void, or null
    postSolve = null;

    #tolerances;
    #stack;          // The island walk's
    #bodies;         // This island's bodies, in the order walked
    #pairs;          // This island's contact pairs, in the order walked
    #constraints;    // Pool: #constraints[i] is #pairs[i]'s
    #world;          // Scratch world manifold
    #xfA;            // Scratch poses
    #xfB;

    constructor(tolerances)
    {
        this.#tolerances = tolerances;
        this.#stack = [];
        this.#bodies = [];
        this.#pairs = [];
        this.#constraints = [];
        this.#world = PhysicsManifold.makeWorld();
        this.#xfA = { p: new Vector2(), qs: 0.0, qc: 1.0 };
        this.#xfB = { p: new Vector2(), qs: 0.0, qc: 1.0 };
    }

    /*
        Solves every island of awake bodies for one step (Solver.solveWorld()).
        bodies: the batcher's, in the order added; pairs: its contact pairs.
        Afterwards each moving body solved has islandFlag true (static ones are
        cleared), so the batcher knows whose boxes to move. solveContacts false
        (tests only) leaves contacts out: each body moves alone.
    */
    solveWorld(bodies, pairs, step, gravity, solveContacts = true)
    {
        for (const b of bodies)
            b.islandFlag = false;

        for (const pair of pairs)
            pair.islandFlag = false;

        const stack = this.#stack;

        // Seeds newest first, as Box2D's body list is
        for (let s = bodies.length - 1; s >= 0; --s)
        {
            const seed = bodies[s];

            if (seed.islandFlag === true || seed.isAdded === false || seed.awake === false || seed.type === PhysicsBodyType.kStatic)
                continue;

            this.#bodies.length = 0;
            this.#pairs.length = 0;
            stack.length = 0;
            stack.push(seed);
            seed.islandFlag = true;

            while (stack.length > 0)
            {
                const b = stack.pop();
                this.#bodies.push(b);
                b.awake = true;

                // Islands don't spread through static bodies
                if (b.type === PhysicsBodyType.kStatic || solveContacts === false)
                    continue;

                // Its contacts, newest first
                const list = b.pairs;

                for (let i = list.length - 1; i >= 0; --i)
                {
                    const pair = list[i];

                    if (pair.islandFlag === true || pair.isEnabled === false || pair.isTouching === false || pair.isSensor() === true)
                        continue;

                    this.#pairs.push(pair);
                    pair.islandFlag = true;

                    const other = pair.getOther(b);

                    if (other.islandFlag === true)
                        continue;

                    stack.push(other);
                    other.islandFlag = true;
                }
            }

            this.#solveIsland(step, gravity);

            // Static bodies can join other islands
            for (const b of this.#bodies)
            {
                if (b.type === PhysicsBodyType.kStatic)
                    b.islandFlag = false;
            }
        }

        this.#bodies.length = 0;
        this.#pairs.length = 0;
    }

    // *** Internal Methods ***

    // One island (Solver.solveIsland())
    #solveIsland(step, gravity)
    {
        const h = step.dt;
        const bodies = this.#bodies;
        const pairs = this.#pairs;
        const constraints = this.#constraints;
        const tol = this.#tolerances;

        // Velocities: gravity, forces, damping
        for (const b of bodies)
        {
            b.c0.set(b.c);
            b.a0 = b.a;

            if (b.type === PhysicsBodyType.kDynamic)
            {
                const hg = h * b.gravityScale;
                b.v.x += hg * gravity.x;
                b.v.y += hg * gravity.y;

                const hm = h * b.invMass;
                b.v.x += hm * b.stepForce.x;
                b.v.y += hm * b.stepForce.y;
                b.w += h * b.invI * b.stepTorque;

                const ld = 1.0 / (1.0 + (h * b.linearDamping));
                b.v.x = ld * b.v.x;
                b.v.y = ld * b.v.y;
                b.w *= 1.0 / (1.0 + (h * b.angularDamping));
            }
        }

        // The contacts
        while (constraints.length < pairs.length)
            constraints.push(new PhysicsContactConstraint());

        for (let i = 0; i < pairs.length; ++i)
            this.#initConstraint(constraints[i], pairs[i], step);

        for (let i = 0; i < pairs.length; ++i)
            this.#initVelocityConstraint(constraints[i], step);

        if (step.warmStarting === true)
        {
            for (let i = 0; i < pairs.length; ++i)
                PhysicsSolver.#warmStart(constraints[i]);
        }

        for (let it = 0; it < step.velocityIterations; ++it)
        {
            for (let i = 0; i < pairs.length; ++i)
                PhysicsSolver.#solveVelocity(constraints[i], step);
        }

        for (let i = 0; i < pairs.length; ++i)
            PhysicsSolver.#storeImpulses(constraints[i]);

        // Positions, with Box2D's limits on one step's movement
        for (const b of bodies)
        {
            let vx = b.v.x;
            let vy = b.v.y;
            let w = b.w;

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
        }

        // Position correction: the overlaps pushed apart, until they're within 3 x linearSlop (or the iterations run out)
        let positionSolved = false;

        for (let it = 0; it < step.positionIterations; ++it)
        {
            let minSeparation = 0.0;

            for (let i = 0; i < pairs.length; ++i)
                minSeparation = Math.min(minSeparation, this.#solvePosition(constraints[i]));

            if (minSeparation >= -3.0 * tol.linearSlop)
            {
                positionSolved = true;
                break;
            }
        }

        for (const b of bodies)
            b.synchronizeTransform();

        // Post-solve (Solver.postSolveIsland()): each contact, with the pushes just solved
        if (this.postSolve !== null)
        {
            for (let i = 0; i < pairs.length; ++i)
            {
                if (pairs[i].isAlive === true)
                    this.postSolve(pairs[i], constraints[i]);
            }
        }

        for (let i = 0; i < pairs.length; ++i)
            constraints[i].pair = constraints[i].bodyA = constraints[i].bodyB = null;

        // Sleeping: the whole island, once every moving body in it has been still for timeToSleep and its positions were solved
        if (step.allowSleep === true)
        {
            const linTolSqr = tol.linearSleepToleranceSquared;
            const angTolSqr = tol.angularSleepToleranceSquared;
            let minSleepTime = Infinity;

            for (const b of bodies)
            {
                if (b.type === PhysicsBodyType.kStatic)
                    continue;

                if (b.allowSleep === false || b.w * b.w > angTolSqr || (b.v.x * b.v.x + b.v.y * b.v.y) > linTolSqr)
                {
                    b.sleepTime = 0.0;
                    minSleepTime = 0.0;
                }
                else
                {
                    b.sleepTime += h;
                    minSleepTime = Math.min(minSleepTime, b.sleepTime);
                }
            }

            if (minSleepTime >= tol.timeToSleep && positionSolved === true)
            {
                for (const b of bodies)
                    b.setAwake(false);
            }
        }
    }

    // Contact.initConstraint(): the masses, mix and carried-over pushes
    #initConstraint(cc, pair, step)
    {
        const bodyA = pair.bodyA;
        const bodyB = pair.bodyB;
        const manifold = pair.manifold;
        const pointCount = manifold.pointCount;

        cc.pair = pair;
        cc.bodyA = bodyA;
        cc.bodyB = bodyB;
        cc.invMassA = bodyA.invMass;
        cc.invMassB = bodyB.invMass;
        cc.invIA = bodyA.invI;
        cc.invIB = bodyB.invI;
        cc.friction = pair.friction;
        cc.restitution = pair.restitution;
        cc.tangentSpeed = pair.tangentSpeed;
        cc.pointCount = pointCount;
        cc.k11 = cc.k12 = cc.k22 = 0.0;
        cc.nmExX = cc.nmExY = cc.nmEyX = cc.nmEyY = 0.0;
        cc.radiusA = pair.shapeA.radius;
        cc.radiusB = pair.shapeB.radius;
        cc.localCenterAX = bodyA.localCenter.x;
        cc.localCenterAY = bodyA.localCenter.y;
        cc.localCenterBX = bodyB.localCenter.x;
        cc.localCenterBY = bodyB.localCenter.y;
        cc.type = manifold.type;
        cc.localNormalX = manifold.localNormal.x;
        cc.localNormalY = manifold.localNormal.y;
        cc.localPointX = manifold.localPoint.x;
        cc.localPointY = manifold.localPoint.y;
        cc.positionPointCount = pointCount;

        cc.points[0].reset();
        cc.points[1].reset();
        cc.localPointsX[0] = cc.localPointsY[0] = cc.localPointsX[1] = cc.localPointsY[1] = 0.0;

        for (let j = 0; j < pointCount; ++j)
        {
            const cp = manifold.points[j];
            const vcp = cc.points[j];

            if (step.warmStarting === true)
            {
                vcp.normalImpulse = step.dtRatio * cp.normalImpulse;
                vcp.tangentImpulse = step.dtRatio * cp.tangentImpulse;
            }

            cc.localPointsX[j] = cp.localPoint.x;
            cc.localPointsY[j] = cp.localPoint.y;
        }
    }

    /*
        Contact.solvePositionConstraint(): pushes the bodies apart along the
        normal, point by point, to within linearSlop (Baumgarte: a fifth of the
        overlap a step, at most maxLinearCorrection). Moves the centers and
        angles only. Returns the deepest separation found (negative: overlap).
    */
    #solvePosition(cc)
    {
        const tol = this.#tolerances;
        const bodyA = cc.bodyA;
        const bodyB = cc.bodyB;
        const mA = cc.invMassA, iA = cc.invIA;
        const mB = cc.invMassB, iB = cc.invIB;
        const lcAx = cc.localCenterAX, lcAy = cc.localCenterAY;
        const lcBx = cc.localCenterBX, lcBy = cc.localCenterBY;
        const baumgarte = tol.baumgarte;
        const linearSlop = tol.linearSlop;
        const maxLinearCorrection = tol.maxLinearCorrection;
        let cAx = bodyA.c.x, cAy = bodyA.c.y, aA = bodyA.a;
        let cBx = bodyB.c.x, cBy = bodyB.c.y, aB = bodyB.a;
        let minSeparation = 0.0;

        for (let j = 0; j < cc.positionPointCount; ++j)
        {
            // getTransform(): the poses from the centers and angles as they are now
            const qAc = Math.cos(aA), qAs = Math.sin(aA);
            const pAx = cAx - (qAc * lcAx - qAs * lcAy);
            const pAy = cAy - (qAs * lcAx + qAc * lcAy);
            const qBc = Math.cos(aB), qBs = Math.sin(aB);
            const pBx = cBx - (qBc * lcBx - qBs * lcBy);
            const pBy = cBy - (qBs * lcBx + qBc * lcBy);

            let nx, ny, px, py, separation;

            switch (cc.type)
            {
                case PhysicsManifoldType.kCircles:
                {
                    const ax = qAc * cc.localPointX - qAs * cc.localPointY + pAx;
                    const ay = qAs * cc.localPointX + qAc * cc.localPointY + pAy;
                    const bx = qBc * cc.localPointsX[0] - qBs * cc.localPointsY[0] + pBx;
                    const by = qBs * cc.localPointsX[0] + qBc * cc.localPointsY[0] + pBy;

                    nx = bx - ax;
                    ny = by - ay;

                    const length = Math.sqrt(nx * nx + ny * ny);

                    if (length > 0.0)
                    {
                        const invLength = 1.0 / length;
                        nx *= invLength;
                        ny *= invLength;
                    }

                    px = 0.5 * ax + 0.5 * bx;
                    py = 0.5 * ay + 0.5 * by;
                    separation = (bx * nx + by * ny) - (ax * nx + ay * ny) - cc.radiusA - cc.radiusB;
                    break;
                }

                case PhysicsManifoldType.kFaceA:
                {
                    nx = qAc * cc.localNormalX - qAs * cc.localNormalY;
                    ny = qAs * cc.localNormalX + qAc * cc.localNormalY;

                    const planeX = qAc * cc.localPointX - qAs * cc.localPointY + pAx;
                    const planeY = qAs * cc.localPointX + qAc * cc.localPointY + pAy;
                    const clipX = qBc * cc.localPointsX[j] - qBs * cc.localPointsY[j] + pBx;
                    const clipY = qBs * cc.localPointsX[j] + qBc * cc.localPointsY[j] + pBy;

                    separation = (clipX * nx + clipY * ny) - (planeX * nx + planeY * ny) - cc.radiusA - cc.radiusB;
                    px = clipX;
                    py = clipY;
                    break;
                }

                case PhysicsManifoldType.kFaceB:
                {
                    nx = qBc * cc.localNormalX - qBs * cc.localNormalY;
                    ny = qBs * cc.localNormalX + qBc * cc.localNormalY;

                    const planeX = qBc * cc.localPointX - qBs * cc.localPointY + pBx;
                    const planeY = qBs * cc.localPointX + qBc * cc.localPointY + pBy;
                    const clipX = qAc * cc.localPointsX[j] - qAs * cc.localPointsY[j] + pAx;
                    const clipY = qAs * cc.localPointsX[j] + qAc * cc.localPointsY[j] + pAy;

                    separation = (clipX * nx + clipY * ny) - (planeX * nx + planeY * ny) - cc.radiusA - cc.radiusB;
                    px = clipX;
                    py = clipY;
                    nx = -nx;   // From A to B
                    ny = -ny;
                    break;
                }

                default:
                    return minSeparation;
            }

            const rAx = px - cAx, rAy = py - cAy;
            const rBx = px - cBx, rBy = py - cBy;

            minSeparation = Math.min(minSeparation, separation);

            // Prevent large corrections, and allow some slop
            const C = PhysicsSolver.#clamp(baumgarte * (separation + linearSlop), -maxLinearCorrection, 0.0);
            const rnA = rAx * ny - rAy * nx;
            const rnB = rBx * ny - rBy * nx;
            const K = mA + mB + iA * rnA * rnA + iB * rnB * rnB;
            const impulse = (K > 0.0) ? -C / K : 0.0;
            const Px = impulse * nx;
            const Py = impulse * ny;

            cAx -= mA * Px;
            cAy -= mA * Py;
            aA -= iA * (rAx * Py - rAy * Px);
            cBx += mB * Px;
            cBy += mB * Py;
            aB += iB * (rBx * Py - rBy * Px);
        }

        bodyA.c.setXY(cAx, cAy);
        bodyA.a = aA;
        bodyB.c.setXY(cBx, cBy);
        bodyB.a = aB;
            return minSeparation;
    }

    // Contact.initVelocityConstraint(): each point's arms, masses and bounce, and the block solver's matrix
    #initVelocityConstraint(cc, step)
    {
        const bodyA = cc.bodyA;
        const bodyB = cc.bodyB;
        const mA = cc.invMassA;
        const mB = cc.invMassB;
        const iA = cc.invIA;
        const iB = cc.invIB;
        const cAx = bodyA.c.x, cAy = bodyA.c.y;
        const cBx = bodyB.c.x, cBy = bodyB.c.y;
        const vAx = bodyA.v.x, vAy = bodyA.v.y, wA = bodyA.w;
        const vBx = bodyB.v.x, vBy = bodyB.v.y, wB = bodyB.w;
        const xfA = PhysicsSolver.#poseOf(this.#xfA, bodyA);
        const xfB = PhysicsSolver.#poseOf(this.#xfB, bodyB);
        const world = this.#world;

        cc.pair.manifold.getWorldManifold(world, xfA, cc.radiusA, xfB, cc.radiusB);

        const nx = world.normal.x;
        const ny = world.normal.y;
        const tx = 1.0 * ny;         // crossVec2Num(normal, 1)
        const ty = -1.0 * nx;
        const threshold = this.#tolerances.velocityThreshold;

        cc.normalX = nx;
        cc.normalY = ny;

        for (let j = 0; j < cc.pointCount; ++j)
        {
            const vcp = cc.points[j];
            const wp = world.points[j];

            vcp.rAx = wp.x - cAx;
            vcp.rAy = wp.y - cAy;
            vcp.rBx = wp.x - cBx;
            vcp.rBy = wp.y - cBy;

            const rnA = (vcp.rAx * ny) - (vcp.rAy * nx);
            const rnB = (vcp.rBx * ny) - (vcp.rBy * nx);
            const kNormal = mA + mB + iA * rnA * rnA + iB * rnB * rnB;
            vcp.normalMass = (kNormal > 0.0) ? 1.0 / kNormal : 0.0;

            const rtA = (vcp.rAx * ty) - (vcp.rAy * tx);
            const rtB = (vcp.rBx * ty) - (vcp.rBy * tx);
            const kTangent = mA + mB + iA * rtA * rtA + iB * rtB * rtB;
            vcp.tangentMass = (kTangent > 0.0) ? 1.0 / kTangent : 0.0;

            // Bounce: from how fast they close along the normal
            vcp.velocityBias = 0.0;

            let vRel = 0.0;
            vRel += (nx * vBx) + (ny * vBy);
            vRel += (nx * (-wB * vcp.rBy)) + (ny * (wB * vcp.rBx));
            vRel -= (nx * vAx) + (ny * vAy);
            vRel -= (nx * (-wA * vcp.rAy)) + (ny * (wA * vcp.rAx));

            if (vRel < -threshold)
                vcp.velocityBias = -cc.restitution * vRel;
        }

        // Two points: solved together, unless the matrix is badly conditioned (then one point)
        if (cc.pointCount === 2 && step.blockSolve === true)
        {
            const vcp1 = cc.points[0];
            const vcp2 = cc.points[1];
            const rn1A = (vcp1.rAx * ny) - (vcp1.rAy * nx);
            const rn1B = (vcp1.rBx * ny) - (vcp1.rBy * nx);
            const rn2A = (vcp2.rAx * ny) - (vcp2.rAy * nx);
            const rn2B = (vcp2.rBx * ny) - (vcp2.rBy * nx);
            const k11 = mA + mB + iA * rn1A * rn1A + iB * rn1B * rn1B;
            const k22 = mA + mB + iA * rn2A * rn2A + iB * rn2B * rn2B;
            const k12 = mA + mB + iA * rn1A * rn2A + iB * rn1B * rn2B;

            if (k11 * k11 < PhysicsSolver.#kMaxConditionNumber * (k11 * k22 - k12 * k12))
            {
                cc.k11 = k11;
                cc.k12 = k12;
                cc.k22 = k22;

                let det = k11 * k22 - k12 * k12;

                if (det !== 0.0)
                    det = 1.0 / det;

                cc.nmExX = det * k22;
                cc.nmEyX = -det * k12;
                cc.nmExY = -det * k12;
                cc.nmEyY = det * k11;
            }
            else
            {
                cc.pointCount = 1;
            }
        }
    }

    // Contact.warmStartConstraint(): last step's pushes, applied again
    static #warmStart(cc)
    {
        const bodyA = cc.bodyA;
        const bodyB = cc.bodyB;
        const mA = cc.invMassA, iA = cc.invIA;
        const mB = cc.invMassB, iB = cc.invIB;
        let vAx = bodyA.v.x, vAy = bodyA.v.y, wA = bodyA.w;
        let vBx = bodyB.v.x, vBy = bodyB.v.y, wB = bodyB.w;
        const nx = cc.normalX, ny = cc.normalY;
        const tx = 1.0 * ny, ty = -1.0 * nx;

        for (let j = 0; j < cc.pointCount; ++j)
        {
            const vcp = cc.points[j];
            const Px = vcp.normalImpulse * nx + vcp.tangentImpulse * tx;
            const Py = vcp.normalImpulse * ny + vcp.tangentImpulse * ty;

            wA -= iA * ((vcp.rAx * Py) - (vcp.rAy * Px));
            vAx -= mA * Px;
            vAy -= mA * Py;
            wB += iB * ((vcp.rBx * Py) - (vcp.rBy * Px));
            vBx += mB * Px;
            vBy += mB * Py;
        }

        bodyA.v.setXY(vAx, vAy);
        bodyA.w = wA;
        bodyB.v.setXY(vBx, vBy);
        bodyB.w = wB;
    }

    // Contact.solveVelocityConstraint(): friction first, then the push along the normal (one point at a time, or both at once)
    static #solveVelocity(cc, step)
    {
        const bodyA = cc.bodyA;
        const bodyB = cc.bodyB;
        const mA = cc.invMassA, iA = cc.invIA;
        const mB = cc.invMassB, iB = cc.invIB;
        let vAx = bodyA.v.x, vAy = bodyA.v.y, wA = bodyA.w;
        let vBx = bodyB.v.x, vBy = bodyB.v.y, wB = bodyB.w;
        const nx = cc.normalX, ny = cc.normalY;
        const tx = 1.0 * ny, ty = -1.0 * nx;
        const friction = cc.friction;

        // Friction, limited by the push along the normal
        for (let j = 0; j < cc.pointCount; ++j)
        {
            const vcp = cc.points[j];
            const dvx = 0.0 + vBx + (-wB * vcp.rBy) - vAx - (-wA * vcp.rAy);
            const dvy = 0.0 + vBy + (wB * vcp.rBx) - vAy - (wA * vcp.rAx);
            const vt = ((dvx * tx) + (dvy * ty)) - cc.tangentSpeed;
            let lambda = vcp.tangentMass * -vt;
            const maxFriction = friction * vcp.normalImpulse;
            const newImpulse = PhysicsSolver.#clamp(vcp.tangentImpulse + lambda, -maxFriction, maxFriction);
            lambda = newImpulse - vcp.tangentImpulse;
            vcp.tangentImpulse = newImpulse;

            const Px = lambda * tx;
            const Py = lambda * ty;
            vAx -= mA * Px;
            vAy -= mA * Py;
            wA -= iA * ((vcp.rAx * Py) - (vcp.rAy * Px));
            vBx += mB * Px;
            vBy += mB * Py;
            wB += iB * ((vcp.rBx * Py) - (vcp.rBy * Px));
        }

        if (cc.pointCount === 1 || step.blockSolve === false)
        {
            for (let i = 0; i < cc.pointCount; ++i)
            {
                const vcp = cc.points[i];
                const dvx = 0.0 + vBx + (-wB * vcp.rBy) - vAx - (-wA * vcp.rAy);
                const dvy = 0.0 + vBy + (wB * vcp.rBx) - vAy - (wA * vcp.rAx);
                const vn = (dvx * nx) + (dvy * ny);
                let lambda = -vcp.normalMass * (vn - vcp.velocityBias);
                const newImpulse = Math.max(vcp.normalImpulse + lambda, 0.0);
                lambda = newImpulse - vcp.normalImpulse;
                vcp.normalImpulse = newImpulse;

                const Px = lambda * nx;
                const Py = lambda * ny;
                vAx -= mA * Px;
                vAy -= mA * Py;
                wA -= iA * ((vcp.rAx * Py) - (vcp.rAy * Px));
                vBx += mB * Px;
                vBy += mB * Py;
                wB += iB * ((vcp.rBx * Py) - (vcp.rBy * Px));
            }
        }
        else
        {
            /*
                Box2D's block solver: both points' pushes x at once, from the
                linear complementarity problem vn = K x + b, x >= 0, vn >= 0,
                x . vn = 0, trying in turn: both pushing, only the first, only
                the second, neither. The change x - a (a: the pushes so far)
                is applied.
            */
            const vcp1 = cc.points[0];
            const vcp2 = cc.points[1];
            const ax = vcp1.normalImpulse;
            const ay = vcp2.normalImpulse;

            const dv1x = 0.0 + vBx + (-wB * vcp1.rBy) - vAx - (-wA * vcp1.rAy);
            const dv1y = 0.0 + vBy + (wB * vcp1.rBx) - vAy - (wA * vcp1.rAx);
            const dv2x = 0.0 + vBx + (-wB * vcp2.rBy) - vAx - (-wA * vcp2.rAy);
            const dv2y = 0.0 + vBy + (wB * vcp2.rBx) - vAy - (wA * vcp2.rAx);
            let vn1 = (dv1x * nx) + (dv1y * ny);
            let vn2 = (dv2x * nx) + (dv2y * ny);

            let bx = vn1 - vcp1.velocityBias;
            let by = vn2 - vcp2.velocityBias;
            bx -= cc.k11 * ax + cc.k12 * ay;
            by -= cc.k12 * ax + cc.k22 * ay;

            let xx = 0.0;
            let xy = 0.0;
            let found = false;

            // Both pushing: x = -inverse(K) b
            xx = -(cc.nmExX * bx + cc.nmEyX * by);
            xy = -(cc.nmExY * bx + cc.nmEyY * by);

            if (xx >= 0.0 && xy >= 0.0)
                found = true;

            // Only the first: vn1 = 0, x2 = 0
            if (found === false)
            {
                xx = -vcp1.normalMass * bx;
                xy = 0.0;
                vn1 = 0.0;
                vn2 = cc.k12 * xx + by;

                if (xx >= 0.0 && vn2 >= 0.0)
                    found = true;
            }

            // Only the second: x1 = 0, vn2 = 0
            if (found === false)
            {
                xx = 0.0;
                xy = -vcp2.normalMass * by;
                vn1 = cc.k12 * xy + bx;
                vn2 = 0.0;

                if (xy >= 0.0 && vn1 >= 0.0)
                    found = true;
            }

            // Neither: x = 0, vn = b
            if (found === false)
            {
                xx = 0.0;
                xy = 0.0;
                vn1 = bx;
                vn2 = by;

                if (vn1 >= 0.0 && vn2 >= 0.0)
                    found = true;
            }

            // No solution: left as it was (Box2D's)
            if (found === true)
            {
                const dx = xx - ax;
                const dy = xy - ay;
                const P1x = dx * nx, P1y = dx * ny;
                const P2x = dy * nx, P2y = dy * ny;

                vAx = -mA * P1x + -mA * P2x + 1.0 * vAx;
                vAy = -mA * P1y + -mA * P2y + 1.0 * vAy;
                wA -= iA * (((vcp1.rAx * P1y) - (vcp1.rAy * P1x)) + ((vcp2.rAx * P2y) - (vcp2.rAy * P2x)));
                vBx = mB * P1x + mB * P2x + 1.0 * vBx;
                vBy = mB * P1y + mB * P2y + 1.0 * vBy;
                wB += iB * (((vcp1.rBx * P1y) - (vcp1.rBy * P1x)) + ((vcp2.rBx * P2y) - (vcp2.rBy * P2x)));

                vcp1.normalImpulse = xx;
                vcp2.normalImpulse = xy;
            }
        }

        bodyA.v.setXY(vAx, vAy);
        bodyA.w = wA;
        bodyB.v.setXY(vBx, vBy);
        bodyB.w = wB;
    }

    // Contact.storeConstraintImpulses(): each point's pushes back into the manifold, for next step's warm start
    static #storeImpulses(cc)
    {
        const points = cc.pair.manifold.points;

        for (let j = 0; j < cc.pointCount; ++j)
        {
            points[j].normalImpulse = cc.points[j].normalImpulse;
            points[j].tangentImpulse = cc.points[j].tangentImpulse;
        }
    }

    // body's pose from its center of mass and angle (Box2D's getTransform()), into xf, which is returned
    static #poseOf(xf, body)
    {
        const lc = body.localCenter;

        xf.qc = Math.cos(body.a);
        xf.qs = Math.sin(body.a);
        xf.p.setXY(body.c.x - ((xf.qc * lc.x) - (xf.qs * lc.y)), body.c.y - ((xf.qs * lc.x) + (xf.qc * lc.y)));
            return xf;
    }

    static #clamp(x, lo, hi)
    {
        if (x < lo)
            return lo;

        if (x > hi)
            return hi;

        return x;
    }
}
