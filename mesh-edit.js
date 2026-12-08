"use strict";

// STL stores every triangle separately. A shared index keeps adjacent faces
// attached when an edit moves any of their common vertices.
function indexEditableMesh(triangles) {
    const vertices = [], faces = [], edges = [], faceEdges = [], edgeUse = [];
    const vertexIds = new Map(), edgeIds = new Map();
    for (const triangle of triangles) {
        const face = triangle.map(point => {
            const key = point.join(",");
            if (!vertexIds.has(key)) {
                vertexIds.set(key,vertices.length);
                vertices.push(point);
            }
            return vertexIds.get(key);
        });
        faces.push(face);
        faceEdges.push(face.map((a,i) => {
            const b = face[(i+1)%3];
            const key = Math.min(a,b)+":"+Math.max(a,b);
            if (!edgeIds.has(key)) {
                edgeIds.set(key,edges.length);
                edges.push([a,b]);
                edgeUse.push(0);
            }
            const id = edgeIds.get(key);
            edgeUse[id]++;
            return id;
        }));
    }
    return { vertices,faces,edges,faceEdges,edgeUse };
}

function transformEditableVertices(vertices, ids, operation, values) {
    const pivot = [0,0,0];
    for (const id of ids) vertices[id].forEach((value,i) => { pivot[i] += value/ids.size; });
    const rotation = values.map(angle => {
        const radians = angle*Math.PI/180;
        return [Math.cos(radians),Math.sin(radians)];
    });
    return vertices.map((point,id) => {
        if (!ids.has(id)) return point;
        if (operation === "Move") return point.map((value,i) => value+values[i]);
        let [x,y,z] = point.map((value,i) => value-pivot[i]);
        if (operation === "Scale") return [x,y,z].map((value,i) => pivot[i]+value*values[i]);
        const [[cx,sx],[cy,sy],[cz,sz]] = rotation;
        [y,z] = [y*cx-z*sx,y*sx+z*cx];
        [x,z] = [x*cy+z*sy,z*cy-x*sy];
        return [x*cz-y*sz,y*cz+x*sz,z].map((value,i) => value+pivot[i]);
    });
}

function editableMeshAdjacency({ vertices,edges,edgeUse }) {
    const neighbors = vertices.map(() => []), pinned = new Set();
    for (const [i,[a,b]] of edges.entries()) {
        if (edgeUse[i] !== 2) { pinned.add(a); pinned.add(b); }
        neighbors[a].push(b);
        neighbors[b].push(a);
    }
    return { neighbors,pinned };
}

function smoothEditableMesh(vertices,neighbors,weights) {
    function pass(vertices,weight) {
        const next = vertices.slice();
        for (const [id,falloff] of weights) {
            const adjacent = neighbors[id];
            const origin = vertices[id], offset = [0,0,0];
            for (const other of adjacent)
                for (let axis = 0; axis < 3; axis++) offset[axis] += vertices[other][axis]-origin[axis];
            next[id] = origin.map((value,axis) => value+weight*falloff*offset[axis]/adjacent.length);
        }
        return next;
    }
    // The second, expanding pass reduces the shrinkage of averaging alone.
    return pass(pass(vertices,.35),-.37);
}

function editableMeshSmoother(topology,ids) {
    const { neighbors,pinned } = editableMeshAdjacency(topology);
    const weights = new Map([...ids].filter(id => !pinned.has(id) && neighbors[id].length >= 3).map(id => [id,1]));
    return weights.size ? vertices => smoothEditableMesh(vertices,neighbors,weights) : null;
}

function smoothEditableMeshBrush({ neighbors,pinned },vertices,face,center,radius,mask) {
    // Walk outward from the hit face so nearby disconnected surfaces stay untouched.
    const visit = new Set(face), weights = new Map(), radiusSquared = radius*radius;
    for (const id of visit) {
        const point = vertices[id];
        const d2 = point.reduce((sum,value,axis) => sum+(value-center[axis])**2,0);
        if (d2 >= radiusSquared) continue;
        for (const other of neighbors[id]) visit.add(other);
        if (pinned.has(id) || neighbors[id].length < 3 || mask && !mask.has(id)) continue;
        weights.set(id,(1-d2/radiusSquared)**2);
    }
    return weights.size ? smoothEditableMesh(vertices,neighbors,weights) : vertices;
}

