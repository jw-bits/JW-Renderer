"use strict";

/*
    Shader sources: each is { name, VS, FS }. name is unique in this file;
    ShaderManager keys each built shader by it, so a new source needs a name
    no other source uses. Attribute locations come from RenderAttributes and
    InstancedAttributes (render_defines.js).

    Every vertex shader works in world design units and reaches clip space
    through the Frame uniform block (FrameSharedSource, uploaded by ClipSpace),
    so the active camera applies to everything drawn.
*/

/*
    Vertex shader code shared by every shader: the Frame uniform block (see
    RenderUniformBlocks) and worldToClip(), which takes a world position in
    design units through the active camera (or straight to the screen with
    none) to clip space.
*/
const FrameSharedSource = {
    name: "FrameShared", // Code shared by every shader, not a shader of its own
    VS: `
        layout(std140) uniform Frame {
            mat3 u_worldToClip; // [x, y, 1] * M: the uploaded rows are GLSL's columns
            vec2 u_res;         // The design resolution
        };

        vec4 worldToClip(vec2 p) {
            return vec4((u_worldToClip * vec3(p, 1.0)).xy, 0.0, 1.0);
        }
    `
};

/*
    Vertex shader code for shaders that draw many models in one call: the
    Transforms uniform block (see RenderUniformBlocks, filled by
    DrawTransforms) and itemToWorld(), which takes a position in item's own
    units through that item's draw transform: scaled and turned about its
    origin, then moved to its position.
*/
const TransformsSharedSource = {
    name: "TransformsShared", // Code shared by shaders, not a shader of its own
    VS: `
        layout(std140) uniform Transforms {
            vec4 u_transforms[1024]; // Per item: (x, y, sx, sy), (sin, cos, 0, 0)
        };

        vec2 itemToWorld(float item, vec2 p) {
            int i = int(item + 0.5) * 2;
            vec4 placeScale = u_transforms[i];
            vec2 sinCos = u_transforms[i + 1].xy;
            vec2 s = p * placeScale.zw;
            return vec2((s.x * sinCos.y) - (s.y * sinCos.x), (s.x * sinCos.x) + (s.y * sinCos.y)) + placeScale.xy;
        }
    `
};

const Rect2DShaderSource = {
    name: "Rect2D",
    VS: `#version 300 es
        layout(location = 0) in vec3 a_pos;
        layout(location = 1) in vec2 a_uv0;
        
        ${FrameSharedSource.VS}
        uniform vec3 u_scale;

        // u_vec0 is (x, y, width / 2, height / 2); scale and rotation pivot on the rect's center
        uniform vec4 u_vec0;

        // UV tiling and offset: uv = offset + uv * tile; (0, 0) and (1, 1) draw the whole texture once
        uniform vec2 u_uvOffset;
        uniform vec2 u_uvTile;

        out vec2 v_uv0;

        void main() {
            // a_pos is in 0..1 of the rect (see Model2D): to its size, centered, then scaled
            vec2 ssPos = (((a_pos.xy * 2.0) - 1.0) * u_vec0.zw) * u_scale.xy;

            float sa = sin(u_scale.z);
            float ca = cos(u_scale.z);

            vec2 rPos = vec2(ssPos.x * ca - ssPos.y * sa,
                             ssPos.x * sa + ssPos.y * ca);

            gl_Position = worldToClip(rPos + u_vec0.zw + u_vec0.xy);

            v_uv0 = u_uvOffset + (a_uv0 * u_uvTile);
        }
    `,
    FS: `#version 300 es
        precision highp float;

        uniform sampler2D u_tex0;
        uniform vec4 u_color;

        in vec2 v_uv0;
        out vec4 fragColor;

        void main() {
            vec4 c = texture(u_tex0, v_uv0);
            fragColor = c * u_color;
        }    
    `
};

