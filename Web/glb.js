"use strict";

function readGlb(buffer) {
    const view = new DataView(buffer);
    if (view.byteLength < 20 || view.getUint32(0,true) !== 0x46546c67)
        throw new Error("This file is not a GLB model.");
    if (view.getUint32(4,true) !== 2) throw new Error("Open a GLB exported as glTF 2.0.");
    if (view.getUint32(8,true) !== view.byteLength) throw new Error("The GLB file is incomplete.");
    let document, binary;
    for (let offset = 12; offset < view.byteLength;) {
        if (offset+8 > view.byteLength) throw new Error("The GLB chunk header is incomplete.");
        const size = view.getUint32(offset,true), type = view.getUint32(offset+4,true);
        const start = offset+8;
        if (size%4 || start+size > view.byteLength) throw new Error("The GLB chunk size is invalid.");
        if (offset === 12 && type !== 0x4e4f534a) throw new Error("The GLB scene description is missing.");
        if (type === 0x4e4f534a) {
            try { document = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer,start,size))); }
            catch { throw new Error("The GLB scene description is invalid."); }
        } else if (type === 0x004e4942) binary = new DataView(buffer,start,size);
        offset = start+size;
    }
    if (document?.asset?.version !== "2.0" || document.asset.minVersion && document.asset.minVersion !== "2.0")
        throw new Error("Open a GLB exported as glTF 2.0.");
    return { document,binary };
}

const glbComponents = {
    5120:[1,"getInt8",127], 5121:[1,"getUint8",255],
    5122:[2,"getInt16",32767], 5123:[2,"getUint16",65535],
    5125:[4,"getUint32",4294967295], 5126:[4,"getFloat32",1]
};

function glbAccessors(document,binary) {
    const buffers = new Map(), readers = new Map();
    const natural = value => Number.isSafeInteger(value) && value >= 0;
    function bufferFor(index) {
        if (buffers.has(index)) return buffers.get(index);
        const buffer = document.buffers?.[index];
        let view;
        if (index === 0 && buffer?.uri === undefined) view = binary;
        else if (typeof buffer?.uri === "string" && /^data:[^,]*;base64,/i.test(buffer.uri)) {
            const data = atob(buffer.uri.slice(buffer.uri.indexOf(",")+1));
            const bytes = Uint8Array.from(data,character => character.charCodeAt(0));
            view = new DataView(bytes.buffer);
        }
        if (!view || !natural(buffer?.byteLength) || view.byteLength < buffer.byteLength)
            throw new Error("The GLB is missing embedded mesh data. Export a self-contained GLB.");
        const embedded = new DataView(view.buffer,view.byteOffset,buffer.byteLength);
        buffers.set(index,embedded);
        return embedded;
    }
    function reader(viewIndex,offset,count,components,type,interleaved = false,normalized = false) {
        const view = document.bufferViews?.[viewIndex];
        if (!view) throw new Error("The GLB references a missing buffer view.");
        const data = bufferFor(view.buffer), first = view.byteOffset ?? 0;
        const [bytes,get,max] = glbComponents[type];
        const packed = components*bytes, stride = interleaved ? view.byteStride ?? packed : packed;
        const end = offset+stride*(count-1)+packed;
        if (![first,offset,view.byteLength,stride,end].every(natural) || stride < packed || stride%bytes ||
            first+view.byteLength > data.byteLength || end > view.byteLength)
            throw new Error("The GLB mesh data points outside its buffer.");
        return (i,component = 0) => {
            const value = data[get](first+offset+i*stride+component*bytes,true);
            return normalized && type !== 5126 ? Math.max(-1,value/max) : value;
        };
    }
    return (index,type) => {
        const key = type+":"+index;
        if (readers.has(key)) return readers.get(key);
        const accessor = document.accessors?.[index];
        const components = type === "VEC3" ? 3 : 1;
        const unsigned = [5121,5123,5125];
        if (!accessor || accessor.type !== type || !natural(accessor.count) || !accessor.count ||
            !glbComponents[accessor.componentType] || type === "SCALAR" &&
            (!unsigned.includes(accessor.componentType) || accessor.normalized))
            throw new Error("The GLB has an invalid mesh accessor.");
        const { count,componentType,normalized,sparse } = accessor;
        const readBase = accessor.bufferView === undefined ? () => 0 :
            reader(accessor.bufferView,accessor.byteOffset ?? 0,count,components,componentType,true,normalized);
        let get = readBase;
        if (sparse) {
            if (!natural(sparse.count) || !sparse.count || sparse.count > count || !unsigned.includes(sparse.indices?.componentType))
                throw new Error("The GLB has invalid sparse mesh data.");
            const { indices,values } = sparse;
            const readIndex = reader(indices.bufferView,indices.byteOffset ?? 0,sparse.count,1,indices.componentType);
            const readValue = reader(values.bufferView,values.byteOffset ?? 0,sparse.count,components,componentType,false,normalized);
            const overrides = new Map();
            let last = -1;
            for (let i = 0; i < sparse.count; i++) {
                const id = readIndex(i);
                if (id <= last || id >= count) throw new Error("The GLB has an invalid sparse vertex index.");
                overrides.set(id,i);
                last = id;
            }
            get = (i,axis) => overrides.has(i) ? readValue(overrides.get(i),axis) : readBase(i,axis);
        }
        const result = { count,get };
        readers.set(key,result);
        return result;
    };
}

