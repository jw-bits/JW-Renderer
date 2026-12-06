"use strict";

/*
    Particles2D - Textured particles in design units, drawn as instanced quads
    and simulated on the GPU (see Particles2DShaderSource).

    emit() writes one particle into the next slot of a ring buffer; nothing
    about it changes afterwards. Each frame the shader works out every
    particle's position from its start, velocity, the gravity and the time
    since it was emitted, and fades it out over its life. So update() only
    advances the clock, and render() is one draw call with no per-particle
    work on the CPU. Only newly emitted particles are uploaded.

    Usage:
        let sparks = new Particles2D();
        sparks.load(256, texture);         // Up to 256 alive at once
        sparks.setGravity(0, -600);        // Design units per second squared
        sparks.setEndScale(0.3);           // Shrink to 30% over each life

        sparks.emit(x, y, vx, vy, 0.6, 12, color); // Position, velocity, life (s), size, color

        // Each frame
        sparks.update(dt);
        batcher.submitDrawable(sparks, layer); // Or sparks.render()

    When the ring is full, a new particle replaces the oldest one.

    Frames: setFrames(rows, cols, firstFrame, lastFrame) splits the texture
    into a rows x cols grid, numbered row by row from the top-left (like
    Sprite), and each particle steps through firstFrame - lastFrame evenly
    over its own life. Without it every particle draws the whole texture.

        smoke.setFrames(1, 4, 0, 2); // A 1 x 4 strip; frames 0, 1, 2, a third of each life apiece

    To emit from a shape (a point, line, circle, cone or ring) at a steady rate or
    in bursts, see ParticleEmitter2D below.
*/
class Particles2D
{
    static #kFloatsPerParticle = 12; // Motion (4), start time + life + size + unused (4), color (4)
    static #kRebaseTime = 600.0;     // Seconds; the clock restarts after this once nothing's alive

    // Scratch values for uploading uniforms in render()
    static #kGravityScaleTime = new Vector4(); // u_vec0: (gravityX, gravityY, endScale, time)
    static #kUVOffset = new Vector2();
    static #kUVTile = new Vector2();

    #material;
    #mesh;        // InstancedQuadMesh
    #data;        // CPU copy of the instance buffer

    #capacity;
    #next;        // Next slot to write
    #dirtyMin;    // Slots written since the last upload
    #dirtyMax;

    #time;        // Seconds since the clock (re)started
    #aliveUntil;  // When the last particle emitted so far dies

    #gravity;
    #endScale;
    #frames;      // Vector4 (cols, rows, firstFrame, frameCount), uploaded as u_vec1

    #isLoaded;

    constructor()
    {
        this.#material = null;
        this.#mesh = new InstancedQuadMesh();
        this.#data = null;

        this.#capacity = 0;
        this.#next = 0;
        this.#dirtyMin = Infinity;
        this.#dirtyMax = -1;

        this.#time = 0.0;
        this.#aliveUntil = 0.0;

        this.#gravity = new Vector2();
        this.#endScale = 1.0;
        this.#frames = new Vector4(1, 1, 0, 1); // One frame: the whole texture

        this.#isLoaded = false;
    }

