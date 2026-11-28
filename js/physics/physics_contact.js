"use strict";

/*
    PhysicsContact - What a contact handler is told: two shapes that started or
    stopped touching. The PhysicsBatcher hands one to a PhysicsEntity's
    _onContactBegin(other, contact) and _onContactEnd(other, contact), turned
    to the entity it's called on: "my" shape is that entity's, the normal
    points from it out to the other.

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

    When: the handlers run after the update's steps (see PhysicsBatcher), in
    the order things happened, so a pair that began and ended within one
    update's steps gets both calls. Removing a touching shape or body ends its
    contacts: during update() that's queued too, otherwise the calls are made
    at once. PhysicsBatcher.unload() makes none.

    Points: getWorldPoints() and getNormal() are worked out when asked for,
    from the contact points as the step that found them left them, placed
    where the bodies are now (the simulation's poses, getBodyPosition()). A
    sensor contact has no points, and nor does an end (the shapes have parted,
    or one was removed).
*/
class PhysicsContact
{
    #event;         // The batcher's queued event ({ isBegin, shapeA, shapeB, bodyA, bodyB, manifold, isSensor }), or null
    #isA;           // The receiver is the event's A
    #world;         // The world manifold, worked out when first asked for
    #hasWorld;

    constructor()
    {
        this.#event = null;
        this.#isA = true;
        this.#world = PhysicsManifold.makeWorld();
        this.#hasWorld = false;
    }

    // The receiver's shape and entity, and the other's
    getMyShape() { return this.#isA ? this.#event.shapeA : this.#event.shapeB; }
    getOtherShape() { return this.#isA ? this.#event.shapeB : this.#event.shapeA; }
    getMyEntity() { return this.#isA ? this.#event.bodyA.entity : this.#event.bodyB.entity; }
    getOtherEntity() { return this.#isA ? this.#event.bodyB.entity : this.#event.bodyA.entity; }

    // True in _onContactBegin(), false in _onContactEnd()
    isTouching() { return this.#event.isBegin; }

    // Either shape is a sensor (there are no points)
    isSensor() { return this.#event.isSensor; }

    // Contact points: 0 - 2
    getPointCount() { return this.#event.manifold.pointCount; }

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

    // *** Internal (js/physics) ***

    // PhysicsBatcher: points it at event, for the entity on side A (isA) or B
    _set(event, isA)
    {
        this.#event = event;
        this.#isA = isA;
        this.#hasWorld = false;
    }

    // PhysicsBatcher: after the calls
    _clear() { this.#event = null; }

    // *** Internal Methods ***

    #getWorld()
    {
        if (this.#hasWorld === false)
        {
            const e = this.#event;
            e.manifold.getWorldManifold(this.#world, e.bodyA, e.shapeA.radius, e.bodyB, e.shapeB.radius);
            this.#hasWorld = true;
        }

        return this.#world;
    }
}
