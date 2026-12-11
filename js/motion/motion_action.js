"use strict";

/*
    MotionAction - Moves an Entity's local transform from a start Transform2D
    to a target one, always start to target. Its MotionParams says which
    channels move and each one's duration and easing; the others are left
    to game code or another motion. The position is the Entity's, which is
    its model's anchor (see Model2D.setAlignment()).

    Usage:
        let timing = new MotionParams({ scale: { duration: 0.2, easing: Easing.kBackOut } });
        let grow = new MotionAction(new Transform2D(0, 0, 0.5), new Transform2D(0, 0, 1.0), timing);

        piece.addMotion().add("grow", grow);   // piece is an Entity
        piece.getMotion().play("grow");

    The params can also be given as a plain object, which makes one for
    this action alone (see MotionParams):

        let spin = new MotionAction(null, new Transform2D(0, 0, 1, 1, MathDefines.kPi), { rotation: { duration: 0.5 } });

    Rotation goes straight from start to target, without wrapping: from
    2 PI to 0 turns a full circle back. Shear (radians) blends the same way.

    Color: setColors() gives a start and target color (white by default) for
    the color channel, written to the Entity's color, which its model is
    drawn with (see Entity.setColor()). So a fade works on any model:

        let fade = new MotionAction(null, null, { color: { duration: 0.5 } });
        fade.setColors(Vector4.kWhite, new Vector4(1, 1, 1, 0));
        piece.addMotion().add("fade", fade);

    Tint: setTints() does the same for the tint channel, written to the
    Entity's tint, which colors everything under it too (see
    Entity.setTint()). So this fades a whole ship out:

        let fade = new MotionAction(null, null, { tint: { duration: 0.5 } });
        fade.setTints(Vector4.kWhite, new Vector4(1, 1, 1, 0));
        ship.addMotion().add("fade", fade);

    Each part is blended on its own, with the channel's easing; Back and
    Elastic overshoot is clamped to 0 - 1 when it's written to the Entity.
*/
class MotionAction extends MotionBase
{
    #start;       // Transform2D
    #target;      // Transform2D
    #startColor;  // Vector4
    #targetColor; // Vector4
    #startTint;   // Vector4
    #targetTint;  // Vector4
    #params;      // MotionParams

    // start and target: Transform2Ds (copied), or null for the identity. params: a MotionParams (shared) or a plain object.
    constructor(_start = null, _target = null, _params = null)
    {
        super();

        this.#start = new Transform2D();
        this.#target = new Transform2D();
        this.#startColor = new Vector4(1, 1, 1, 1);
        this.#targetColor = new Vector4(1, 1, 1, 1);
        this.#startTint = new Vector4(1, 1, 1, 1);
        this.#targetTint = new Vector4(1, 1, 1, 1);
        this.#params = new MotionParams();

        if (_start !== null || _target !== null)
            this.setTransforms(_start ?? this.#start, _target ?? this.#target);

        if (_params !== null)
            this.setParams(_params);
    }

    // Copies start and target (Transform2Ds). Returns false (and changes nothing) if they aren't.
    setTransforms(start, target)
    {
        if ((start instanceof Transform2D) === false || (target instanceof Transform2D) === false)
        {
            console.error("MotionAction.setTransforms() needs a start and target Transform2D");
                return false;
        }

        this.#start.copy(start);
        this.#target.copy(target);
            return true;
    }

    // Copies the color channel's start and target (Vector4s, (r, g, b, a) 0 - 1). Returns false (and changes nothing) if they aren't.
    setColors(start, target)
    {
        if ((start instanceof Vector4) === false || (target instanceof Vector4) === false)
        {
            console.error("MotionAction.setColors() needs a start and target Vector4");
                return false;
        }

        this.#startColor.set(start);
        this.#targetColor.set(target);
            return true;
    }

    // Copies the tint channel's start and target (Vector4s, (r, g, b, a) 0 - 1). Returns false (and changes nothing) if they aren't.
    setTints(start, target)
    {
        if ((start instanceof Vector4) === false || (target instanceof Vector4) === false)
        {
            console.error("MotionAction.setTints() needs a start and target Vector4");
                return false;
        }

        this.#startTint.set(start);
        this.#targetTint.set(target);
            return true;
    }

    // A MotionParams (shared, not copied) or a plain object for a new one. Returns false (and changes nothing) if it isn't valid.
    setParams(params)
    {
        if (params instanceof MotionParams)
        {
            this.#params = params;
                return true;
        }

        let made = new MotionParams();

        if (made.set(params) === false)
            return false;

        this.#params = made;
            return true;
    }

    getStart() { return this.#start; }   // Read-only; change it with setTransforms()
    getTarget() { return this.#target; } // Read-only; change it with setTransforms()
    getStartColor() { return this.#startColor; }   // Read-only; change it with setColors()
    getTargetColor() { return this.#targetColor; } // Read-only; change it with setColors()
    getStartTint() { return this.#startTint; }     // Read-only; change it with setTints()
    getTargetTint() { return this.#targetTint; }   // Read-only; change it with setTints()
    getParams() { return this.#params; } // Shared; changes to it show in every action using it
    getDuration() { return this.#params.getDuration(); }
    getChannels() { return this.#params.getChannels(); }

    // Writes the moved channels seconds in into out (a MotionState) and returns it; other channels are left as they are
    evaluateAt(seconds, out)
    {
        const d = this.#params;
        const channels = d.getChannels();
        const s = this.#start;
        const t = this.#target;
        let o = out.transform;

        if ((channels & MotionChannel.kTranslation) !== 0)
        {
            const e = d.getProgress(MotionChannel.kTranslation, seconds);
            o.setPosition(MathUtil.lerp(s.getX(), t.getX(), e), MathUtil.lerp(s.getY(), t.getY(), e));
        }

        if ((channels & MotionChannel.kScale) !== 0)
        {
            const e = d.getProgress(MotionChannel.kScale, seconds);
            o.setScale(MathUtil.lerp(s.getScaleX(), t.getScaleX(), e), MathUtil.lerp(s.getScaleY(), t.getScaleY(), e));
        }

        if ((channels & MotionChannel.kRotation) !== 0)
        {
            const e = d.getProgress(MotionChannel.kRotation, seconds);
            o.setRotation(MathUtil.lerp(s.getRotation(), t.getRotation(), e));
        }

        if ((channels & MotionChannel.kShear) !== 0)
        {
            const e = d.getProgress(MotionChannel.kShear, seconds);
            o.setShear(MathUtil.lerp(s.getShear(), t.getShear(), e));
        }

        if ((channels & MotionChannel.kColor) !== 0)
            MotionAction.#lerpColor(out.color, this.#startColor, this.#targetColor, d.getProgress(MotionChannel.kColor, seconds));

        if ((channels & MotionChannel.kTint) !== 0)
            MotionAction.#lerpColor(out.tint, this.#startTint, this.#targetTint, d.getProgress(MotionChannel.kTint, seconds));

        return out;
    }

    // *** Internal Methods ***

    // a to b by e, into out (all Vector4s)
    static #lerpColor(out, a, b, e)
    {
        out.setRGBA(MathUtil.lerp(a.x, b.x, e), MathUtil.lerp(a.y, b.y, e), MathUtil.lerp(a.z, b.z, e), MathUtil.lerp(a.w, b.w, e));
    }
}
