"use strict";

/*
    Physics utils - Small classes the physics files share: PhysicsPose (a
    body's pose) and PhysicsContact (what contact handlers are given).

    PhysicsPose - A pose as Box2D's Transform: p (a Vector2, the body's
    origin) and the sine qs and cosine qc of its angle. Each PhysicsBody holds
    one as body.xf, which collision, the solver and the queries take as a
    body's pose.

        let xf = new PhysicsPose();                          // At (0, 0), not turned
        xf.set(100, 50, Math.PI / 4);
        xf.setFromCenter(body.c, body.a, body.localCenter);  // Box2D's getTransform()
        xf.setFromTransform(entity.getWorldTransform());     // Position and rotation (scale left out)
*/
class PhysicsPose
{
    p;
    qs;
    qc;

    constructor()
    {
        this.p = new Vector2();
        this.qs = 0.0;
        this.qc = 1.0;
    }

    // The origin at (x, y), turned by angle (radians); returns this
    set(x, y, angle)
    {
        this.p.setXY(x, y);
        this.qs = Math.sin(angle);
        this.qc = Math.cos(angle);
            return this;
    }

    // The origin of a body whose center of mass is center (world) at angle, with localCenter its center in its own space (Box2D's getTransform()); returns this
    setFromCenter(center, angle, localCenter)
    {
        this.qs = Math.sin(angle);
        this.qc = Math.cos(angle);
        this.p.setXY(center.x - ((this.qc * localCenter.x) - (this.qs * localCenter.y)),
                     center.y - ((this.qs * localCenter.x) + (this.qc * localCenter.y)));
            return this;
    }

    // A Transform2D's position and rotation (its scale is left out); returns this
    setFromTransform(t) { return this.set(t.getX(), t.getY(), t.getRotation()); }
}

/*
    PhysicsContact - What a contact handler is told: two shapes that started or
    stopped touching, or (in a pre-solve or post-solve hook) that are touching
    now. The PhysicsBatcher hands one to a PhysicsEntity's handlers, turned to
    the entity it's called on: "my" shape is that entity's, the normal points
    from it out to the other.

        class Crate extends PhysicsEntity
        {
            _onContactBegin(other, contact)
            {
                if (contact.isSensor() === true)
                    return;

                const n = contact.getNormal(new Vector2());       // Out of the crate, towards other
                const count = contact.getWorldPoints(this.#points);
                ...
            }
        }

    One PhysicsContact is reused for every call, so it's only valid during
    the call: copy anything to keep (as with Entity.getWorldTransform()).

    Begin and end: the handlers run after the update's steps (see
    PhysicsBatcher), in the order things happened, so a pair that began and
    ended within one update's steps gets both calls. Removing a touching shape
    or body ends its contacts: during update() that's queued too, otherwise
    the calls are made at once. PhysicsBatcher.unload() makes none.

    Pre-solve and post-solve (PhysicsEntity._onPreSolve() / _onPostSolve()):
    called during each step, for each touching solid pair, with the live
    contact. In pre-solve the contact can be changed for the solve:
        setEnabled(false)        Not solved this step (it's turned on again each step)
        setFriction(f)           Until resetFriction() (or the contact ends), as Box2D's
        setRestitution(r)        Until resetRestitution()
        setTangentSpeed(s)       A conveyor: the other is carried along my surface at s
                                 (units / s) along my tangent, the normal turned
                                 clockwise; on a surface facing up, positive is right
    getNormalImpulse(i) / getTangentImpulse(i) give each point's push: in
    pre-solve the one carried over from the last step, in post-solve the one
    just solved. The setters are refused (console.error) outside the hooks.

    Points: getWorldPoints() and getNormal() are worked out when asked for,
    from the contact points (for begin and end, as the step that found them
    left them), placed where the bodies are now (the simulation's poses,
    getBodyPosition()). A sensor contact has no points, and nor does an end
    (the shapes have parted, or one was removed).
*/
class PhysicsContact
{
    #event;         // The batcher's queued event ({ isBegin, shapeA, shapeB, bodyA, bodyB, manifold, isSensor }), or null
    #pair;          // In a hook: the live PhysicsContactPair, or null
    #constraint;    // In post-solve: its PhysicsContactConstraint (the solved pushes), or null
    #isA;           // The receiver is A
    #world;         // The world manifold, worked out when first asked for
    #hasWorld;

    constructor()
    {
        this.#event = null;
        this.#pair = null;
        this.#constraint = null;
        this.#isA = true;
        this.#world = PhysicsManifold.makeWorld();
        this.#hasWorld = false;
    }

