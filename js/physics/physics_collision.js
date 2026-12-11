"use strict";

/*
    Physics collision - Finding which shapes touch, and where: the broad-phase
    (PhysicsBroadPhase, a sort-and-sweep over fattened boxes), the contact
    checks (PhysicsCollide) and the contact points they make (PhysicsManifold).
    Internal to js/physics: the PhysicsBatcher runs it, and its fields are
    plain (as a port's runtime data is).

    Ported from Planck.js 1.5.1 (MIT, Copyright (c) Erin Catto, Ali Shakiba),
    itself a port of Box2D: Manifold, ContactID, clipSegmentToLine,
    CollideCircles, CollidePolygonCircle, CollidePolygons, and the fattening
    of DynamicTree's boxes. The broad-phase is a sort-and-sweep rather than
    Box2D's dynamic tree (docs/physics_plan.md, Phase 8).

    Poses: the checks take a pose as anything with p (a Vector2, the origin)
    and qs / qc (the sine and cosine of the angle); a PhysicsBody is one. Shapes
    are in their body's space (see physics_shapes.js).

    Contact points (a PhysicsManifold) are kept in the bodies' own spaces, as
    Box2D keeps them, so they stay right while the bodies move within a step;
    getWorldManifold() turns them into world points, a normal (from A to B)
    and how far apart (negative: overlapping) the shapes are at each.

    Contact ids: each point has a key naming the features (a vertex or a face
    of each shape) that made it, so the next step can match it to the same
    point and carry its push over (Phase 3). The keys are Box2D's:
    indexA + indexB * 256 + typeA * 65536 + typeB * 16777216.
*/
class PhysicsManifoldType
{
    static kNone = -1;
    static kCircles = 0;    // localPoint: A's circle center; points[0].localPoint: B's
    static kFaceA = 1;      // localPoint / localNormal: a face of A; the points are on B, in B's space
    static kFaceB = 2;      // The same, with A and B the other way round
}

class PhysicsFeatureType
{
    static kVertex = 0;
    static kFace = 1;
}

/*
    PhysicsManifoldPoint - One contact point: localPoint (see
    PhysicsManifoldType), its id key, and the solver's pushes along the normal
    and the surface (Phase 3), carried over from step to step by id.
*/
class PhysicsManifoldPoint
{
    constructor()
    {
        this.localPoint = new Vector2();
        this.id = -1;
        this.normalImpulse = 0.0;
        this.tangentImpulse = 0.0;
    }

    set(that)
    {
        this.localPoint.set(that.localPoint);
        this.id = that.id;
        this.normalImpulse = that.normalImpulse;
        this.tangentImpulse = that.tangentImpulse;
    }
}

/*
    PhysicsManifold - Where two shapes touch: 0 - 2 points (see the top of this
    file).
*/
class PhysicsManifold
{
    static #kEpsilon = 1e-9;

    constructor()
    {
        this.type = PhysicsManifoldType.kNone;
        this.localNormal = new Vector2();
        this.localPoint = new Vector2();
        this.points = [new PhysicsManifoldPoint(), new PhysicsManifoldPoint()];
        this.pointCount = 0;
    }

    set(that)
    {
        this.type = that.type;
        this.localNormal.set(that.localNormal);
        this.localPoint.set(that.localPoint);
        this.pointCount = that.pointCount;
        this.points[0].set(that.points[0]);
        this.points[1].set(that.points[1]);
    }

    /*
        The points in the world, for A at pose xfA with skin radiusA and B at xfB
        with radiusB, into out ({ normal: Vector2, points: [Vector2, Vector2],
        separations: [number, number], pointCount }) and returned. The normal
        points from A to B; each point is halfway between the two surfaces, and
        its separation is the gap between them (negative where they overlap).
    */
    getWorldManifold(out, xfA, radiusA, xfB, radiusB)
    {
        out.pointCount = this.pointCount;

        if (this.pointCount === 0)
            return out;

        const normal = out.normal;

        switch (this.type)
        {
            case PhysicsManifoldType.kCircles:
            {
                normal.setXY(1.0, 0.0);

                const lp = this.localPoint;
                const mp = this.points[0].localPoint;
                const ax = (xfA.qc * lp.x) - (xfA.qs * lp.y) + xfA.p.x;
                const ay = (xfA.qs * lp.x) + (xfA.qc * lp.y) + xfA.p.y;
                const bx = (xfB.qc * mp.x) - (xfB.qs * mp.y) + xfB.p.x;
                const by = (xfB.qs * mp.x) + (xfB.qc * mp.y) + xfB.p.y;
                const dx = bx - ax;
                const dy = by - ay;
                const lengthSqr = (dx * dx) + (dy * dy);

                if (lengthSqr > PhysicsManifold.#kEpsilon * PhysicsManifold.#kEpsilon)
                {
                    const length = Math.sqrt(lengthSqr);
                    normal.setXY((1.0 / length) * dx, (1.0 / length) * dy);
                }

                const cAx = (1.0 * ax) + (radiusA * normal.x);
                const cAy = (1.0 * ay) + (radiusA * normal.y);
                const cBx = (1.0 * bx) + (-radiusB * normal.x);
                const cBy = (1.0 * by) + (-radiusB * normal.y);

                out.points[0].setXY((0.5 * cAx) + (0.5 * cBx), (0.5 * cAy) + (0.5 * cBy));
                out.separations[0] = ((cBx - cAx) * normal.x) + ((cBy - cAy) * normal.y);
                break;
            }

            case PhysicsManifoldType.kFaceA:
            case PhysicsManifoldType.kFaceB:
            {
                // The face is on "1" (A for kFaceA), the points on "2"
                const isA = (this.type === PhysicsManifoldType.kFaceA);
                const xf1 = isA ? xfA : xfB;
                const xf2 = isA ? xfB : xfA;
                const r1 = isA ? radiusA : radiusB;
                const r2 = isA ? radiusB : radiusA;
                const ln = this.localNormal;
                const lp = this.localPoint;

                normal.setXY((xf1.qc * ln.x) - (xf1.qs * ln.y), (xf1.qs * ln.x) + (xf1.qc * ln.y));

                const planeX = (xf1.qc * lp.x) - (xf1.qs * lp.y) + xf1.p.x;
                const planeY = (xf1.qs * lp.x) + (xf1.qc * lp.y) + xf1.p.y;

                for (let i = 0; i < this.pointCount; ++i)
                {
                    const mp = this.points[i].localPoint;
                    const clipX = (xf2.qc * mp.x) - (xf2.qs * mp.y) + xf2.p.x;
                    const clipY = (xf2.qs * mp.x) + (xf2.qc * mp.y) + xf2.p.y;
                    const d = r1 - (((clipX - planeX) * normal.x) + ((clipY - planeY) * normal.y));
                    const c1x = (1.0 * clipX) + (d * normal.x);
                    const c1y = (1.0 * clipY) + (d * normal.y);
                    const c2x = (1.0 * clipX) + (-r2 * normal.x);
                    const c2y = (1.0 * clipY) + (-r2 * normal.y);

                    out.points[i].setXY((0.5 * c1x) + (0.5 * c2x), (0.5 * c1y) + (0.5 * c2y));
                    out.separations[i] = ((c2x - c1x) * normal.x) + ((c2y - c1y) * normal.y);
                }

                if (isA === false)
                    normal.setXY(-normal.x, -normal.y);

                break;
            }
        }

        return out;
    }

    // A world manifold to write into (getWorldManifold())
    static makeWorld()
    {
        return { normal: new Vector2(), points: [new Vector2(), new Vector2()], separations: [0.0, 0.0], pointCount: 0 };
    }

    // An id key from the features (see the top of this file)
    static makeId(indexA, typeA, indexB, typeB)
    {
        return indexA + (indexB * 256) + (typeA * 65536) + (typeB * 16777216);
    }

    // The id with A's and B's features swapped
    static swapId(id)
    {
        const indexA = id & 0xFF;
        const indexB = (id >> 8) & 0xFF;
        const typeA = (id >> 16) & 0xFF;
        const typeB = (id >> 24) & 0xFF;
            return PhysicsManifold.makeId(indexB, typeB, indexA, typeA);
    }
}

/*
    PhysicsCollide - The contact checks: each writes where shape A at pose xfA
    touches shape B at xfB into a PhysicsManifold (pointCount 0 if they don't).
    A polygon's skin radius (PhysicsTolerances.polygonRadius) counts as part
    of it, as in Box2D, so polygons touch a little before they meet.
*/
class PhysicsCollide
{
    static #kEpsilon = 1e-9;
    static #kBest = { index: 0, separation: 0.0 };
    static #kIncident = [{ x: 0.0, y: 0.0, id: -1 }, { x: 0.0, y: 0.0, id: -1 }];
    static #kClip1 = [{ x: 0.0, y: 0.0, id: -1 }, { x: 0.0, y: 0.0, id: -1 }];
    static #kClip2 = [{ x: 0.0, y: 0.0, id: -1 }, { x: 0.0, y: 0.0, id: -1 }];

