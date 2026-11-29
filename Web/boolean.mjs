import Module from "./vendor/manifold/manifold.js";

const runtime = await Module();
runtime.setup();
const { CrossSection, Manifold, Mesh } = runtime;

export function extrudeSketchRings(rings,height) {
    const profile = new CrossSection(rings,"EvenOdd");
    let solid;
    try {
        solid = profile.extrude(height);
        if (solid.status() !== "NoError" || solid.isEmpty()) throw new Error("The profile and its holes do not form a solid.");
        return read(solid).map(({A,B,C}) => [A,B,C].map(({X,Y,Z}) => [X,Y,Z]));
    } finally {
        solid?.delete();
        profile.delete();
    }
}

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

function meshBounds(points) {
    const min = [Infinity,Infinity,Infinity], max = [-Infinity,-Infinity,-Infinity];
    for (const point of points) for (let axis = 0; axis < 3; axis++) {
        min[axis] = Math.min(min[axis],point[axis]);
        max[axis] = Math.max(max[axis],point[axis]);
    }
    return { min,max };
}

function requireSolid(solid) {
    if (solid.status() !== "NoError" || solid.isEmpty())
        throw new Error("Select a closed, watertight mesh.");
}

function insideSolid(solid,point,length) {
    const ray = [1,.37139,.82471];
    const hit = solid.rayCast(point,add(point,scale(ray,length))).find(item => item.distance > 1e-9);
    return !!hit && dot(hit.normal,ray) > 0;
}

function triangleDistanceSquared(point,{ a,b,c,ab,ac,normal }) {
    const pointOffset = sub(point,a);
    const height = dot(pointOffset,normal);
    const projection = sub(point,scale(normal,height));
    const sides = [[a,b,ab],[b,c,sub(c,b)],[c,a,scale(ac,-1)]];
    if (sides.every(([start,,edge]) => dot(cross(edge,sub(projection,start)),normal) >= 0)) return height*height;
    let nearest = Infinity;
    for (const [start,,edge] of sides) {
        const offset = sub(point,start);
        const t = Math.max(0,Math.min(1,dot(offset,edge)/dot(edge,edge)));
        const delta = sub(offset,scale(edge,t));
        nearest = Math.min(nearest,dot(delta,delta));
    }
    return nearest;
}

function triangleTree(faces) {
    const min = [Infinity,Infinity,Infinity], max = [-Infinity,-Infinity,-Infinity];
    for (const face of faces) for (let axis = 0; axis < 3; axis++) {
        min[axis] = Math.min(min[axis],face.bounds.min[axis]);
        max[axis] = Math.max(max[axis],face.bounds.max[axis]);
    }
    if (faces.length <= 8) return { min,max,faces };
    const extent = sub(max,min), axis = extent.indexOf(Math.max(...extent));
    faces.sort((a,b) => a.bounds.min[axis]+a.bounds.max[axis]-b.bounds.min[axis]-b.bounds.max[axis]);
    const split = Math.floor(faces.length/2);
    return { min,max,children:[triangleTree(faces.slice(0,split)),triangleTree(faces.slice(split))] };
}

function nearestTriangleSquared(point,node,best) {
    const boxDistance = box => point.reduce((sum,value,i) =>
        sum+Math.max(0,box.min[i]-value,value-box.max[i])**2,0);
    if (boxDistance(node) >= best) return best;
    if (node.faces) {
        for (const face of node.faces) best = Math.min(best,triangleDistanceSquared(point,face));
        return best;
    }
    const [a,b] = node.children;
    const [first,second] = boxDistance(a) <= boxDistance(b) ? [a,b] : [b,a];
    return nearestTriangleSquared(point,second,nearestTriangleSquared(point,first,best));
}

function shellOpening(opening,thickness,depth) {
    const section = new CrossSection(opening.loops,"NonZero");
    let inset, cutter;
    try {
        inset = section.offset(-thickness,"Round");
        if (inset.area() <= 0) throw new Error("The opening is too small for this wall thickness.");
        cutter = inset.extrude(depth+.02);
        return toSolid(read(cutter).map(({ A,B,C }) => [A,B,C].map(({ X,Y,Z }) =>
            add(opening.origin,add(add(scale(opening.u,X),scale(opening.v,Y)),scale(opening.normal,Z-depth))))));
    } finally {
        cutter?.delete();
        inset?.delete();
        section.delete();
    }
}