    // The receiver's shape and entity, and the other's
    getMyShape() { return this.#isA ? this.#source().shapeA : this.#source().shapeB; }
    getOtherShape() { return this.#isA ? this.#source().shapeB : this.#source().shapeA; }
    getMyEntity() { return this.#isA ? this.#source().bodyA.entity : this.#source().bodyB.entity; }
    getOtherEntity() { return this.#isA ? this.#source().bodyB.entity : this.#source().bodyA.entity; }

    // True in _onContactBegin() and the solve hooks, false in _onContactEnd()
    isTouching() { return (this.#pair !== null) ? true : this.#event.isBegin; }

    // Either shape is a sensor (there are no points); never in the solve hooks
    isSensor() { return (this.#pair !== null) ? false : this.#event.isSensor; }

    // Contact points: 0 - 2
    getPointCount() { return this.#source().manifold.pointCount; }

    /*
        The contact points in the world (each halfway between the two surfaces) into
        out, an array: out[i] is set if it's a Vector2, or made. Returns how many.
    */
    getWorldPoints(out)
    {
        const world = this.#getWorld();

        for (let i = 0; i < world.pointCount; ++i)
        {
            if (out[i] instanceof Vector2)
                out[i].set(world.points[i]);
            else
                out[i] = new Vector2(world.points[i].x, world.points[i].y);
        }

        return world.pointCount;
    }

    // The normal, from my shape out towards the other's (unit length; (0, 0) with no points), into out and returned
    getNormal(out = new Vector2())
    {
        const world = this.#getWorld();

        if (world.pointCount === 0)
            out.setXY(0.0, 0.0);
        else if (this.#isA === true)
            out.set(world.normal);
        else
            out.setXY(-world.normal.x, -world.normal.y);

        return out;
    }

    // The gap between the surfaces at point index (negative: overlapping), or 0 if there's no such point
    getSeparation(index)
    {
        const world = this.#getWorld();
            return (index >= 0 && index < world.pointCount) ? world.separations[index] : 0.0;
    }

    // *** Solve Hooks (pre-solve changes; impulses in both) ***

    setEnabled(enabled)
    {
        if (this.#canChange("setEnabled") === false)
            return false;

        this.#pair.isEnabled = (enabled === true);
            return true;
    }

    // Whether it's solved this step (always true outside the solve hooks)
    isEnabled() { return (this.#pair === null) || this.#pair.isEnabled; }

    setFriction(friction)
    {
        if (this.#canChange("setFriction", friction, 0.0) === false)
            return false;

        this.#pair.friction = friction;
            return true;
    }

    // The shapes' friction mixed again (sqrt(fA * fB))
    resetFriction()
    {
        if (this.#canChange("resetFriction") === false)
            return false;

        this.#pair.resetFriction();
            return true;
    }

    getFriction() { return (this.#pair === null) ? 0.0 : this.#pair.friction; }

    setRestitution(restitution)
    {
        if (this.#canChange("setRestitution", restitution, 0.0) === false)
            return false;

        this.#pair.restitution = restitution;
            return true;
    }

    // The shapes' restitution mixed again (the larger)
    resetRestitution()
    {
        if (this.#canChange("resetRestitution") === false)
            return false;

        this.#pair.resetRestitution();
            return true;
    }

    getRestitution() { return (this.#pair === null) ? 0.0 : this.#pair.restitution; }

    // See PhysicsContact's notes above; the same speed carries the other the same way whichever side calls it
    setTangentSpeed(speed)
    {
        if (this.#canChange("setTangentSpeed", speed, -Infinity) === false)
            return false;

        this.#pair.tangentSpeed = speed;
            return true;
    }

    getTangentSpeed() { return (this.#pair === null) ? 0.0 : this.#pair.tangentSpeed; }

    // Point index's push along the normal (mass x units / s, 0 or more), the same for both sides; 0 outside the solve hooks
    getNormalImpulse(index)
    {
        if (this.#pair === null || index < 0 || index >= this.#pair.manifold.pointCount)
            return 0.0;

        return (this.#constraint !== null) ? this.#constraint.points[index].normalImpulse : this.#pair.manifold.points[index].normalImpulse;
    }

    // Point index's friction push, along my tangent (the normal turned clockwise); 0 outside the solve hooks
    getTangentImpulse(index)
    {
        if (this.#pair === null || index < 0 || index >= this.#pair.manifold.pointCount)
            return 0.0;

        const t = (this.#constraint !== null) ? this.#constraint.points[index].tangentImpulse : this.#pair.manifold.points[index].tangentImpulse;
            return (this.#isA === true) ? t : -t;
    }

    // *** Internal (js/physics) ***

    // PhysicsBatcher: points it at a queued event, for the entity on side A (isA) or B
    _set(event, isA)
    {
        this.#event = event;
        this.#pair = null;
        this.#constraint = null;
        this.#isA = isA;
        this.#hasWorld = false;
    }

    // PhysicsBatcher: points it at a live pair for a solve hook (constraint: post-solve's, or null in pre-solve)
    _setPair(pair, constraint, isA)
    {
        this.#event = null;
        this.#pair = pair;
        this.#constraint = constraint;
        this.#isA = isA;
        this.#hasWorld = false;
    }

    // PhysicsBatcher: after the calls
    _clear()
    {
        this.#event = null;
        this.#pair = null;
        this.#constraint = null;
    }

    // *** Internal Methods ***

    #source() { return (this.#pair !== null) ? this.#pair : this.#event; }

    // Only in a solve hook; value (if given) a number of min or more
    #canChange(name, value = 0.0, min = 0.0)
    {
        if (this.#pair === null)
        {
            console.error(`PhysicsContact.${name}() only works inside _onPreSolve() / _onPostSolve()`);
                return false;
        }

        if (Number.isFinite(value) === false || value < min)
        {
            console.error(`PhysicsContact.${name}() needs a finite number${(min === 0.0) ? ", 0 or more" : ""}`);
                return false;
        }

        return true;
    }

    #getWorld()
    {
        if (this.#hasWorld === false)
        {
            const s = this.#source();
            s.manifold.getWorldManifold(this.#world, s.bodyA.xf, s.shapeA.radius, s.bodyB.xf, s.shapeB.radius);
            this.#hasWorld = true;
        }

        return this.#world;
    }
}
