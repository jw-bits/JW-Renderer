"use strict";

/*
    Entity - Something placed in the world: a name, a local transform and a
    place in a parent / child hierarchy, with an optional model (drawn at its
    world transform) and motion. Camera2D is an Entity, and an Entity without
    a model works as an empty group to move things together.

    Model: setModel(model) gives it a Model2D (Rect2D, Sprite, Text2D, ...),
    drawn at its world transform by render() and submit(). Its position is
    the model's anchor (see Model2D.setAlignment()). A model doesn't belong to
    the Entity: several can share one (each drawn at its own place), and
    unloading it is the caller's job. A shared Sprite steps its frames once
    per holder's update(), so give each its own Sprite.

    Color: setColor() is the color its model is drawn with (a model has
    none of its own), white by default. Entities sharing one model each have
    their own (a red and a black piece from one white rect), and alpha 0
    hides it. Motions can move it (MotionChannel.kColor). It's the entity's
    alone: children don't inherit it.

    Tint: setTint() colors the entity and everything under it, without
    changing their own colors: each model is drawn with its entity's color
    times its tint times every parent's tint, so tints multiply on the way
    down as scales do (the alpha too, which fades the whole tree). White, the
    start, is no tint. Motions can move it (MotionChannel.kTint).

        ship.setTint(new Vector4(1, 0.3, 0.3, 1)); // The ship and all its parts go red...
        ship.setTint(Vector4.kWhite);              // ...and back to their own colors

    Fading with a tint's alpha fades each model on its own, so where they
    overlap, the ones behind show through. It hardly shows in a quick fade;
    for a slow one, put the tree on a layer of its own with a PostChain
    (RenderBatcher.setLayerPost()) and fade that (PostChain.setOpacity()).

        let piece = new Entity("piece");
        piece.setModel(pieceRect);            // A loaded Rect2D, centered
        piece.setPosition(400, 300);

        // Each frame
        root.update(dt);                      // Motion, the model (a Sprite's frames), then the children
        root.submit(batcher, layer);          // Or root.render(); the children too

    Layer z: setLayerZ(z) places it within the layer it's submitted on: a whole
    number, 0 to start with, higher in front (see RenderBatcher). A child's
    is added to its parent's, so raising a ship raises its turret too, and a
    child at -1 goes behind its parent. render() doesn't use it: that draws
    right away, parents before children.

        tree.setLayerZ(10);
        hero.setLayerZ(5);                    // Behind the tree
        ship.setLayerZ(20);
        turret.setLayerZ(1);                  // Drawn at 21, as the ship's child

    Local and world: the transform (getTransform(), changed with
    setPosition(), setScale(), setRotation() or setTransform()) is relative to
    the parent, or the world with no parent. getWorldTransform() is the parent's
    world transform times the local one (see Transform2D), so moving, turning
    or scaling a parent carries all its children, grandchildren and so on.

        let ship = new Entity("ship");
        ship.addChild(hull);                  // Entities with models
        ship.addChild(turret);
        turret.setPosition(0, 40);            // Relative to the ship
        ship.setPosition(500, 300);           // Moves the hull and turret too
        ship.setRotation(0.5);

    World transforms are worked out when asked for, and only again after the
    entity or one of its parents changed: each entity keeps the versions it
    built from, so asking costs a check per parent up to the root. With no
    parent the world transform is the local one, with no work at all.

    Shear: a parent with a different scale across and up (sx !== sy) and a
    rotated child shears the child. The world transform holds that exactly
    (see Transform2D), so world points and children are right, but the 2D
    shaders don't draw shear yet, so the child's model draws unsheared.

    keepWorld: addChild(), removeChild() and setParent() take keepWorld. False
    (the default) keeps the local transform, so the entity jumps to its place
    under the new parent; true works out the local transform that keeps it
    where it is in the world.

    Links only: an Entity doesn't own its children. Unloading a model leaves
    it in the hierarchy, and removing a parent doesn't unload its children.

    Motion: an entity can have a MotionController (js/motion), made with
    addMotion(). update(dt) updates it, if there is one, then its model's
    update(dt) if the model has one (a Sprite), then each child's update(dt),
    unless setUpdatesChildren(false). Call update() on the roots only, or
    children with motion move twice a frame.

        let motion = piece.addMotion();
        motion.add("pulse", pulse, MotionPlayStyle.kPingPongLoop);
        motion.play("pulse");

        // Each frame
        root.update(dt);                      // piece too, if it's under root

    Extending: update(), render() and submit() are meant to be overridden
    by an application's own Entities; call super's to keep the motion, the
    model and the children.

        class Ship extends Entity
        {
            update(dt) { this.#steer(dt); super.update(dt); }
        }
*/
class Entity
{
    static #worldBuilds = 0;   // World transforms worked out so far (see getWorldBuildCount())