    // Two circles
    static circles(manifold, circleA, xfA, circleB, xfB)
    {
        manifold.pointCount = 0;

        const ca = circleA.center;
        const cb = circleB.center;
        const pAx = (xfA.qc * ca.x) - (xfA.qs * ca.y) + xfA.p.x;
        const pAy = (xfA.qs * ca.x) + (xfA.qc * ca.y) + xfA.p.y;
        const pBx = (xfB.qc * cb.x) - (xfB.qs * cb.y) + xfB.p.x;
        const pBy = (xfB.qs * cb.x) + (xfB.qc * cb.y) + xfB.p.y;
        const dx = pBx - pAx;
        const dy = pBy - pAy;
        const distSqr = (dx * dx) + (dy * dy);
        const radius = circleA.radius + circleB.radius;

        if (distSqr > radius * radius)
            return;

        manifold.type = PhysicsManifoldType.kCircles;
        manifold.localPoint.set(ca);
        manifold.localNormal.setXY(0.0, 0.0);
        manifold.pointCount = 1;
        manifold.points[0].localPoint.set(cb);
        manifold.points[0].id = PhysicsManifold.makeId(0, PhysicsFeatureType.kVertex, 0, PhysicsFeatureType.kVertex);
    }

    // A polygon (A) and a circle (B)
    static polygonCircle(manifold, polygonA, xfA, circleB, xfB)
    {
        manifold.pointCount = 0;

        // The circle's center in A's space
        const cb = circleB.center;
        const x0 = (xfB.qc * cb.x) - (xfB.qs * cb.y) + xfB.p.x;
        const y0 = (xfB.qs * cb.x) + (xfB.qc * cb.y) + xfB.p.y;
        const px = x0 - xfA.p.x;
        const py = y0 - xfA.p.y;
        const cx = (xfA.qc * px) + (xfA.qs * py);
        const cy = (-xfA.qs * px) + (xfA.qc * py);

        // The face of most separation
        let normalIndex = 0;
        let separation = -Infinity;
        const radius = polygonA.radius + circleB.radius;
        const count = polygonA.count;
        const vertices = polygonA.vertices;
        const normals = polygonA.normals;

        for (let i = 0; i < count; ++i)
        {
            const n = normals[i];
            const s = ((n.x * cx) + (n.y * cy)) - ((n.x * vertices[i].x) + (n.y * vertices[i].y));

            if (s > radius)
                return;

            if (s > separation)
            {
                separation = s;
                normalIndex = i;
            }
        }

        const v1 = vertices[normalIndex];
        const v2 = vertices[(normalIndex + 1 < count) ? normalIndex + 1 : 0];
        const id = PhysicsManifold.makeId(0, PhysicsFeatureType.kVertex, 0, PhysicsFeatureType.kVertex);

        // The center is inside the polygon
        if (separation < PhysicsCollide.#kEpsilon)
        {
            manifold.pointCount = 1;
            manifold.type = PhysicsManifoldType.kFaceA;
            manifold.localNormal.set(normals[normalIndex]);
            manifold.localPoint.setXY((0.5 * v1.x) + (0.5 * v2.x), (0.5 * v1.y) + (0.5 * v2.y));
            manifold.points[0].localPoint.set(cb);
            manifold.points[0].id = id;
                return;
        }

        // Which part of the face: past either end it's that vertex
        const u1 = ((cx * v2.x) + (cy * v2.y)) - ((cx * v1.x) + (cy * v1.y)) - ((v1.x * v2.x) + (v1.y * v2.y)) + ((v1.x * v1.x) + (v1.y * v1.y));
        const u2 = ((cx * v1.x) + (cy * v1.y)) - ((cx * v2.x) + (cy * v2.y)) - ((v2.x * v1.x) + (v2.y * v1.y)) + ((v2.x * v2.x) + (v2.y * v2.y));

        if (u1 <= 0.0 || u2 <= 0.0)
        {
            const v = (u1 <= 0.0) ? v1 : v2;
            const dx = cx - v.x;
            const dy = cy - v.y;

            if ((dx * dx) + (dy * dy) > radius * radius)
                return;

            manifold.pointCount = 1;
            manifold.type = PhysicsManifoldType.kFaceA;
            manifold.localNormal.setXY(dx, dy);
            PhysicsCollide.#normalize(manifold.localNormal);
            manifold.localPoint.set(v);
            manifold.points[0].localPoint.set(cb);
            manifold.points[0].id = id;
                return;
        }

        const fx = (0.5 * v1.x) + (0.5 * v2.x);
        const fy = (0.5 * v1.y) + (0.5 * v2.y);
        const n = normals[normalIndex];
        const faceSeparation = ((cx * n.x) + (cy * n.y)) - ((fx * n.x) + (fy * n.y));

        if (faceSeparation > radius)
            return;

        manifold.pointCount = 1;
        manifold.type = PhysicsManifoldType.kFaceA;
        manifold.localNormal.set(n);
        manifold.localPoint.setXY(fx, fy);
        manifold.points[0].localPoint.set(cb);
        manifold.points[0].id = id;
    }

    // Two polygons: Box2D's separating axis, then the incident edge clipped to the reference face. tolerances: the PhysicsTolerances.
    static polygons(manifold, polyA, xfA, polyB, xfB, tolerances)
    {
        manifold.pointCount = 0;

        const totalRadius = polyA.radius + polyB.radius;
        const best = PhysicsCollide.#kBest;

        PhysicsCollide.#findMaxSeparation(polyA, xfA, polyB, xfB, best);
        const edgeA = best.index;
        const separationA = best.separation;

        if (separationA > totalRadius)
            return;

        PhysicsCollide.#findMaxSeparation(polyB, xfB, polyA, xfA, best);
        const edgeB = best.index;
        const separationB = best.separation;

        if (separationB > totalRadius)
            return;

        // The reference face: A's, unless B's separates clearly more
        let poly1, poly2, xf1, xf2, edge1, flip;

        if (separationB > separationA + (0.1 * tolerances.linearSlop))
        {
            poly1 = polyB;
            poly2 = polyA;
            xf1 = xfB;
            xf2 = xfA;
            edge1 = edgeB;
            manifold.type = PhysicsManifoldType.kFaceB;
            flip = true;
        }
        else
        {
            poly1 = polyA;
            poly2 = polyB;
            xf1 = xfA;
            xf2 = xfB;
            edge1 = edgeA;
            manifold.type = PhysicsManifoldType.kFaceA;
            flip = false;
        }

        const incident = PhysicsCollide.#kIncident;
        PhysicsCollide.#findIncidentEdge(incident, poly1, xf1, edge1, poly2, xf2);

        const count1 = poly1.count;
        const iv1 = edge1;
        const iv2 = (edge1 + 1 < count1) ? edge1 + 1 : 0;
        const lv1 = poly1.vertices[iv1];
        const lv2 = poly1.vertices[iv2];

        // The reference face in poly1's space, and in the world
        let tx = lv2.x - lv1.x;
        let ty = lv2.y - lv1.y;
        const length = Math.sqrt((tx * tx) + (ty * ty));

        if (length > 0.0)
        {
            const inv = 1.0 / length;
            tx *= inv;
            ty *= inv;
        }

        const localNormalX = 1.0 * ty;
        const localNormalY = -1.0 * tx;
        const planeX = (0.5 * lv1.x) + (0.5 * lv2.x);
        const planeY = (0.5 * lv1.y) + (0.5 * lv2.y);
        const tangentX = (xf1.qc * tx) - (xf1.qs * ty);
        const tangentY = (xf1.qs * tx) + (xf1.qc * ty);
        const normalX = 1.0 * tangentY;
        const normalY = -1.0 * tangentX;
        const v11x = (xf1.qc * lv1.x) - (xf1.qs * lv1.y) + xf1.p.x;
        const v11y = (xf1.qs * lv1.x) + (xf1.qc * lv1.y) + xf1.p.y;
        const v12x = (xf1.qc * lv2.x) - (xf1.qs * lv2.y) + xf1.p.x;
        const v12y = (xf1.qs * lv2.x) + (xf1.qc * lv2.y) + xf1.p.y;

        const frontOffset = (normalX * v11x) + (normalY * v11y);
        const sideOffset1 = -((tangentX * v11x) + (tangentY * v11y)) + totalRadius;
        const sideOffset2 = ((tangentX * v12x) + (tangentY * v12y)) + totalRadius;

        // Clip the incident edge to the reference face's sides
        const clip1 = PhysicsCollide.#kClip1;
        const clip2 = PhysicsCollide.#kClip2;

        if (PhysicsCollide.#clipSegmentToLine(clip1, incident, -tangentX, -tangentY, sideOffset1, iv1) < 2)
            return;

        if (PhysicsCollide.#clipSegmentToLine(clip2, clip1, tangentX, tangentY, sideOffset2, iv2) < 2)
            return;

        manifold.localNormal.setXY(localNormalX, localNormalY);
        manifold.localPoint.setXY(planeX, planeY);

        // The clipped points behind the reference face, in poly2's space
        let pointCount = 0;

        for (let i = 0; i < 2; ++i)
        {
            const cv = clip2[i];
            const separation = ((normalX * cv.x) + (normalY * cv.y)) - frontOffset;

            if (separation <= totalRadius)
            {
                const mp = manifold.points[pointCount];
                const dx = cv.x - xf2.p.x;
                const dy = cv.y - xf2.p.y;

                mp.localPoint.setXY((xf2.qc * dx) + (xf2.qs * dy), (-xf2.qs * dx) + (xf2.qc * dy));
                mp.id = (flip === true) ? PhysicsManifold.swapId(cv.id) : cv.id;
                ++pointCount;
            }
        }

        manifold.pointCount = pointCount;
    }

    // *** Internal Methods ***

    static #normalize(v)
    {
        const length = Math.sqrt((v.x * v.x) + (v.y * v.y));

        if (length > 0.0)
        {
            const inv = 1.0 / length;
            v.x *= inv;
            v.y *= inv;
        }
    }

    // The face of poly1 that poly2 is furthest out past (Box2D's FindMaxSeparation), into out { index, separation }
    static #findMaxSeparation(poly1, xf1, poly2, xf2, out)
    {
        // poly1's pose in poly2's space
        const c = (xf2.qc * xf1.qc) + (xf2.qs * xf1.qs);
        const s = (xf2.qc * xf1.qs) - (xf2.qs * xf1.qc);
        const ox = (xf2.qc * (xf1.p.x - xf2.p.x)) + (xf2.qs * (xf1.p.y - xf2.p.y));
        const oy = (-xf2.qs * (xf1.p.x - xf2.p.x)) + (xf2.qc * (xf1.p.y - xf2.p.y));
        const n1s = poly1.normals;
        const v1s = poly1.vertices;
        const v2s = poly2.vertices;
        const count2 = poly2.count;
        let bestIndex = 0;
        let maxSeparation = -Infinity;

        for (let i = 0; i < poly1.count; ++i)
        {
            const nx = (c * n1s[i].x) - (s * n1s[i].y);
            const ny = (s * n1s[i].x) + (c * n1s[i].y);
            const vx = (c * v1s[i].x) - (s * v1s[i].y) + ox;
            const vy = (s * v1s[i].x) + (c * v1s[i].y) + oy;
            let si = Infinity;

            for (let j = 0; j < count2; ++j)
            {
                const sij = ((nx * v2s[j].x) + (ny * v2s[j].y)) - ((nx * vx) + (ny * vy));

                if (sij < si)
                    si = sij;
            }

            if (si > maxSeparation)
            {
                maxSeparation = si;
                bestIndex = i;
            }
        }

        out.index = bestIndex;
        out.separation = maxSeparation;
    }

    // poly2's edge most facing poly1's face edge1, in the world (Box2D's FindIncidentEdge)
    static #findIncidentEdge(out, poly1, xf1, edge1, poly2, xf2)
    {
        // edge1's normal in poly2's space
        const n = poly1.normals[edge1];
        const x0 = (xf2.qc * n.x) + (xf2.qs * n.y);
        const y0 = (-xf2.qs * n.x) + (xf2.qc * n.y);
        const nx = (xf1.qc * x0) - (xf1.qs * y0);
        const ny = (xf1.qs * x0) + (xf1.qc * y0);
        const count2 = poly2.count;
        const normals2 = poly2.normals;
        let index = 0;
        let minDot = Infinity;

        for (let i = 0; i < count2; ++i)
        {
            const dot = (nx * normals2[i].x) + (ny * normals2[i].y);

            if (dot < minDot)
            {
                minDot = dot;
                index = i;
            }
        }

        const i1 = index;
        const i2 = (i1 + 1 < count2) ? i1 + 1 : 0;
        const a = poly2.vertices[i1];
        const b = poly2.vertices[i2];

        out[0].x = (xf2.qc * a.x) - (xf2.qs * a.y) + xf2.p.x;
        out[0].y = (xf2.qs * a.x) + (xf2.qc * a.y) + xf2.p.y;
        out[0].id = PhysicsManifold.makeId(edge1, PhysicsFeatureType.kFace, i1, PhysicsFeatureType.kVertex);
        out[1].x = (xf2.qc * b.x) - (xf2.qs * b.y) + xf2.p.x;
        out[1].y = (xf2.qs * b.x) + (xf2.qc * b.y) + xf2.p.y;
        out[1].id = PhysicsManifold.makeId(edge1, PhysicsFeatureType.kFace, i2, PhysicsFeatureType.kVertex);
    }

    // The part of segment vIn behind the line n . p = offset, into vOut; returns how many points (Box2D's ClipSegmentToLine)
    static #clipSegmentToLine(vOut, vIn, nx, ny, offset, vertexIndexA)
    {
        let numOut = 0;
        const distance0 = ((nx * vIn[0].x) + (ny * vIn[0].y)) - offset;
        const distance1 = ((nx * vIn[1].x) + (ny * vIn[1].y)) - offset;

        if (distance0 <= 0.0)
        {
            vOut[numOut].x = vIn[0].x;
            vOut[numOut].y = vIn[0].y;
            vOut[numOut].id = vIn[0].id;
            ++numOut;
        }

        if (distance1 <= 0.0)
        {
            vOut[numOut].x = vIn[1].x;
            vOut[numOut].y = vIn[1].y;
            vOut[numOut].id = vIn[1].id;
            ++numOut;
        }

        // The ends are on either side: the point where it crosses
        if (distance0 * distance1 < 0.0)
        {
            const interp = distance0 / (distance0 - distance1);
            vOut[numOut].x = ((1.0 - interp) * vIn[0].x) + (interp * vIn[1].x);
            vOut[numOut].y = ((1.0 - interp) * vIn[0].y) + (interp * vIn[1].y);
            vOut[numOut].id = PhysicsManifold.makeId(vertexIndexA, PhysicsFeatureType.kVertex, (vIn[0].id >> 8) & 0xFF, PhysicsFeatureType.kFace);
            ++numOut;
        }

        return numOut;
    }
}

/*
    PhysicsDistance - Box2D's GJK: the closest points of two convex shapes and
    the distance between them, and testOverlap() (sensors, from Phase 4
    queries, and from Phase 6 time of impact).

    A distance proxy is a shape as GJK sees it: { vertices (Vector2s, in its
    body's space), count, radius } (makeProxy()). A circle is one vertex with
    its radius; a polygon its vertices with its skin.

    The cache ({ metric, count, indexA: [], indexB: [] }, count 0 to start
    fresh) keeps the last answer's simplex, so asking again for shapes that
    have barely moved takes an iteration or two.

    One difference from Planck.js: shapes closer than their radii have their
    witness points set to the midpoint of the two, as Box2D does (Planck sets
    them to the difference). The distance (0) is the same.
*/
class PhysicsDistance
{
    static #kEpsilon = 1e-9;
    static #kMaxIterations = 20;
    static #kSaveA = [0, 0, 0];
    static #kSaveB = [0, 0, 0];
    static #kDirection = new Vector2();
    static #kProxyA = { vertices: [], count: 0, radius: 0.0 };
    static #kProxyB = { vertices: [], count: 0, radius: 0.0 };
    static #kCache;   // Set in the static {} block at the bottom (made by this class's methods)
    static #kOutput;
    static #kSimplex;

    /*
        The closest points of proxyA at pose xfA and proxyB at xfB, into out ({
        pointA, pointB: Vector2s, distance, iterations }). useRadii: counts the
        radii (the points are then on the surfaces, and the distance is 0 if they
        overlap); otherwise the vertices' hulls are used.
    */
    static distance(out, cache, proxyA, xfA, proxyB, xfB, useRadii)
    {
        const simplex = PhysicsDistance.#kSimplex;
        const v = simplex.v;

        PhysicsDistance.#readCache(simplex, cache, proxyA, xfA, proxyB, xfB);

        const saveA = PhysicsDistance.#kSaveA;
        const saveB = PhysicsDistance.#kSaveB;
        const eps = PhysicsDistance.#kEpsilon;
        let iter = 0;

        while (iter < PhysicsDistance.#kMaxIterations)
        {
            // The vertices so far, to catch a repeat
            const saveCount = simplex.count;

            for (let i = 0; i < saveCount; ++i)
            {
                saveA[i] = v[i].indexA;
                saveB[i] = v[i].indexB;
            }

            PhysicsDistance.#solve(simplex);

            // The origin is inside: overlapping
            if (simplex.count === 3)
                break;

            const d = PhysicsDistance.#searchDirection(simplex);

            if (d.lengthSquared() < eps * eps)
                break; // The origin is (numerically) on the simplex

            // A new vertex: the support points along the search direction
            const vertex = v[simplex.count];
            const nx = -1 * d.x;
            const ny = -1 * d.y;

            vertex.indexA = PhysicsDistance.#support(proxyA, (xfA.qc * nx) + (xfA.qs * ny), (-xfA.qs * nx) + (xfA.qc * ny));
            PhysicsDistance.#toWorld(vertex, true, xfA, proxyA.vertices[vertex.indexA]);
            vertex.indexB = PhysicsDistance.#support(proxyB, (xfB.qc * d.x) + (xfB.qs * d.y), (-xfB.qs * d.x) + (xfB.qc * d.y));
            PhysicsDistance.#toWorld(vertex, false, xfB, proxyB.vertices[vertex.indexB]);
            vertex.wx = vertex.wBx - vertex.wAx;
            vertex.wy = vertex.wBy - vertex.wAy;
            ++iter;

            // No progress: a vertex already in the simplex
            let duplicate = false;

            for (let i = 0; i < saveCount; ++i)
            {
                if (vertex.indexA === saveA[i] && vertex.indexB === saveB[i])
                {
                    duplicate = true;
                    break;
                }
            }

            if (duplicate === true)
                break;

            ++simplex.count;
        }

        PhysicsDistance.#witnessPoints(simplex, out.pointA, out.pointB);
        out.distance = Math.sqrt(((out.pointA.x - out.pointB.x) * (out.pointA.x - out.pointB.x)) + ((out.pointA.y - out.pointB.y) * (out.pointA.y - out.pointB.y)));
        out.iterations = iter;
        PhysicsDistance.#writeCache(simplex, cache);

        if (useRadii === true)
        {
            const rA = proxyA.radius;
            const rB = proxyB.radius;

            if (out.distance > rA + rB && out.distance > eps)
            {
                // Move the points from the hulls out to the surfaces
                out.distance -= rA + rB;

                let nx = out.pointB.x - out.pointA.x;
                let ny = out.pointB.y - out.pointA.y;
                const length = Math.sqrt((nx * nx) + (ny * ny));

                if (length > 0.0)
                {
                    nx *= 1.0 / length;
                    ny *= 1.0 / length;
                }

                out.pointA.x += rA * nx;
                out.pointA.y += rA * ny;
                out.pointB.x -= rB * nx;
                out.pointB.y -= rB * ny;
            }
            else
            {
                // Overlapping: both points halfway
                const px = 0.5 * (out.pointA.x + out.pointB.x);
                const py = 0.5 * (out.pointA.y + out.pointB.y);
                out.pointA.setXY(px, py);
                out.pointB.setXY(px, py);
                out.distance = 0.0;
            }
        }

        return out;
    }

    // True if shape A at pose xfA and shape B at xfB overlap, radii (and polygons' skins) included (Box2D's testOverlap())
    static testOverlap(shapeA, xfA, shapeB, xfB)
    {
        const proxyA = PhysicsDistance.makeProxy(shapeA, PhysicsDistance.#kProxyA);
        const proxyB = PhysicsDistance.makeProxy(shapeB, PhysicsDistance.#kProxyB);
        const cache = PhysicsDistance.#kCache;
        const out = PhysicsDistance.#kOutput;

        cache.count = 0;
        PhysicsDistance.distance(out, cache, proxyA, xfA, proxyB, xfB, true);
            return (out.distance < 10.0 * PhysicsDistance.#kEpsilon);
    }

    // shape as a distance proxy, into out ({ vertices, count, radius }) and returned
    static makeProxy(shape, out = { vertices: [], count: 0, radius: 0.0 })
    {
        if (shape.getType() === PhysicsShapeType.kCircle)
        {
            out.vertices = [shape.center];
            out.count = 1;
        }
        else
        {
            out.vertices = shape.vertices;
            out.count = shape.count;
        }

        out.radius = shape.radius;
            return out;
    }

    // A cache to start fresh with
    static makeCache() { return { metric: 0.0, count: 0, indexA: [0, 0, 0], indexB: [0, 0, 0] }; }

    // An output to write into
    static makeOutput() { return { pointA: new Vector2(), pointB: new Vector2(), distance: 0.0, iterations: 0 }; }

    // *** Internal Methods ***

    // A simplex vertex: a support point on each shape (world), their difference w = B - A, and its weight a
    static #makeVertex()
    {
        return { wAx: 0.0, wAy: 0.0, indexA: 0, wBx: 0.0, wBy: 0.0, indexB: 0, wx: 0.0, wy: 0.0, a: 0.0 };
    }

    static #copyVertex(to, from)
    {
        to.indexA = from.indexA;
        to.indexB = from.indexB;
        to.wAx = from.wAx;
        to.wAy = from.wAy;
        to.wBx = from.wBx;
        to.wBy = from.wBy;
        to.wx = from.wx;
        to.wy = from.wy;
        to.a = from.a;
    }

    // vertex's support point on A (isA) or B, local point p at pose xf, in the world
    static #toWorld(vertex, isA, xf, p)
    {
        const x = (xf.qc * p.x) - (xf.qs * p.y) + xf.p.x;
        const y = (xf.qs * p.x) + (xf.qc * p.y) + xf.p.y;

        if (isA === true)
        {
            vertex.wAx = x;
            vertex.wAy = y;
        }
        else
        {
            vertex.wBx = x;
            vertex.wBy = y;
        }
    }

    // The proxy's vertex furthest along (dx, dy)
    static #support(proxy, dx, dy)
    {
        let bestIndex = 0;
        let bestValue = -Infinity;

        for (let i = 0; i < proxy.count; ++i)
        {
            const value = (proxy.vertices[i].x * dx) + (proxy.vertices[i].y * dy);

            if (value > bestValue)
            {
                bestIndex = i;
                bestValue = value;
            }
        }

        return bestIndex;
    }

    static #readCache(simplex, cache, proxyA, xfA, proxyB, xfB)
    {
        simplex.count = cache.count;

        for (let i = 0; i < simplex.count; ++i)
        {
            const v = simplex.v[i];
            v.indexA = cache.indexA[i];
            v.indexB = cache.indexB[i];
            PhysicsDistance.#toWorld(v, true, xfA, proxyA.vertices[v.indexA]);
            PhysicsDistance.#toWorld(v, false, xfB, proxyB.vertices[v.indexB]);
            v.wx = v.wBx - v.wAx;
            v.wy = v.wBy - v.wAy;
            v.a = 0.0;
        }

        // The shapes moved too much for the old simplex: start again
        if (simplex.count > 1)
        {
            const metric1 = cache.metric;
            const metric2 = PhysicsDistance.#metric(simplex);

            if (metric2 < 0.5 * metric1 || 2.0 * metric1 < metric2 || metric2 < PhysicsDistance.#kEpsilon)
                simplex.count = 0;
        }

        if (simplex.count === 0)
        {
            const v = simplex.v[0];
            v.indexA = 0;
            v.indexB = 0;
            PhysicsDistance.#toWorld(v, true, xfA, proxyA.vertices[0]);
            PhysicsDistance.#toWorld(v, false, xfB, proxyB.vertices[0]);
            v.wx = v.wBx - v.wAx;
            v.wy = v.wBy - v.wAy;
            v.a = 1.0;
            simplex.count = 1;
        }
    }

    static #writeCache(simplex, cache)
    {
        cache.metric = PhysicsDistance.#metric(simplex);
        cache.count = simplex.count;

        for (let i = 0; i < simplex.count; ++i)
        {
            cache.indexA[i] = simplex.v[i].indexA;
            cache.indexB[i] = simplex.v[i].indexB;
        }
    }

    // The direction towards the origin from the simplex
    static #searchDirection(simplex)
    {
        const d = PhysicsDistance.#kDirection;
        const v1 = simplex.v[0];
        const v2 = simplex.v[1];

        switch (simplex.count)
        {
            case 1:
                d.setXY(-v1.wx, -v1.wy);
                break;

            case 2:
            {
                const ex = v2.wx - v1.wx;
                const ey = v2.wy - v1.wy;
                const sgn = -((ex * v1.wy) - (ey * v1.wx));

                if (sgn > 0.0)
                    d.setXY(-ey, ex); // The origin is left of the edge
                else
                    d.setXY(ey, -ex);

                break;
            }

            default:
                d.setXY(0.0, 0.0);
                break;
        }

        return d;
    }

    static #witnessPoints(simplex, pA, pB)
    {
        const v1 = simplex.v[0];
        const v2 = simplex.v[1];
        const v3 = simplex.v[2];

        switch (simplex.count)
        {
            case 1:
                pA.setXY(v1.wAx, v1.wAy);
                pB.setXY(v1.wBx, v1.wBy);
                break;

            case 2:
                pA.setXY((v1.a * v1.wAx) + (v2.a * v2.wAx), (v1.a * v1.wAy) + (v2.a * v2.wAy));
                pB.setXY((v1.a * v1.wBx) + (v2.a * v2.wBx), (v1.a * v1.wBy) + (v2.a * v2.wBy));
                break;

            case 3:
                pA.setXY((v1.a * v1.wAx) + (v2.a * v2.wAx) + (v3.a * v3.wAx), (v1.a * v1.wAy) + (v2.a * v2.wAy) + (v3.a * v3.wAy));
                pB.set(pA);
                break;
        }
    }

    // How big the simplex is: a length for 2 vertices, twice the signed area for 3
    static #metric(simplex)
    {
        const v1 = simplex.v[0];
        const v2 = simplex.v[1];
        const v3 = simplex.v[2];

        switch (simplex.count)
        {
            case 2:
            {
                const dx = v1.wx - v2.wx;
                const dy = v1.wy - v2.wy;
                    return Math.sqrt((dx * dx) + (dy * dy));
            }

            case 3:
            {
                const ax = v2.wx - v1.wx, ay = v2.wy - v1.wy;
                const bx = v3.wx - v1.wx, by = v3.wy - v1.wy;
                    return (ax * by) - (ay * bx);
            }

            default:
                return 0.0;
        }
    }

    static #solve(simplex)
    {
        if (simplex.count === 2)
            PhysicsDistance.#solve2(simplex);
        else if (simplex.count === 3)
            PhysicsDistance.#solve3(simplex);
    }

    // The closest point of a segment to the origin, by barycentric coordinates
    static #solve2(simplex)
    {
        const v1 = simplex.v[0];
        const v2 = simplex.v[1];
        const ex = v2.wx - v1.wx;
        const ey = v2.wy - v1.wy;

        // w1's region
        const d12_2 = -((v1.wx * ex) + (v1.wy * ey));

        if (d12_2 <= 0.0)
        {
            v1.a = 1.0;
            simplex.count = 1;
                return;
        }

        // w2's region
        const d12_1 = (v2.wx * ex) + (v2.wy * ey);

        if (d12_1 <= 0.0)
        {
            v2.a = 1.0;
            simplex.count = 1;
            PhysicsDistance.#copyVertex(v1, v2);
                return;
        }

        // Between them
        const inv = 1.0 / (d12_1 + d12_2);
        v1.a = d12_1 * inv;
        v2.a = d12_2 * inv;
        simplex.count = 2;
    }

    // The closest point of a triangle to the origin: its vertex, edge or inside (Box2D's Solve3)
    static #solve3(simplex)
    {
        const v1 = simplex.v[0];
        const v2 = simplex.v[1];
        const v3 = simplex.v[2];
        const w1x = v1.wx, w1y = v1.wy;
        const w2x = v2.wx, w2y = v2.wy;
        const w3x = v3.wx, w3y = v3.wy;

        // Edge 12
        const e12x = w2x - w1x, e12y = w2y - w1y;
        const w1e12 = (w1x * e12x) + (w1y * e12y);
        const w2e12 = (w2x * e12x) + (w2y * e12y);
        const d12_1 = w2e12;
        const d12_2 = -w1e12;

        // Edge 13
        const e13x = w3x - w1x, e13y = w3y - w1y;
        const w1e13 = (w1x * e13x) + (w1y * e13y);
        const w3e13 = (w3x * e13x) + (w3y * e13y);
        const d13_1 = w3e13;
        const d13_2 = -w1e13;

        // Edge 23
        const e23x = w3x - w2x, e23y = w3y - w2y;
        const w2e23 = (w2x * e23x) + (w2y * e23y);
        const w3e23 = (w3x * e23x) + (w3y * e23y);
        const d23_1 = w3e23;
        const d23_2 = -w2e23;

        // Triangle 123
        const n123 = (e12x * e13y) - (e12y * e13x);
        const d123_1 = n123 * ((w2x * w3y) - (w2y * w3x));
        const d123_2 = n123 * ((w3x * w1y) - (w3y * w1x));
        const d123_3 = n123 * ((w1x * w2y) - (w1y * w2x));

        if (d12_2 <= 0.0 && d13_2 <= 0.0)
        {
            v1.a = 1.0;
            simplex.count = 1;
                return;
        }

        if (d12_1 > 0.0 && d12_2 > 0.0 && d123_3 <= 0.0)
        {
            const inv = 1.0 / (d12_1 + d12_2);
            v1.a = d12_1 * inv;
            v2.a = d12_2 * inv;
            simplex.count = 2;
                return;
        }

        if (d13_1 > 0.0 && d13_2 > 0.0 && d123_2 <= 0.0)
        {
            const inv = 1.0 / (d13_1 + d13_2);
            v1.a = d13_1 * inv;
            v3.a = d13_2 * inv;
            simplex.count = 2;
            PhysicsDistance.#copyVertex(v2, v3);
                return;
        }

        if (d12_1 <= 0.0 && d23_2 <= 0.0)
        {
            v2.a = 1.0;
            simplex.count = 1;
            PhysicsDistance.#copyVertex(v1, v2);
                return;
        }

        if (d13_1 <= 0.0 && d23_1 <= 0.0)
        {
            v3.a = 1.0;
            simplex.count = 1;
            PhysicsDistance.#copyVertex(v1, v3);
                return;
        }

        if (d23_1 > 0.0 && d23_2 > 0.0 && d123_1 <= 0.0)
        {
            const inv = 1.0 / (d23_1 + d23_2);
            v2.a = d23_1 * inv;
            v3.a = d23_2 * inv;
            simplex.count = 2;
            PhysicsDistance.#copyVertex(v1, v3);
                return;
        }

        // Inside the triangle
        const inv = 1.0 / (d123_1 + d123_2 + d123_3);
        v1.a = d123_1 * inv;
        v2.a = d123_2 * inv;
        v3.a = d123_3 * inv;
        simplex.count = 3;
    }

    static
    {
        PhysicsDistance.#kCache = PhysicsDistance.makeCache();
        PhysicsDistance.#kOutput = PhysicsDistance.makeOutput();
        PhysicsDistance.#kSimplex = { count: 0, v: [PhysicsDistance.#makeVertex(), PhysicsDistance.#makeVertex(), PhysicsDistance.#makeVertex()] };
    }
}

/*
    PhysicsProxy - A shape's place in the broad-phase: a box around it,
    fattened (see PhysicsBroadPhase), in world design units.
*/
class PhysicsProxy
{
    constructor(shape, id)
    {
        this.shape = shape;     // The PhysicsShape, or null once destroyed
        this.id = id;           // Creation order: the lower id is A in a pair
        this.minX = 0.0;
        this.minY = 0.0;
        this.maxX = 0.0;
        this.maxY = 0.0;
        this.moved = true;      // Fattened again since the last updatePairs()
    }

    overlaps(that)
    {
        return (that.minX - this.maxX <= 0.0 && that.minY - this.maxY <= 0.0 &&
                this.minX - that.maxX <= 0.0 && this.minY - that.maxY <= 0.0);
    }
}

/*
    PhysicsBroadPhase - Which shapes might touch: a box around each shape,
    fattened by PhysicsTolerances.aabbExtension and stretched ahead by twice
    the last step's movement (as Box2D's dynamic tree fattens them), so most
    steps leave it as it was. updatePairs() finds the boxes that newly
    overlap: a sort along whichever axis the boxes' centers spread wider on
    (x for a floor, y for a tower), then a sweep that checks the other.

    A pair is only reported when one of its boxes was fattened again (or is
    new) since the last updatePairs(), as Box2D only checks moved proxies;
    the PhysicsBatcher skips pairs it already has.
*/
class PhysicsBroadPhase
{
    #proxies;      // PhysicsProxys, sorted along the sweep axis (minX or minY) at each updatePairs()
    #nextId;
    #dead;         // Destroyed proxies still in the list
    #anyMoved;     // A proxy was made or fattened again since the last updatePairs()
    #tolerances;
    #found;        // Scratch for updatePairs(): proxyA, proxyB, ...
    #order;        // Scratch: the found pairs' sorted order

    constructor(tolerances)
    {
        this.#proxies = [];
        this.#nextId = 0;
        this.#dead = 0;
        this.#anyMoved = false;
        this.#tolerances = tolerances;
        this.#found = [];
        this.#order = [];
    }

    // A proxy for shape, around the box (minX, minY) - (maxX, maxY), fattened
    createProxy(shape, minX, minY, maxX, maxY)
    {
        const proxy = new PhysicsProxy(shape, this.#nextId++);
        const e = this.#tolerances.aabbExtension;

        proxy.minX = minX - e;
        proxy.minY = minY - e;
        proxy.maxX = maxX + e;
        proxy.maxY = maxY + e;
        this.#proxies.push(proxy);
        this.#anyMoved = true;
            return proxy;
    }

    destroyProxy(proxy)
    {
        if (proxy.shape === null)
            return;

        proxy.shape = null;
        ++this.#dead;
    }

    /*
        The shape now spans (minX, minY) - (maxX, maxY), having moved (dx, dy) this
        step. Returns false if that's still inside its fat box; otherwise fattens a
        new one, stretched ahead by the movement, and returns true.
    */
    moveProxy(proxy, minX, minY, maxX, maxY, dx, dy)
    {
        if (proxy.minX <= minX && proxy.minY <= minY && maxX <= proxy.maxX && maxY <= proxy.maxY)
            return false;

        const e = this.#tolerances.aabbExtension;
        const m = this.#tolerances.aabbMultiplier;

        proxy.minX = minX - e;
        proxy.minY = minY - e;
        proxy.maxX = maxX + e;
        proxy.maxY = maxY + e;

        if (dx < 0.0)
            proxy.minX += dx * m;
        else
            proxy.maxX += dx * m;

        if (dy < 0.0)
            proxy.minY += dy * m;
        else
            proxy.maxY += dy * m;

        proxy.moved = true;
        this.#anyMoved = true;
            return true;
    }

    // Marks proxy as moved, so the next updatePairs() reports its overlaps again (a filter changed)
    touchProxy(proxy)
    {
        proxy.moved = true;
        this.#anyMoved = true;
    }

    // Live proxies
    getProxyCount() { return this.#proxies.length - this.#dead; }

    // Read-only: every proxy, including destroyed ones (shape null) not yet taken out
    getProxies() { return this.#proxies; }

    /*
        Calls addPair(proxyA, proxyB) for each pair of overlapping boxes where one
        moved since the last call (proxyA the older), then clears the moved marks.
        The pairs come sorted by proxyA's id, then proxyB's, as Box2D's C++
        broad-phase sorts them: the order pairs are made in decides the order
        they're solved in, so it mustn't depend on how the boxes happen to lie.
    */
    updatePairs(addPair)
    {
        if (this.#anyMoved === false)
            return; // Nothing new can overlap

        this.#anyMoved = false;

        const proxies = this.#proxies;
        const found = this.#found;
        found.length = 0;

        if (this.#dead > 0)
        {
            let n = 0;

            for (const p of proxies)
            {
                if (p.shape !== null)
                    proxies[n++] = p;
            }

            proxies.length = n;
            this.#dead = 0;
        }

        const count = proxies.length;
        const alongY = this.#sweepAlongY();

        // Insertion sort along the sweep axis: nearly sorted from the last call, so nearly linear (unless the axis just changed)
        for (let i = 1; i < count; ++i)
        {
            const p = proxies[i];
            const pMin = alongY ? p.minY : p.minX;
            let j = i - 1;

            while (j >= 0 && (alongY ? proxies[j].minY : proxies[j].minX) > pMin)
            {
                proxies[j + 1] = proxies[j];
                --j;
            }

            proxies[j + 1] = p;
        }

        // Sweep: each box against the ones starting before it ends along the axis, then checked across it
        for (let i = 0; i < count; ++i)
        {
            const a = proxies[i];
            const aMax = alongY ? a.maxY : a.maxX;

            for (let j = i + 1; j < count; ++j)
            {
                const b = proxies[j];

                if ((alongY ? b.minY : b.minX) > aMax)
                    break;

                if ((a.moved === false && b.moved === false) ||
                    (alongY ? (b.minX > a.maxX || a.minX > b.maxX) : (b.minY > a.maxY || a.minY > b.maxY)))
                    continue;

                if (a.id < b.id)
                    found.push(a, b);
                else
                    found.push(b, a);
            }
        }

        for (const p of proxies)
            p.moved = false;

        // Sorted by (A's id, B's id); each pair is found once by the sweep
        const n = found.length / 2;
        const order = this.#order;
        order.length = n;

        for (let i = 0; i < n; ++i)
            order[i] = i;

        order.sort((i, j) => (found[2 * i].id - found[2 * j].id) || (found[(2 * i) + 1].id - found[(2 * j) + 1].id));

        for (let k = 0; k < n; ++k)
        {
            const a = found[2 * order[k]];
            const b = found[(2 * order[k]) + 1];

            if (a.shape !== null && b.shape !== null)
                addPair(a, b); // (Unless destroyed by an earlier addPair())
        }

        found.length = 0;
    }

    // Drops every proxy
    clear()
    {
        for (const p of this.#proxies)
            p.shape = null;

        this.#proxies.length = 0;
        this.#dead = 0;
        this.#anyMoved = false;
    }

    // *** Internal Methods ***

    // Whether to sweep along y: the boxes' centers spread wider up and down than across (a tower), so x would check nearly every pair
    #sweepAlongY()
    {
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;

        for (const p of this.#proxies)
        {
            const cx = p.minX + p.maxX;   // Twice the center: only the spreads are compared
            const cy = p.minY + p.maxY;

            minX = Math.min(minX, cx);
            maxX = Math.max(maxX, cx);
            minY = Math.min(minY, cy);
            maxY = Math.max(maxY, cy);
        }

        return (maxY - minY > maxX - minX);
    }
}

/*
    PhysicsContactPair - Two shapes whose fat boxes overlap, and where they
    touch (Box2D's Contact). Made by the PhysicsBatcher when the broad-phase
    finds them, kept while the boxes overlap, and checked every step. A polygon
    is always A against a circle; otherwise A is the older proxy.
*/
class PhysicsContactPair
{
    static #kOld = new PhysicsManifold();

    constructor(shapeA, shapeB)
    {
        this.shapeA = shapeA;
        this.shapeB = shapeB;
        this.bodyA = shapeA.body;
        this.bodyB = shapeB.body;
        this.manifold = new PhysicsManifold();
        this.isTouching = false;
        this.isAlive = true;        // False once dropped (the batcher takes it out of its list at the next step)
        this.needsFilter = false;   // A shape's filter changed: checked again at the next step
        this.isEnabled = true;      // Solved this step (pre-solve, or a one-way shape, can turn it off; update() turns it on)
        this.islandFlag = false;    // The solver's island walk
        this.tangentSpeed = 0.0;    // Box2D's conveyor speed along the surface (pre-solve's setTangentSpeed())
        this.friction = 0.0;        // Mixed from the shapes' (remix()); pre-solve can change it for the contact's life
        this.restitution = 0.0;
        this.oneWayPass = false;    // A one-way shape decided, when this pair began touching, to let the other through
        this.sensor = false;        // Either shape is a sensor (isSensor()); kept by resetSensor()
        this.remix();
        this.resetSensor();
    }

    // The shapes' friction and restitution mixed, as Box2D mixes them: sqrt(fA * fB), and the larger bounce
    remix()
    {
        this.resetFriction();
        this.resetRestitution();
    }

    resetFriction() { this.friction = Math.sqrt(this.shapeA.getFriction() * this.shapeB.getFriction()); }

    resetRestitution()
    {
        const ra = this.shapeA.getRestitution(), rb = this.shapeB.getRestitution();
        this.restitution = (ra > rb) ? ra : rb;
    }

    // Either shape is a sensor (cached: a shape's sensor change calls resetSensor() through PhysicsBatcher._onSensorChanged())
    isSensor() { return this.sensor; }

    resetSensor() { this.sensor = (this.shapeA.isSensor() === true || this.shapeB.isSensor() === true); }

    /*
        Whether they touch at the bodies' current poses (Box2D's Contact.update()):
        a sensor pair by testOverlap(), with no points; otherwise the manifold,
        carrying each point's pushes over by id. Returns isTouching.
    */
    update(tolerances)
    {
        const m = this.manifold;
        this.isEnabled = true;

        if (this.isSensor() === true)
        {
            this.isTouching = PhysicsDistance.testOverlap(this.shapeA, this.bodyA.xf, this.shapeB, this.bodyB.xf);
            m.pointCount = 0;
                return this.isTouching;
        }

        const old = PhysicsContactPair.#kOld;

        old.set(m);
        this.evaluate(m, this.bodyA.xf, this.bodyB.xf, tolerances);

        for (let i = 0; i < m.pointCount; ++i)
        {
            const mp = m.points[i];
            mp.normalImpulse = 0.0;
            mp.tangentImpulse = 0.0;

            for (let j = 0; j < old.pointCount; ++j)
            {
                if (old.points[j].id === mp.id)
                {
                    mp.normalImpulse = old.points[j].normalImpulse;
                    mp.tangentImpulse = old.points[j].tangentImpulse;
                    break;
                }
            }
        }

        this.isTouching = (m.pointCount > 0);
            return this.isTouching;
    }

    // The contact check for these shapes' kinds, at poses xfA and xfB, into manifold
    evaluate(manifold, xfA, xfB, tolerances)
    {
        const a = this.shapeA;
        const b = this.shapeB;

        if (a.getType() === PhysicsShapeType.kPolygon)
        {
            if (b.getType() === PhysicsShapeType.kPolygon)
                PhysicsCollide.polygons(manifold, a, xfA, b, xfB, tolerances);
            else
                PhysicsCollide.polygonCircle(manifold, a, xfA, b, xfB);
        }
        else
        {
            PhysicsCollide.circles(manifold, a, xfA, b, xfB);
        }
    }

    // The other body
    getOther(body) { return (body === this.bodyA) ? this.bodyB : this.bodyA; }
}
