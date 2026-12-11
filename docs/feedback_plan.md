# Feedback Plan

Feedback from a friend trying JW-Renderer, with a plan for each item.

| # | Feedback | Status |
|---|---|---|
| 1 | [Control over draw order inside a layer](#1-control-over-draw-order-inside-a-layer) | Written (2026-12-09); not yet checked in Chrome |
| 2 | [Color and opacity from parent to child](#2-color-and-opacity-from-parent-to-child) | Written (2026-12-09); not yet tested |
| 3 | Effects (blur, bloom) on a single sprite | Skipped (2026-12-09): too costly live, about 5 render target switches for each sprite. Bake the effect into the image offline instead |
| 4 | [Fading overlapping pieces as one](#4-fading-overlapping-pieces-as-one) (follows from 2) | Written (2026-12-10); not yet tested |

---

## 1. Control over draw order inside a layer

> I want control over draw order inside a layer.
>
> Within a layer, sprites draw grouped by texture and blend mode, so I can't say "this goes in front of that". Normal sprites end up behind glowing ones whether I want it or not, and I end up having to swap layers to pass behind objects. A z value on each entity, or simply more layers, would fix that.

### What happens today

- `RenderBatcher.submit()` puts each model in a group: by textures, samplers and blend mode for instanced models (`Rect2D`, `Text2D`, `Sprite`), otherwise by Material.
- A layer draws its groups in the order each was first used that frame. A model submitted late still lands in its early group.
- Drawables (`Particles2D`) always draw after all of their layer's models.
- `Entity` has no say: its whole tree goes on one layer.

So the feedback is right: with mixed textures or blend modes, only separate layers control the order.

### Decisions

Agreed:

- **`setLayerZ(z)` on `Entity`.** Higher is in front; the default is 0.
- **Whole numbers only.** Anything else is refused: `console.error`, then `return false`. Negative numbers are fine.
- **Layers come first.** Anything on layer 3 draws over everything on layer 2, whatever its layer z.
- **Same layer z: as today.** Grouped by texture and blend mode, then drawables. Code that never sets a layer z draws exactly as it does now, in the same number of draw calls.
- **Children add to their parent's.** A ship at 10 with a turret at 1 and a shadow at -1 draws the shadow at 9, the ship at 10 and the turret at 11.
- **Merge neighbors.** Neighbors in z order that share a group's textures and blend mode become one draw call. Without this, sorting 500 sprites by y could take 500 draw calls; with it, sprites from one atlas stay at 1.
- **Layers stay 0 - 7 for now.** Raising the count later only changes two constants and some comments.

### How it's used

```js
scene.add(hero, 2);
scene.add(tree, 2);
scene.add(glow, 2);               // Additive blend

tree.setLayerZ(10);
glow.setLayerZ(5);
hero.setLayerZ(0);                // Behind the glow and the tree
hero.setLayerZ(20);               // Later: in front of both, on the same layer

// Top-down game: lower on the screen draws in front. Rounded, as it must be a whole number.
for (const e of characters)
    e.setLayerZ(Math.round(-e.getPosition().y));

// Straight to the batcher: the last argument
batcher.submit(treeRect, treeAt, 2, null, Vector4.kWhite, 10);
batcher.submitDrawable(sparks, 2, 5);   // Particles behind the tree
```

### The API

| Where | What |
|---|---|
| `Entity.setLayerZ(z)` | Sets its own layer z. Returns false (changing nothing) unless `z` is a whole number. |
| `Entity.getLayerZ()` | Its own layer z. |
| `Entity.getWorldLayerZ()` | Its own plus every parent's: what `submit()` draws it at. |
| `RenderBatcher.submit(model, transform, layer, material, color, layerZ = 0)` | New last argument. |
| `RenderBatcher.submitDrawable(drawable, layer, layerZ = 0)` | New last argument. Drawn after the models with the same layer z. |

### Steps

Each step is verified before the next.

**Step 1: RenderBatcher** (`js/rendering/render_batcher.js`) - written (2026-12-09); tested by `tools/Rendering/tests/test_layer_z.js`, not yet checked in Chrome

- Each layer holds *slices*, one per layer z in use, instead of one set of groups. A slice is `{ z, groups, drawables }`, reused from frame to frame like the buckets.
- `submit()` and `submitDrawable()` check `layerZ` and find its slice. Most frames have only the 0 slice, so each layer remembers the last one it used.
- `render()` sorts each layer's slices by z, then draws each slice's groups and drawables. A layer with one slice skips the sort.
- Merging:
  - Before the instance upload, walk each layer's groups in draw order. A group with the same key as the one just before it adds its models to that one.
  - Drawables in between stop a merge.
  - `#uploadInstances()` needs no change: each group still gets its own run.
  - This also keeps skeletons sharing an atlas page in one draw.
- Update the notes at the top of the file ("Order:").

**Step 2: Entity** (`js/scenes/entity.js`) - written (2026-12-09); same test, not yet checked in Chrome

- Add `#layerZ`, `setLayerZ()`, `getLayerZ()` and `getWorldLayerZ()`.
- `submit()` passes `getWorldLayerZ()` to the batcher. It's added up through the parents rather than passed down as an argument, so an application's own `submit(batcher, layer)` override keeps working unchanged.
- `PhysicsEntity` and `Camera2D` get it by extending `Entity`. `Scene` needs no code change; its "Order:" note gets a line.
- `render()` (drawn right away, no batcher) ignores layer z, as `Scene.render()` ignores layers. Say so in the comments.

**Step 3: A perf_test item** (`perf_test.js`) - written (2026-12-09); not yet checked in Chrome

- Page 2's first slot: 12 squares circling a tree, all on one layer, passing behind and in front of it. One carries a particle fountain.

### Verifying

- A new headless test, with a stand-in for WebGL that records draws:
  - the draw order follows layer z, negatives included, and layers still win;
  - with no layer z set, the draws are identical to the current code's;
  - particles draw between two layer z values;
  - a child's layer z adds to its parent's, and follows `setParent()`;
  - fractions, `NaN`, `Infinity` and strings are refused;
  - 500 sprites from one atlas with 500 different layer z values make 1 draw call.
- The user checks the page in Chrome, plus `perf_test` for any change in draw calls or frame time.

### Not included

- **Widgets** (`Button`, `Checkbox`, `Toggle`, `Label`, text effects) and the debug drawing stay at layer z 0. They take their own layers already.
- **Interleaving children of two parents** can't be done by hierarchy alone: it's one list per layer, so a turret at 11 draws over another ship at 10.
- **Lighting, camera, culling and post effects** stay per layer, not per layer z.

---

## 2. Color and opacity from parent to child

> I want color and opacity that pass from parent to child. Children inherit position, rotation and scale, but not color. Flashing, tinting or fading a ship made of several sprites means setting every piece by hand. Setting it once on the parent would simplify things.

### What happens today

- `Entity.setColor()` is the entity's alone; children don't inherit it. Color motions (`MotionChannel.kColor`) write it.
- Making `setColor()` pass down would change existing scenes: a colored parent would color its children (`perf_test`'s tree, the labels on the physics pages' see-through zones).

### Decisions

Agreed:

- **A separate `Entity.setTint(color)`,** for the entity and everything under it. `setColor()` stays the entity's own.
- **Tints multiply down,** as scales do: drawn color = own color x own tint x every parent's tint. Never up, or between siblings. White is no tint.
- **No cost unless it's used.**
  - The tint is `null` until one is set (white sets it back to `null`).
  - `submit()` carries the tint in effect down to the children, and multiplies only where there is one. With no tints it's null checks only.
- **No shader changes.** The colors are multiplied in JavaScript; the batcher still gets one color for each model.

- **Opacity is the tint's alpha;** there's no separate `setOpacity()`.
  - Each piece fades on its own, so overlapping pieces show through each other. Layers and layer z don't change that.
  - Fading a tree as one piece would mean drawing it into a render target: two target switches and an extra draw for each one fading. Considered and left out as too expensive; a layer with a `PostChain` can already do it.
- **Motions can move the tint:** `MotionChannel.kTint`, the `tint` key of `MotionParams` and `MotionAction.setTints()`.
- **White flash:** not included. Multiplying can't brighten, so flashing white needs new shaders and more data for each sprite.

### As built

- `js/scenes/entity.js`: `setTint()` / `getTint()`. `submit()` and `render()` both draw with it.
- `js/motion/`: `motion_defines.js`, `motion_action.js` and `motion_base.js`.
- An application's own `submit()` that gives models to the batcher itself doesn't get the tint for those.

---

## 4. Fading overlapping pieces as one

Fading a ship made of several sprites (item 2) lets its lower pieces show through its upper ones. This fixes that, one layer at a time.

### Decisions

Agreed:

- **`RenderBatcher.setLayerAlphaDepth(layer, on)`.** Off by default.
- **Instanced models only** (`Rect2D`, `Sprite`, `Text2D`), as with `setLayerLit()`. Everything else on the layer (Spine, particles, SDF text, custom shaders) draws as it does today: it hides nothing and is never hidden.
- **The texture's alpha decides** which pixels hide what's below them. Color and tint alpha don't count, or nothing would be hidden during a fade.

Proposed:

- **Mark, then draw,** rather than reverse order. Drawing front to back would break soft edges, glows and drop shadows even when nothing is fading.
- **A depth buffer, not stencil.** A stencil value is set for each draw call, so each layer z would need its own draw. Depth comes from the vertex shader, so draws still merge.

### How it works

For a layer with it on:

1. **Clear** the depth buffer.
2. **Mark:** draw every instanced model with color off. Pixels whose texture alpha is 1.0 write their layer z; the highest wins. The rest are discarded.
3. **Draw:** as today, in today's order, skipping any pixel with a lower layer z than its mark.

### How it's used

```js
WGLV.init("wglCanvas", { depth: true });   // The canvas needs a depth buffer

batcher.setLayerAlphaDepth(2, true);

hull.setLayerZ(0);
turret.setLayerZ(1);                       // Overlapping pieces need different layer z values
hull.setTint(new Vector4(1, 1, 1, 0.5));   // The whole ship fades; the hull doesn't show through the turret
```

### Cost

| | Off | On |
|---|---|---|
| Draw calls | No change | Up to 2x on that layer. No change if it uses only one layer z, as nothing can hide anything |
| Each instanced model | 1 more number uploaded (16 instead of 15), and one more reference kept | The same |
| Memory | None | A depth buffer: 4 bytes a pixel, 4x that with antialiasing |

### Limits

- **Same layer z:** those pieces still show through each other.
- **The whole layer is affected:** if ship A fades out over ship B, it hides B's pixels until A is gone, leaving an A-shaped hole. Put them on different layers.
- **A piece that's see-through by its color alone** (a dark overlay at alpha 0.5, say) also hides what's below it on that layer. Put it on another layer.
- **Soft edges** show a faint trace of what's below them during a fade.

### Steps

**Step 1: The depth buffer** - written (2026-12-10); not yet tested

- Canvas: no code change. `{ depth: true }` gives the other attributes the same values as our defaults. Games that don't ask for it use no extra memory.
- `render_target.js`: a `depth` option, using the same buffer as `stencil` (it already holds depth). Add `hasDepth()`.
- `post_effects.js`: `PostChain.load()` gets the `depth` option and passes it on. Without it, a layer inside a `PostChain` draws as it does today. `CachedLayer` already passes its options on.
- `render_utils.js`: `RenderState` gets one call to switch between off, marking and drawing (depth test, depth writes, color writes). `applyDefaults()` resets them.

**Step 2: Shaders** (`render_defines.js`, `shader_source.js`) - written (2026-12-10); not yet tested

- `a_instScaleRot` becomes `a_instScaleRotDepth`, with the model's depth as its 4th component. Each model is then four 4-component attributes, and location 15 stays free.
- It holds a depth (-1 to 1, worked out by the batcher), not the layer z itself: the GPU cuts off anything outside that range.
- The batcher's instanced vertex shaders (plain and lit) set `gl_Position.z` from it. It changes nothing while the depth test is off.
- `render_batcher.js`: writes the 16th number, 0 until step 3.
- A marking shader: the plain instanced vertex shader, and `if (texture alpha < 0.99) discard;`. Slightly under 1.0, so texture filtering can't make an opaque pixel miss.

**Step 3: RenderBatcher** (`render_batcher.js`) - written (2026-12-10); not yet tested

- `setLayerAlphaDepth()` and `isLayerAlphaDepth()`. The setter follows `setLayerLit()`.
- `#sortLayers()` gives each slice of such a layer a depth by its *place* in the order, not its value, so any layer z works (`-y` sorting included). Each entry remembers its slice; `#uploadInstances()` writes the slice's depth, so merged groups keep theirs.
- `render()` runs the two passes for such a layer. The depth test is off around models drawn one at a time and drawables.
- **Additive, multiply and screen groups aren't marked.** A glow's texture may be opaque black, and would punch a hole. They're still hidden by pieces above them.
- The draw pass is nudged slightly forward (`polygonOffset`), so rounding can't hide a piece behind its own mark.
- If the surface being drawn to has no depth buffer, it's reported once and the layer draws as it does today.
- Update the notes at the top of the file.
**Step 4: A perf_test item** - written (2026-12-10); not yet tested

- Page 3's bottom-center slot, replacing the `Entity.setTint()` pendulum.
- Two upright rods, side by side. Each has a small sphere capping each end, and a bead that slides up and down, bouncing off the caps.
- Each rod is the parent of its caps and bead, and only its tint fades in and out. Both move and fade in step, so the flag is the only difference:
  - left, off: each piece fades on its own, so the rod shows through the bead and caps;
  - right, on: it all fades as one.
- Layer z: rod 0, caps 1, bead 2. Rod, caps and bead are different colors, so any see-through is easy to spot.
- The two are on different layers, as the flag is per layer.
- perf_test passes its own canvas attributes, so `depth: true` goes there.

### Verifying

The user checks in Chrome:

- perf_test's new item: the rod shows through the bead and caps on the left, but not on the right, and the edges are smooth on both.
- With it off everywhere, the same draw calls and frame time as before.