    /*
        maxParticles is how many can be alive at once. The texture (or AtlasSubTexture) is
        drawn on each particle; sampler is optional (see Material). Returns false on failure.
    */
    load(maxParticles, texture, sampler = null)
    {
        if (this.#isLoaded === true)
            return false; // Unload first

        if (Number.isInteger(maxParticles) === false || maxParticles <= 0)
        {
            console.error("Particles2D.load() needs a particle count > 0");
                return false;
        }

        if ((texture instanceof BaseTexture) === false || texture.isLoaded() === false)
        {
            console.error("Particles2D.load() needs a loaded Texture");
                return false;
        }

        const shader = Particles2D.#getShader();

        if (shader === null)
            return false;

        let material = new Material();

        if (material.load(shader, [texture], (sampler !== null) ? [sampler] : null) === false)
        {
            console.error("Particles2D couldn't create its material");
                return false;
        }

        const stride = Particles2D.#kFloatsPerParticle;

        // Unit quad centered on the particle, shared by every instance, plus the interleaved per-particle values
        const attribs = [
            [InstancedAttributes.kVector0, 0], // Motion
            [InstancedAttributes.kVector1, 4], // Life
            [InstancedAttributes.kColor, 8]
        ];

        if (this.#mesh.load(new Float32Array([-0.5, -0.5,  0.5, -0.5,  0.5, 0.5,  -0.5, 0.5]), stride, attribs) === false)
            return false;

        this.#material = material;
        this.#capacity = maxParticles;
        this.#data = new Float32Array(maxParticles * stride); // All zero: life 0, so every slot starts dead
        this.#mesh.setInstanceData(this.#data);               // Allocated once; then only changed slots are uploaded

        this.#next = 0;
        this.#dirtyMin = Infinity;
        this.#dirtyMax = -1;
        this.#time = 0.0;
        this.#aliveUntil = 0.0;
        this.#isLoaded = true;
            return true;
    }

    // Design units per second squared, e.g. (0, -600) pulls particles down
    setGravity(gx, gy) { this.#gravity.setXY(gx, gy); }
    getGravity() { return this.#gravity; }

    // How big a particle is at the end of its life, as a fraction of its starting size (1 keeps the size)
    setEndScale(scale) { this.#endScale = scale; }
    getEndScale() { return this.#endScale; }

    /*
        Splits the texture into a rows x cols grid of frames, numbered row by row
        from the top-left; each particle steps through firstFrame - lastFrame
        (inclusive) evenly over its life. Returns false (changing nothing) if
        the grid or range isn't valid.
    */
    setFrames(rows, cols, firstFrame = 0, lastFrame = (rows * cols) - 1)
    {
        if (Number.isInteger(rows) === false || Number.isInteger(cols) === false || rows < 1 || cols < 1)
        {
            console.error("Particles2D.setFrames() needs at least 1 row and 1 column");
                return false;
        }

        if (Number.isInteger(firstFrame) === false || Number.isInteger(lastFrame) === false ||
            firstFrame < 0 || lastFrame < firstFrame || lastFrame >= rows * cols)
        {
            console.error(`Particles2D.setFrames(): frames ${firstFrame} - ${lastFrame} aren't a forward run in a ${rows} x ${cols} grid`);
                return false;
        }

        this.#frames.setXYZW(cols, rows, firstFrame, (lastFrame - firstFrame) + 1);
            return true;
    }

    // Back to every particle drawing the whole texture
    clearFrames() { this.#frames.setXYZW(1, 1, 0, 1); }

    getFrameRows() { return this.#frames.y; }
    getFrameCols() { return this.#frames.x; }
    getFirstFrame() { return this.#frames.z; }
    getLastFrame() { return this.#frames.z + this.#frames.w - 1; }

    /*
        Starts one particle at (x, y), moving at (vx, vy) design units per second,
        living for life seconds, size design units across, tinted by color (its alpha
        fades to 0 over the life). Returns false if not loaded or life <= 0.
    */
    emit(x, y, vx, vy, life, size, color)
    {
        if (this.#isLoaded === false || life <= 0.0)
            return false;

        const slot = this.#next;
        this.#next = (slot + 1) % this.#capacity;

        let d = this.#data;
        let o = slot * Particles2D.#kFloatsPerParticle;

        d[o++] = x;
        d[o++] = y;
        d[o++] = vx;
        d[o++] = vy;
        d[o++] = this.#time;
        d[o++] = life;
        d[o++] = size;
        d[o++] = 0.0; // Unused
        d[o++] = color.x;
        d[o++] = color.y;
        d[o++] = color.z;
        d[o++] = color.w;

        this.#markDirty(slot, slot);
        this.#aliveUntil = Math.max(this.#aliveUntil, this.#time + life);
            return true;
    }

    // Advances the clock; the GPU does the rest
    update(dt)
    {
        if (this.#isLoaded === false)
            return;

        this.#time += dt;

        // Keep the clock small (float precision on the GPU): restart it once nothing's alive
        if (this.#time > Particles2D.#kRebaseTime && this.#time >= this.#aliveUntil)
            this.clear();
    }

    // True while any emitted particle is still alive
    hasLiveParticles() { return (this.#isLoaded === true && this.#time < this.#aliveUntil); }

    getCapacity() { return this.#capacity; }
    isLoaded() { return this.#isLoaded; }

    // Kills every particle and restarts the clock
    clear()
    {
        if (this.#isLoaded === false)
            return;

        this.#data.fill(0.0); // Life 0: dead
        this.#markDirty(0, this.#capacity - 1);
        this.#next = 0;
        this.#time = 0.0;
        this.#aliveUntil = 0.0;
    }

    // One instanced draw call; skipped when nothing's alive
    render()
    {
        if (this.hasLiveParticles() === false)
            return;

        this.#upload();

        const m = this.#material;
        Particles2D.#kGravityScaleTime.setXYZW(this.#gravity.x, this.#gravity.y, this.#endScale, this.#time);

        m.bind(); // Shader, texture, sampler
        m.setUniform(RenderUniforms.kVector0, Particles2D.#kGravityScaleTime);
        m.setUniform(RenderUniforms.kVector1, this.#frames); // Every render: the shader is shared by every Particles2D

        // The whole texture, or an AtlasSubTexture's part of its atlas
        const r = m.getTexture(0).getUVRect();
        Particles2D.#kUVOffset.setXY(r.getX(), r.getY());
        Particles2D.#kUVTile.setXY(r.getWidth(), r.getHeight());

        m.setUniform(RenderUniforms.kUVOffset, Particles2D.#kUVOffset);
        m.setUniform(RenderUniforms.kUVTile, Particles2D.#kUVTile);

        this.#mesh.render(this.#capacity);
    }

    // Frees the GPU objects; load() can be called again afterwards. The texture belongs to the caller.
    unload()
    {
        this.#mesh.unload();

        if (this.#material !== null)
            this.#material.unload(); // Leaves the shared shader and the texture alone

        this.#material = null;
        this.#data = null;
        this.#capacity = 0;
        this.#isLoaded = false;
    }

    // *** Internal Methods ***

    #markDirty(first, last)
    {
        this.#dirtyMin = Math.min(this.#dirtyMin, first);
        this.#dirtyMax = Math.max(this.#dirtyMax, last);
    }

    // Sends the slots written since the last upload, as one range
    #upload()
    {
        if (this.#dirtyMax < this.#dirtyMin)
            return;

        const stride = Particles2D.#kFloatsPerParticle;
        const first = this.#dirtyMin * stride;
        const count = (this.#dirtyMax - this.#dirtyMin + 1) * stride;

        this.#mesh.updateInstanceData(this.#data, first, count);

        this.#dirtyMin = Infinity;
        this.#dirtyMax = -1;
    }

    static #getShader()
    {
        return ShaderManager.get(Particles2DShaderSource);
    }
}

// The shape a ParticleEmitter2D emits from (see setPoint(), setLine(), setCircle(), setCone() and setRing())
class EmitterType
{
    static kPoint = 0;   // From one point, in any direction
    static kLine = 1;    // From anywhere along a line, along its normal
    static kCircle = 2;  // From a circle's edge, straight out
    static kCone = 3;    // From the cone's point, in a direction inside the cone
    static kRing = 4;    // From anywhere between two circles, straight out or straight in
}

/*
    ParticleEmitter2D - Emits particles into a Particles2D from a shape, at a
    steady rate (update()) or all at once (burst()). It only works out where
    each particle starts and which way it goes, then calls Particles2D.emit();
    the Particles2D does the rest. Several emitters can feed one Particles2D,
    so they share its one draw call. The emitter doesn't update the
    Particles2D: call its update() once a frame yourself.

    Usage:
        let fountain = new ParticleEmitter2D(sparks);
        fountain.setCone(MathDefines.kHalfPi, MathUtil.degToRad(40)); // Up, 20 degrees either side
        fountain.setRate(120);         // Per second
        fountain.setSpeed(300, 400);   // Design units per second
        fountain.setLife(1.0, 1.4);    // Seconds
        fountain.setSize(16, 32);      // Design units across
        fountain.setColors([Vector4.kWhite]);

        // Each frame
        fountain.update(dt, transform); // Emits rate * dt particles (fractions carry over)
        sparks.update(dt);

        fountain.burst(40, transform);  // Or 40 at once

    Shapes are in the emitter's own space. The transform given to update() or
    burst() places them: its position moves the shape, its rotation turns it
    (the line, its normal and the cone's direction), and its scale (and shear)
    stretch it (the line's ends, the circle's and ring's radii). Speeds aren't scaled.
    Without a transform the shape sits at (0, 0), unturned. Particles keep
    their start and velocity once emitted, so moving the transform later
    doesn't move particles already alive.

        Point   Every particle starts at (0, 0) and heads in a random direction, all the way round.
        Line    Particles start anywhere along (x1, y1) - (x2, y2) and head exactly along its
                normal. Without a normal, the normal is at right angles to the line (as the
                transform places it), on the side facing the center of the screen in design
                units (WGLV.getWidth() / 2, WGLV.getHeight() / 2), worked out at each update()
                or burst(). If the center is on the line (extended both ways), it's the one
                with y > 0, or x > 0 if the line is vertical.
        Circle  Particles start on the circle's edge, at a random point all the way round,
                and head out along the edge's normal there (straight out from (0, 0)).
        Cone    Particles start at the cone's point, (0, 0), and head within angle / 2 either
                side of its direction; angle (the cone's full opening) is at most 90 degrees.
        Ring    Particles start anywhere between the inner and outer circles around (0, 0),
                spread evenly over the ring's area, and head along the outer edge's normal
                (straight out from (0, 0)) or the inner edge's (straight in, toward (0, 0)).
*/
class ParticleEmitter2D
{
    static #kMaxConeAngle = MathDefines.kHalfPi; // The cone's widest full opening: 90 degrees
    static #kIdentity = new Transform2D();        // The transform when none is given

    // Scratch for #emitOne()
    static #kLocal = new Vector2();
    static #kWorld = new Vector2();
    static #kOrigin = new Vector2();

    #particles;

    #type;
    #lineStart;     // Line: its ends, in the emitter's space
    #lineEnd;
    #lineNormal;    // Line: unit length in the emitter's space, or null to face the screen's center
    #radius;        // Circle
    #coneDirection; // Cone: radians
    #coneAngle;     // Cone: the full opening, radians
    #ringInner;     // Ring: its radii, 0 <= inner < outer
    #ringOuter;
    #ringIsOutward; // Ring: head out along the outer edge's normal (true) or in along the inner edge's (false)

    #rate;          // Particles per second, for update()
    #carry;         // Particles owed from earlier updates (a fraction of one)
    #speed;         // Range: design units per second
    #life;          // Range: seconds
    #size;          // Range: design units across
    #colors;        // Vector4s; each particle picks one at random

    #screenNormal;  // Line without a normal: this update's or burst's normal, in world space

    constructor(_particles)
    {
        this.#particles = null;

        this.#type = EmitterType.kPoint;
        this.#lineStart = new Vector2();
        this.#lineEnd = new Vector2();
        this.#lineNormal = null;
        this.#radius = 0.0;
        this.#coneDirection = 0.0;
        this.#coneAngle = 0.0;
        this.#ringInner = 0.0;
        this.#ringOuter = 0.0;
        this.#ringIsOutward = true;

        this.#rate = 0.0;
        this.#carry = 0.0;
        this.#speed = new Range(100.0, 100.0);
        this.#life = new Range(1.0, 1.0);
        this.#size = new Range(16.0, 16.0);
        this.#colors = [Vector4.kWhite];

        this.#screenNormal = new Vector2(0.0, 1.0);

        if ((_particles instanceof Particles2D) === false)
        {
            console.error("ParticleEmitter2D needs a Particles2D; it won't emit");
                return;
        }

        this.#particles = _particles;
    }

    getParticles() { return this.#particles; }
    getType() { return this.#type; }

    // *** Shapes ***

    // Emits from (0, 0) in every direction
    setPoint()
    {
        this.#type = EmitterType.kPoint;
            return true;
    }

    /*
        Emits from anywhere along (x1, y1) - (x2, y2), along normal (a Vector2, any
        length but 0, copied). Without one, at right angles to the line, facing the
        center of the screen (see the top of this class). Returns false (changing nothing) if
        the line has no length or the normal is 0.
    */
    setLine(x1, y1, x2, y2, normal = null)
    {
        const dx = x2 - x1;
        const dy = y2 - y1;

        if (((dx * dx) + (dy * dy)) < MathDefines.kEpsilon)
        {
            console.error("ParticleEmitter2D.setLine() needs a line with some length");
                return false;
        }

        let unit = null;

        if (normal !== null)
        {
            const length = Math.sqrt((normal.x * normal.x) + (normal.y * normal.y));

            if (Number.isFinite(length) === false || length < MathDefines.kEpsilon)
            {
                console.error("ParticleEmitter2D.setLine() needs a normal with some length");
                    return false;
            }

            unit = new Vector2(normal.x / length, normal.y / length);
        }

        this.#lineStart.setXY(x1, y1);
        this.#lineEnd.setXY(x2, y2);
        this.#lineNormal = unit;
        this.#type = EmitterType.kLine;
            return true;
    }

    getLineStart() { return this.#lineStart; }
    getLineEnd() { return this.#lineEnd; }
    getLineNormal() { return this.#lineNormal; } // Unit length, or null to face the screen's center

    /*
        The direction a line emitter's particles head, in world space with the shape
        placed by transform (unit length), written into out and returned: the normal
        given to setLine() through transform, or, without one, the line's normal on the
        screen center's side (see the top of this class). (0, 1) if this isn't
        a line emitter.
    */
    getWorldLineNormal(transform = null, out = new Vector2())
    {
        const t = (transform !== null) ? transform : ParticleEmitter2D.#kIdentity;

        if (this.#type !== EmitterType.kLine)
        {
            out.setXY(0.0, 1.0);
                return out;
        }

        if (this.#lineNormal === null)
        {
            this.#aimAtScreenCenter(t);
            out.setXY(this.#screenNormal.x, this.#screenNormal.y);
                return out;
        }

        return ParticleEmitter2D.#toWorldDirection(t, this.#lineNormal.x, this.#lineNormal.y, out);
    }

    // Emits from the edge of a circle of radius (> 0) around (0, 0), outward. Returns false (changing nothing) if radius <= 0.
    setCircle(radius)
    {
        if (Number.isFinite(radius) === false || radius <= 0.0)
        {
            console.error("ParticleEmitter2D.setCircle() needs a radius > 0");
                return false;
        }

        this.#radius = radius;
        this.#type = EmitterType.kCircle;
            return true;
    }

    getRadius() { return this.#radius; }

    /*
        Emits from (0, 0) in direction (radians) give or take angle / 2; angle is
        the cone's full opening, 0 (a single direction) to 90 degrees (PI / 2).
        Returns false (changing nothing) if angle is outside that.
    */
    setCone(direction, angle)
    {
        if (Number.isFinite(direction) === false || Number.isFinite(angle) === false ||
            angle < 0.0 || angle > ParticleEmitter2D.#kMaxConeAngle + MathDefines.kEpsilon)
        {
            console.error("ParticleEmitter2D.setCone() needs an angle from 0 to 90 degrees (PI / 2)");
                return false;
        }

        this.#coneDirection = direction;
        this.#coneAngle = Math.min(angle, ParticleEmitter2D.#kMaxConeAngle);
        this.#type = EmitterType.kCone;
            return true;
    }

    getConeDirection() { return this.#coneDirection; }
    getConeAngle() { return this.#coneAngle; }

    /*
        Emits from anywhere between circles of innerRadius and outerRadius around
        (0, 0) (0 <= inner < outer; an inner of 0 fills the disc), out along the outer
        edge's normal if isOutward, otherwise in along the inner edge's, toward (0, 0).
        Returns false (changing nothing) if the radii aren't valid.
    */
    setRing(innerRadius, outerRadius, isOutward = true)
    {
        if (Number.isFinite(innerRadius) === false || Number.isFinite(outerRadius) === false ||
            innerRadius < 0.0 || innerRadius >= outerRadius)
        {
            console.error("ParticleEmitter2D.setRing() needs radii with 0 <= inner < outer");
                return false;
        }

        this.#ringInner = innerRadius;
        this.#ringOuter = outerRadius;
        this.#ringIsOutward = (isOutward === true);
        this.#type = EmitterType.kRing;
            return true;
    }

    // Which edge's normal the ring's particles follow; keeps the radii. Returns false if this isn't a ring emitter.
    setRingOutward(isOutward)
    {
        if (this.#type !== EmitterType.kRing)
        {
            console.error("ParticleEmitter2D.setRingOutward() needs a ring emitter (see setRing())");
                return false;
        }

        this.#ringIsOutward = (isOutward === true);
            return true;
    }

    getRingInner() { return this.#ringInner; }
    getRingOuter() { return this.#ringOuter; }
    isRingOutward() { return this.#ringIsOutward; }

    // *** What's Emitted ***

    // Particles per second for update() (0 or more). Returns false (changing nothing) if negative.
    setRate(perSecond)
    {
        if (Number.isFinite(perSecond) === false || perSecond < 0.0)
        {
            console.error("ParticleEmitter2D.setRate() needs a rate of 0 or more");
                return false;
        }

        this.#rate = perSecond;
            return true;
    }

    getRate() { return this.#rate; }

    // Design units per second, picked between min and max for each particle. Returns false (changing nothing) if min > max or min < 0.
    setSpeed(min, max = min)
    {
        if (min < 0.0)
        {
            console.error("ParticleEmitter2D.setSpeed() needs speeds of 0 or more");
                return false;
        }

        return this.#speed.set(min, max);
    }

    // Seconds, picked between min and max for each particle. Returns false (changing nothing) if min > max or min <= 0.
    setLife(min, max = min)
    {
        if (min <= 0.0)
        {
            console.error("ParticleEmitter2D.setLife() needs lives > 0");
                return false;
        }

        return this.#life.set(min, max);
    }

    // Design units across, picked between min and max for each particle. Returns false (changing nothing) if min > max or min < 0.
    setSize(min, max = min)
    {
        if (min < 0.0)
        {
            console.error("ParticleEmitter2D.setSize() needs sizes of 0 or more");
                return false;
        }

        return this.#size.set(min, max);
    }

    // Read-only Ranges; change them with the setters above
    getSpeed() { return this.#speed; }
    getLife() { return this.#life; }
    getSize() { return this.#size; }

    // Each particle is tinted by one of colors (Vector4s; the list is copied) at random. Returns false (changing nothing) if it's empty.
    setColors(colors)
    {
        if (Array.isArray(colors) === false || colors.length === 0 || colors.every((c) => c instanceof Vector4) === false)
        {
            console.error("ParticleEmitter2D.setColors() needs a list of at least one Vector4");
                return false;
        }

        this.#colors = colors.slice();
            return true;
    }

    getColors() { return this.#colors; }

    // *** Emitting ***

    // Emits rate * dt particles, carrying fractions over to the next update. transform places the shape (see the top of this class).
    update(dt, transform = null)
    {
        if (this.#particles === null || dt <= 0.0)
            return;

        this.#carry += this.#rate * dt;

        const count = Math.floor(this.#carry);

        if (count === 0)
            return;

        this.#carry -= count;
        this.burst(count, transform);
    }

    // Emits count particles now. transform places the shape (see the top of this class). Returns how many were emitted.
    burst(count, transform = null)
    {
        if (this.#particles === null || count <= 0)
            return 0;

        const t = (transform !== null) ? transform : ParticleEmitter2D.#kIdentity;

        if (this.#type === EmitterType.kLine && this.#lineNormal === null)
            this.#aimAtScreenCenter(t);

        let emitted = 0;

        for (let i = 0; i < count; ++i)
        {
            if (this.#emitOne(t) === true)
                ++emitted;
        }

        return emitted;
    }

    // Forgets any fraction of a particle owed by update()
    resetRate() { this.#carry = 0.0; }

    // *** Internal Methods ***

    /*
        Line without a normal: the world normal at right angles to the line (placed
        by t) on the screen center's side. With the center on the line (extended
        both ways), the one with y > 0, or x > 0 if the line is vertical.
    */
    #aimAtScreenCenter(t)
    {
        let start = ParticleEmitter2D.#kLocal;
        let end = ParticleEmitter2D.#kWorld;
        t.transformPoint(this.#lineStart, start);
        t.transformPoint(this.#lineEnd, end);

        const dx = end.x - start.x;
        const dy = end.y - start.y;
        const length = Math.sqrt((dx * dx) + (dy * dy));

        if (length < MathDefines.kEpsilon) // A scale of 0 squashed the line: no side to pick
        {
            this.#screenNormal.setXY(0.0, 1.0);
                return;
        }

        // The left-hand normal, then flipped if the center's on the other side
        const nx = -dy / length;
        const ny = dx / length;
        const side = (nx * ((WGLV.getWidth() / 2.0) - start.x)) + (ny * ((WGLV.getHeight() / 2.0) - start.y)); // Center's distance from the line

        let isFlipped = (side < 0.0);

        if (Math.abs(side) < MathDefines.kEpsilon)
            isFlipped = (Math.abs(ny) < MathDefines.kEpsilon) ? (nx < 0.0) : (ny < 0.0);

        if (isFlipped === true)
            this.#screenNormal.setXY(-nx, -ny);
        else
            this.#screenNormal.setXY(nx, ny);
    }

    // One particle from the shape, placed by t
    #emitOne(t)
    {
        let local = ParticleEmitter2D.#kLocal;   // Where it starts, in the emitter's space
        let world = ParticleEmitter2D.#kWorld;
        let dirX = 0.0;                           // Which way it heads, in the emitter's space
        let dirY = 0.0;
        let isWorldDir = false;                   // The direction is already in world space (not turned by t)

        switch (this.#type)
        {
            case EmitterType.kPoint:
            {
                const a = Math.random() * MathDefines.kTwoPi;
                local.setXY(0.0, 0.0);
                dirX = Math.cos(a);
                dirY = Math.sin(a);
                isWorldDir = true; // Every direction is as likely whatever t's rotation
                break;
            }

            case EmitterType.kLine:
            {
                const f = Math.random();
                local.setXY(this.#lineStart.x + ((this.#lineEnd.x - this.#lineStart.x) * f),
                            this.#lineStart.y + ((this.#lineEnd.y - this.#lineStart.y) * f));

                if (this.#lineNormal !== null)
                {
                    dirX = this.#lineNormal.x;
                    dirY = this.#lineNormal.y;
                }
                else
                {
                    dirX = this.#screenNormal.x;
                    dirY = this.#screenNormal.y;
                    isWorldDir = true;
                }
                break;
            }

            case EmitterType.kCircle:
            {
                const a = Math.random() * MathDefines.kTwoPi;
                dirX = Math.cos(a); // The edge's outward normal there
                dirY = Math.sin(a);
                local.setXY(dirX * this.#radius, dirY * this.#radius);
                break;
            }

            case EmitterType.kRing:
            {
                const a = Math.random() * MathDefines.kTwoPi;
                const inner2 = this.#ringInner * this.#ringInner;
                const r = Math.sqrt(inner2 + (Math.random() * ((this.#ringOuter * this.#ringOuter) - inner2))); // Even over the area
                const c = Math.cos(a);
                const s = Math.sin(a);
                local.setXY(c * r, s * r);

                // The outer edge's normal points out; the inner edge's points into the hole
                dirX = (this.#ringIsOutward === true) ? c : -c;
                dirY = (this.#ringIsOutward === true) ? s : -s;
                break;
            }

            case EmitterType.kCone:
            {
                const a = this.#coneDirection + ((Math.random() - 0.5) * this.#coneAngle);
                local.setXY(0.0, 0.0);
                dirX = Math.cos(a);
                dirY = Math.sin(a);
                break;
            }

            default:
                return false;
        }

        t.transformPoint(local, world);

        if (isWorldDir === false)
        {
            ParticleEmitter2D.#toWorldDirection(t, dirX, dirY, local);
            dirX = local.x;
            dirY = local.y;
        }

        const speed = this.#speed.random();
        const color = this.#colors[Math.floor(Math.random() * this.#colors.length)];

        return this.#particles.emit(world.x, world.y, dirX * speed, dirY * speed, this.#life.random(), this.#size.random(), color);
    }

    // Direction (x, y) through t's scale, shear and rotation (not its position), back to unit length, written into out and returned. A scale of 0 leaves it unturned.
    static #toWorldDirection(t, x, y, out)
    {
        let origin = ParticleEmitter2D.#kOrigin;
        origin.setXY(0.0, 0.0);
        t.transformPoint(origin, origin);

        out.setXY(x, y);
        t.transformPoint(out, out);

        const tx = out.x - origin.x;
        const ty = out.y - origin.y;
        const length = Math.sqrt((tx * tx) + (ty * ty));

        if (length < MathDefines.kEpsilon)
            out.setXY(x, y);
        else
            out.setXY(tx / length, ty / length);

        return out;
    }
}
