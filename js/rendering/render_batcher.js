"use strict";

/*
    RenderBatcher - Collects Model2Ds (Rect2D, Text2D, ...) during a frame,
    then draws them all in one go, layer by layer, grouped by Material.

    Layers run 0 - 7: 0 is drawn first (farthest back), 7 last (top-most).
    Within a layer, models are drawn in groups, binding once per group:
        - Instanced: models that canInstance() (Rect2D, Text2D, Sprite) are grouped
          by their textures and samplers (Material.getTextureKey()), whatever their
          Material's shader, and each group is a single instanced draw call. So a
          Sprite and a Rect2D drawing the same atlas share one call.
        - Everything else is grouped by Material and drawn one model at a time.

    Order: layers are always drawn in order, and within one group the
    submission order is kept. Different groups in the same layer may be
    drawn in any order, so use separate layers for things that must overlap
    a certain way (e.g. board 0, pieces 2, UI 5).

    Usage:
        let batcher = new RenderBatcher(); // After WGLV.init()
        let t = new Transform2D();

        // Each frame
        batcher.submit(boardRect, boardTransform, 0);
        batcher.submit(piece, t.setPosition(x, y), 2);   // The same model can be submitted again...
        batcher.submit(piece, t.setPosition(x2, y2), 2); // ...at another place each time
        batcher.submit(label, labelTransform, 5);        // A Text2D
        entity.submit(batcher, 3);                       // An Entity's model, and its children's
        batcher.render();                                // Draws everything and empties the batcher

    submit() captures the transform (the model's anchor: see
    Model2D.getRenderTransform()), the color (white unless one is given) and the UV rect (a
    Sprite's frame) at that moment, so one model can be drawn many times per
    frame (like a board square), and the transform can be reused straight
    away. Its size, mesh and Material are read when it's drawn, so don't
    unload or reload a model between submit() and render().

    Anything else that draws itself (e.g. Particles2D) can go on a layer with
    submitDrawable(obj, layer): obj.render() is called after that layer's
    models, in submission order. Nothing is captured; it draws as it is then.

    Lighting: setLayerLit(layer, true) lights every instanced model on that
    layer with the LightSet's lights (see lighting.js), still one draw call per
    group. A layer is all lit or not lit at all. Models keep their usual
    Materials: the batcher swaps its instanced shader for a lit one. A group
    whose Material has a second texture uses it as the normal map. Models
    drawn one at a time (RoundedRect2D, NinePatch2D, custom shaders) and
    drawables draw as they always do. Call LightSet.apply() each frame before
    render().

    Camera: setCamera(camera) gives the batcher one Camera2D. Every layer
    follows it (drawn through it, in world units) unless
    setLayerFollowsCamera(layer, false) makes the layer ignore it and draw in
    screen design units, e.g. the UI and HUD over a scrolling world. With no
    camera every layer draws in screen design units. render() leaves
    ClipSpace's camera as it found it.

        batcher.setCamera(camera);
        batcher.setLayerFollowsCamera(Layers.kUI, false);

    Culling: setLayerCulled(layer, true) makes submit() skip models on that
    layer whose box (Model2D._getCullBounds(), the world bounds unless the
    model has a cheaper one, see Skeleton2D.setCullBounds()) is out of view:
    the camera's world rect when the layer follows one, otherwise the design
    area being drawn (ClipSpace.getSurfaceRect(): the screen, or a pushed
    RenderTarget's). The view is taken at submit(), so move the camera (and
    push the target) first. Each view is kept and worked out again only
    when it can have changed (the camera's getVersion(), the surface's rect
    or scale), and the box comes from the transform submit() works out to
    draw with anyway, so culling costs one box test per model. Clip rects aren't looked at, and
    drawing that reaches outside the box (a drop shadow) can vanish a little
    early at the edge. Off by default. getCulledCount() is how many the last
    render() skipped.

    Post effects: setLayerPost(first, last, chain) draws layers first - last
    into a PostChain (post_effects.js), which runs its effects and draws the
    result back after the last of them, so later layers (a HUD, say) are left
    out. Ranges can nest (a bloom range inside a whole-screen CRT range) but
    not overlap otherwise, and a chain can only have one range. A render()
    with nothing on any of a range's layers skips its chain.

        batcher.setLayerPost(Layers.kWorld, Layers.kEffects, bloomChain);
        batcher.setLayerPost(RenderBatcher.kMinLayer, RenderBatcher.kMaxLayer, crtChain); // Everything

    Blend modes: each Material's (see BlendMode); models with different
    modes never share an instanced draw.

    Instance data: render() first writes every instanced model's values, on
    every layer, into one buffer and uploads it in a single call; each group
    then draws its own part of it (InstancedQuadMesh.render(count, first)).

    Binding: render() remembers the shader, textures and samplers it bound
    (BatchBinder, below) and skips binding them again, so groups sharing
    an atlas or shader cost no binds. getBindsSent() and getBindsSkipped()
    count them for the last render(). A model whose _internalRender() binds Materials of
    its own (Model2D.bindsOwnMaterials(), e.g. Skeleton2D) isn't bound for,
    and the record is forgotten after it; its getDrawCount() is added to the
    draw calls.

    Merged draws: models that bind their own Materials and share a
    Model2D.getBatchDrawer() (every Skeleton2D does) are handed to that
    drawer when they're next to each other in a group (the same Material,
    in submission order), and it draws them all at once, e.g. 40 skeletons
    on one atlas page in one draw call. Models of other groups in between
    keep them apart.

    CachedLayer (below) draws a batch once into a RenderTarget and shows it
    each frame as one textured rect.
*/
class RenderBatcher
{
    static kMinLayer = 0;
    static kMaxLayer = 7;
    static kLayerCount = 8;