export function shellMesh(triangles,thickness,opening = null) {
    if (!(thickness >= .01 && thickness <= 10000)) throw new Error("Enter a positive wall thickness.");
    let stock, cavity, cut, aperture, overlap, result;
    try {
        stock = toSolid(triangles);
        requireSolid(stock);
        const bounds = stock.boundingBox(), span = sub(bounds.max,bounds.min);
        if (span.some(value => value <= thickness)) throw new Error("The mesh is too thin for this wall thickness.");
        const faces = read(stock).map(({ A,B,C }) => {
            const [a,b,c] = [A,B,C].map(({ X,Y,Z }) => [X,Y,Z]);
            const ab = sub(b,a), ac = sub(c,a);
            return { a,b,c,ab,ac,normal:unit(cross(ab,ac)),bounds:meshBounds([a,b,c]) };
        });
        const diagonal = Math.hypot(...span);
        const planes = new Map(), epsilon = Math.max(1e-6,diagonal*1e-7);
        for (const { a,normal } of faces) {
            const distance = dot(normal,a);
            const key = [...normal,distance].map(value => Math.round(value/epsilon)).join(",");
            if (!planes.has(key)) planes.set(key,{ normal,distance });
        }
        const convex = planes.size <= 256 && [...planes.values()].every(({ normal,distance }) =>
            faces.every(face => [face.a,face.b,face.c].every(point => dot(normal,point) <= distance+epsilon)));
        if (convex) {
            const box = Manifold.cube(span.map(value => value+2));
            try { cavity = box.translate(bounds.min.map(value => value-1)); }
            finally { box.delete(); }
            for (const { normal,distance } of planes.values()) {
                const openPlane = opening && dot(normal,opening.normal) > .999999 &&
                    Math.abs(dot(normal,opening.origin)-distance) < epsilon*4;
                const next = cavity.trimByPlane(scale(normal,-1),-distance+(openPlane ? -.02 : thickness));
                cavity.delete();
                cavity = next;
            }
            cut = cavity;
        } else {
            const resolution = Math.max(thickness/2,Math.cbrt(span.reduce((volume,value) => volume*value,1)/250000));
            const fieldBounds = { min:bounds.min.map(value => value-resolution), max:bounds.max.map(value => value+resolution) };
            const tree = triangleTree(faces);
            cavity = Manifold.levelSet(point => {
                const distance = Math.sqrt(nearestTriangleSquared(point,tree,Infinity));
                if (distance <= thickness) return distance-thickness;
                return insideSolid(stock,point,diagonal*3) ? distance-thickness : -distance-thickness;
            },fieldBounds,resolution);
            cut = cavity;
            if (opening && !cavity.isEmpty()) {
                aperture = shellOpening(opening,thickness,thickness+resolution*2);
                overlap = cavity.intersect(aperture);
                if (overlap.isEmpty()) throw new Error("The selected opening does not meet the cavity.");
                cut = cavity.add(aperture);
            }
        }
        if (cut.isEmpty() || cut.status() !== "NoError")
            throw new Error("The wall thickness leaves no usable cavity.");
        result = stock.subtract(cut);
        if (result.status() !== "NoError" || result.isEmpty() || result.volume() >= stock.volume()-1e-8)
            throw new Error("This mesh could not be shelled at the requested thickness.");
        return read(result);
    } finally {
        for (const solid of new Set([result,cut,overlap,aperture,cavity,stock])) solid?.delete();
    }
}

