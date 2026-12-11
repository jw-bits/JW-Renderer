"use strict";

/*
    Motion types: moving an Entity's local position, scale, rotation, shear,
    color and tint over time. Sprite frame animation (UVs) belongs to rendering; its
    types are in render_defines.js.

        MotionParams      Per channel: duration and easing. Any number of MotionActions can share one. (Below.)
        MotionState       A transform, a color and a tint: what a motion works out at a moment. (Below.)
        MotionBase        What MotionAction and MotionChain share: play time, direction and update(dt)
        MotionAction      From a start Transform2D to a target one, timed by a MotionParams
        MotionChain       MotionActions, one after another
        MotionController  An Entity's named motions and how each plays (see Entity.addMotion())

    Usage:
        let timing = new MotionParams({ translation: { duration: 0.35, easing: Easing.kQuadraticInOut } });
        let slide = new MotionAction(new Transform2D(100, 100), new Transform2D(400, 200), timing);

        let motion = piece.addMotion();    // piece is an Entity, e.g. with a Rect2D (Entity.setModel())
        motion.add("slide", slide, MotionPlayStyle.kPingPongLoop);
        motion.play("slide");

        // Each frame
        piece.update(dt);
*/

// The parts of an Entity a motion can move, as bit flags (combine with |): its local transform, its color (Entity.setColor()) and its tint (Entity.setTint(), its children's too)
class MotionChannel
{
    static kNone = 0;
    static kTranslation = 1;
    static kScale = 2;
    static kRotation = 4;
    static kColor = 8;
    static kShear = 16;
    static kTint = 32;
    static kAll = 63;
}

/*
    MotionState - What a motion works out at a moment, before it's written
    to an Entity: a transform, a color and a tint. Only the channels the motion moves
    are written into it (see MotionBase.evaluateAt()).
*/
class MotionState
{
    constructor()
    {
        this.transform = new Transform2D();
        this.color = new Vector4(1, 1, 1, 1); // The model's draw color (see Entity.setColor())
        this.tint = new Vector4(1, 1, 1, 1);  // Its and its children's tint (see Entity.setTint())
    }
}

// How a MotionController plays one of its motions
class MotionPlayStyle
{
    static kOnce = 0;          // Start to target, then stops at the target
    static kPingPongOnce = 1;  // Start to target and back again, then stops at the start
    static kPingPongLoop = 2;  // Start to target and back again, over and over

    static isValid(style) { return (Number.isInteger(style) === true && style >= MotionPlayStyle.kOnce && style <= MotionPlayStyle.kPingPongLoop); }
}

// What a MotionController reports to its event callback (see MotionController.setEventCallback())
class MotionEvent
{
    static kCompleted = 0; // A kOnce / kPingPongOnce motion finished
    static kTurned = 1;    // A ping-pong reached an end and turned around
}

/*
    MotionParams - The timing of a MotionAction: which channels
    (MotionChannel) it moves, and each one's duration and easing. Any number
    of actions can share one; a change to it shows in all of them, including
    any playing now.

    It can be made from a plain object, any of whose keys can be left out
    (a channel left out isn't moved; easing defaults to Easing.kLinear):

        let timing = new MotionParams({
            translation: { duration: 0.35, easing: Easing.kQuadraticInOut },
            scale:       { duration: 0.35, easing: Easing.kBackOut },
            rotation:    { duration: 0.2 },
            shear:       { duration: 0.2 },
            color:       { duration: 0.5 }, // See MotionAction.setColors()
            tint:        { duration: 0.5 }  // See MotionAction.setTints()
        });

        timing.setChannel(MotionChannel.kRotation, 0.5, Easing.kSineOut); // Or one channel at a time

    A motion lasts as long as its longest channel; shorter ones hold their
    target until it ends. A channel with a duration of 0 jumps to its target.
*/
class MotionParams
{
    static #kKeys = ["translation", "scale", "rotation", "color", "shear", "tint"]; // In #channelIndex() order
    static #kChannels = [MotionChannel.kTranslation, MotionChannel.kScale, MotionChannel.kRotation, MotionChannel.kColor, MotionChannel.kShear, MotionChannel.kTint];

    #channels; // MotionChannel flags moved
    #timings;  // Per channel, in #kKeys order: { duration (seconds), easing (Easing type) }
    #duration; // Seconds: the longest moved channel's, kept by #updateDuration() as it's read several times a frame