    static #kFloatsPerInstance = 15; // Rect (4), scale + rotation (3), color (4), UV rect (4)
    static #kStartCapacity = 64;     // Instances; grows as needed
    static #kCullBox = new Bounds2D(); // Scratch for #isOutOfView()
    static #kCameraRect = new Vector4();
    static #kSurfaceRect = new Vector4();

    #groups;      // Per layer: group key (texture key string for instanced, else the Material) -> bucket, in order of first submission
    #drawables;   // Per layer: objects with render(), drawn after the layer's models
    #litLayers;   // Per layer: true if its instanced models are lit
    #ignoresCamera; // Per layer: true if it draws in screen design units whatever the camera
    #culledLayers;  // Per layer: true if submit() skips models out of view
    #culled;        // Models skipped as out of view since the last render()
    #lastCulled;    // ...and by the last render()
    #cameraView;    // Culling's view for layers following the camera (Bounds2D), and what it was built for (see #getCameraView())
    #cameraViewFor; // { camera, version, surface (Vector4), scale }
    #surfaceView;   // Culling's view for the other layers (Bounds2D), and the surface rect it was built for
    #surfaceViewFor;
    #camera;      // Camera2D the layers follow, or null
    #postRanges;  // { first, last, chain, isRunning }: PostChains around ranges of layers
    #postBegins;  // Per layer: ranges to begin before it, outermost first
    #postEnds;    // Per layer: ranges to end after it, innermost first
    #pool;        // Entry objects reused from frame to frame
    #poolUsed;
    #buckets;     // Bucket objects ({ entries, isInstanced, instFirst }: one group's entries, in submission order) reused from frame to frame
    #bucketsUsed;

    // Instanced Rect2D drawing; null shader if it couldn't be set up (every model is drawn on its own then)
    #instShader;
    #instMesh;
    #instData;
    #instCapacity;

    // Lit instanced drawing (LightSet's shaders): [one texture, with a normal map], each
    // a Shader; null until first needed, false if it couldn't be built
    #litShaders;

    #drawCalls;     // Draw calls made by the last render()
    #binder;        // BatchBinder: skips binds that would change nothing