export function threadMesh(triangles,surface,spec) {
    let stock, cutter, result;
    try {
        stock = toSolid(triangles);
        requireSolid(stock);
        const { radius,length,external } = surface;
        const bounds = stock.boundingBox();
        const diagonal = Math.hypot(...sub(bounds.max,bounds.min));
        const axis = spec.Reverse ? scale(surface.axis,-1) : surface.axis;
        const center = spec.Reverse ? add(surface.center,scale(surface.axis,length)) : surface.center;
        if (!external && insideSolid(stock,sub(center,scale(axis,.01)),diagonal*3))
            throw new Error("Select the opening to thread a blind hole.");
        const seed = Math.abs(axis[2]) < .8 ? [0,0,1] : [1,0,0];
        const u = unit(cross(seed,axis)), v = cross(axis,u);
        const { Pitch:pitch,Depth:depth,Length:travel,StartChamfer:chamfer = 0 } = spec;
        const directions = Array.from({ length:96 },(_,i) => {
            const angle = i*Math.PI/48;
            return add(scale(u,Math.cos(angle)),scale(v,Math.sin(angle)));
        });
        const lead = Math.min(pitch*.55,travel*.24);
        const clearance = radius*(1/Math.cos(Math.PI/96)-1)+.0001;
        const boreLimit = radius-(surface.sagitta ?? 0)-clearance;
        if (!external && boreLimit <= 0) throw new Error("The bore is too small to thread.");
        const segments = Math.max(4,Math.ceil(travel/pitch*14));
        const levels = Array.from({ length:segments+1 },(_,i) => travel*i/segments);
        if (chamfer > 0 && !levels.some(value => Math.abs(value-chamfer)<1e-9)) levels.push(chamfer);
        if (chamfer > 0) levels.push(-.01);
        levels.sort((a,b) => a-b);
        function groove(fraction) {
            if (!spec.MetricSize) return depth*Math.max(0,Math.min(1,(.43-Math.abs(fraction-.5))/.31));
            const axial = Math.min(fraction,1-fraction);
            if (!external) return Math.max(0,Math.min(depth,(axial-.125)*pitch*Math.sqrt(3)));
            if (axial <= .375) return Math.max(0,(axial-.0625)*pitch*Math.sqrt(3));
            const fundamental = Math.sqrt(3)*pitch/2, root = fundamental/6, offset = (.5-axial)*pitch;
            return 7*fundamental/8-2*root+Math.sqrt(Math.max(0,root*root-offset*offset));
        }
        const rings = levels.map(z => {
            const taper = Math.max(0,Math.min(1,Math.min(z,travel-z)/lead));
            const shoulder = Math.max(0,chamfer-Math.max(0,z));
            const origin = add(center,scale(axis,z));
            const wall = directions.map((direction,i) => {
                const phase = z/pitch+(spec.LeftHanded ? i : -i)/directions.length;
                const reduction = Math.max(shoulder,taper*groove(phase-Math.floor(phase)));
                const crest = external ? radius+clearance : boreLimit;
                const r = external ? crest-reduction : crest+reduction;
                return add(origin,scale(direction,r));
            });
            const envelopeRadius = external ? radius+clearance*4 : boreLimit-Math.max(clearance*4,radius*.015);
            const envelope = directions.map(direction => add(origin,scale(direction,envelopeRadius)));
            return external ? [wall,envelope] : [envelope,wall];
        });
        const tool = [];
        const quad = (a,b,c,d) => tool.push([a,b,c],[a,c,d]);
        for (let j = 0; j < directions.length; j++) {
            const k = (j+1)%directions.length;
            const [lo,hi] = rings[0], [endLo,endHi] = rings.at(-1);
            quad(lo[j],lo[k],hi[k],hi[j]);
            quad(endLo[k],endLo[j],endHi[j],endHi[k]);
            for (let i = 1; i < rings.length; i++) {
                const [a,b] = rings[i-1], [c,d] = rings[i];
                quad(a[k],a[j],c[j],c[k]);
                quad(b[j],b[k],d[k],d[j]);
            }
        }
        cutter = toSolid(tool);
        requireSolid(cutter);
        result = stock.subtract(cutter);
        if (result.status() !== "NoError" || result.isEmpty() || result.volume() >= stock.volume()-1e-8)
            throw new Error("The thread did not cut a usable groove. Check the rim or thread dimensions.");
        return read(result);
    } finally {
        result?.delete();
        cutter?.delete();
        stock?.delete();
    }
}

export function meshThreadOpenings(triangles,surfaces) {
    const stock = toSolid(triangles);
    try {
        requireSolid(stock);
        const bounds = stock.boundingBox(), length = Math.hypot(...sub(bounds.max,bounds.min))*3;
        return surfaces.filter(surface => surface.external ||
            !insideSolid(stock,sub(surface.center,scale(surface.axis,.01)),length));
    } finally {
        stock.delete();
    }
}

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