/*
    Per-pixel lighting for Rect2D, RoundedRect2D and NinePatch2D (they share
    Rect2D's vertex inputs and uniforms). The lights come from the Lights
    uniform block (see RenderUniformBlocks), which a LightSet (lighting.js)
    uploads once per frame for every lit shader.

    The world lies on the z = 0 plane, in design units, +Y up (lighting is in
    world space, before the camera, so lights move with the world): lights at
    negative z are behind it, positive z in front. Each pixel is lit at
    (x, y, 0) with a surface normal of (0, 0, 1), facing the viewer, or the
    normal map's (LitNormalMapRect2DShaderSource).

        u_ambient        (r, g, b, lightCount); the color is used as is, lightCount (0 - 4)
                         is how many of slots 0 - 3 are lit; 0 is ambient only
        u_lightPos[i]    Point light: (x, y, z, range), range > 0, falling off to nothing at range
                         Directional light: (direction toward the light, normalized, 0)
        u_lightColor[i]  (r, g, b, intensity)

    Lighting is ambient plus Lambert diffuse, multiplied with the texture,
    then with u_color. Alpha is the texture's times u_color's.
*/
const LightingSharedSource = {
    name: "LightingShared", // Code shared by the lit shaders, not a shader of its own
    /*
        Vertex shader: Rect2D's, plus v_pos, the pixel's position in design units,
        and v_rotFlip = (cos, sin, sign(scaleX), sign(scaleY)) of the model, the same
        for the whole rect, so a normal map turns its normals without per-pixel sin / cos
    */
    VS: `#version 300 es
        layout(location = 0) in vec3 a_pos;
        layout(location = 1) in vec2 a_uv0;

        ${FrameSharedSource.VS}
        uniform vec3 u_scale;

        // u_vec0 is (x, y, width / 2, height / 2); scale and rotation pivot on the rect's center
        uniform vec4 u_vec0;

        uniform vec2 u_uvOffset;
        uniform vec2 u_uvTile;

        out vec2 v_uv0;
        out vec2 v_pos;
        flat out vec4 v_rotFlip;

        void main() {
            // a_pos is in 0..1 of the rect (see Model2D): to its size, centered, then scaled
            vec2 ssPos = (((a_pos.xy * 2.0) - 1.0) * u_vec0.zw) * u_scale.xy;

            float sa = sin(u_scale.z);
            float ca = cos(u_scale.z);

            vec2 rPos = vec2(ssPos.x * ca - ssPos.y * sa,
                             ssPos.x * sa + ssPos.y * ca);

            v_pos = rPos + u_vec0.zw + u_vec0.xy;

            gl_Position = worldToClip(v_pos);

            v_uv0 = u_uvOffset + (a_uv0 * u_uvTile);
            v_rotFlip = vec4(ca, sa, sign(u_scale.xy));
        }
    `,

    // Fragment shader code shared by the lit shaders: the Lights block and lightAll()
    FS: `
        layout(std140) uniform Lights {
            vec4 u_ambient;       // (r, g, b, lightCount)
            vec4 u_lightPos[4];   // LightSet.kMaxLights
            vec4 u_lightColor[4];
        };

        // One light's diffuse at surface point p with unit normal n; LightSet only uploads lights with intensity > 0
        vec3 lightOne(vec4 lightPos, vec4 lightColor, vec3 p, vec3 n) {
            vec3 l = lightPos.xyz;
            float falloff = 1.0;

            if (lightPos.w > 0.0) {
                // One inversesqrt gives both the distance and the unit direction (no sqrt or divide)
                vec3 toLight = lightPos.xyz - p;
                float d2 = max(dot(toLight, toLight), 0.00000001);
                float invDist = inversesqrt(d2);
                float f = clamp(1.0 - ((d2 * invDist) / lightPos.w), 0.0, 1.0);

                l = toLight * invDist;
                falloff = f * f;
            }

            return lightColor.rgb * (lightColor.a * falloff * max(dot(n, l), 0.0));
        }

        // Ambient plus the first u_ambient.w lights (0 - 4; 0 is ambient only), at p with unit normal n
        vec3 lightAll(vec3 p, vec3 n) {
            int count = int(u_ambient.w + 0.5);
            vec3 c = u_ambient.rgb;

            for (int i = 0; i < 4; ++i) {
                if (i >= count)
                    break;

                c += lightOne(u_lightPos[i], u_lightColor[i], p, n);
            }

            return c;
        }
    `
};