    constructor()
    {
        this.#groups = [];
        this.#drawables = [];
        this.#litLayers = [];
        this.#ignoresCamera = [];
        this.#culledLayers = [];
        this.#culled = 0;
        this.#lastCulled = 0;
        this.#cameraView = new Bounds2D();
        this.#cameraViewFor = { camera: null, version: -1, surface: new Vector4(NaN, NaN, NaN, NaN), scale: NaN }; // NaN never matches: built on first use
        this.#surfaceView = new Bounds2D();
        this.#surfaceViewFor = new Vector4(NaN, NaN, NaN, NaN);
        this.#camera = null;
        this.#postRanges = [];
        this.#postBegins = [];
        this.#postEnds = [];

        for (let i = 0; i < RenderBatcher.kLayerCount; ++i)
        {
            this.#groups.push(new Map());
            this.#drawables.push([]);
            this.#litLayers.push(false);
            this.#ignoresCamera.push(false);
            this.#culledLayers.push(false);
            this.#postBegins.push([]);
            this.#postEnds.push([]);
        }

        this.#litShaders = [null, null];

        this.#pool = [];
        this.#poolUsed = 0;
        this.#buckets = [];
        this.#bucketsUsed = 0;

        this.#instShader = null;
        this.#instMesh = new InstancedQuadMesh();
        this.#instData = null;
        this.#instCapacity = 0;

        this.#drawCalls = 0;
        this.#binder = new BatchBinder();

        if (this.#setupInstancing() === false)
            console.error("RenderBatcher couldn't set up instanced drawing; Rect2Ds will be drawn one at a time");
    }

    /*
        Queues a Model2D (including Text2D) for the next render(), drawn at transform
        (a Transform2D, copied: its position is the model's anchor), on a layer from
        0 (back) to 7 (front). material draws it instead of its own (see
        Model2D.render()), or null for its own; color (a Vector4, copied) tints it,
        white by default. Returns false if it isn't loaded, or the transform, layer
        or material isn't valid. On a culled layer (setLayerCulled()) a model out of
        view is skipped, and still returns true.
    */
    submit(model, transform, layer = 0, material = null, color = Vector4.kWhite)
    {
        if (Number.isInteger(layer) === false || layer < RenderBatcher.kMinLayer || layer > RenderBatcher.kMaxLayer)
        {
            console.error(`RenderBatcher.submit(): layer must be ${RenderBatcher.kMinLayer} - ${RenderBatcher.kMaxLayer}`);
                return false;
        }

        if ((model instanceof Model2D) === false)
        {
            console.error("RenderBatcher.submit() needs a Model2D (Rect2D, Text2D, ...)");
                return false;
        }

        if ((transform instanceof Transform2D) === false)
        {
            console.error("RenderBatcher.submit() needs a Transform2D to draw the model at");
                return false;
        }

        if (model.isLoaded() === false)
            return false; // e.g. a Text2D before its text is set

        if (material !== null && ((material instanceof Material) === false || material.isLoaded() === false))
        {
            console.error("RenderBatcher.submit() needs a loaded Material, or null for the model's own");
                return false;
        }

        // Worked out once, for culling and to draw with: from the bottom-left corner, not the anchor (see Model2D._internalRender())
        let e = this.#nextEntry();
        model.getRenderTransform(transform, e.transform);

        if (this.#culledLayers[layer] === true && this.#isOutOfView(model, e.transform, layer) === true)
        {
            --this.#poolUsed; // The entry goes back unused (it's the last one taken, and holds no model)
            ++this.#culled;
                return true; // Submitted; there's just nothing to draw
        }

        material = material ?? model.getMaterial();
        const instanced = (this.#instShader !== null && model.canInstance(material) === true);
        const key = instanced ? material.getTextureKey() : material; // Strings and Materials never collide as Map keys
        let groups = this.#groups[layer];
        let bucket = groups.get(key);

        if (bucket === undefined)
        {
            bucket = this.#nextBucket(instanced);
            groups.set(key, bucket);
        }

        e.model = model;
        e.material = material;
        e.uvRect.copy(model.getUVRect());

        const c = color ?? Vector4.kWhite;
        e.color.set(c);

        bucket.entries.push(e);
            return true;
    }

    /*
        Queues anything with a render() method (e.g. Particles2D) on a layer. It's drawn
        after that layer's models, as it is at render() time. Returns false if it has no
        render() or the layer isn't valid.
    */
    submitDrawable(drawable, layer = 0)
    {
        if (Number.isInteger(layer) === false || layer < RenderBatcher.kMinLayer || layer > RenderBatcher.kMaxLayer)
        {
            console.error(`RenderBatcher.submitDrawable(): layer must be ${RenderBatcher.kMinLayer} - ${RenderBatcher.kMaxLayer}`);
                return false;
        }

        if (typeof drawable?.render !== "function")
        {
            console.error("RenderBatcher.submitDrawable() needs an object with a render() method");
                return false;
        }

        this.#drawables[layer].push(drawable);
            return true;
    }

    /*
        Lights every instanced model on a layer (true) or none of them (false, the
        default). Kept until changed; clear() and render() leave it alone. Returns
        false if the layer isn't valid.
    */
    setLayerLit(layer, lit)
    {
        if (Number.isInteger(layer) === false || layer < RenderBatcher.kMinLayer || layer > RenderBatcher.kMaxLayer)
        {
            console.error(`RenderBatcher.setLayerLit(): layer must be ${RenderBatcher.kMinLayer} - ${RenderBatcher.kMaxLayer}`);
                return false;
        }

        this.#litLayers[layer] = (lit === true);
            return true;
    }

    isLayerLit(layer) { return (this.#litLayers[layer] === true); }

    // The Camera2D the layers follow, or null for none (every layer in screen design units). Kept until changed.
    setCamera(camera)
    {
        if (camera !== null && (camera instanceof Camera2D) === false)
        {
            console.error("RenderBatcher.setCamera() needs a Camera2D or null");
                return false;
        }

        this.#camera = camera;
            return true;
    }

    getCamera() { return this.#camera; }

    /*
        Whether a layer draws through the camera (true, the default) or ignores it and
        draws in screen design units (false). Kept until changed. Returns false if the
        layer isn't valid.
    */
    setLayerFollowsCamera(layer, follows)
    {
        if (Number.isInteger(layer) === false || layer < RenderBatcher.kMinLayer || layer > RenderBatcher.kMaxLayer)
        {
            console.error(`RenderBatcher.setLayerFollowsCamera(): layer must be ${RenderBatcher.kMinLayer} - ${RenderBatcher.kMaxLayer}`);
                return false;
        }

        this.#ignoresCamera[layer] = (follows === false);
            return true;
    }

    doesLayerFollowCamera(layer) { return (this.#ignoresCamera[layer] !== true); }

    /*
        Whether submit() skips models on a layer that are out of view (true) or queues
        them all (false, the default; see the top of this file). Kept until changed.
        Returns false if the layer isn't valid.
    */
    setLayerCulled(layer, culled)
    {
        if (Number.isInteger(layer) === false || layer < RenderBatcher.kMinLayer || layer > RenderBatcher.kMaxLayer)
        {
            console.error(`RenderBatcher.setLayerCulled(): layer must be ${RenderBatcher.kMinLayer} - ${RenderBatcher.kMaxLayer}`);
                return false;
        }

        this.#culledLayers[layer] = (culled === true);
            return true;
    }

    isLayerCulled(layer) { return (this.#culledLayers[layer] === true); }

    /*
        Draws layers first - last through a loaded PostChain (see the top of this file).
        Kept until clearLayerPost(). Returns false (changing nothing) if the range isn't
        valid, overlaps another without nesting, or the chain already has a range.
    */
    setLayerPost(first, last, chain)
    {
        const isLayer = (l) => (Number.isInteger(l) === true && l >= RenderBatcher.kMinLayer && l <= RenderBatcher.kMaxLayer);

        if (isLayer(first) === false || isLayer(last) === false || first > last)
        {
            console.error(`RenderBatcher.setLayerPost(): first and last must be layers ${RenderBatcher.kMinLayer} - ${RenderBatcher.kMaxLayer}, first <= last`);
                return false;
        }

        if ((chain instanceof PostChain) === false || chain.isLoaded() === false)
        {
            console.error("RenderBatcher.setLayerPost() needs a loaded PostChain");
                return false;
        }

        for (const r of this.#postRanges)
        {
            const isApart = (last < r.first || first > r.last);
            const isNested = ((first >= r.first && last <= r.last) || (r.first >= first && r.last <= last));

            if (r.chain === chain)
            {
                console.error("RenderBatcher.setLayerPost(): that chain already has a range; clearLayerPost() it first");
                    return false;
            }

            if (isApart === false && (isNested === false || (first === r.first && last === r.last)))
            {
                console.error(`RenderBatcher.setLayerPost(): ${first} - ${last} overlaps ${r.first} - ${r.last}; ranges can only nest`);
                    return false;
            }
        }

        this.#postRanges.push({ first: first, last: last, chain: chain, isRunning: false });
        this.#sortPostRanges();
            return true;
    }

    // Stops drawing through chain
    clearLayerPost(chain)
    {
        this.#postRanges = this.#postRanges.filter((r) => r.chain !== chain);
        this.#sortPostRanges();
    }

    // The PostChain whose range starts at first and ends at last, or null
    getLayerPost(first, last) { return this.#postRanges.find((r) => r.first === first && r.last === last)?.chain ?? null; }

    // Draws everything submitted since the last render(), back layer to front, then empties the batcher
    render()
    {
        this.#drawCalls = 0;

        // Anything may have bound since the last render(); the binder starts knowing nothing
        let binder = this.#binder;
        binder.reset();
        binder.resetCounts();

        const before = ClipSpace.getCamera(); // Put back afterwards

        this.#uploadInstances(); // Every layer's instanced values, in one upload

        for (let l = 0; l < RenderBatcher.kLayerCount; ++l)
        {
            for (const r of this.#postBegins[l])
            {
                r.isRunning = (this.#hasAnything(r.first, r.last) === true && r.chain.begin() === true);
                binder.reset(); // The chain may have bound its own
            }

            if (this.#groups[l].size > 0 || this.#drawables[l].length > 0)
            {
                ClipSpace.setCamera((this.#ignoresCamera[l] === true) ? null : this.#camera);
                this.#renderModels(this.#groups[l], this.#litLayers[l]);

                for (const d of this.#drawables[l])
                {
                    d.render();
                    binder.reset(); // It binds its own
                    ++this.#drawCalls; // Counted as one, though a drawable may draw more or nothing
                }
            }

            for (const r of this.#postEnds[l])
            {
                if (r.isRunning === true)
                {
                    r.chain.end();
                    binder.reset(); // Its effects bind their own
                }

                r.isRunning = false;
            }
        }

        ClipSpace.setCamera(before);
        this.#lastCulled = this.#culled;
        this.clear();
    }

    // Drops everything submitted without drawing it
    clear()
    {
        for (let l = 0; l < RenderBatcher.kLayerCount; ++l)
        {
            this.#groups[l].clear();
            this.#drawables[l].length = 0;
        }

        for (let i = 0; i < this.#poolUsed; ++i)
        {
            this.#pool[i].model = null; // Don't keep models alive
            this.#pool[i].material = null;
        }

        for (let i = 0; i < this.#bucketsUsed; ++i)
            this.#buckets[i].entries.length = 0;

        this.#poolUsed = 0;
        this.#bucketsUsed = 0;
        this.#culled = 0;
    }

    // Draw calls the last render() made
    getDrawCallCount() { return this.#drawCalls; }

    // Models submit() skipped as out of view for the last render() (see setLayerCulled())
    getCulledCount() { return this.#lastCulled; }

    // GL bind calls the last render() sent (shaders, active units, textures, samplers, sampler uniforms), and the binds it skipped as they'd change nothing
    getBindsSent() { return this.#binder.getSentCount(); }
    getBindsSkipped() { return this.#binder.getSkippedCount(); }

    // Frees the GPU objects; the batcher can't be used afterwards
    unload()
    {
        this.clear();

        this.#instMesh.unload();

        this.#instShader = null; // ShaderManager's, shared; left loaded
        this.#instData = null;
        this.#instCapacity = 0;
        this.#litShaders = [null, null]; // LightSet's; shared, so left loaded
    }

    // *** Internal Methods ***

    // Per layer, the ranges to begin (outermost, the longest, first) and end (innermost first)
    #sortPostRanges()
    {
        for (let l = 0; l < RenderBatcher.kLayerCount; ++l)
        {
            this.#postBegins[l] = this.#postRanges.filter((r) => r.first === l).sort((a, b) => (b.last - b.first) - (a.last - a.first));
            this.#postEnds[l] = this.#postRanges.filter((r) => r.last === l).sort((a, b) => (a.last - a.first) - (b.last - b.first));
        }
    }

    // True if model's cull box drawn with renderTransform (its getRenderTransform()) misses the view: the camera's world rect if layer follows it, else the surface's design rect
    #isOutOfView(model, renderTransform, layer)
    {
        const view = (this.#camera !== null && this.#ignoresCamera[layer] === false) ? this.#getCameraView() : this.#getSurfaceView();
            return (model._getCullBounds(renderTransform, RenderBatcher.#kCullBox).intersects(view) === false);
    }

    /*
        The camera's world rect as a Bounds2D, built again only when it could differ: another
        camera, a camera change (getVersion()), or another surface rect or scale (with no
        viewport set the camera sees the whole surface, and pixel snapping uses its scale).
    */
    #getCameraView()
    {
        const camera = this.#camera;
        const version = camera.getVersion();
        const surface = ClipSpace.getSurfaceRect(RenderBatcher.#kSurfaceRect);
        const scale = ClipSpace.getSurfaceScale();
        let built = this.#cameraViewFor;

        if (camera !== built.camera || version !== built.version || scale !== built.scale || RenderBatcher.#isSameRect(surface, built.surface) === false)
        {
            this.#cameraView.setFromVector4(camera.getWorldBounds(RenderBatcher.#kCameraRect));
            built.camera = camera;
            built.version = version;
            built.scale = scale;
            built.surface.set(surface);
        }

        return this.#cameraView;
    }

    // The surface's design rect (the canvas, or the RenderTarget being drawn) as a Bounds2D, built again only when it changes
    #getSurfaceView()
    {
        const surface = ClipSpace.getSurfaceRect(RenderBatcher.#kSurfaceRect);

        if (RenderBatcher.#isSameRect(surface, this.#surfaceViewFor) === false)
        {
            this.#surfaceView.setFromVector4(surface);
            this.#surfaceViewFor.set(surface);
        }

        return this.#surfaceView;
    }

    static #isSameRect(a, b) { return (a.x === b.x && a.y === b.y && a.z === b.z && a.w === b.w); }

    // True if anything was submitted on layers first - last
    #hasAnything(first, last)
    {
        for (let l = first; l <= last; ++l)
        {
            if (this.#groups[l].size > 0 || this.#drawables[l].length > 0)
                return true;
        }

        return false;
    }

    /*
        Writes every instanced bucket's values into #instData, each bucket's run starting
        at its instFirst, and uploads them all at once. Buckets are already grouped
        and in submission order (see submit()), so nothing is sorted. Runs go in the
        order buckets were first used, whatever their layer: each group draws only its own.
    */
    #uploadInstances()
    {
        let total = 0; // Stays 0 without the instanced shader: nothing is instanced

        for (let b = 0; b < this.#bucketsUsed; ++b)
        {
            const bucket = this.#buckets[b];

            if (bucket.isInstanced === true)
                total += bucket.entries.length;
        }

        if (total === 0)
            return;

        this.#reserve(total);

        let d = this.#instData;
        let o = 0;
        let first = 0;

        for (let b = 0; b < this.#bucketsUsed; ++b)
        {
            const bucket = this.#buckets[b];

            if (bucket.isInstanced === false)
                continue;

            const list = bucket.entries;
            bucket.instFirst = first; // Where its run starts

            for (let i = 0; i < list.length; ++i)
            {
                const e = list[i];
                const m = e.model;
                const t = e.transform;

                d[o++] = t.getX();
                d[o++] = t.getY();
                d[o++] = m.getWidth() / 2.0;
                d[o++] = m.getHeight() / 2.0;
                d[o++] = t.getScaleX();
                d[o++] = t.getScaleY();
                d[o++] = t.getRotation();
                d[o++] = e.color.x;
                d[o++] = e.color.y;
                d[o++] = e.color.z;
                d[o++] = e.color.w;
                d[o++] = e.uvRect.getX();
                d[o++] = e.uvRect.getY();
                d[o++] = e.uvRect.getWidth();
                d[o++] = e.uvRect.getHeight();
                ++first;
            }
        }

        this.#instMesh.updateInstanceData(d, 0, o);
    }

    // Draws one layer's models, group by group in order of first submission; lit lights the instanced groups
    #renderModels(groups, lit)
    {
        // Each bucket is one group: all instanced with the same textures, or all the same Material drawn one at a time
        for (const bucket of groups.values())
        {
            if (bucket.isInstanced === true)
                this.#drawInstanced(bucket, lit);
            else
                this.#drawEach(bucket.entries);
        }
    }

    #nextEntry()
    {
        if (this.#poolUsed === this.#pool.length)
        {
            this.#pool.push({
                model: null, material: null,
                transform: new Transform2D(), color: new Vector4(), uvRect: new UVRect()
            });
        }

        return this.#pool[this.#poolUsed++];
    }

    // An empty bucket for a new group, reused from the pool
    #nextBucket(isInstanced)
    {
        if (this.#bucketsUsed === this.#buckets.length)
            this.#buckets.push({ entries: [], isInstanced: false, instFirst: 0 });

        let bucket = this.#buckets[this.#bucketsUsed++];
        bucket.isInstanced = isInstanced;
        bucket.instFirst = 0;
            return bucket;
    }

    /*
        Binds the Material once (skipping what's already bound), then draws each model
        with its captured values. A model that binds its own Materials (Skeleton2D) gets
        no bind; the binder forgets what's bound after it, so the next model binds again.
        Consecutive ones with the same Model2D.getBatchDrawer() are drawn by it together.
    */
    #drawEach(list)
    {
        const end = list.length;
        let isBound = false;

        for (let i = 0; i < end; ++i)
        {
            const e = list[i];

            if (e.model.bindsOwnMaterials() === true)
            {
                const drawer = e.model.getBatchDrawer();
                let last = i + 1; // After the last entry for this drawer

                while (drawer !== null && last < end && list[last].model.getBatchDrawer() === drawer)
                    ++last;

                if (last - i > 1)
                {
                    // Consecutive models with the same drawer: drawn together, in order
                    drawer.begin();

                    for (let j = i; j < last; ++j)
                        drawer.add(list[j].model, list[j].transform, list[j].color);

                    this.#drawCalls += drawer.end();
                    i = last - 1;
                }
                else
                {
                    e.model._internalRender(e.transform, e.color, e.uvRect, e.material);
                    this.#drawCalls += e.model.getDrawCount();
                }

                this.#binder.reset();
                isBound = false;
                continue;
            }

            if (isBound === false)
            {
                this.#binder.bindMaterial(e.material, true);
                isBound = true;
            }

            e.model._internalRender(e.transform, e.color, e.uvRect, e.material);
            ++this.#drawCalls;
        }
    }

    // Draws quads sharing textures and samplers in one instanced call, from the values #uploadInstances() sent; lit uses a lit shader
    #drawInstanced(bucket, lit)
    {
        // Any Material in the group has the same textures and samplers; bind just those, then the instanced shader
        const list = bucket.entries;
        const material = list[0].material;
        let shader = this.#instShader;

        if (lit === true)
        {
            const litShader = this.#getLitShader(material.getTexture(1) !== null); // Texture 1 is the normal map

            if (litShader !== false)
                shader = litShader;
        }

        this.#binder.bindMaterial(material, false);
        this.#binder.bindShader(shader); // Positions reach the screen through the Frame block (ClipSpace)

        this.#instMesh.render(list.length, bucket.instFirst);

        ++this.#drawCalls;
    }

    // Makes room for count instances, on the CPU and GPU
    #reserve(count)
    {
        if (count <= this.#instCapacity)
            return;

        let capacity = Math.max(this.#instCapacity, RenderBatcher.#kStartCapacity);

        while (capacity < count)
            capacity *= 2;

        this.#instData = new Float32Array(capacity * RenderBatcher.#kFloatsPerInstance);
        this.#instCapacity = capacity;
        this.#instMesh.setInstanceData(this.#instData);
    }

    // LightSet's lit instanced shader, set up the first time; false (drawn unlit) if it can't be built
    #getLitShader(withNormalMap)
    {
        const i = (withNormalMap === true) ? 1 : 0;

        if (this.#litShaders[i] === null)
        {
            const gl = WGLV.context;
            const shader = (withNormalMap === true) ? LightSet.getInstancedNormalMapShader() : LightSet.getInstancedShader();

            if (shader === null)
            {
                console.error("RenderBatcher: a lit shader couldn't be built; lit layers will draw unlit");
                this.#litShaders[i] = false;
            }
            else
            {
                // Texture units never change; uniform values stay with the program. Through the binder, as this runs mid-render().
                this.#binder.bindShader(shader);
                gl.uniform1i(shader.getUniform("u_tex0"), 0);
                gl.uniform1i(shader.getUniform("u_tex1"), 1); // null location (no normal map) is ignored

                this.#litShaders[i] = shader;
            }
        }

        return this.#litShaders[i];
    }

    #setupInstancing()
    {
        const gl = WGLV.context;
        const shader = ShaderManager.get(Rect2DInstancedShaderSource); // Shared by every batcher

        if (shader === null)
            return false;

        // Texture unit 0 never changes; uniform values stay with the program
        shader.bind();
        gl.uniform1i(shader.getUniform("u_tex0"), 0);

        // Unit quad (0,0) - (1,1), shared by every instance, plus the interleaved per-instance values
        const attribs = [
            [InstancedAttributes.kRect, 0],
            [InstancedAttributes.kScaleRot, 4],
            [InstancedAttributes.kColor, 7],
            [InstancedAttributes.kVector0, 11] // UV rect
        ];

        if (this.#instMesh.load(new Float32Array([0, 0,  1, 0,  1, 1,  0, 1]), RenderBatcher.#kFloatsPerInstance, attribs) === false)
            return false; // The shader is ShaderManager's; left loaded

        this.#instShader = shader;
        this.#reserve(RenderBatcher.#kStartCapacity);
            return true;
    }
}

/*
    BatchBinder - RenderBatcher's record of the shader, textures and samplers it
    bound during a render(), so binding the same ones again sends nothing to
    the GL. Each texture unit (0 - 3) is tracked by what it really binds
    (an AtlasSubTexture binds its atlas's Texture), so models using different
    parts of one atlas, or different Materials with the same textures, share
    the bind.

    Anything else that binds (a drawable, a post chain) leaves the record
    wrong, so RenderBatcher calls reset() at the start of render() and after each
    of those. Uniforms are left to the Materials; sampler uniforms are
    program state, so each Material's are pointed at their units once per
    shader (Material.setTextureUnits()).

    Counts the binds it sent and the ones it skipped (see RenderBatcher.getBindsSent()).
*/
class BatchBinder
{
    static #kUnitCount = 4;

    #shader;      // The Shader last bound, or null if unknown
    #activeUnit;  // The texture unit last made active, or -1 if unknown
    #textures;    // Per unit: what was last bound (BaseTexture.getTexture()), or null if unknown
    #samplers;    // Per unit: the Sampler last bound, or null if unknown
    #unitsSetFor; // Material -> the Shader its sampler uniforms were last pointed at their units in
    #sent;        // GL calls sent since resetCounts()
    #skipped;     // Binds skipped since resetCounts(), as they'd change nothing

    constructor()
    {
        this.#textures = new Array(BatchBinder.#kUnitCount).fill(null);
        this.#samplers = new Array(BatchBinder.#kUnitCount).fill(null);
        this.#unitsSetFor = new WeakMap();
        this.reset();
        this.resetCounts();
    }

    // Forgets what's bound; the next binds are all sent
    reset()
    {
        this.#shader = null;
        this.#activeUnit = -1;
        this.#textures.fill(null);
        this.#samplers.fill(null);
    }

    resetCounts()
    {
        this.#sent = 0;
        this.#skipped = 0;
    }

    getSentCount() { return this.#sent; }
    getSkippedCount() { return this.#skipped; }

    bindShader(shader)
    {
        if (shader === this.#shader)
        {
            ++this.#skipped;
                return;
        }

        shader.bind();
        this.#shader = shader;
        ++this.#sent;
    }

    // Sets material's blend mode and binds each texture with its sampler; withShader binds its shader too
    bindMaterial(material, withShader)
    {
        RenderState.setBlendMode(material.getBlendMode());

        if (withShader === true)
        {
            const shader = material.getShader();
            this.bindShader(shader);

            if (this.#unitsSetFor.get(material) !== shader)
            {
                material.setTextureUnits();
                this.#unitsSetFor.set(material, shader);
                ++this.#sent;
            }
        }

        const count = Math.min(material.getTextureCount(), BatchBinder.#kUnitCount);

        for (let unit = 0; unit < count; ++unit)
            this.#bindUnit(unit, material.getTexture(unit), material.getUnitSampler(unit));
    }

    // *** Internal Methods ***

    #bindUnit(unit, texture, sampler)
    {
        const bound = texture.getTexture(); // What texture.bind() binds

        if (bound !== this.#textures[unit])
        {
            if (unit !== this.#activeUnit)
            {
                const gl = WGLV.context;

                gl.activeTexture(gl.TEXTURE0 + unit);
                this.#activeUnit = unit;
                ++this.#sent;
            }

            texture.bind();
            this.#textures[unit] = bound;
            ++this.#sent;
        }
        else
            ++this.#skipped;

        if (sampler !== this.#samplers[unit])
        {
            sampler.bind(unit);
            this.#samplers[unit] = sampler;
            ++this.#sent;
        }
        else
            ++this.#skipped;
    }
}

/*
    CachedLayer - Something that changes rarely (a panel of UI, a static
    background) drawn once into its own target, then shown each frame as a
    single textured rect: one draw call however much it holds.

        let panel = new CachedLayer();
        panel.load(100, 600, 500, 300);              // Design units: what it covers on the screen

        // Each frame
        panel.update(() => {                         // Draws only when needed (see below)
            uiBatcher.submit(...);
            uiBatcher.render();
        });
        panel.submit(batcher, Layers.kUI);           // Or panel.render()

        panel.markDirty();                           // After changing what it shows

    It's drawn again when marked dirty, when the view scale changes (so it
    stays sharp: its pixel size is its design size times the view scale) and
    after its contents are lost (a lost context). The draw function draws in
    screen design units; only what falls inside the layer's rect is kept.
*/
class CachedLayer
{
    #target;
    #rect;        // Rect2D showing the target's texture
    #transform;   // Where the rect is drawn: the area's bottom-left corner
    #color;       // Vector4 the rect is drawn with (see setColor())
    #area;       // Vector4: x, y, width, height in design units
    #isDirty;
    #drawnScale;  // The view scale it was last drawn at
    #drawnVersion;

    constructor()
    {
        this.#target = new RenderTarget();
        this.#rect = new Rect2D();
        this.#transform = new Transform2D();
        this.#color = new Vector4(1, 1, 1, 1);
        this.#area = new Vector4();
        this.#isDirty = true;
        this.#drawnScale = 0.0;
        this.#drawnVersion = -1;
    }

    /*
        Covers the design rect (x, y, width, height). options: { format, samples } as for
        RenderTarget (samples smooths shapes' edges). Returns false on failure.
    */
    load(x, y, width, height, options = null)
    {
        if (Number.isFinite(x) === false || Number.isFinite(y) === false || Number.isFinite(width) === false ||
            Number.isFinite(height) === false || width <= 0.0 || height <= 0.0)
        {
            console.error("CachedLayer.load() needs a position and a size above 0");
                return false;
        }

        const size = CachedLayer.#pixelSize(width, height);

        if (this.#target.loadFixed(size.width, size.height, options) === false)
            return false;

        this.#target.setDesignRect(x, y, width, height);
        this.#area.setXYZW(x, y, width, height);

        const material = MaterialManager.load(Rect2D.getDefaultShader(), [this.#target.getTexture()], null, BlendMode.kPremultiplied);

        if (material === null || this.#rect.load(material, width, height) === false)
        {
            console.error("CachedLayer.load() couldn't make the rect that shows it");
            this.#target.unload();
                return false;
        }

        this.#transform.setPosition(x, y);
        this.#isDirty = true;
            return true;
    }

    // Draws it again on the next update()
    markDirty() { this.#isDirty = true; }

    // True if the next update() will draw
    needsRedraw()
    {
        return (this.#isDirty === true || this.#drawnScale !== WGLV.getViewScale() || this.#drawnVersion !== this.#target.getVersion());
    }

    // Calls drawFn (which draws in screen design units) into the layer if it needs drawing. Returns true if it drew.
    update(drawFn)
    {
        if (this.#target.isLoaded() === false || this.needsRedraw() === false)
            return false;

        // Sharp at the view's scale
        const scale = WGLV.getViewScale();

        if (scale !== this.#drawnScale)
        {
            const size = CachedLayer.#pixelSize(this.#area.z, this.#area.w);
            this.#target.resize(size.width, size.height);
        }

        if (RenderTargetStack.push(this.#target) === false)
            return false;

        drawFn();
        RenderTargetStack.pop();

        this.#isDirty = false;
        this.#drawnScale = scale;
        this.#drawnVersion = this.#target.getVersion();
            return true;
    }

    // Queues the layer on a batcher layer (one instanced quad)
    submit(batcher, layer) { return batcher.submit(this.#rect, this.#transform, layer, null, this.#color); }

    render() { this.#rect.render(this.#transform, null, this.#color); }

    // Tints or fades it when drawn (a Vector4, copied; premultiplied, so (a, a, a, a) fades it); white by default
    setColor(color) { this.#color.set(color); }
    getColor() { return this.#color; } // Read-only; change it with setColor()

    // The Rect2D showing it; don't load it again
    getRect2D() { return this.#rect; }
    getTarget() { return this.#target; }

    unload()
    {
        this.#rect.unload();
        this.#target.unload();
        this.#isDirty = true;
        this.#drawnScale = 0.0;
    }

    // *** Internal Methods ***

    static #pixelSize(width, height)
    {
        const scale = WGLV.getViewScale();
            return { width: Math.max(1, Math.ceil(width * scale)), height: Math.max(1, Math.ceil(height * scale)) };
    }
}
