# Spine support - plan

Goal: load Spine 4.0 skeletons (the JSON + `.atlas` + PNG pages in
`tools/Spine/demos/assets`), update their animations, and draw them through
this engine (Entity, RenderBatcher, Camera2D, ClipSpace), with as little duplicate
or near-duplicate code as possible.

## Decisions

| | |
|---|---|
| Spine version | **4.0** (the samples are exported from 4.0.79-beta). Spine runtimes only read data from their own major.minor version. |
| Runtime | **Port spine-core 4.0** into `js/spine/`, in the engine's style. First a faithful port (phases 1 - 4), then **move it onto the engine's math and structures** (phase 5). |
| First playable features | Region and mesh attachments, **additive and multiply blending**. Everything else comes after (phase 6). |
| `tools/Spine/src` | A **4.3** spine-webgl render layer. It isn't ported, only used as a reference for the draw loop (`SkeletonRenderer.draw()`); the engine already has its own Shader, Mesh, Camera, Matrix4, Vector3, Input, asset loading and batching. |

## What's in the samples

All 13 skeletons in `demos.json` are 4.0.79-beta. Atlases are premultiplied (`pma:true`), use `rotate:90` regions, and `heroes.atlas` has `scale:0.33`.

| Skeleton | Atlas | Attachments | Blend | Constraints | Notes |
|---|---|---|---|---|---|
| dragon | atlas1 | 46 region | | | Simplest: regions only, 1 animation |
| heroes | heroes | 421 region | | | 20 skins, 22 animations, events |
| raptor | atlas1 | 37 region, 15 mesh (12 weighted) | | 9 IK | walk / jump / roar |
| spineboy | atlas1 | 68 region, 10 mesh, 1 clipping, 1 bbox | 25 additive | 7 IK, 7 transform | Many animations, events |
| owl | atlas2 | 12 region, 15 mesh | | 1 transform | Additive-blending demo |
| armorgirl | atlas2 | 13 region, 45 mesh | 13 additive | | |
| greengirl, orangegirl | atlas2 | region + mesh | | | Deform timelines |
| alien | atlas1 | 18 region, 10 mesh | 1 additive | 3 transform | 3 two-color tint slots, draw-order timeline |
| tank | atlas2 | 142 region, 2 mesh, 1 path | 8 multiply | 2 IK, 6 transform, path | |
| transforms | atlas2 | 6 region | 3 multiply | 3 transform | |
| stretchyman, vine | atlas2 | mesh + path | | IK, path | Path constraints |

Suggested order to bring them up: dragon -> raptor -> spineboy/owl/armorgirl (additive) -> tank/transforms (multiply) -> stretchyman/vine (paths) -> heroes (skins) -> alien (two-color, phase 6).

## Ground rules for the port