    // While submit() goes through an entity's children: that entity, its world layer z and the tint it's drawn with (or null), so they don't work out their parents' again
    static #submitParent = null;
    static #submitLayerZ = 0;
    static #submitTint = null;

    static #kDrawColor = new Vector4(); // Scratch for #getDrawColor()

    // Scratch for keepWorld
    static #kWorld = new Transform2D();
    static #kInverse = new Transform2D();

    #name;
    #transform;          // Local: relative to the parent, or the world with none
    #parent;             // Entity or null
    #children;           // Entities, in the order added
    #localVersion;       // Goes up on every change to the local transform or the parent
    #world;              // The parent's world transform * the local one; unused with no parent
    #worldVersion;       // Goes up whenever the world transform changes
    #builtLocalVersion;  // The #localVersion the world transform was last worked out for
    #builtParentVersion; // The parent's world version it was last worked out for
    #motion;             // MotionController or null (see addMotion())
    #updatesChildren;    // update() also updates the children
    #model;              // Model2D drawn at the world transform, or null
    #modelMaterial;      // Material to draw the model with, or null for its own
    #color;              // Vector4 the model is drawn with
    #layerZ;             // Its own place within its layer (see getWorldLayerZ())
    #hasTint;            // Has a tint other than white; only then is it looked at
    #tint;               // Vector4, or null until one is set
    #worldTint;          // Vector4: its tint times its parents', or null until both are needed

    constructor(_name = "")
    {
        this.#name = (typeof _name === "string") ? _name : "";
        this.#transform = new Transform2D();
        this.#parent = null;
        this.#children = [];
        this.#localVersion = 0;
        this.#world = new Transform2D();
        this.#worldVersion = 0;
        this.#builtLocalVersion = 0;
        this.#builtParentVersion = -1;
        this.#motion = null;
        this.#updatesChildren = true;
        this.#model = null;
        this.#modelMaterial = null;
        this.#color = new Vector4(1, 1, 1, 1);
        this.#layerZ = 0;
        this.#hasTint = false;
        this.#tint = null;
        this.#worldTint = null;
    }

    // Returns false (keeping the old name) if name isn't a string
    setName(name)
    {
        if (typeof name !== "string")
        {
            console.error("Entity.setName() needs a string");
                return false;
        }

        this.#name = name;
            return true;
    }