// Lit with one texture (u_tex0); every pixel faces the viewer
const LitRect2DShaderSource = {
    name: "LitRect2D",
    VS: LightingSharedSource.VS,
    FS: `#version 300 es
        precision highp float;

        uniform sampler2D u_tex0;
        uniform vec4 u_color;

        in vec2 v_uv0;
        in vec2 v_pos;
        out vec4 fragColor;
        ${LightingSharedSource.FS}
        void main() {
            vec4 c = texture(u_tex0, v_uv0);
            vec3 light = lightAll(vec3(v_pos, 0.0), vec3(0.0, 0.0, 1.0));
            fragColor = vec4(c.rgb * light, c.a) * u_color;
        }
    `
};

/*
    Lit with a texture (u_tex0) and a tangent-space normal map (u_tex1), read
    with the same UVs. The normal map is OpenGL style (green is +Y, up the
    texture), which matches textures uploaded with flipY (Texture's default).
    The normals turn with the model's rotation and flip with a negative scale.
*/
const LitNormalMapRect2DShaderSource = {
    name: "LitNormalMapRect2D",
    VS: LightingSharedSource.VS,
    FS: `#version 300 es
        precision highp float;

        uniform sampler2D u_tex0;
        uniform sampler2D u_tex1;
        uniform vec4 u_color;

        in vec2 v_uv0;
        in vec2 v_pos;
        flat in vec4 v_rotFlip; // (cos, sin, signX, signY)
        out vec4 fragColor;
        ${LightingSharedSource.FS}
        void main() {
            vec4 c = texture(u_tex0, v_uv0);
            vec3 n = (texture(u_tex1, v_uv0).xyz * 2.0) - 1.0;

            // Into the view: mirror with the scale, then the vertex shader's rotation
            n.xy *= v_rotFlip.zw;
            n.xy = vec2(n.x * v_rotFlip.x - n.y * v_rotFlip.y, n.x * v_rotFlip.y + n.y * v_rotFlip.x);

            vec3 light = lightAll(vec3(v_pos, 0.0), normalize(n));
            fragColor = vec4(c.rgb * light, c.a) * u_color;
        }
    `
};

/*
    TextGlyphs2D: Rect2D's shader plus a color per vertex (a_color, the
    glyph's color from TextGlyphs2D.setGlyphColors(); white when not set),
    multiplied with u_color, so each glyph can have its own tint. Unlike
    Rect2D's, a_pos is in design units: the glyph quads are laid out in them.
*/
const TextGlyphs2DShaderSource = {
    name: "TextGlyphs2D",
    VS: `#version 300 es
        layout(location = 0) in vec3 a_pos;
        layout(location = 1) in vec2 a_uv0;
        layout(location = 5) in vec4 a_color;

        ${FrameSharedSource.VS}
        uniform vec3 u_scale;

        // u_vec0 is (x, y, width / 2, height / 2); scale and rotation pivot on the rect's center
        uniform vec4 u_vec0;

        uniform vec2 u_uvOffset;
        uniform vec2 u_uvTile;

        out vec2 v_uv0;
        out vec4 v_color;

        void main() {
            vec2 ssPos = (a_pos.xy - u_vec0.zw) * u_scale.xy;

            float sa = sin(u_scale.z);
            float ca = cos(u_scale.z);

            vec2 rPos = vec2(ssPos.x * ca - ssPos.y * sa,
                             ssPos.x * sa + ssPos.y * ca);

            gl_Position = worldToClip(rPos + u_vec0.zw + u_vec0.xy);

            v_uv0 = u_uvOffset + (a_uv0 * u_uvTile);
            v_color = a_color;
        }
    `,
    FS: `#version 300 es
        precision highp float;

        uniform sampler2D u_tex0;
        uniform vec4 u_color;

        in vec2 v_uv0;
        in vec4 v_color;
        out vec4 fragColor;

        void main() {
            vec4 c = texture(u_tex0, v_uv0);
            fragColor = c * u_color * v_color;
        }
    `
};