    constructor(_params = null)
    {
        this.#channels = MotionChannel.kNone;
        this.#duration = 0.0;
        this.#timings = MotionParams.#kKeys.map(() => ({ duration: 0.0, easing: Easing.kLinear }));

        if (_params !== null)
            this.set(_params);
    }

    /*
        Replaces every channel from a plain object (see the top of this class).
        Returns false (and changes nothing) if it isn't a valid one.
    */
    set(params)
    {
        const isObject = (params !== null && typeof params === "object");
        const keys = (isObject === true) ? Object.keys(params) : [];

        if (isObject === false || keys.every((k) => MotionParams.#kKeys.includes(k)) === false)
        {
            console.error(`MotionParams.set() needs an object with any of the keys ${MotionParams.#kKeys.join(", ")}`);
                return false;
        }

        for (const key of keys)
        {
            const t = params[key];
            const easing = t?.easing ?? Easing.kLinear;

            if (MotionParams.#isValid(t?.duration, easing, `set() "${key}"`) === false)
                return false;
        }

        this.#channels = MotionChannel.kNone;

        for (let i = 0; i < MotionParams.#kKeys.length; ++i)
        {
            const t = params[MotionParams.#kKeys[i]];

            if (t !== undefined)
                this.#setTiming(i, t.duration, t.easing ?? Easing.kLinear);
        }

        this.#updateDuration();
            return true;
    }

    // Moves one channel (a single MotionChannel) over duration seconds
    setChannel(channel, duration, easing = Easing.kLinear)
    {
        const i = MotionParams.#channelIndex(channel);

        if (i < 0)
        {
            console.error("MotionParams.setChannel() needs a single MotionChannel such as MotionChannel.kScale");
                return false;
        }

        if (MotionParams.#isValid(duration, easing, "setChannel()") === false)
            return false;

        this.#setTiming(i, duration, easing);
        this.#updateDuration();
            return true;
    }

    // Stops moving the MotionChannel flags in channels
    clear(channels = MotionChannel.kAll)
    {
        this.#channels &= ~channels;
        this.#updateDuration();
    }

    getChannels() { return this.#channels; }

    // A single channel's duration and easing (0 and kLinear if it isn't moved)
    getChannelDuration(channel) { return this.#timingOf(channel)?.duration ?? 0.0; }
    getChannelEasing(channel) { return this.#timingOf(channel)?.easing ?? Easing.kLinear; }

    // Seconds: the longest moved channel's duration
    getDuration() { return this.#duration; }

    // Eased progress of a moved channel seconds in: 0 at the start, 1 from its duration on (Back / Elastic overshoot in between)
    getProgress(channel, seconds)
    {
        const t = this.#timingOf(channel);

        if (t === null || t.duration <= 0.0)
            return 1.0;

        return Easing.ease(t.easing, MathUtil.clamp01(seconds / t.duration));
    }

    // *** Internal Methods ***

    #setTiming(i, duration, easing)
    {
        this.#timings[i].duration = duration;
        this.#timings[i].easing = easing;
        this.#channels |= MotionParams.#kChannels[i];
    }

    // Works out #duration again; called whenever a channel's timing is set or cleared
    #updateDuration()
    {
        this.#duration = 0.0;

        for (let i = 0; i < MotionParams.#kChannels.length; ++i)
        {
            if ((this.#channels & MotionParams.#kChannels[i]) !== 0)
                this.#duration = Math.max(this.#duration, this.#timings[i].duration);
        }
    }

    // The timing of a moved single channel, or null
    #timingOf(channel)
    {
        const i = MotionParams.#channelIndex(channel);

        return (i >= 0 && (this.#channels & channel) !== 0) ? this.#timings[i] : null;
    }

    // 0 - 5 for kTranslation, kScale, kRotation, kColor, kShear or kTint; -1 for anything else
    static #channelIndex(channel) { return MotionParams.#kChannels.indexOf(channel); }

    static #isValid(duration, easing, methodName)
    {
        if (Number.isFinite(duration) === false || duration < 0.0)
        {
            console.error(`MotionParams.${methodName}: duration must be 0 or more seconds`);
                return false;
        }

        if (Easing.isValid(easing) === false)
        {
            console.error(`MotionParams.${methodName}: needs an easing type such as Easing.kLinear`);
                return false;
        }

        return true;
    }
}