    getName() { return this.#name; }

    // *** Local Transform ***

    // Relative to the parent (the world with none)
    setPosition(x, y)
    {
        this.#transform.setPosition(x, y);
        this.#localChanged();
    }

    // Radians, counter-clockwise
    setRotation(radians)
    {
        this.#transform.setRotation(radians);
        this.#localChanged();
    }

    setScale(sx, sy = sx)
    {
        this.#transform.setScale(sx, sy);
        this.#localChanged();
    }

    // Radians; a positive shear leans the y axis counter-clockwise (math only: the model draws unsheared, see Transform2D)
    setShear(radians)
    {
        this.#transform.setShear(radians);
        this.#localChanged();
    }

    // Copies transform (a Transform2D) as the local transform
    setTransform(transform)
    {
        this.#transform.copy(transform);
        this.#localChanged();
    }

    // The local transform. Read-only; change it with the setters above, so the world transforms follow.
    getTransform() { return this.#transform; }

    // Read-only; change it with setPosition()
    getPosition() { return this.#transform.getPosition(); }
    getRotation() { return this.#transform.getRotation(); }
    getScaleX() { return this.#transform.getScaleX(); }
    getScaleY() { return this.#transform.getScaleY(); }
    getShear() { return this.#transform.getShear(); }

    // *** World Transform ***

    // The local transform with every parent's applied. Read-only, and shared: copy it to keep it.
    getWorldTransform()
    {
        this.#refreshWorld();
            return (this.#parent === null) ? this.#transform : this.#world;
    }

    // Goes up whenever the world transform changes, including through a parent
    getWorldVersion()
    {
        this.#refreshWorld();
            return this.#worldVersion;
    }

    // A point in this entity's space (where a child at that position would sit) in the world, written into out and returned
    localToWorld(point, out = new Vector2())
    {
        return this.getWorldTransform().transformPoint(point, out);
    }

    // A world point in this entity's space, written into out and returned. out may be point.
    worldToLocal(point, out = new Vector2())
    {
        return this.getWorldTransform().inverseTransformPoint(point, out);
    }

    // *** Hierarchy ***

    // Makes child one of this entity's children (see setParent())
    addChild(child, keepWorld = false)
    {
        if ((child instanceof Entity) === false)
        {
            console.error("Entity.addChild() needs an Entity");
                return false;
        }

        return child.setParent(this, keepWorld);
    }

    // Makes child a root again; returns false if it isn't this entity's child
    removeChild(child, keepWorld = false)
    {
        if ((child instanceof Entity) === false || child.#parent !== this)
        {
            console.error("Entity.removeChild() needs one of this entity's children");
                return false;
        }

        return child.setParent(null, keepWorld);
    }

    /*
        Moves this entity under parent (an Entity), or makes it a root with null,
        at the end of the parent's children. keepWorld: see the top of this file.
        Returns false (changing nothing) if parent isn't an Entity, or is this
        entity or one of its descendants (which would make a loop).
    */
    setParent(parent, keepWorld = false)
    {
        if (parent !== null && (parent instanceof Entity) === false)
        {
            console.error("Entity.setParent() needs an Entity or null");
                return false;
        }

        if (parent === this.#parent)
            return true;

        if (parent === this || (parent !== null && this.isAncestorOf(parent) === true))
        {
            console.error(`Entity.setParent(): "${parent.#name}" is "${this.#name}" or under it, which would make a loop`);
                return false;
        }

        const world = (keepWorld === true) ? Entity.#kWorld.copy(this.getWorldTransform()) : null;

        if (this.#parent !== null)
        {
            const siblings = this.#parent.#children;
            siblings.splice(siblings.indexOf(this), 1);
        }

        this.#parent = parent;

        if (parent !== null)
            parent.#children.push(this);

        if (world !== null)
            this.#placeInWorld(world);

        this.#builtParentVersion = -1;
        this.#localChanged();
            return true;
    }

    removeFromParent(keepWorld = false) { return this.setParent(null, keepWorld); }

    getParent() { return this.#parent; }

    // Read-only; change it with addChild(), removeChild() or setParent()
    getChildren() { return this.#children; }
    getChildCount() { return this.#children.length; }

    // The first child named name, or null; recursive also searches their children, depth first
    findChild(name, recursive = false)
    {
        for (const child of this.#children)
        {
            if (child.#name === name)
                return child;

            if (recursive === true)
            {
                const found = child.findChild(name, true);

                if (found !== null)
                    return found;
            }
        }

        return null;
    }

    // True if entity is under this one (a child, grandchild ...)
    isAncestorOf(entity)
    {
        let e = (entity instanceof Entity) ? entity.#parent : null;

        while (e !== null)
        {
            if (e === this)
                return true;

            e = e.#parent;
        }

        return false;
    }

    // The top of this entity's hierarchy (itself with no parent)
    getRoot()
    {
        let e = this;

        while (e.#parent !== null)
            e = e.#parent;

        return e;
    }

    // World transforms worked out since the page loaded; take the difference between two calls for a frame's
    static getWorldBuildCount() { return Entity.#worldBuilds; }

    // *** Model ***

    /*
        model (a Model2D) is drawn at this entity's world transform by render() and
        submit(); null removes it. material draws it instead of its own (see
        Model2D.render()), or null for its own. The model isn't copied or owned.
        Returns false (changing nothing) if model isn't a Model2D or null.
    */
    setModel(model, material = null)
    {
        if (model !== null && (model instanceof Model2D) === false)
        {
            console.error("Entity.setModel() needs a Model2D (Rect2D, Sprite, Text2D, ...) or null");
                return false;
        }

        if (material !== null && (material instanceof Material) === false)
        {
            console.error("Entity.setModel() needs a Material or null for the material");
                return false;
        }

        this.#model = model;
        this.#modelMaterial = material;
            return true;
    }

    // The Model2D, or null without one
    getModel() { return this.#model; }

    // The Material set with setModel(), or null if the model draws with its own
    getModelMaterial() { return this.#modelMaterial; }

    // The color the model is drawn with: a Vector4 (copied), (r, g, b, a) 0 - 1. Returns false (and changes nothing) if it isn't one.
    setColor(color)
    {
        if ((color instanceof Vector4) === false)
        {
            console.error("Entity.setColor() needs a Vector4");
                return false;
        }

        this.#color.set(color);
            return true;
    }

    // Read-only; change it with setColor()
    getColor() { return this.#color; }

    // Tints this entity and everything under it (see the top of this file): a Vector4 (copied), (r, g, b, a) 0 - 1; white for none. Returns false (and changes nothing) if it isn't one.
    setTint(tint)
    {
        if ((tint instanceof Vector4) === false)
        {
            console.error("Entity.setTint() needs a Vector4");
                return false;
        }

        this.#hasTint = (tint.x !== 1.0 || tint.y !== 1.0 || tint.z !== 1.0 || tint.w !== 1.0);

        if (this.#hasTint === true)
        {
            this.#tint ??= new Vector4();
            this.#tint.set(tint);
        }

        return true;
    }

    // Its own, without its parents'. Read-only; change it with setTint()
    getTint() { return (this.#hasTint === true) ? this.#tint : Vector4.kWhite; }

    // Its place within its layer, added to its parent's: a whole number, higher in front (see the top of this file). Returns false (and changes nothing) if it isn't one.
    setLayerZ(z)
    {
        if (Number.isInteger(z) === false)
        {
            console.error("Entity.setLayerZ() needs a whole number");
                return false;
        }

        this.#layerZ = z;
            return true;
    }

    // Its own, without its parents'
    getLayerZ() { return this.#layerZ; }

    // The layer z submit() draws it at: its own plus every parent's
    getWorldLayerZ()
    {
        let z = this.#layerZ;

        for (let p = this.#parent; p !== null; p = p.#parent)
            z += p.#layerZ;

        return z;
    }

    // False while its model isn't loaded (motion waits for it); true without a model
    isReady() { return (this.#model === null || this.#model.isLoaded() === true); }

    // True if point (a Vector2, world design units) is inside its model where it's drawn; false without a model
    containsPoint(point)
    {
        if (this.#model === null || this.#model.isLoaded() === false)
            return false;

        return this.#model.containsPoint(this.getWorldTransform(), point);
    }

    // The axis-aligned box around its model as drawn (see Model2D.getWorldBounds()), written into out (a Bounds2D) and returned; empty with no loaded model. Children aren't included.
    getWorldBounds(out = new Bounds2D())
    {
        if (this.#model === null || this.#model.isLoaded() === false)
        {
            out.setEmpty();
                return out;
        }

        return this.#model.getWorldBounds(this.getWorldTransform(), out);
    }

    // *** Motion, Updating and Drawing ***

    // The entity's MotionController, made the first time this is called
    addMotion()
    {
        if (this.#motion === null)
            this.#motion = new MotionController(this);

        return this.#motion;
    }

    // Drops the MotionController, leaving the entity where its motions put it
    removeMotion() { this.#motion = null; }

    // The MotionController, or null without one
    getMotion() { return this.#motion; }

    // Whether update() also updates the children (true by default)
    setUpdatesChildren(updatesChildren) { this.#updatesChildren = (updatesChildren === true); }
    getUpdatesChildren() { return this.#updatesChildren; }

    /*
        Moves the entity's motions dt seconds on (if it has a MotionController),
        updates its model if the model has an update() (a Sprite's frames), then
        updates each child, unless setUpdatesChildren(false). Subclasses that
        override it call super.update(dt).
    */
    update(dt)
    {
        if (this.#motion !== null)
            this.#motion.update(dt);

        if (this.#model !== null && typeof this.#model.update === "function")
            this.#model.update(dt);

        if (this.#updatesChildren === true)
        {
            for (const child of this.#children)
                child.update(dt);
        }
    }

    // Draws its model (if it has a loaded one) at its world transform right away, then each child's render()
    render()
    {
        if (this.#model !== null && this.#model.isLoaded() === true)
            this.#model.render(this.getWorldTransform(), this.#modelMaterial, this.#getDrawColor(this.#getTreeTint()));

        for (const child of this.#children)
            child.render();
    }

    // Queues its model (if it has a loaded one), tinted (setTint()), at its world transform and layer z (getWorldLayerZ()) on a RenderBatcher layer, then each child's submit()
    submit(batcher, layer = 0)
    {
        // Its parent's are at hand if this is part of the parent's submit(); otherwise it was submitted on its own
        const outerParent = Entity.#submitParent;
        const outerZ = Entity.#submitLayerZ;
        const outerTint = Entity.#submitTint;
        const z = (this.#parent !== null && this.#parent === outerParent) ? (outerZ + this.#layerZ) : this.getWorldLayerZ();
        const tint = this.#getTreeTint();

        if (this.#model !== null && this.#model.isLoaded() === true)
            batcher.submit(this.#model, this.getWorldTransform(), layer, this.#modelMaterial, this.#getDrawColor(tint), z);

        if (this.#children.length === 0)
            return;

        Entity.#submitParent = this;
        Entity.#submitLayerZ = z;
        Entity.#submitTint = tint;

        for (const child of this.#children)
            child.submit(batcher, layer);

        Entity.#submitParent = outerParent;
        Entity.#submitLayerZ = outerZ;
        Entity.#submitTint = outerTint;
    }

    // *** Subclass Methods ***

    // Called after the local transform or the parent changes (not from the constructor); override to react
    _onTransformChanged() { }

    // *** Internal Methods ***

    #localChanged()
    {
        ++this.#localVersion;
        this._onTransformChanged();
    }

    // Its tint times every parent's (shared, read-only), or null if there are none
    #getTreeTint()
    {
        const p = this.#parent;
        let outer = null;

        if (p !== null)
            outer = (p === Entity.#submitParent) ? Entity.#submitTint : p.#getTreeTint();

        if (this.#hasTint === false)
            return outer;

        if (outer === null)
            return this.#tint;

        this.#worldTint ??= new Vector4();
        return Entity.#multiplyColors(this.#worldTint, outer, this.#tint);
    }

    // The color to draw its model with under tint (its #getTreeTint()); shared, so use it right away
    #getDrawColor(tint) { return (tint === null) ? this.#color : Entity.#multiplyColors(Entity.#kDrawColor, this.#color, tint); }

    // a times b, part by part, into out and returned
    static #multiplyColors(out, a, b)
    {
        out.setRGBA(a.x * b.x, a.y * b.y, a.z * b.z, a.w * b.w);
            return out;
    }

    // Works the world transform out again if this entity or a parent changed since it last was
    #refreshWorld()
    {
        const p = this.#parent;

        if (p === null)
        {
            // The local transform is the world transform
            if (this.#builtLocalVersion !== this.#localVersion)
            {
                this.#builtLocalVersion = this.#localVersion;
                ++this.#worldVersion;
            }

            return;
        }

        p.#refreshWorld();

        if (this.#builtLocalVersion === this.#localVersion && this.#builtParentVersion === p.#worldVersion)
            return;

        const parentWorld = (p.#parent === null) ? p.#transform : p.#world;

        Transform2D.multiply(this.#world, parentWorld, this.#transform);
        this.#builtLocalVersion = this.#localVersion;
        this.#builtParentVersion = p.#worldVersion;
        ++this.#worldVersion;
        ++Entity.#worldBuilds;
    }

    // Sets the local transform so the world transform is world (under the current parent). Doesn't call #localChanged().
    #placeInWorld(world)
    {
        const p = this.#parent;

        if (p === null)
        {
            this.#transform.copy(world);
                return;
        }

        // The parent's world undone, then world: world as seen from the parent
        const inverse = Transform2D.invert(Entity.#kInverse, p.getWorldTransform());

        // A parent scaled to 0 can't be undone: keep world as the local transform
        if (inverse === false)
        {
            this.#transform.copy(world);
                return;
        }

        Transform2D.multiply(this.#transform, inverse, world);
    }
}