/*
    Skeleton2D (Spine): textured, vertex-colored triangles, always giving
    premultiplied color, so BlendMode.kPremultiplied (normal and additive) and
    BlendMode.kMultiply both work on any page.

        a_pos     (x, y) in the skeleton's own units (its world, before the draw transform)
        a_uv0     Spine's UVs, V running down the page; flipped here, as engine textures are uploaded flipped
        a_color   Premultiplied (r * a, g * a, b * a, a), the draw's tint (the Entity's color)
                  included; alpha 0 draws additive under kPremultiplied
        a_vec1    (item) Which skeleton of the draw: its DrawTransforms item. Not streamed
                  for a skeleton drawn alone, so it's the attribute's default, 0.

    The draw transform (the Transforms block, see TransformsSharedSource)
    turns, scales and places each skeleton's origin.
        u_vec1   (1 if the page is already premultiplied (pma) else 0, 0, 0, 0)
*/
const Skeleton2DShaderSource = {
    name: "Skeleton2D",
    VS: `#version 300 es
        layout(location = 0) in vec3 a_pos;
        layout(location = 1) in vec2 a_uv0;
        layout(location = 5) in vec4 a_color;
        layout(location = 7) in float a_vec1;

        ${FrameSharedSource.VS}
        ${TransformsSharedSource.VS}

        out vec2 v_uv0;
        out vec4 v_color;

        void main() {
            gl_Position = worldToClip(itemToWorld(a_vec1, a_pos.xy));

            v_uv0 = vec2(a_uv0.x, 1.0 - a_uv0.y);
            v_color = a_color;
        }
    `,
    FS: `#version 300 es
        precision highp float;

        uniform sampler2D u_tex0;
        uniform vec4 u_vec1;

        in vec2 v_uv0;
        in vec4 v_color;
        out vec4 fragColor;

        void main() {
            vec4 c = texture(u_tex0, v_uv0);
            c.rgb *= mix(c.a, 1.0, u_vec1.x); // Straight pages premultiplied here
            fragColor = c * v_color;
        }
    `
};

/*
    Skeleton2D with Spine's two-color tint, for skeletons with dark colors:
    Skeleton2DShaderSource plus a second vertex color, the dark color, that
    the texture's dark parts take on (spine-webgl's two-color shader, for
    premultiplied color). Everything else is as above.

        a_vec0    The dark color (r * a, g * a, b * a, 1), with a the vertex's own alpha
                  (not 0 for additive), times the draw's premultiplied tint; (0, 0, 0, 1)
                  for slots without one
*/
const Skeleton2DTwoColorShaderSource = {
    name: "Skeleton2DTwoColor",
    VS: `#version 300 es
        layout(location = 0) in vec3 a_pos;
        layout(location = 1) in vec2 a_uv0;
        layout(location = 5) in vec4 a_color;
        layout(location = 6) in vec4 a_vec0;
        layout(location = 7) in float a_vec1;

        ${FrameSharedSource.VS}
        ${TransformsSharedSource.VS}

        out vec2 v_uv0;
        out vec4 v_color;
        out vec4 v_dark;

        void main() {
            gl_Position = worldToClip(itemToWorld(a_vec1, a_pos.xy));

            v_uv0 = vec2(a_uv0.x, 1.0 - a_uv0.y);
            v_color = a_color;
            v_dark = a_vec0;
        }
    `,
    FS: `#version 300 es
        precision highp float;

        uniform sampler2D u_tex0;
        uniform vec4 u_vec1;

        in vec2 v_uv0;
        in vec4 v_color;
        in vec4 v_dark;
        out vec4 fragColor;

        void main() {
            vec4 c = texture(u_tex0, v_uv0);
            c.rgb *= mix(c.a, 1.0, u_vec1.x); // Straight pages premultiplied here

            vec4 t;
            t.a = c.a * v_color.a;
            t.rgb = ((c.a - c.rgb) * v_dark.rgb) + (c.rgb * v_color.rgb);
            fragColor = t;
        }
    `
};

