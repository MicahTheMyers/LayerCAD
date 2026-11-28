import Module from "./vendor/manifold/manifold.js";

const runtime = await Module();
runtime.setup();
const { CrossSection, Manifold, Mesh } = runtime;

export function joinSketchProfiles(first, second, automatic = false, allowEnclosing = false) {
    let a, b, union;
    try {
        a = new CrossSection([first],"NonZero");
        b = new CrossSection([second],"NonZero");
        union = CrossSection.union([a,b]);
        const outlines = union.toPolygons();
        const previousArea = allowEnclosing ? a.area() : Math.max(a.area(),b.area());
        if (automatic && (outlines.length !== 1 || union.area() <= previousArea+1e-8))
            return null;
        if (outlines.length !== 1)
            throw new Error("Choose overlapping profiles or profiles that share an edge and form one closed outline.");
        return outlines[0];
    } finally {
        union?.delete();
        b?.delete();
        a?.delete();
    }
}

export function offsetSketchProfile(outline, distance) {
    const profile = new CrossSection([outline],"NonZero");
    let offset;
    try {
        offset = profile.offset(distance,"Miter");
        const loops = offset.toPolygons();
        if (loops.length !== 1) throw new Error("Use an offset that produces one closed outline.");
        return loops[0];
    } finally {
        offset?.delete();
        profile.delete();
    }
}

function toSolid(triangles, recenter = false) {
    const coordinates = [], indices = [], vertices = new Map();
    const reference = recenter ? triangles[0]?.[0] : null;
    for (const triangle of triangles) {
        const face = triangle.map(point => {
            const key = point.map(value => Math.round(value * 1e9)).join(",");
            if (!vertices.has(key)) {
                vertices.set(key, coordinates.length / 3);
                coordinates.push(...(reference ? point.map((value,i) => value-reference[i]) : point));
            }
            return vertices.get(key);
        });
        if (new Set(face).size === 3) indices.push(...face);
    }
    const origin = coordinates.slice(0, 3);
    const point = i => origin.map((value, axis) => coordinates[i * 3 + axis] - value);
    let volume = 0;
    for (let i = 0; i < indices.length; i += 3) {
        const [x,y,z] = point(indices[i]), [a,b,c] = point(indices[i+1]), [d,e,f] = point(indices[i+2]);
        volume += x*(b*f-c*e) + y*(c*d-a*f) + z*(a*e-b*d);
    }
    if (volume < 0)
        for (let i = 0; i < indices.length; i += 3)
            [indices[i+1], indices[i+2]] = [indices[i+2], indices[i+1]];
    return new Manifold(new Mesh({
        numProp: 3, vertProperties: Float32Array.from(coordinates), triVerts: Uint32Array.from(indices)
    }));
}

function read(solid) {
    const mesh = solid.getMesh();
    return Array.from({ length: mesh.triVerts.length / 3 }, (_, i) => {
        const point = j => {
            const start = mesh.triVerts[i * 3 + j] * mesh.numProp;
            const [X,Y,Z] = mesh.vertProperties.subarray(start, start + 3);
            return { X,Y,Z };
        };
        return { A: point(0), B: point(1), C: point(2) };
    });
}

export function solidVolume(triangles) {
    const solid = toSolid(triangles,true);
    try {
        if (solid.status() !== "NoError" || solid.isEmpty()) return null;
        const volume = solid.volume();
        return Number.isFinite(volume) && volume > 0 ? volume : null;
    } finally {
        solid.delete();
    }
}

export function combine(stock, tool, operation) {
    if (!["add", "subtract", "intersect"].includes(operation)) throw new Error("Choose Join, Cut, or Intersect.");
    let first, second, result;
    try {
        first = toSolid(stock);
        second = toSolid(tool);
        result = first[operation](second);
        return read(result);
    } finally {
        result?.delete();
        second?.delete();
        first?.delete();
    }
}

const add = (a,b) => a.map((value,i) => value+b[i]);
const sub = (a,b) => a.map((value,i) => value-b[i]);
const scale = (a,k) => a.map(value => value*k);
const dot = (a,b) => a.reduce((sum,value,i) => sum+value*b[i],0);
const cross = ([x,y,z],[a,b,c]) => [y*c-z*b,z*a-x*c,x*b-y*a];
const unit = a => scale(a,1/Math.hypot(...a));
const pointKey = p => p.map(value => Math.round(value*1e6)).join(",");
const edgeKey = (a,b) => [pointKey(a),pointKey(b)].sort().join("|");

export function bevelEdges(triangles, selection, corner) {
    const edges = new Map();
    const reference = triangles[0][0];
    let volume = 0;
    for (const [a,b,c] of triangles) {
        volume += dot(sub(a,reference),cross(sub(b,reference),sub(c,reference)));
        const normal = unit(cross(sub(b,a),sub(c,a)));
        for (const [start,end,opposite] of [[a,b,c],[b,c,a],[c,a,b]]) {
            const key = edgeKey(start,end);
            if (!edges.has(key)) edges.set(key,{ start,end,faces:[] });
            edges.get(key).faces.push({ normal,opposite });
        }
    }
    const targets = corner ? [...edges.values()].filter(edge =>
        [edge.start,edge.end].some(point => Math.hypot(...sub(point,corner)) <= 2e-6)) :
        [...new Set(selection.map(([a,b]) => {
            const exact = edges.get(edgeKey(a,b));
            if (exact) return exact;
            return [...edges.values()].find(edge => [[edge.start,edge.end],[edge.end,edge.start]].some(([u,v]) =>
                Math.hypot(...sub(a,u)) <= 2e-6 && Math.hypot(...sub(b,v)) <= 2e-6));
        }))];
    const creases = targets.filter(edge => edge?.faces.length === 2).flatMap(({ start,end,faces:[a,b] }) => {
        const normals = [a.normal,b.normal].map(normal => scale(normal,Math.sign(volume)));
        const cosine = dot(...normals);
        if (!Number.isFinite(cosine) || Math.abs(cosine) >= 1-1e-8) return [];
        const convex = dot(normals[0],sub(b.opposite,start)) < 0;
        return [{ start,end,normals,cosine,convex,direction:unit(sub(end,start)) }];
    });
    if (!creases.length) throw new Error("Select an edge between two distinct faces on a closed solid.");
    const ends = new Map();
    for (const edge of creases) {
        for (const [point,direction] of [[edge.start,edge.direction],[edge.end,scale(edge.direction,-1)]]) {
            const key = pointKey(point);
            if (!ends.has(key)) ends.set(key,[]);
            ends.get(key).push(direction);
        }
    }
    return { triangles,creases,ends };
}