function glbNodeMatrix(node) {
    const { translation = [0,0,0], rotation = [0,0,0,1], scale = [1,1,1] } = node;
    const [x,y,z,w] = rotation, [a,b,c] = scale;
    const matrix = node.matrix ?? [
        a*(1-2*(y*y+z*z)),a*2*(x*y+z*w),a*2*(x*z-y*w),0,
        b*2*(x*y-z*w),b*(1-2*(x*x+z*z)),b*2*(y*z+x*w),0,
        c*2*(x*z+y*w),c*2*(y*z-x*w),c*(1-2*(x*x+y*y)),0,
        ...translation,1
    ];
    if (!Array.isArray(matrix) || matrix.length !== 16 || !matrix.every(Number.isFinite) ||
        matrix[3] || matrix[7] || matrix[11] || matrix[15] !== 1)
        throw new Error("The GLB has an invalid node transform.");
    return matrix;
}

function multiplyGlbMatrices(parent,child) {
    return child.map((_,i) => {
        const row = i%4, col = i-row;
        return parent[row]*child[col]+parent[row+4]*child[col+1]+
            parent[row+8]*child[col+2]+parent[row+12]*child[col+3];
    });
}

function parseGlb(buffer,triangleLimit) {
    const { document,binary } = readGlb(buffer);
    const access = glbAccessors(document,binary), meshes = [], nodes = document.nodes ?? [];
    const required = new Set(document.extensionsRequired ?? []);
    for (const name of ["KHR_draco_mesh_compression","EXT_meshopt_compression","KHR_meshopt_compression","EXT_mesh_gpu_instancing"])
        if (required.has(name))
            throw new Error(`This GLB requires ${name}. Export a GLB with mesh compression and GPU instancing disabled.`);
    let total = 0, skipped = 0, posed = false;
    function importNode(node,matrix) {
        const source = document.meshes?.[node.mesh];
        if (!Array.isArray(source?.primitives)) throw new Error("The GLB references a missing mesh.");
        const reverse = matrix[0]*(matrix[5]*matrix[10]-matrix[9]*matrix[6]) -
            matrix[4]*(matrix[1]*matrix[10]-matrix[9]*matrix[2]) +
            matrix[8]*(matrix[1]*matrix[6]-matrix[5]*matrix[2]) < 0;
        const triangles = [];
        posed ||= node.skin !== undefined || !!document.animations?.length;
        for (const primitive of source.primitives) {
            const mode = primitive.mode ?? 4;
            if (![4,5,6].includes(mode)) { skipped++; continue; }
            const positionId = primitive.attributes?.POSITION;
            if (primitive.extensions?.KHR_draco_mesh_compression &&
                document.accessors?.[positionId]?.bufferView === undefined)
                throw new Error("This GLB uses Draco compression. Export a GLB with Draco disabled.");
            const position = access(positionId,"VEC3");
            const indices = primitive.indices === undefined ? null : access(primitive.indices,"SCALAR");
            const count = indices?.count ?? position.count;
            if (count < 3 || mode === 4 && count%3) throw new Error("The GLB has incomplete triangles.");
            function limitError() {
                return new Error(`This GLB exceeds the ${triangleLimit.toLocaleString()}-triangle import limit.`);
            }
            if (!indices && mode === 4 && total+count/3 > triangleLimit) throw limitError();
            const weights = node.weights ?? source.weights ?? [];
            const targets = (primitive.targets ?? []).flatMap((target,i) => weights[i] && target.POSITION !== undefined ?
                [[access(target.POSITION,"VEC3"),weights[i]]] : []);
            const cached = new Map();
            function point(i) {
                const id = indices ? indices.get(i,0) : i;
                if (id >= position.count) throw new Error("The GLB contains an out-of-range vertex index.");
                if (cached.has(id)) return cached.get(id);
                const [x,y,z] = [0,1,2].map(axis => targets.reduce((value,[target,weight]) =>
                    value+target.get(id,axis)*weight,position.get(id,axis)));
                const world = [0,1,2].map(axis => matrix[axis]*x+matrix[axis+4]*y+matrix[axis+8]*z+matrix[axis+12]);
                // glTF is Y-up and stores distances in meters. LayerCAD is Z-up and uses millimeters.
                const converted = [world[0]*1000,-world[2]*1000,world[1]*1000];
                if (!converted.every(Number.isFinite)) throw new Error("The GLB contains invalid coordinates.");
                cached.set(id,converted);
                return converted;
            }
            for (let i = 2; i < count; i += mode === 4 ? 3 : 1) {
                const a = point(mode === 6 ? 0 : i-2), b = point(i-1), c = point(i);
                if (a === b || a === c || b === c) continue;
                if (++total > triangleLimit) throw limitError();
                triangles.push(reverse !== (mode === 5 && i%2 === 1) ? [a,c,b] : [a,b,c]);
            }
        }
        if (triangles.length) meshes.push({ name:node.name || source.name,triangles });
    }
    const scene = document.scenes?.[document.scene ?? 0];
    if (document.scene !== undefined && !scene) throw new Error("The GLB default scene is missing.");
    if (nodes.length) {
        const children = new Set(nodes.flatMap(node => node.children ?? []));
        const roots = scene ? scene.nodes ?? [] : nodes.flatMap((_,i) => children.has(i) ? [] : [i]);
        const visited = new Set(), stack = roots.slice().reverse().map(id => [id,null]);
        while (stack.length) {
            const [id,parent] = stack.pop(), node = nodes[id];
            if (!Number.isInteger(id) || !node || visited.has(id)) throw new Error("The GLB node hierarchy is invalid.");
            visited.add(id);
            const local = glbNodeMatrix(node), matrix = parent ? multiplyGlbMatrices(parent,local) : local;
            if (node.mesh !== undefined) importNode(node,matrix);
            const children = node.children ?? [];
            for (let i = children.length-1; i >= 0; i--) stack.push([children[i],matrix]);
        }
    } else if (!scene) {
        (document.meshes ?? []).forEach((_,mesh) => importNode({ mesh },glbNodeMatrix({})));
    }
    if (!meshes.length) throw new Error("The GLB contains no importable triangle meshes.");
    return { meshes,skipped,posed };
}

if (typeof module !== "undefined") module.exports = { parseGlb };
