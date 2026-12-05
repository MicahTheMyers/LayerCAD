"use strict";

// STL stores every triangle separately. A shared index keeps adjacent faces
// attached when an edit moves any of their common vertices.
function indexEditableMesh(triangles) {
    const vertices = [], faces = [], edges = [], faceEdges = [];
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
            }
            return edgeIds.get(key);
        }));
    }
    return { vertices,faces,edges,faceEdges };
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

if (typeof module !== "undefined") module.exports = { indexEditableMesh,transformEditableVertices };