/*
    Sprite: Rect2D's shader, drawing one rect of its texture (an atlas frame)
    instead of all of it. u_vec1 is the UV rect (u, v, width, height), with
    (u, v) its bottom-left corner and V up (see UVRect).
*/
const SpriteShaderSource = {
    name: "Sprite",
    VS: `#version 300 es
        layout(location = 0) in vec3 a_pos;
        layout(location = 1) in vec2 a_uv0;

        ${FrameSharedSource.VS}
        uniform vec3 u_scale;

        // u_vec0 is (x, y, width / 2, height / 2); scale and rotation pivot on the rect's center
        uniform vec4 u_vec0;

        // u_vec1 is the frame's UV rect
        uniform vec4 u_vec1;

        out vec2 v_uv0;

        void main() {
            // a_pos is in 0..1 of the rect (see Model2D): to its size, centered, then scaled
            vec2 ssPos = (((a_pos.xy * 2.0) - 1.0) * u_vec0.zw) * u_scale.xy;

            float sa = sin(u_scale.z);
            float ca = cos(u_scale.z);

            vec2 rPos = vec2(ssPos.x * ca - ssPos.y * sa,
                             ssPos.x * sa + ssPos.y * ca);

            gl_Position = worldToClip(rPos + u_vec0.zw + u_vec0.xy);

            v_uv0 = u_vec1.xy + (a_uv0 * u_vec1.zw);
        }
    `,
    FS: Rect2DShaderSource.FS
};

/*
    Instanced Rect2D: draws many Rect2Ds that share a material in one draw call
    (see RenderBatcher), and Sprites too. Same math as Rect2DShaderSource /
    SpriteShaderSource, but the per-rect values come from instance attributes
    instead of uniforms.

    The mesh is a unit quad (0,0) - (1,1); its position is mapped into the
    instance's UV rect, so a quad can draw part of its texture (a Sprite's frame).
    Per instance (InstancedAttributes):
        a_instRect          (x, y, width / 2, height / 2)  Like u_vec0; (x, y) is the bottom-left corner
        a_instScaleRotDepth (scaleX, scaleY, rotZ, depth)  Like u_scale; depth (-1 nearest to 1 farthest) only matters while RenderState's depth mode is on
        a_instColor         (r, g, b, a)                   Like u_color
        a_instVec0          (u, v, width, height)          The UV rect: like SpriteShaderSource's u_vec1, or Rect2D's u_uvOffset / u_uvTile; (0, 0, 1, 1) for the whole texture
*/
const Rect2DInstancedShaderSource = {
    name: "Rect2DInstanced",
    VS: `#version 300 es
        layout(location = 0) in vec2 a_pos;
        layout(location = 8) in vec4 a_instRect;
        layout(location = 9) in vec4 a_instScaleRotDepth;
        layout(location = 10) in vec4 a_instColor;
        layout(location = 11) in vec4 a_instVec0; // UV rect

        ${FrameSharedSource.VS}

        out vec2 v_uv0;
        out vec4 v_color;

        void main() {
            vec2 halfSize = a_instRect.zw;
            vec2 ssPos = ((a_pos * halfSize * 2.0) - halfSize) * a_instScaleRotDepth.xy;

            float sa = sin(a_instScaleRotDepth.z);
            float ca = cos(a_instScaleRotDepth.z);

            vec2 rPos = vec2(ssPos.x * ca - ssPos.y * sa,
                             ssPos.x * sa + ssPos.y * ca);

            gl_Position = worldToClip(rPos + halfSize + a_instRect.xy);
            gl_Position.z = a_instScaleRotDepth.w;

            v_uv0 = a_instVec0.xy + (a_pos * a_instVec0.zw);
            v_color = a_instColor;
        }
    `,
    FS: `#version 300 es
        precision highp float;

        uniform sampler2D u_tex0;

        in vec2 v_uv0;
        in vec4 v_color;
        out vec4 fragColor;

        void main() {
            vec4 c = texture(u_tex0, v_uv0);
            fragColor = c * v_color;
        }
    `
};