function fillEditableMeshHoles({ vertices,faces,edges,edgeUse },selected,triangulate) {
    const seeds = [...selected].filter(id => edgeUse[id] === 1);
    if (!seeds.length) throw new Error("Select an open rim edge to fill its hole.");
    const outgoing = new Map(), incoming = new Map(), existing = new Set();
    const edgeKey = (a,b) => Math.min(a,b)+":"+Math.max(a,b);
    const faceKey = ids => [...ids].sort((a,b) => a-b).join(",");
    const existingFaces = new Set(faces.map(faceKey));
    function link(map,vertex,id) {
        if (map.has(vertex)) map.set(vertex,-1);
        else map.set(vertex,id);
    }
    for (const [id,[a,b]] of edges.entries()) {
        existing.add(edgeKey(a,b));
        if (edgeUse[id] !== 1) continue;
        link(outgoing,a,id);
        link(incoming,b,id);
    }
    const visited = new Set(), caps = [];
    let holes = 0;
    for (const seed of seeds) {
        if (visited.has(seed)) continue;
        const rim = [];
        let id = seed;
        do {
            if (id === undefined || id < 0 || visited.has(id))
                throw new Error("The opening needs a single closed rim with consistent face directions.");
            visited.add(id);
            const [a,b] = edges[id];
            if (incoming.get(b) !== id || outgoing.get(a) !== id)
                throw new Error("The opening branches at a rim vertex.");
            if (rim.length === 1000) throw new Error("Fill Hole supports rims with up to 1,000 edges.");
            rim.push(a);
            id = outgoing.get(b);
        } while (id !== seed);
        if (rim.length < 3) throw new Error("The opening needs at least three rim points.");
        // Reverse the existing boundary direction so the new faces share each rim edge.
        rim.reverse();
        const origin = vertices[rim[0]], normal = [0,0,0];
        const local = rim.map(id => vertices[id].map((value,axis) => value-origin[axis]));
        for (const [i,a] of local.entries()) {
            const b = local[(i+1)%local.length];
            for (let axis = 0; axis < 3; axis++) {
                const u = (axis+1)%3, v = (axis+2)%3;
                normal[axis] += a[u]*b[v]-a[v]*b[u];
            }
        }
        const axis = normal.map(Math.abs).indexOf(Math.max(...normal.map(Math.abs)));
        const profile = local.map(point => [point[(axis+1)%3],point[(axis+2)%3]]);
        const byPoint = new Map(profile.map((point,i) => [point.join(","),rim[i]]));
        let triangles;
        try { triangles = triangulate(profile,1).slice(0,2*(rim.length-2)); }
        catch { throw new Error("The rim cannot be filled because it overlaps or crosses itself in projection."); }
        const boundary = new Set(rim.map((id,i) => edgeKey(id,rim[(i+1)%rim.length])));
        const diagonals = new Set();
        for (let i = 1; i < triangles.length; i += 2) {
            const face = triangles[i].map(([x,y]) => byPoint.get([x,y].join(",")));
            if (normal[axis] < 0) face.reverse();
            const faceId = faceKey(face);
            if (existingFaces.has(faceId)) throw new Error("The patch would duplicate an existing face.");
            existingFaces.add(faceId);
            for (const [j,a] of face.entries()) {
                const key = edgeKey(a,face[(j+1)%3]);
                if (boundary.has(key)) continue;
                if (existing.has(key)) throw new Error("The patch would overlap an existing mesh edge.");
                diagonals.add(key);
            }
            caps.push(face);
        }
        for (const key of diagonals) existing.add(key);
        holes++;
    }
    return { caps,holes,rimEdges:visited };
}

if (typeof module !== "undefined") module.exports = {
    indexEditableMesh,transformEditableVertices,editableMeshAdjacency,editableMeshSmoother,
    smoothEditableMeshBrush,fillEditableMeshHoles
};
