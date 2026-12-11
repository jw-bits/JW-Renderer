"use strict";

/*
    RenderBatcher - Collects Model2Ds (Rect2D, Text2D, ...) during a frame,
    then draws them all in one go, layer by layer, grouped by Material.

    Layers run 0 - 7: 0 is drawn first (farthest back), 7 last (top-most).
    Within a layer, each thing submitted has a layer z (a whole number, 0 unless
    given): higher is in front. Models with the same layer z are drawn in
    groups, binding once per group:
        - Instanced: models that canInstance() (Rect2D, Text2D, Sprite) are grouped
          by their textures and samplers (Material.getTextureKey()), whatever their
          Material's shader, and each group is a single instanced draw call. So a
          Sprite and a Rect2D drawing the same atlas share one call.
        - Everything else is grouped by Material and drawn one model at a time.

    Order: layers are always drawn in order (e.g. board 0, pieces 2, UI 5), then
    layer z within each, and within one group the submission order is kept.
    Different groups with the same layer and layer z may be drawn in any
    order, so give things that must overlap a certain way different ones.

    Layer z and draw calls: each layer z in use is drawn apart, so more of them
    can mean more draw calls. Where one ends and the next starts with the same
    group, the two are drawn as one: sprites from one atlas, each with a
    layer z of its own (sorted by y, say), are still a single draw call.

    Usage:
        let batcher = new RenderBatcher(); // After WGLV.init()
        let t = new Transform2D();

        // Each frame
        batcher.submit(boardRect, boardTransform, 0);
        batcher.submit(piece, t.setPosition(x, y), 2);   // The same model can be submitted again...
        batcher.submit(piece, t.setPosition(x2, y2), 2); // ...at another place each time
        batcher.submit(label, labelTransform, 5);        // A Text2D
        batcher.submit(tree, treeTransform, 2, null, Vector4.kWhite, 10); // Layer 2, in front of its pieces (layer z 10)
        entity.submit(batcher, 3);                       // An Entity's model, and its children's, at their layer z (Entity.setLayerZ())
        batcher.render();                                // Draws everything and empties the batcher

    submit() captures the transform (the model's anchor: see
    Model2D.getRenderTransform()), the color (white unless one is given) and the UV rect (a
    Sprite's frame) at that moment, so one model can be drawn many times per
    frame (like a board square), and the transform can be reused straight
    away. Its size, mesh and Material are read when it's drawn, so don't
    unload or reload a model between submit() and render().

    Anything else that draws itself (e.g. Particles2D) can go on a layer with
    submitDrawable(obj, layer, layerZ): obj.render() is called after the models
    with that layer and layer z, in submission order. Nothing is captured; it draws as it is then.

    Lighting: setLayerLit(layer, true) lights every instanced model on that
    layer with the LightSet's lights (see lighting.js), still one draw call per
    group. A layer is all lit or not lit at all. Models keep their usual
    Materials: the batcher swaps its instanced shader for a lit one. A group
    whose Material has a second texture uses it as the normal map. Models
    drawn one at a time (RoundedRect2D, NinePatch2D, custom shaders) and
    drawables draw as they always do. Call LightSet.apply() each frame before
    render().

    Alpha depth: setLayerAlphaDepth(layer, true) makes instanced models on
    that layer hide what's below them wherever their texture is opaque, even
    while they're faded. So a ship made of several sprites fades as one,
    instead of its lower pieces showing through its upper ones. Give pieces
    that overlap different layer z values: those with the same one don't hide
    each other.
        - Each instanced group is drawn twice: once to mark its opaque pixels
          in the depth buffer, once as usual, skipping pixels that are below a
          mark. A layer using only one layer z is drawn once.
        - It needs a depth buffer: WGLV.init(canvasId, { depth: true }), or the
          depth option of a RenderTarget, PostChain or CachedLayer. Without
          one, the layer draws as usual.
        - Only the texture's alpha counts, so a model made see-through by its
          color alone also hides what's below it, at any alpha. Keep one that
          should be seen through on another layer.
        - Models drawn one at a time and drawables hide nothing and are never
          hidden. Additive, multiply and screen models hide nothing.

        batcher.setLayerAlphaDepth(Layers.kShips, true);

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

    static #kFloatsPerInstance = 16; // Rect (4), scale + rotation + depth (4), color (4), UV rect (4)
    static #kStartCapacity = 64;     // Instances; grows as needed
    static #kCullBox = new Bounds2D(); // Scratch for #isOutOfView()
    static #kCameraRect = new Vector4();
    static #kSurfaceRect = new Vector4();

    #layers;      // Per layer: { slices, byZ, last }: its slices (one for each layer z in use), the same by layer z, and the one last submitted to (or null)
    #litLayers;   // Per layer: true if its instanced models are lit
    #alphaDepthLayers;  // Per layer: true if its instanced models hide what's below them (see setLayerAlphaDepth())
    #isNoDepthReported; // True once a missing depth buffer has been reported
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
    #slices;      // Slice objects ({ z, depth, groups, drawables }) reused from frame to frame. groups: group key (texture key string for instanced, else the Material) -> bucket, in order of first submission; drawables: objects with render(), drawn after them; depth: its instanced models' (0 unless on an alpha depth layer)
    #slicesUsed;

    // Instanced Rect2D drawing; null shader if it couldn't be set up (every model is drawn on its own then)
    #instShader;
    #instMesh;
    #instData;
    #instCapacity;

    // Lit instanced drawing (LightSet's shaders): [one texture, with a normal map], each
    // a Shader; null until first needed, false if it couldn't be built
    #litShaders;

    #markShader;    // Marks alpha depth layers; null until first needed, false if it couldn't be built

    #drawCalls;     // Draw calls made by the last render()
    #binder;        // BatchBinder: skips binds that would change nothing

    constructor()
    {
        this.#layers = [];
        this.#litLayers = [];
        this.#alphaDepthLayers = [];
        this.#isNoDepthReported = false;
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
            this.#layers.push({ slices: [], byZ: new Map(), last: null });
            this.#litLayers.push(false);
            this.#alphaDepthLayers.push(false);
            this.#ignoresCamera.push(false);
            this.#culledLayers.push(false);
            this.#postBegins.push([]);
            this.#postEnds.push([]);
        }

        this.#litShaders = [null, null];
        this.#markShader = null;

        this.#pool = [];
        this.#poolUsed = 0;
        this.#buckets = [];
        this.#bucketsUsed = 0;
        this.#slices = [];
        this.#slicesUsed = 0;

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
        white by default. layerZ is its place within the layer (a whole number, higher
        in front). Returns false if it isn't loaded, or the transform, layer, material
        or layerZ isn't valid. On a culled layer (setLayerCulled()) a model out of
        view is skipped, and still returns true.
    */
    submit(model, transform, layer = 0, material = null, color = Vector4.kWhite, layerZ = 0)
    {
        if (Number.isInteger(layer) === false || layer < RenderBatcher.kMinLayer || layer > RenderBatcher.kMaxLayer)
        {
            console.error(`RenderBatcher.submit(): layer must be ${RenderBatcher.kMinLayer} - ${RenderBatcher.kMaxLayer}`);
                return false;
        }

        if (Number.isInteger(layerZ) === false)
        {
            console.error("RenderBatcher.submit(): layerZ must be a whole number");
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
        const slice = this.#getSlice(layer, layerZ);
        let groups = slice.groups;
        let bucket = groups.get(key);

        if (bucket === undefined)
        {
            bucket = this.#nextBucket(instanced);
            groups.set(key, bucket);
        }

        e.model = model;
        e.material = material;
        e.slice = slice;
        e.uvRect.copy(model.getUVRect());

        const c = color ?? Vector4.kWhite;
        e.color.set(c);

        bucket.entries.push(e);
            return true;
    }

    /*
        Queues anything with a render() method (e.g. Particles2D) on a layer. It's drawn
        after that layer's models with the same layerZ (a whole number, higher in front),
        as it is at render() time. Returns false if it has no render() or the layer or
        layerZ isn't valid.
    */
    submitDrawable(drawable, layer = 0, layerZ = 0)
    {
        if (Number.isInteger(layer) === false || layer < RenderBatcher.kMinLayer || layer > RenderBatcher.kMaxLayer)
        {
            console.error(`RenderBatcher.submitDrawable(): layer must be ${RenderBatcher.kMinLayer} - ${RenderBatcher.kMaxLayer}`);
                return false;
        }

        if (Number.isInteger(layerZ) === false)
        {
            console.error("RenderBatcher.submitDrawable(): layerZ must be a whole number");
                return false;
        }

        if (typeof drawable?.render !== "function")
        {
            console.error("RenderBatcher.submitDrawable() needs an object with a render() method");
                return false;
        }

        this.#getSlice(layer, layerZ).drawables.push(drawable);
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

    /*
        Whether a layer's instanced models hide what's below them on that layer wherever
        their texture is opaque, even while faded (true), or not (false, the default; see
        the top of this file). Kept until changed. Returns false if the layer isn't valid.
    */
    setLayerAlphaDepth(layer, on)
    {
        if (Number.isInteger(layer) === false || layer < RenderBatcher.kMinLayer || layer > RenderBatcher.kMaxLayer)
        {
            console.error(`RenderBatcher.setLayerAlphaDepth(): layer must be ${RenderBatcher.kMinLayer} - ${RenderBatcher.kMaxLayer}`);
                return false;
        }

        this.#alphaDepthLayers[layer] = (on === true);
            return true;
    }

    isLayerAlphaDepth(layer) { return (this.#alphaDepthLayers[layer] === true); }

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

        this.#sortLayers();      // Before the upload, as it can merge buckets
        this.#uploadInstances(); // Every layer's instanced values, in one upload

        for (let l = 0; l < RenderBatcher.kLayerCount; ++l)
        {
            for (const r of this.#postBegins[l])
            {
                r.isRunning = (this.#hasAnything(r.first, r.last) === true && r.chain.begin() === true);
                binder.reset(); // The chain may have bound its own
            }

            const slices = this.#layers[l].slices;

            if (slices.length > 0)
                ClipSpace.setCamera((this.#ignoresCamera[l] === true) ? null : this.#camera);

            const isMarked = (this.#alphaDepthLayers[l] === true && this.#markLayer(slices) === true);

            for (const s of slices)
            {
                this.#renderModels(s.groups, this.#litLayers[l], isMarked);

                for (const d of s.drawables)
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
            let layer = this.#layers[l];
            layer.slices.length = 0;
            layer.byZ.clear();
            layer.last = null;
        }

        for (let i = 0; i < this.#slicesUsed; ++i)
        {
            this.#slices[i].groups.clear();
            this.#slices[i].drawables.length = 0;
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
        this.#slicesUsed = 0;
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
        this.#markShader = null;         // ShaderManager's, shared; left loaded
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
            if (this.#layers[l].slices.length > 0) // A slice is only made to put something in it
                return true;
        }

        return false;
    }

    /*
        Writes every instanced bucket's values into #instData, each bucket's run starting
        at its instFirst, and uploads them all at once. Buckets are already grouped
        and in submission order (see submit()), so nothing is sorted. Runs go in the
        order buckets were first used, whatever their layer or layer z: each group draws only its own.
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
                d[o++] = e.slice.depth; // Its own slice's, even after its group was merged into another's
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

    /*
        Puts each layer's slices in layer z order. Where one slice ends with the group
        the next starts with (no drawables between), the next's models move into the
        first's bucket, after its own, so they're drawn together. On an alpha depth
        layer, each slice also gets its depth.
    */
    #sortLayers()
    {
        for (let l = 0; l < RenderBatcher.kLayerCount; ++l)
        {
            const layer = this.#layers[l];
            const count = layer.slices.length;

            if (count < 2)
                continue;

            layer.slices.sort((a, b) => a.z - b.z);

            if (this.#alphaDepthLayers[l] === true)
            {
                // By place, as layer z can be any size: evenly spaced between 1 (the farthest) and -1, exclusive
                for (let i = 0; i < count; ++i)
                    layer.slices[i].depth = 1.0 - ((2.0 * (i + 1)) / (count + 1));
            }

            let lastKey = null; // The group drawn last so far, or null after drawables
            let lastBucket = null;

            for (const s of layer.slices)
            {
                for (const [key, bucket] of s.groups)
                {
                    if (key === lastKey)
                    {
                        for (const e of bucket.entries)
                            lastBucket.entries.push(e);

                        bucket.entries.length = 0; // Left empty: nothing to upload
                        s.groups.delete(key);      // ...or draw
                        continue;
                    }

                    lastKey = key;
                    lastBucket = bucket;
                }

                if (s.drawables.length > 0)
                    lastKey = null;
            }
        }
    }

    /*
        Draws one slice's models, group by group in order of first submission; lit lights
        the instanced groups, and isMarked (after #markLayer()) skips their hidden pixels.
    */
    #renderModels(groups, lit, isMarked)
    {
        // Each bucket is one group: all instanced with the same textures, or all the same Material drawn one at a time
        for (const bucket of groups.values())
        {
            if (bucket.isInstanced === true)
            {
                if (isMarked === true)
                {
                    RenderState.setDepthMode(DepthMode.kTest);
                    this.#drawInstanced(bucket, lit);
                    RenderState.setDepthMode(DepthMode.kOff); // For whatever's next
                }
                else
                    this.#drawInstanced(bucket, lit);
            }
            else
                this.#drawEach(bucket.entries);
        }
    }

    /*
        For an alpha depth layer: draws its instanced groups' opaque pixels into the depth
        buffer, the nearest (highest layer z) kept, and no color. Returns false (drawing
        nothing) if it can't, or nothing could be hidden as there's only one slice.
    */
    #markLayer(slices)
    {
        if (slices.length < 2)
            return false;

        if (RenderTargetStack.hasDepthBuffer() === false)
        {
            if (this.#isNoDepthReported === false)
            {
                console.error("RenderBatcher: a layer with setLayerAlphaDepth() on is being drawn without a depth buffer, so it will draw as usual (see WGLV.init()'s and RenderTarget's depth)");
                this.#isNoDepthReported = true;
            }

            return false;
        }

        const shader = this.#getMarkShader();

        if (shader === false)
            return false;

        const gl = WGLV.context;

        RenderState.setDepthMode(DepthMode.kMark); // Before the clear, which needs depth writes on
        gl.clear(gl.DEPTH_BUFFER_BIT);

        for (const s of slices)
        {
            for (const bucket of s.groups.values())
            {
                if (bucket.isInstanced === true && RenderBatcher.#canHide(bucket.entries[0].material.getBlendMode()) === true)
                    this.#drawBucket(bucket, shader);
            }
        }

        RenderState.setDepthMode(DepthMode.kOff);
            return true;
    }

    // True for blend modes that cover what's below; the others (a glow) mix with it, however opaque their texture is
    static #canHide(blendMode) { return (blendMode === BlendMode.kAlpha || blendMode === BlendMode.kPremultiplied || blendMode === BlendMode.kNone); }

    #nextEntry()
    {
        if (this.#poolUsed === this.#pool.length)
        {
            this.#pool.push({
                model: null, material: null, slice: null,
                transform: new Transform2D(), color: new Vector4(), uvRect: new UVRect()
            });
        }

        return this.#pool[this.#poolUsed++];
    }

    // The slice for layerZ on a layer, made if nothing's there yet
    #getSlice(layer, layerZ)
    {
        let l = this.#layers[layer];

        if (l.last !== null && l.last.z === layerZ)
            return l.last;

        let slice = l.byZ.get(layerZ);

        if (slice === undefined)
        {
            if (this.#slicesUsed === this.#slices.length)
                this.#slices.push({ z: 0, depth: 0.0, groups: new Map(), drawables: [] });

            slice = this.#slices[this.#slicesUsed++];
            slice.z = layerZ;
            slice.depth = 0.0;
            l.slices.push(slice);
            l.byZ.set(layerZ, slice);
        }

        l.last = slice;
            return slice;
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
        let shader = this.#instShader;

        if (lit === true)
        {
            const litShader = this.#getLitShader(bucket.entries[0].material.getTexture(1) !== null); // Texture 1 is the normal map

            if (litShader !== false)
                shader = litShader;
        }

        this.#drawBucket(bucket, shader);
    }

    // Draws an instanced bucket with shader
    #drawBucket(bucket, shader)
    {
        // Any Material in the group has the same textures and samplers; bind just those, then the shader
        this.#binder.bindMaterial(bucket.entries[0].material, false);
        this.#binder.bindShader(shader); // Positions reach the screen through the Frame block (ClipSpace)

        this.#instMesh.render(bucket.entries.length, bucket.instFirst);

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

    // The shader #markLayer() draws with, set up the first time; false (layers draw as usual) if it can't be built
    #getMarkShader()
    {
        if (this.#markShader === null)
        {
            const shader = ShaderManager.get(MarkRect2DInstancedShaderSource); // Shared by every batcher

            if (shader === null)
            {
                console.error("RenderBatcher: the marking shader couldn't be built; layers with setLayerAlphaDepth() on will draw as usual");
                this.#markShader = false;
            }
            else
            {
                // As for #getLitShader()'s
                this.#binder.bindShader(shader);
                WGLV.context.uniform1i(shader.getUniform("u_tex0"), 0);

                this.#markShader = shader;
            }
        }

        return this.#markShader;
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
            [InstancedAttributes.kScaleRotDepth, 4],
            [InstancedAttributes.kColor, 8],
            [InstancedAttributes.kVector0, 12] // UV rect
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
        Covers the design rect (x, y, width, height). options: { format, samples, depth } as for
        RenderTarget (samples smooths shapes' edges; depth, if what's drawn uses
        RenderBatcher.setLayerAlphaDepth()). Returns false on failure.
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