/*
    Marks an instanced Rect2D's opaque pixels in the depth buffer, for
    RenderBatcher's layers with setLayerAlphaDepth() on (drawn with
    DepthMode.kMark, so no color is written). Only the texture's alpha counts,
    not the color's, so a model still marks while it's faded.
*/
const MarkRect2DInstancedShaderSource = {
    name: "MarkRect2DInstanced",
    VS: Rect2DInstancedShaderSource.VS,
    FS: `#version 300 es
        precision highp float;

        uniform sampler2D u_tex0;

        in vec2 v_uv0;
        out vec4 fragColor;

        void main() {
            if (texture(u_tex0, v_uv0).a < 0.99) // Slightly under 1, so filtering can't make an opaque pixel miss
                discard;

            fragColor = vec4(0.0);
        }
    `
};

/*
    Lit instanced Rect2D: Rect2DInstancedShaderSource lit like
    LitRect2DShaderSource, for RenderBatcher's lit layers. Same instance
    attributes and locations, so it draws with the same mesh. The lights come
    from the Lights block (a LightSet, lighting.js).
*/
const LitRect2DInstancedShaderSource = {
    name: "LitRect2DInstanced",
    // Rect2DInstancedShaderSource's vertex shader, plus v_pos (the pixel's position in design units) and v_rotFlip, as in LightingSharedSource.VS
    VS: `#version 300 es
        layout(location = 0) in vec2 a_pos;
        layout(location = 8) in vec4 a_instRect;
        layout(location = 9) in vec4 a_instScaleRotDepth;
        layout(location = 10) in vec4 a_instColor;
        layout(location = 11) in vec4 a_instVec0; // UV rect

        ${FrameSharedSource.VS}

        out vec2 v_uv0;
        out vec4 v_color;
        out vec2 v_pos;
        flat out vec4 v_rotFlip;

        void main() {
            vec2 halfSize = a_instRect.zw;
            vec2 ssPos = ((a_pos * halfSize * 2.0) - halfSize) * a_instScaleRotDepth.xy;

            float sa = sin(a_instScaleRotDepth.z);
            float ca = cos(a_instScaleRotDepth.z);

            vec2 rPos = vec2(ssPos.x * ca - ssPos.y * sa,
                             ssPos.x * sa + ssPos.y * ca);

            v_pos = rPos + halfSize + a_instRect.xy;

            gl_Position = worldToClip(v_pos);
            gl_Position.z = a_instScaleRotDepth.w;

            v_uv0 = a_instVec0.xy + (a_pos * a_instVec0.zw);
            v_color = a_instColor;
            v_rotFlip = vec4(ca, sa, sign(a_instScaleRotDepth.xy));
        }
    `,
    FS: `#version 300 es
        precision highp float;

        uniform sampler2D u_tex0;

        in vec2 v_uv0;
        in vec4 v_color;
        in vec2 v_pos;
        out vec4 fragColor;
        ${LightingSharedSource.FS}
        void main() {
            vec4 c = texture(u_tex0, v_uv0);
            vec3 light = lightAll(vec3(v_pos, 0.0), vec3(0.0, 0.0, 1.0));
            fragColor = vec4(c.rgb * light, c.a) * v_color;
        }
    `
};

// Lit instanced Rect2D with a normal map in u_tex1, like LitNormalMapRect2DShaderSource; each instance's normals turn with its rotation
const LitNormalMapRect2DInstancedShaderSource = {
    name: "LitNormalMapRect2DInstanced",
    VS: LitRect2DInstancedShaderSource.VS,
    FS: `#version 300 es
        precision highp float;

        uniform sampler2D u_tex0;
        uniform sampler2D u_tex1;

        in vec2 v_uv0;
        in vec4 v_color;
        in vec2 v_pos;
        flat in vec4 v_rotFlip; // (cos, sin, signX, signY)
        out vec4 fragColor;
        ${LightingSharedSource.FS}
        void main() {
            vec4 c = texture(u_tex0, v_uv0);
            vec3 n = (texture(u_tex1, v_uv0).xyz * 2.0) - 1.0;

            // Into the view: mirror with the scale, then the vertex shader's rotation
            n.xy *= v_rotFlip.zw;
            n.xy = vec2(n.x * v_rotFlip.x - n.y * v_rotFlip.y, n.x * v_rotFlip.y + n.y * v_rotFlip.x);

            vec3 light = lightAll(vec3(v_pos, 0.0), normalize(n));
            fragColor = vec4(c.rgb * light, c.a) * v_color;
        }
    `
};