export function bevelMesh({ triangles,creases,ends }, amount, rounded, bevelAngle = 45) {
    if (!(amount >= 0.01 && amount <= 10000)) throw new Error("Enter a bevel size of at least 0.01 mm.");
    const tools = [], additions = [], removals = [];
    let source, cut, fill, trimmed, result, removed, added;
    let origin, end;
    try {
        source = toSolid(triangles);
        if (source.status() !== "NoError" || source.isEmpty())
            throw new Error("The selected body must be a closed, watertight solid.");
        for (const edge of creases) {
            const { start,end:finish,normals:[a,b],cosine,convex,direction } = edge;
            const sign = convex ? -1 : 1;
            const tangent = unit(sub(b,scale(a,cosine)));
            const center = scale(add(a,b),sign*amount/(1+cosine));
            const angle = Math.acos(Math.max(-1,Math.min(1,cosine)));
            const offsets = [[0,0,0]];
            if (rounded) {
                for (let step = 0; step <= 24; step++) {
                    const turn = angle*step/24;
                    const normal = add(scale(a,Math.cos(turn)),scale(tangent,Math.sin(turn)));
                    offsets.push(sub(center,scale(normal,sign*amount)));
                }
            } else {
                const slope = Math.tan(bevelAngle*Math.PI/180);
                offsets.push(scale(tangent,sign*amount),scale(unit(sub(a,scale(b,cosine))),sign*amount/slope));
            }
            if (!origin) {
                origin = scale(add(start,finish),0.5);
                end = add(origin,rounded ? offsets[13] : scale(add(offsets[1],offsets[2]),0.5));
            }
            const ring = (point,inward) => {
                const adjacent = ends.get(pointKey(point));
                const other = adjacent.length === 2 && adjacent.find(axis => dot(axis,inward) < -0.94);
                const plane = other ? unit(sub(inward,other)) : inward;
                return offsets.map(offset => add(point,sub(offset,scale(inward,dot(offset,plane)/dot(inward,plane)))));
            };
            const low = ring(start,direction), high = ring(finish,scale(direction,-1));
            const wedge = [];
            for (let i = 1; i+1 < low.length; i++) {
                wedge.push([low[0],low[i+1],low[i]],[high[0],high[i],high[i+1]]);
            }
            for (let i = 0; i < low.length; i++) {
                const next = (i+1)%low.length;
                wedge.push([low[i],low[next],high[next]],[low[i],high[next],high[i]]);
            }
            const tool = toSolid(wedge);
            tools.push(tool);
            (convex ? removals : additions).push(tool);
        }
        if (removals.length) cut = Manifold.union(removals);
        if (additions.length) fill = Manifold.union(additions);
        trimmed = cut ? source.subtract(cut) : source;
        result = fill ? trimmed.add(fill) : trimmed;
        if (result.status() !== "NoError" || result.isEmpty())
            throw new Error("This bevel would remove or invalidate the solid. Try a smaller size.");
        if (cut) removed = source.subtract(result);
        if (fill) added = result.subtract(source);
        const region = [...(removed ? read(removed) : []),...(added ? read(added) : [])];
        if (!region.length) throw new Error("The bevel does not change this edge. Try another size.");
        return { triangles:read(result), region, origin, end };
    } finally {
        added?.delete();
        removed?.delete();
        for (const solid of new Set([result,trimmed,source,cut,fill,...tools])) solid?.delete();
    }
}

export function split(stock, axis, offset) {
    let source, pieces;
    try {
        source = toSolid(stock);
        pieces = source.splitByPlane(axis, offset);
        return pieces.map(read);
    } finally {
        for (const piece of pieces ?? []) piece.delete();
        source?.delete();
    }
}

export function applyExtrusion(stock, tool, operation) {
    if (operation !== "cut" && operation !== "merge") throw new Error("Choose Cut or Merge.");
    let first, second, overlap, result;
    const components = solid => {
        const pieces = solid.decompose();
        try { return pieces.length; }
        finally { for (const piece of pieces) piece.delete(); }
    };
    try {
        first = toSolid(stock);
        second = toSolid(tool);
        if (operation === "cut") {
            overlap = first.intersect(second);
            if (overlap.isEmpty() || overlap.volume() <= 0) return null;
            result = first.subtract(second);
        } else {
            result = first.add(second);
            if (components(result) >= components(first) + components(second)) return null;
        }
        return read(result);
    } finally {
        result?.delete();
        overlap?.delete();
        second?.delete();
        first?.delete();
    }
}