- **Source:** the spine-core **4.0** TypeScript sources (`spine-runtimes` repo, branch `4.0`, `spine-ts/core/src`), downloaded into `tools/Spine/core-4.0/`. The prebuilt 4.0 `spine-core.js` goes alongside it as a **reference oracle** for tests only; it's never loaded by the engine.
- **Names:** the engine is classic scripts sharing one global scope, and several Spine names clash (`BlendMode`, `TextureAtlas`, `Vector2`, `Event`, `Animation`...). Every ported class is prefixed `Spine` (`SpineSkeleton`, `SpineBone`, `SpineAnimationState`...).
- **Style:** Allman braces, `#` private fields where the class owns the state (fields Spine's own code reads across classes stay public, as in spine-core), `console.error` + `return false` on bad input, read-only getters noted in comments, a header comment per class with usage.
- **License:** the Spine Runtimes License applies to the port. Each ported file keeps Esoteric's license header, and anyone shipping it needs a Spine Editor license.
- **Files:** in `js/spine/`, added to `build/rollup.js` (`kFiles`) after `js/motion/` and to the pages' `<script>` lists:

| File | Contents | Phase |
|---|---|---|
| `spine_defines.js` | Spine enums: `SpineBlendMode`, `SpineTransformMode`, `SpinePositionMode`, `SpineSpacingMode`, `SpineRotateMode`, `SpineMixBlend`, `SpineMixDirection`, `SpineProperty` | 1 (done) |
| `spine_utils.js` | `SpineUtils` (plus `getRegionUVs()`), `SpinePool`, string/int sets. Phase 5 replaced the rest with the engine's own (`SpineColor`, `SpineVector2`, `SpineMathUtils` and `SpinePow`/`SpinePowOut` are gone: colors are `Vector4`, points `Vector2`, math is `MathDefines`/`MathUtil`) | 1 (done) |
| `spine_data.js` | `SpineSkeletonData` (plus `load()`), `SpineBoneData`, `SpineSlotData`, constraint data, `SpineEvent`/`SpineEventData`, `SpineSkin` | 1 (done) |
| `spine_attachments.js` | `SpineVertexAttachment`, region, mesh, bounding box, path, point, clipping, `SpineAtlasAttachmentLoader` | 1 (done) |
| `spine_animation.js` | `SpineAnimation` and every timeline. The reader builds them in phase 1; their `apply()` is first tested in phase 4 | 1 (done) |
| `spine_json.js` | `SpineSkeletonJson` (4.0 reader) | 1 (done) |
| `spine_skeleton.js` | `SpineSkeleton`, `SpineBone`, `SpineSlot`, IK / transform / path constraints | 2 (done) |
| `spine_debug.js` | `SpineSkeletonDebug`: bones and attachment outlines as lines, through a RenderBatcher (engine code) | 2 (done) |
| `spine_animation_state.js` | `SpineAnimationState`, `SpineAnimationStateData`, `SpineTrackEntry`, `SpineEventQueue` | 4 (done) |
| `spine_model.js` | `Skeleton2D`: the engine-side model that plays and draws a skeleton | 3, 4 (done) |

- **How a file is ported:**
  1. **`tools/Spine/port/convert_ts.js`** makes a first pass:
     - It strips the TypeScript types using the TypeScript compiler that ships inside VS Code (nothing is installed).
     - It prefixes Spine's names, leaving strings and property names alone, and drops imports and exports.
     - It turns the enums into classes of static values and puts the braces in Allman style.
     - It writes to `tools/Spine/port/out/`.
  2. **By hand:** the output is copied into `js/spine/` and edited there for anything that touches the engine (regions become AtlasSubTexture), plus headers and module-level helpers. Re-running the converter never touches `js/spine/`.
- **Tests:** in `tools/Spine/tests/`, run through VS Code's Node.
  - **`engine.js`:** loads the engine's own sources with stand-ins for GL, `Image` and `fetch`.
  - **`oracle.js`:** loads the official runtime.
  - Each phase compares the two.

---

## Phase 0 - Groundwork (done)

1. Downloaded into `tools/Spine/core-4.0/` (`SOURCE.txt` records where from):
   - **Sources:** `src/`, spine-core **4.0.31** TypeScript (48 files), from `spine-runtimes` branch `4.0`, commit `425ce41`.
   - **Oracle:** `dist/spine-core.js`, the matching prebuilt npm `@esotericsoftware/spine-core@4.0.31`, for tests only.
2. **Checked:** the 4.0 oracle reads all 3 atlases and all 13 skeletons (data `4.0.79-beta`), and poses each one with finite transforms. No re-export is needed.
   - Dragon's regions are in **atlas1**, not atlas2.
3. **Test harness**, in `tools/Spine/tests/`, all run through VS Code's Node:
   - **`oracle.js`:** loads the oracle in Node, with stand-in textures, and exposes `loadSkeletonData(spine, name)`, which knows each skeleton's atlas.
   - **`check_load.js`:** the load check above.
   - **`make_golden.js`:** writes `golden/` (about 2.4 MB):
     - `atlas_<name>.json`: every region's UVs, rotation, offsets and sizes.
     - `<skeleton>.json`, containing:
       - the data counts, including timeline types per animation
       - the setup pose: bone world transforms, plus each slot in draw order with its attachment, color and world vertices
       - each animation sampled at 0, 1/4, 1/2, 3/4 and the end
       - the events each animation fires
       - a mix from the first animation to the second
   - **Events:** spineboy fires footstep events, and alien has one. Heroes defines 5 events, but none of its animations key them.

## Phase 1 - Loading: atlas and skeleton data (nothing drawn)

Spine atlases load into the engine's own **`TextureAtlas`** and **`AtlasSubTexture`**, so there is no Spine atlas, region or texture class. `spine_atlas.js` is dropped from the file list.

**Status: done.**
- **1a / 1b:** `tools/Spine/tests/test_atlas.js` makes 38 checks against the oracle, and every region in all 3 atlases matches it, including 351 rotated and 348 trimmed regions.
- **1c:** `tools/Spine/tests/test_data.js` checks all 13 sample skeletons, read through `SpineSkeletonData.load()`, against the oracle.
  - It compares every bone, slot, constraint, event, skin, attachment (UVs, vertices, triangles) and timeline (frames and curves): 248,402 values in all, and every one matches.
  - It also checks shared loads, a missing skeleton, the wrong atlas, and a missing file.
  - Breaking one line of the mesh UV maths makes it fail.
- **Bundle:** adding `js/spine` grows it from 658 KB to 871 KB (from 300 KB to 403 KB minified).

### 1a. Atlases: `TextureAtlas` reads `.atlas` pages

A `TextureAtlas` stays **one texture, one atlas**. A Spine `.atlas` file can name several page images, so each page becomes its own `TextureAtlas`, and `TextureAtlasManager` (1b) groups them.

**`TextureAtlas` (`textures.js`) gets:**
- **`static parseSpineAtlas(text)`:** reads the 4.0 `.atlas` text into pages. Nothing is loaded.
  - Page fields: `size`, `format`, `filter`, `repeat`, `pma`, `scale`.
  - Region fields: `bounds`, `offsets`, `rotate`, `index`, `split`, `pad`.
  - Returns `[{ name, width, height, filter, repeat, pma, scale, regions: [...] }]`, or `null` with a `console.error` if the text isn't an atlas.
  - It's static and needs no GL, so the Node tests compare it with the oracle directly.
- **`async loadSpineAtlas(atlasUrl, page)`:** loads one parsed page.
  - The image is the page's name, as written in the `.atlas`, from that file's folder.
  - Each region becomes an `AtlasSubTexture`.
  - It follows `load()`'s rules: shared loads, `waitForLoad()`, `unload()` to reuse, and `getAtlasURL()` returns `atlasUrl#pageName`.
- **`isPremultiplied()`:** the page's `pma`. Anything drawing it uses `BlendMode.kPremultiplied`; the image is uploaded as is, so it isn't premultiplied again.
- **`getSampler()`:** a `Sampler` built from the page's `filter` and `repeat`, shared by everything drawing this page. Mipmaps are made only when the min filter asks for them.

**`AtlasSubTexture` gets the rest of a Spine region**, set only by `loadSpineAtlas()`. JSON atlases keep their defaults, so nothing changes for them.
- **`getRotation()`:** 0 or 90; the samples use 90 for 351 regions.
- **`getOffsetX()` / `getOffsetY()`, `getOriginalWidth()` / `getOriginalHeight()`:** whitespace trimming, used by heroes.
- **`getIndex()`, `getSplits()`, `getPads()`:** kept for later. `NinePatch2D` could use the splits.
- **UVs:** V runs up as for every engine texture (pages are flipped on load like any `Texture`). The Spine attachment loader is the one place that converts to Spine's V-down `u, v, u2, v2`.
- **No half-texel inset:** the UV rect is the exact region, for Spine pages and JSON atlases alike. The inset was removed from JSON atlases so the two behave the same. Atlases need padding, so checkers' stretched 4×4 `square` may show soft edges until its atlas is re-packed with extruded edges.

**Engine models:** for now only Spine uses rotation and trimming. The check is in `Material.load()`, which every model goes through: a rotated `AtlasSubTexture` gives a `console.error` and draws unrotated.

### 1b. `TextureAtlasManager` (`render_managers.js`)

A new manager that holds every atlas, the way `TextureManager` holds textures. It's the only place atlases are cached.

- **JSON atlases:** `loadAtlas()`, `getAtlas()`, `hasAtlas()` and `unloadAtlas()` move here from `TextureManager`, with the same behavior. `TextureManager` keeps textures only.
  - `checkers.js` and the doc examples in `textures.js` and `render_managers.js` move to `TextureAtlasManager.loadAtlas()`.
- **Spine atlases:**
  - **`loadSpineAtlas(atlasUrl)`:** fetches and parses the `.atlas` once (`TextureAtlas.parseSpineAtlas()`), then loads every page as its own `TextureAtlas` (`loadSpineAtlas(atlasUrl, page)`).
    - It resolves to the pages, an array of `TextureAtlas` in file order, or `null` on failure, when nothing is kept.
    - Asking again for the same url shares the load.
  - **`getSpinePages(atlasUrl)`:** the pages of a loaded Spine atlas, or `null`.
  - **`findSubTexture(atlasUrl, name)`:** looks for a region by name across the pages, in page order, like Spine's `findRegion()`. This is what the attachment loader uses.
  - **`unloadSpineAtlas(atlasUrl)`:** unloads all of its pages.
- **`unloadAll()`:** every atlas of both kinds. `TextureManager.unloadAll()` no longer touches atlases.

### 1c. Skeleton data

1. **`spine_attachments.js`, `spine_data.js`:** port the data classes, attachments and `SpineSkin` as they are. Spine's utilities go in `spine_utils.js`, and the enums in `spine_defines.js`.
2. **`spine_json.js`:** port `SkeletonJson` 4.0: bones, slots, skins, constraints, events, animations and every timeline type, including ones not drawn yet (deform, two-color, path). Building the timelines needs `spine_animation.js`, so it's ported now; its `apply()` waits for phase 4 to be tested.
3. **`SpineAtlasAttachmentLoader`:** finds each attachment's region with `TextureAtlasManager.findSubTexture()`, and gives the attachment the region's `AtlasSubTexture`.
   - The attachments' `uvs` stay in Spine's terms (V running down). `SpineUtils.getRegionUVs()` is the only place that converts. Phase 3 flips V when drawing, since engine textures are uploaded flipped.
4. **Loading API**, one async call in the style of `TextureAtlas.load()`:

   ```js
   const data = await SpineSkeletonData.load("assets/demos.json", "raptor", "assets/atlas1.atlas");
   ```

   It loads the atlas through `TextureAtlasManager.loadSpineAtlas()`, so skeletons on the same atlas share it. Read skeleton data is cached by JSON url and name.

**Tests:**
- **Atlas parsing:** `TextureAtlas.parseSpineAtlas()` matches the oracle's regions for all 3 atlases (`golden/atlas_*.json`): bounds, rotation, offsets, sizes, and UVs with V flipped.
- **Skeleton data:** for all 13 skeletons, the counts match the table above and the oracle (bones, slots, skins, attachments by type, animations, timelines per animation, constraints).
- **Attachment UVs:** the UVs on region and mesh attachments match the oracle's.
- **Regressions:** checkers still loads its atlas through `TextureAtlasManager`, and the existing scratch tests still pass.
- **Browser, which you check:** perf_test page 4 (Phase 2) loads all three sample atlases and draws their region outlines.

**Defaults chosen here, each easy to change:**
- the page image is the name written in the `.atlas`, with no `.webp` lookup
- no half-texel inset, for any atlas
- rotation and trimming are honored by Spine only for now

## Phase 2 - Posing: skeleton and world transforms

**Status: done.**
- **`js/spine/spine_skeleton.js`:** `SpineBone`, `SpineSlot`, the IK, transform and path constraints, and `SpineSkeleton`, converted and hand-checked the same way as Phase 1.
- **`tools/Spine/tests/test_pose.js`:** compares 268 poses with the oracle's golden data, about 208,000 values, and every one matches within 1e-4.
  - The poses are every skeleton's setup pose, plus every animation of every skeleton at 0, ¼, ½, ¾ and its end, applied with `SpineAnimation.apply()`.
  - So the Phase 1 timelines' `apply()` is tested here as well: IK, transform and path constraints, deform, draw order, color and attachment keys.
  - It also checks `getBounds()`.
- **`js/spine/spine_debug.js`, `SpineSkeletonDebug`** (engine code, not a port):
  - It draws bones (red), region quads (blue), mesh hulls (orange, and optionally their triangles) and paths, bounding boxes and clipping polygons (green).
  - Every line is one shared 1×1 white `Rect2D`, stretched and rotated, so a whole skeleton is a few instanced draws.
- **perf_test, page 4, "Spine":** 8 sample skeletons, each fitted to its slot and animated in the debug view.
  - The skeletons are dragon, raptor, spineboy, owl, tank, stretchyman, vine, and heroes with the Assassin skin.
  - Item layout learned `startsPage`, so the Spine items always start a page of their own.
  - The tank holds its `tankRoot` bone so it drives on the spot, and hides its 7 ground tiles, which span 7,200 units.
  - Page 4 was checked in the browser along with Phase 3.

1. **`spine_skeleton.js`:** port `SpineSkeleton`, `SpineBone`, `SpineSlot` and the constraints.
   - Methods: `updateCache()`, `setToSetupPose()`, `updateWorldTransform()`, `getBounds()`.
   - Constraints: `SpineIkConstraint`, `SpineTransformConstraint`, `SpinePathConstraint`.
2. **Attachment vertices:** port `computeWorldVertices` for region and mesh attachments, weighted meshes included.
3. **Debug drawing:** draw bones as thin `Rect2D`s and region outlines through the RenderBatcher. This makes the pose visible before any textures are involved.

**Tests:** setup-pose bone world transforms (`a b c d worldX worldY`) and attachment world vertices match the golden data for every skeleton, IK/transform/path ones included.

## Phase 3 - Drawing (first playable, static pose)

**Status: done, and checked in the browser (perf_test page 4).**
- **`js/spine/spine_model.js`, `Skeleton2D`** (engine code): a `Model2D` that an Entity or a RenderBatcher draws.
  - `load(skeletonData)` makes the `SpineSkeleton`, and `getSkeleton()` gives it back to pose.
  - Each `draw()` writes the draw order's region and mesh triangles into one `DynamicMesh` as x, y, u, v, r, g, b, a. It then draws them in runs, starting a new run when the page or blend mode changes.
  - The vertices stay in the skeleton's own units. The draw transform turns and scales them about the skeleton's origin in the vertex shader, so nothing is moved on the CPU. It has no size, so its alignment does nothing.
  - Its color: vertices carry skeleton × slot × attachment, premultiplied. The draw color (the Entity's) is a uniform, so one pose can be drawn in many colors.
  - Clipping attachments and screen blending are reported once and drawn without them (phase 6). The dark color of two-color tint is ignored.
- **`DynamicMesh`** (meshes.js): one interleaved vertex buffer and one index buffer (Uint16 or Uint32) that double in size as needed. A steady frame sends only `bufferSubData()`, and `render(firstIndex, count)` draws part of it.
- **`Skeleton2DShaderSource`** (shader_source.js, the plan's `SpineShaderSource`): a 2D position, Spine's UVs with V flipped in the shader, and a premultiplied vertex color. Straight pages are premultiplied in the shader (`u_vec1.x` is 1 for a pma page), and `u_color` is premultiplied there too.
- **Blend modes** as planned: normal and additive (vertex alpha 0) share `kPremultiplied` runs, and multiply uses the new `kMultiply`.
- **RenderBatcher:** `Model2D.bindsOwnMaterials()` (true for `Skeleton2D`) tells `#drawEach()` not to bind a Material for it and to `reset()` the `BatchBinder` after it. `getDrawCount()` adds its real draw calls to the count.
- **`tools/Spine/tests/test_model.js`:** `Skeleton2D._fillStream()` against a reference stream built from the oracle the way spine-webgl 4.0 does it, with the engine's color and blend choices. It covers all 13 skeletons, their setup poses and every animation at 0, ¼, ½, ¾ and the end: 268 checks and about 55,000 vertices, matching within 1e-4. Every run's page, blend mode and index range matches too.
  - `engine.js` gained `{ model: true }`, which also loads the models, materials, shaders and `spine_model.js`.
- **perf_test, page 4:** each skeleton is now a `Skeleton2D`, with only the bones, paths and clipping polygons drawn as lines over it. Checked in the browser: images, multiply and additive look right.

1. **`Skeleton2D` (`spine_model.js`), a `Model2D` subclass:**
   - An Entity can hold it: Entity's transform, hierarchy, color and motion all work.
   - `RenderBatcher.submit()` / `render()` work.
   - Its `draw(transform, color, ...)` follows `SkeletonRenderer.draw()`. It walks the draw order and writes the vertices of each region or mesh attachment into one streaming buffer, as position, UV and color (premultiplied: skeleton x slot x attachment x the Entity's color).
   - It starts a new draw when the page texture or blend mode changes.
   - The root is placed by the draw transform: position, rotation and scale go into the skeleton's root, or into the vertices, rather than adding a second transform path.
2. **Streaming mesh:** add a `DynamicMesh` to `meshes.js`, with vertex and index buffers that grow and are rewritten each frame. It's general, so anything else that streams triangles (trails, ropes) uses it too.
3. **Shader:** add a `SpineShaderSource` for textured, vertex-colored, premultiplied triangles in world design units through `worldToClip()` (the Frame block). Cameras, RenderTargetStack and post chains work without anything extra.
4. **Blend modes:**
   - **Normal:** `BlendMode.kPremultiplied`.
   - **Additive:** drawn with `kPremultiplied` and the vertex alpha set to 0 (spine-webgl's `pmaAdditiveBatching`). That gives ONE, ONE without breaking the batch, and needs no new mode.
   - **Multiply:** `BlendMode.kMultiply`, which is now (DST_COLOR, ONE_MINUS_SRC_ALPHA) for color and keeps the destination alpha. It needs premultiplied color, so the Spine shader always outputs premultiplied color: PMA pages already are, and other pages get `rgb *= a` in the shader. (Done before Phase 3.)
   - **Screen:** maps to an error ("not supported yet") until phase 6.
5. **RenderBatcher check:** confirm that a non-instanced model that binds several materials in one `draw()` leaves `BatchBinder`'s cache correct, and fix the binder if it doesn't.

**Tests:**
- Vertex, UV and color streams for a pose match the oracle's `SkeletonRenderer` output, compared on the CPU.
- In the browser, which you check: dragon and raptor in their setup pose, the owl's additive, and the tank's multiply.

## Phase 4 - Animation

**Status: done, apart from the browser check.**
- **`js/spine/spine_animation_state.js`:** `SpineAnimationStateData`, `SpineAnimationState`, `SpineTrackEntry` and `SpineEventQueue`, converted (`convert_ts.js` gained the target) and then hand-edited:
  - **Events:** one callback, `setEventCallback((state, entry, type, event) => ...)` with a `SpineEventType` (new in spine_defines.js), replaces Spine's listener objects. `AnimationStateListener`, `TrackEntry.listener` and `AnimationStateAdapter` are gone. An end is still followed by its dispose.
  - **Constants:** spine-core's module constants (`SUBSEQUENT`, `FIRST`, `HOLD_*`, `SETUP`, `CURRENT` and the empty animation) are now private statics of `SpineAnimationState`, so nothing new lands in the global scope.
- **`Skeleton2D`** gained playback. Each one has its own state and state data.
  - `update(dt)` updates the state, applies it, then updates the world transform. `Entity.update(dt)` calls it.
  - Pass-throughs:
    - `setAnimation(track, name, loop)` and `addAnimation(track, name, loop, delay)`, which return the `SpineTrackEntry`
    - `setEmptyAnimation`, `clearTrack` and `getCurrent`
    - `setMix(from, to, seconds)` and `setDefaultMix`
    - `setTimeScale` and `getTimeScale`
    - `setSkin(name)` and `findBone(name)`
    - `getAnimationState()` and `getAnimationStateData()`, for the rest
  - Missing names are reported with `console.error` and give null or false; they don't throw.
  - `setEventCallback((skeleton2D, entry, type, event) => ...)`: the plan's `(skeleton2D, track, event, data)` became the entry (`entry.trackIndex` and `entry.animation.name`), the `SpineEventType`, and the `SpineEvent` or null.
- **`tools/Spine/tests/test_state.js`:** each skeleton is run frame by frame (1/60 s) for 180 frames through the same script as the official `AnimationState`:
  - mixes and per-pair mixes
  - a queued animation
  - a second track at alpha 0.6 with a queued empty animation
  - time scale 1.5
  - mixing out to the setup pose

  Every 3rd frame, bones, attachments, colors and world vertices match within 1e-4: 806 checks and about 880,000 values. All 409 notifications (start, interrupt, end, dispose, complete, and the keyed events, including spineboy's footsteps) come on the same frames, in the same order.
- **`spine_test.html/js`:** a 3 × 2 grid of Entities, each holding a `Skeleton2D`.
  - raptor: walks; a tap makes it jump, the next roar
  - spineboy: runs; a tap makes it jump, the next shoot on track 1, with its events shown
  - heroes: a tap changes skin
  - owl: idles and blinks, and looks at the pointer through four `add` tracks
  - tank: multiply blending
  - dragon: a tap changes its Entity color
  - Keys: 1 - 5 and Up / Down set the time scale, Space pauses, and B shows the bones.
- Item 1 below was done in phases 1 - 2 (the timelines' `apply()` is tested by test_pose.js).

1. **`spine_animation.js`:** port `SpineAnimation` and every 4.0 timeline: rotate, translate (x/y), scale (x/y), shear (x/y), attachment, RGBA/RGB/alpha, RGBA2/RGB2, deform, event, draw order, IK, transform, path position/spacing/mix.
2. **`spine_animation_state.js`:** port `SpineAnimationState`, `SpineAnimationStateData`, `SpineTrackEntry` and `SpineEvent`: tracks, queuing, mixing, `defaultMix` and per-pair mixes.
   - Listeners follow the engine's callback style: `setEventCallback((skeleton2D, track, event, data) => ...)`, like `MotionController` and `Sprite`. There are no listener objects.
3. **`Skeleton2D` updates:**
   - It gets `update(dt)`: state update, apply, then world transform. `Entity.update(dt)` already drives its motion, so it drives the skeleton too.
   - Pass-through methods: `setAnimation(track, name, loop)`, `addAnimation(track, name, loop, delay)`, `setMix(from, to, seconds)`, `setTimeScale()`, `setSkin(name)`, `findBone(name)`.
4. **Demo page:** `spine_test.html/js`, built on the engine.
   - raptor walking with jump and roar on click.
   - spineboy run / shoot / jump.
   - heroes switching skins.
   - owl and tank for the blend modes.
   - A time-scale control.

**Tests:**
- Bone world transforms and vertices match the oracle at sampled times for each animation, through mixes and queued animations.
- Events fire at the same times as the oracle's.
- In the browser, which you check: the demo page.

## Phase 5 - Onto the engine's structures

Replace Spine's own versions with the engine's wherever they do the same job. The Phase 2 - 4 tests are the safety net, and every replacement must keep the golden results.

**Status:** done. Steps 1 - 8 are done, all five tests pass (atlas 38, data 147, pose 269, state 806, model 2358 checks), and perf_test.html, spine_test.html and checkers.html were checked in the browser.

**Working rule for this phase:** before each update, ask how it should be carried out. The goal is to keep `js/spine/` in its own folder without duplicating basic structures the engine already has.

**Done:**
1. **Engine vectors** (`js/math/`; this touches the whole engine, not just Spine):
   - **`set()`:** `set(vec)` now copies another vector. Separate values are set with `Vector2.setXY()`, `Vector3.setXYZ()`, `Vector4.setXYZW()` or `Vector4.setRGBA()`.
   - **Callers:** all 119 engine calls that passed separate values were moved, across input, math, motion, rendering, scenes, ux, spine_model, perf_test and spine_test. Plain copies became `set(vec)`.
   - **Vector4:** gained Vector3's methods except `cross` (left out by choice), plus `kZero`/`zero()` (all 0, since a `new Vector4()` has w = 1), `kOne`/`one()` and `clamp01()`.
   - **Strings:** `setXYFromString()`, `setXYZFromString()`, `setXYZWFromString()` and `Vector4.setRGBAFromString()`, which reads hex (`#rgb`/`#rgba`/`#rrggbb`/`#rrggbbaa`), CSS `rgb()`/`rgba()`, or 3 - 4 numbers. All the number lists go through `MathUtil.parseNumberList()`. A bad string logs a `console.error`, returns false and leaves the vector unchanged.
   - **Not followed:** Spine's own classes, Matrix3/4, Transform2D, UVRect, Range and the text effects keep their own `set()`.
2. **`SpineColor` → `Vector4`:** see the table below. The tests read our colors as x, y, z, w: test_data's snapshot maps the oracle's Color and our Vector4 to one shape, and test_pose/test_state read `.x`-`.w`.
3. **`SpineVector2` → `Vector2`:** see the table below. spine_test, perf_test and test_pose now pass `Vector2`s to `getBounds()`.
4. **`newFloatArray` / typed `arrayCopy`:** see the table below.
5. **`SpineMathUtils` → `MathDefines` / `MathUtil`:** see the table below. `MathUtil` gained `cosDeg()`, `sinDeg()` and `sign()` (Spine's: -0 and NaN give 0, unlike `Math.sign()`). `SpineMathUtils`'s other helpers and `SpinePow`/`SpinePowOut` were never called and are deleted. The engine's `Math.PI` differs from Spine's 3.1415927 by about 1.5e-8, which moves world positions on large skeletons (armorgirl, about 1,880 units) by up to about 2e-4, so test_pose, test_state and test_model now match within a flat 5e-4 instead of 1e-4.
6. **Bone world:** see the table below. Groundwork in the engine first (this touches more than Spine):
   - **`Matrix2`** (`js/math/matrix2.js`, loaded before `matrix3.js` in the pages, the rollup list and the test engine): Matrix3's layout (row vectors), with `determinant()`, `invert()`, `rotationMatrix()`, `fromScale()`, `fromShear()`, `multiply()`, `transformVector()` and `orthonormalize()`.
   - **Shear in `Transform2D`**, math only (the 2D shaders still draw unsheared): one angle in radians, applied after scale and before rotation, where a positive shear leans the y axis counter-clockwise, as Spine's does. `multiply()` is now exact in every case (it splits the 2x2 product back into rotation, scale and shear when the old shortcut isn't exact), plus `invert()`, `inverseTransformPoint()`, and `getMatrix()`/`setFromMatrix()` to and from a `Matrix2`. `Entity` gained `setShear()`/`getShear()`, and `worldToLocal()` and `keepWorld` reparenting use the exact inverse. Motion has a `MotionChannel.kShear` channel with its own timing (`shear` in `MotionParams`).
   - **Spine to one shear:** Spine's local (rotation, scaleX, scaleY, shearX, shearY) is rotation + shearX, scaleX, scaleY * cos(shearY - shearX), shear shearY - shearX (in radians).
   - Drawing shear is left for later; when it's needed it goes in the shared 2D path (`u_scale` and the instance data grow by one value, and lit normals need the inverse-transpose), not in a separate model class.
7. **Attach to bone:** `Skeleton2D.attachToBone(entity, boneName, offset = null, options = null)`, `detachFromBone()`, `getAttachedBone()` and `updateAttachments()`. The entity must be a child of an entity holding the Skeleton2D; after posing, `update()` sets its local transform to the bone's `getWorldTransform()` (skeleton space) times the offset (a Transform2D in the bone's space), and the holder's transform does the rest. `options` `{ rotation: false, scale: false }` stop following the bone's rotation, or its scale and shear; the position always follows. An entity moved out from under the holder is left alone until it's back; `unload()` drops the attachments. Checked with a scratch harness (spineboy's `front-fist` and `head` over 30 frames under a turned, scaled holder).
8. **Bounds** (engine-wide, query only; automatic culling stays in Phase 6):
   - **`Bounds2D`** (`js/math/bounds2d.js`, loaded after `transform.js` in the pages, the rollup list and the test engine): an axis-aligned box kept as min / max, empty when new. `setEmpty()`/`isEmpty()`, `expandByXY()`/`expandByPoint()`, `union()`, `intersects()`, `containsPoint()`, `getX()`/`getY()`/`getWidth()`/`getHeight()`/`getCenter()`, `toVector4()`/`setFromVector4()` (the shape of `Camera2D.getWorldBounds()`), and `Bounds2D.transform(out, b, t)` through a Transform2D's 4 corners.
   - **`Model2D.getLocalBounds(out)`** (the rect placed by the alignment, anchor at the origin) and **`getWorldBounds(transform, out)`**, which follows the drawing: scaled and turned about the rect's center, shear ignored like the shaders. **`Entity.getWorldBounds(out)`** is its model's (empty with none; children aren't included).
   - **`Skeleton2D`** overrides both: the local box is `SpineSkeleton.getBounds()` of the pose, worked out lazily and cached until `update()`, `setSkin()` or `updateAttachments()` (call it after posing by hand); the world box is that box scaled and turned about the skeleton's origin, as its shader draws it.
   - Unlocks later: culling any model (Phase 6), subtree bounds cached by world version, a cheap first pass for hit tests, spatial grids, light culling, and fit-to-content.

**Decided, not to change:** `SpinePool`, `SpineStringSet`/`SpineIntSet`, `setArraySize`, and `arrayCopy` into or from plain arrays all stay in `spine_utils.js`. Setters don't return `this`, so chained Spine calls are split into separate statements.

**To check a step:** run each test in `tools/Spine/tests/` (test_atlas, test_data, test_pose, test_state, test_model, and from Phase 6 test_bounds) through VS Code's Node, from the project folder:
`$env:ELECTRON_RUN_AS_NODE = "1"; & "<VS Code folder>\Code.exe" tools/Spine/tests/test_model.js | Out-Default`

| Spine | Engine | Notes |
|---|---|---|
| `Color` | `Vector4` | **Done.** (r, g, b, a) are (x, y, z, w). `set(r, g, b, a)` is `setRGBA()` then `clamp01()`; `setFromColor` is `set(vec)`; `add` is four `+=` then `clamp01()`; `setFromString` is `setRGBAFromString()`. A Spine color made with no values is `new Vector4(0, 0, 0, 0)` |
| `Vector2` | `Vector2` | **Done.** `getBounds(offset, size)` fills engine `Vector2`s |
| `MathUtils` (`PI`, `PI2`, `degRad`, `radDeg`, `cosDeg`, `sinDeg`, `sign`) | `MathDefines` / `MathUtil` | **Done.** `PI`/`PI2`/`degRad`/`radDeg` are `MathDefines.kPi`/`kTwoPi`/`kDegToRad`/`kRadToDeg`; `cosDeg`/`sinDeg`/`sign` were added to `MathUtil`. The unused helpers (`clamp`, `toInt`, `cbrt`, `randomTriangular`, `isPowerOfTwo`) are deleted. Tests allow 5e-4 for the `Math.PI` drift |
| `Interpolation` (`Pow`, `PowOut`) | | **Deleted** (never used) |
| `Utils.arrayCopy`, `newFloatArray`, `setArraySize` | `TypedArray.set`, `new Float32Array` | **Done.** `newFloatArray` is gone (`new Float32Array`); `arrayCopy` between two typed arrays is `TypedArray.set` (curves, region uvs / offset). `arrayCopy` into or from plain arrays (draw order, deform, bones, mesh copies), `setArraySize` and the rest stay in `spine_utils.js` (decided) |
| `Pool`, `StringSet`, `IntSet` | | Stay in `spine_utils.js` (decided) |
| Atlas, regions, Texture, TextureFilter/Wrap | `TextureAtlas`, `AtlasSubTexture`, `TextureAtlasManager`, `Sampler` | Done in phase 1. Still to do: let Rect2D and Sprite draw rotated and trimmed AtlasSubTextures |
| `SpineBlendMode` | `BlendMode` | Mapped once, in `Skeleton2D` |
| Bone world (`a b c d worldX worldY`) | `Matrix2`, `Transform2D` | **Done.** The scalars stay (the hot code and the port are unchanged). `SpineBone.getWorldMatrix(out)` fills a `Matrix2` (`m = [a, c, b, d]`) and `getWorldTransform(out)` a `Transform2D` (position, rotation, scale and shear, in radians), both in skeleton space. Checked on all 13 demo skeletons (644 bones, 66 sheared) |
| Event / listener objects | Engine callbacks | Done in phase 4 |

Also in this phase: **attach to bone** (done, step 7), where an Entity child follows a bone, for example a weapon on a hand. And a skeleton bounds query for culling (done, step 8).

**Done when:** no ported class duplicates an engine class, and all tests still match the oracle.

## Phase 6 - Remaining features (as needed)

**Status:** in progress. Five of the seven features are done (clipping, bounding-box hit tests, two-color tint, screen blend, performance: culling and merged draws). Binary `.skel` and lit skeletons are left. All six tests pass (atlas 38, data 147, pose 269, state 806, model 2358, bounds 294 checks). spine_test was checked in the browser (tank, alien's tint); perf_test's Spine page changes, its stress page and the merged draws passed syntax and scratch checks but not yet a browser check. Nothing from this phase is committed yet.

**Where we are (2026-11-26):** culling and merged draws are written and pass their checks. Next: check spine_test and perf_test pages 4 and 5 in the browser (skeletons placed, turned and tinted as before; page 5 should show 1 draw call for the skeletons, with C on and off); then binary `.skel` and lit skeletons, each agreed first.

**Working rule:** as in Phase 5, ask how each update should be carried out before making it.

**Done:**
1. **Clipping attachments** (spineboy): `SpineSkeletonClipping` and `SpineTriangulator` are in `js/spine/spine_clipping.js` (loaded after `spine_animation_state.js` in the pages, the rollup list and the test engine), as plain arrays like upstream. Changed from upstream: `clipTriangles()` writes the stream's layout (x, y, u, v, r, g, b, a, then the dark r, g, b, a with `twoColor`) and takes the colors as `Vector4`s. `Skeleton2D` shares one static clipper and clips on the CPU as it writes the stream; an attachment clipped away entirely adds nothing. Bounds stay unclipped, as in 4.0's `getBounds()`. test_model's reference stream clips with spine-core's own `SkeletonClipping`, as spine-webgl 4.0 does.
2. **Bounding-box hit tests:** `SpineSkeletonBounds` is at the end of `spine_skeleton.js`; its box around the polygons is an engine `Bounds2D` (`aabb`) instead of four fields, and `getWidth()`/`getHeight()` are 0 when it's empty. `Skeleton2D.hitTest(transform, point)` returns the bounding-box attachment under a world point (taken back through the draw transform, shear ignored like the shader), or null; `containsPoint()` is `hitTest() !== null`, so `Entity.containsPoint()` picks skeletons by their bounding boxes, and a skeleton with none is never hit. `getHitBounds()` gives the `SpineSkeletonBounds` for other tests, worked out lazily and cached like the bounds. tools/Spine/tests/test_bounds.js compares it with spine-core's `SkeletonBounds` (spineboy's `head-bb`, shown by hand since no pose shows it, over 268 poses: 294 checks, 8,454 grid points inside).
3. **Two-color tint** (alien): a skeleton whose data has dark colors streams 12 floats per vertex (the slot's dark color, rgb x alpha and 1 as spine-webgl gives it with premultiplied alpha; black without one) and draws with `Skeleton2DTwoColorShaderSource` (spine-webgl's two-color math). Skeletons without dark colors keep 8 floats and the plain shader. The dark color goes in the engine's generic attribute `RenderAttributes.kVector0` (`a_vec0`, location 6). (It was first a `kColor1` at location 15; the attributes were later laid out again as position 0, uv0 1, uv1 2, normal 3, tangent 4, color 5, vec0 6, vec1 7, dropping `kUV2`/`kUV3`, so location 15 is free.) `_fillStream()` also returns `floatsPerVertex`. test_model's reference stream carries the dark color and checks the stride; a scratch run checked the clipper's two-color layout against spine-core's (2,040 clipped vertices). Alien's own dark colors are subtle (olives and near-black greens, showing mostly in the eye's veins), so spine_test has a vivid mode to see it plainly.
4. **Screen blend:** `BlendMode.kScreen` (engine-wide): color ONE, ONE_MINUS_SRC_COLOR for premultiplied color; dst alpha kept, as for `kMultiply`. Screen slots get their own runs (each page has three Materials: premultiplied, multiply, screen). No demo uses it, so only the code path is tested (test_model compares screen runs if they appear).
5. **Performance, part 1: culling** (engine-wide, opt-in per layer):
   - **`RenderBatcher.setLayerCulled(layer, true)`** / `isLayerCulled()`: `submit()` skips a model on that layer whose `Model2D.getCullBounds(transform)` box misses the view (the camera's world rect when the layer follows it, otherwise `ClipSpace.getSurfaceRect()`: the screen or the pushed RenderTarget), and still returns true. Boxes that touch the view count as in it; an empty box is culled. The view is taken at `submit()`, and clip rects aren't looked at. Off by default. `getCulledCount()` is how many the last `render()` skipped.
   - **`Model2D.getCullBounds(transform, out)`** is `getWorldBounds()` unless a subclass has a cheaper box.
   - **`Skeleton2D.setCullBounds(bounds)`** gives a fixed `Bounds2D` in skeleton units (copied; null goes back to the pose's box; dropped by `unload()`), so culling doesn't work out the pose's box each frame; `getCullBounds()` is it as drawn (scaled and turned about the origin, like `getWorldBounds()`). A culled skeleton still updates and poses (events, attachments, bounds keep working); only the draw is skipped.
   - Checked with a scratch harness (the real RenderBatcher and Skeleton2D, a stand-in camera): culled and kept counts against the camera, another layer, a moved camera, a layer ignoring the camera, no camera, an empty pose, and the cull box against `Bounds2D.transform()` under a turned, scaled transform.
   - **perf_test page 5, Spine stress:** 40 spineboys running (each from a different time) in a 10 x 4 grid 4 views wide, with their own Camera2D and RenderBatcher; the camera pans across and back over 8 s each way. Culled by a box fitted over "run" (`setCullBounds()`). The label shows drawn / culled counts and the average ms of its batcher's `render()` (streams, uploads, draw calls; CPU side), refreshed with the HUD; C turns culling on and off while page 5 is shown. Not yet measured in the browser.
6. **Performance, part 2: merged draws** (engine-wide hooks, Skeleton2D the first user):
   - **The Transforms uniform block** (`RenderUniformBlocks.kTransforms`, binding 2, 16 KB): a draw transform per item, 2 vec4s each, (x, y, sx, sy) and (sin, cos of the rotation, 0, 0), 512 items. **`DrawTransforms`** (end of render_utils.js) owns its buffer: `set(index, transform)`, then `upload(count)` before the draw. `TransformsSharedSource` (shader_source.js) declares the block and `itemToWorld(item, p)`.
   - **Both Skeleton2D shaders** place vertices with `itemToWorld(a_vec1, a_pos)`: the item index is `RenderAttributes.kVector1` (location 7, one float). `u_vec0`, `u_scale` and `u_color` are gone; `u_vec1` (the page's pma flag) stays per run.
   - **Tint in the stream:** `_fillStream(tint)` multiplies the draw's color into every vertex color, premultiplied (the dark color too), so skeletons in different colors share a draw. White (the default, as the tests call it) changes nothing, so test_model's reference stream is as before.
   - **`Model2D.getBatchDrawer()`** (null by default): RenderBatcher's `#drawEach()` hands consecutive models of a group that bind their own Materials and share a drawer to it (`begin()`, `add(model, transform, color)` each, `end()` returning its draw calls). Every Skeleton2D shares one; a group is one Material, so the skeletons merged share their first page and shader (plain or two-color).
   - **Skeleton2D's drawer** copies each stream into one shared stream (each vertex followed by its item index; 9 or 13 floats), offsets its indices, writes its transform as that item, and joins runs where one skeleton's last meets the next one's first with the same Material. Up to 512 skeletons per draw (more are split); a skeleton with nothing showing is skipped. **`draw()` on its own** uses its own mesh as item 0, with no index streamed (`a_vec1` set to 0 with `vertexAttrib1f`).
   - Checked with a scratch harness (the real RenderBatcher and Skeleton2D, recorded uploads and draws): the tinted stream against the white one; 3 spineboys in different poses, places and tints merged into one upload and one draw, vertex for vertex and index for index against their own streams; the Transforms items; `itemToWorld()` in JS against `getWorldBounds()` (equal unturned, inside turned); a skeleton alone; 520 split 512 + 8; an empty one skipped. (The culling harness counted `draw()` calls per skeleton, so with merging it no longer applies as written.)
   - **perf_test:** Objects and Bones count each skeleton's `_fillStream()` (alone or merged), and the binds of `draw()` and the drawer's `end()`. Page 5's 40 spineboys are one draw call.

**Demo pages changed along the way:**
- **spine_test** is a 4 x 2 grid (one cell free) with alien added: it loops "death", and a tap cycles its dark colors: as animated, off (black) and vivid (magenta). Labels are shorter (size 22) to fit the narrower cells. The tank follows `tankRoot` as Spine's demo does: the skeleton's root moves the other way, so the ground and rock scroll past and the bounce lines up with the rock; it's drawn clipped to its cell (`submitDrawable()` with `ClipRectStack.push()`). Item keys: `follow`, `fitSkip`, `clip` (replacing `hold` / `hide`).
- **perf_test's Spine page:** each skeleton has its own `Camera2D` and `RenderBatcher`, drawn from the main batcher as a drawable. The camera's viewport is its slot (`SPINE_CLIP`), which also clips it, and its position and zoom fit the animation; the skeleton stays at its origin at scale 1, and the debug lines keep a 1.5-unit width on screen at any zoom. The tank's camera follows `tankRoot`, so the ground and rock scroll past. B shows and hides the debug lines while that page is shown. Raptor plays all five of its animations in turn (an item `sequence`: walk twice, jump, roar, gun-grab, gun-holster) through its Skeleton2D's state, each once with 0.2 s crossfades; a step can be `{ name, wait }`, and gun-grab holds its last pose 1 s before the holster (an `addAnimation()` delay of its duration + 1 s), about 7 s a round; and its fit covers all five; the other skeletons still apply one animation directly. spine_test still uses the root shift for its tank; switching it to a camera too is an option.

**Left (agree how before each):**
- **Binary `.skel` loading:** port `SkeletonBinary` as `SpineSkeletonBinary`. The demos ship JSON only (no `.skel` in tools/Spine), so testing needs a `.skel` export of a demo skeleton; then test_data can compare it with the JSON load and spine-core's `SkeletonBinary` (in core-4.0).
- **Lit skeletons:** draw through the lit shaders on `setLayerLit()` layers, with a normal map page per atlas page. No demo has normal maps (none in tools/Spine), so this needs test art. Skeleton2D streams through a `DynamicMesh` with its own shader, so it needs a lit variant of that shader rather than the instanced lit path; its normals and tangents have `kNormal` (3) and `kTangent` (4), `kVector1` (7) now carries the merged draws' item index, so any other per-vertex value goes in the free location 15.

**Also open (smaller):** Rect2D and Sprite still don't draw rotated or trimmed `AtlasSubTexture`s (see the Phase 5 table); drawing shear in the shared 2D shaders (Phase 5, step 6; the Transforms block doesn't carry it either) and subtree bounds for Entities are still later work.

## Risks

- ~~**4.0.79-beta data in the 4.0 runtime**~~: settled in Phase 0. It loads.
- **Port size:** spine-core 4.0 is roughly 10k lines of TypeScript, converted by hand with no `tsc`. The phase split keeps each step testable against the oracle.
- **The per-frame cost** of writing vertices on the CPU, with many skeletons on screen. This is measured in phase 4, with phase 6's sharing and culling as the fix.