/*
    Particles2D: instanced quads simulated on the GPU. Each particle is written
    once when emitted; the shader works out where it is from the time since then:

        age = time - startTime
        pos = startPos + velocity * age + 0.5 * gravity * age^2

    Over its life a particle fades out and its size goes from size to
    size * endScale. Particles that haven't started or have died are
    collapsed off-screen, so dead slots cost almost nothing.

    Uniforms: u_vec0 = (gravityX, gravityY, endScale, time), time in seconds.
    u_uvOffset / u_uvTile are the part of the texture drawn on each particle:
    (0, 0) / (1, 1) for all of it, or an AtlasSubTexture's UV rect (see TextureAtlas).

    Frames: u_vec1 = (cols, rows, firstFrame, frameCount) splits that part into
    a cols x rows grid, numbered row by row from the top-left like Sprite's.
    Each particle steps through frameCount frames from firstFrame, evenly over
    its life. (1, 1, 0, 1) is one frame: the whole part.

    The mesh is a unit quad (-0.5, -0.5) - (0.5, 0.5), centered on the particle.
    Per instance (InstancedAttributes):
        a_instColor (r, g, b, a)
        a_instVec0  (startX, startY, velX, velY)  Motion: design units, design units per second
        a_instVec1  (startTime, life, size, 0)    Life: seconds, seconds, design units; w unused
*/
const Particles2DShaderSource = {
    name: "Particles2D",
    VS: `#version 300 es
        layout(location = 0) in vec2 a_pos;
        layout(location = 10) in vec4 a_instColor;
        layout(location = 11) in vec4 a_instVec0; // Motion
        layout(location = 12) in vec4 a_instVec1; // Life

        ${FrameSharedSource.VS}
        uniform vec4 u_vec0; // (gravityX, gravityY, endScale, time)
        uniform vec4 u_vec1; // (cols, rows, firstFrame, frameCount)
        uniform vec2 u_uvOffset;
        uniform vec2 u_uvTile;

        out vec2 v_uv0;
        out vec4 v_color;

        void main() {
            float age = u_vec0.w - a_instVec1.x;
            float life = a_instVec1.y;

            if (age < 0.0 || age >= life) {
                gl_Position = vec4(-2.0, -2.0, 0.0, 1.0); // Off-screen; all 4 corners collapse
                v_uv0 = vec2(0.0);
                v_color = vec4(0.0);
                return;
            }

            float t = age / life;
            vec2 center = a_instVec0.xy + (a_instVec0.zw * age) + (0.5 * u_vec0.xy * age * age);
            float size = a_instVec1.z * mix(1.0, u_vec0.z, t);
            vec2 p = center + (a_pos * size);

            gl_Position = worldToClip(p);

            // The frame for its age, then its cell in the grid; rows count down from the top, V runs up
            float cols = u_vec1.x;
            float rows = u_vec1.y;
            float frame = u_vec1.z + min(floor(t * u_vec1.w), u_vec1.w - 1.0);
            float row = floor(frame / cols);
            vec2 cell = vec2(frame - (row * cols), rows - 1.0 - row);

            v_uv0 = u_uvOffset + (((a_pos + 0.5 + cell) / vec2(cols, rows)) * u_uvTile);
            v_color = vec4(a_instColor.rgb, a_instColor.a * (1.0 - t));
        }
    `,
    FS: `#version 300 es
        precision highp float;

        uniform sampler2D u_tex0;

        in vec2 v_uv0;
        in vec4 v_color;
        out vec4 fragColor;

        void main() {
            fragColor = texture(u_tex0, v_uv0) * v_color;
        }
    `
};