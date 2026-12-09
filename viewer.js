"use strict";

const triangleLimit = 250000;
const sceneTriangleLimit = 2_000_000;
const sharedMeshVertices = new WeakSet();
let geometryEngine;
let booleanEngine;
const sketchProfiles = part => [part?.Profile, ...(part?.AdditionalProfiles ?? [])].filter(Boolean);
const isSketchRegion = (part,index) => index >= 0 && !!sketchProfiles(part)[index] &&
    (!part.SketchRegions || !!part.SketchRegions[index]);
const sketchRegionIndices = part => sketchProfiles(part).flatMap((_,i) =>
    !part.SketchRegions || part.SketchRegions[i] ? [i] : []);

function sketchRings(part,index) {
    const profiles = sketchProfiles(part);
    return [index,...(part.SketchRegions?.[index]?.Holes ?? [])].map(i => profiles[i].map(({X,Y}) => [X,Y]));
}

function extrudeSketchRings(rings,height) {
    if (!booleanEngine) throw new Error("The solid modeling engine must load to build a profile with holes.");
    return booleanEngine.extrudeSketchRings(rings,height);
}


function parseStl(buffer) {
    const view = new DataView(buffer);
    const count = buffer.byteLength >= 84 ? view.getUint32(80, true) : 0;
    if (count && 84 + count * 50 === buffer.byteLength) {

        const triangles = Array.from({ length: count }, (_, i) => {
            return (
            Array.from({ length: 3 }, (_, j) =>
                Array.from({ length: 3 }, (_, k) => view.getFloat32(96 + i * 50 + j * 12 + k * 4, true))));
        });
        return { triangles, total: count, skipped: 0 };
    }
    const source = new TextDecoder().decode(buffer);
    const vertices = () => source.matchAll(/^[ \t]*vertex[ \t]+(\S+)[ \t]+(\S+)[ \t]+(\S+)[ \t]*\r?$/gim);
    let vertexCount = 0;
    for (const vertex of vertices()) vertexCount++;
    if (!vertexCount || vertexCount % 3) throw new Error("Invalid STL file.");
    const total = vertexCount / 3;
    const triangles = [];
    let triangle = [];
    for (const vertex of vertices()) {
        triangle.push(vertex.slice(1).map(Number));
        if (triangle.length === 3) {
            triangles.push(triangle);
            triangle = [];
        }
    }
    return { triangles, total, skipped: 0 };
}

function modelPoint(part, [x, y, z]) {
    let local;
    if (part.FaceFrame) {
        const { Horizontal: u, Vertical: v } = part.FaceFrame;
        local = [
            u.X*x + v.X*y + (u.Y*v.Z-u.Z*v.Y)*z,
            u.Y*x + v.Y*y + (u.Z*v.X-u.X*v.Z)*z,
            u.Z*x + v.Z*y + (u.X*v.Y-u.Y*v.X)*z
        ];
    } else {
        local = part.Plane === "XZ" ? [x,-z,y] : part.Plane === "YZ" ? [z,x,y] : [x,y,z];
    }
    return [local[0]+part.X, local[1]+part.Y, local[2]+part.Z];
}

function parseProject(project) {
    if (!Array.isArray(project.Parts)) throw new Error("Invalid LayerCAD project.");
    const triangles = [];
    const sketchTriangles = [];
    const starts = [];
    const drawingRanges = [];
    const extrude = typeof module === "undefined" ? extrudeProfile : require("./sketch.js").extrudeProfile;
    const makeShape = typeof module === "undefined" ? shapeProfile : require("./sketch.js").shapeProfile;
    let skipped = 0, generated = 0;
    function reserveGenerated(count) {
        generated += count;
        if (generated > triangleLimit || triangles.length+count > sceneTriangleLimit)
            throw new Error("The project exceeds the triangle limit for generated geometry.");
    }
    for (const part of project.Parts) {
        starts.push([triangles.length, sketchTriangles.length]);
        const drawings = [];
        drawingRanges.push(drawings);
        if (part.Hidden) continue;
        if (["Box", "Cylinder", "Tube"].includes(part.Kind) && !part.Holes && !part.Threads && !part.Bevel && !part.BevelCuts) {
            const count = 96;
            const ring = radius => Array.from({ length: count }, (_, i) =>
                [radius * Math.cos(i * 2 * Math.PI / count), radius * Math.sin(i * 2 * Math.PI / count)]);
            const outline = part.Kind === "Box"
                ? makeShape("Rectangle", [[-part.Width/2,-part.Depth/2],[part.Width/2,part.Depth/2]])
                : ring(part.Width/2);
            let solid;
            if (part.Kind === "Tube") {
                solid = [];
                const inner = ring(part.Depth/2);
                const vertex = ([x,y], z) => [x,y,z];
                const quad = (a,b,c,d) => solid.push([a,b,c],[a,c,d]);
                for (let i=0; i<count; i++) {
                    const j=(i+1)%count;
                    const a=vertex(outline[i],0), b=vertex(outline[j],0);
                    const c=vertex(inner[i],0), d=vertex(inner[j],0);
                    const e=vertex(outline[i],part.Height), f=vertex(outline[j],part.Height);
                    const g=vertex(inner[i],part.Height), h=vertex(inner[j],part.Height);
                    quad(a,b,f,e); quad(d,c,g,h); quad(b,a,c,d); quad(e,f,h,g);
                }
            } else {
                solid = extrude(outline, part.Height);
            }
            reserveGenerated(solid.length);
            for (const triangle of solid)
                triangles.push(triangle.map(([x,y,z]) => [x+part.X,y+part.Y,z+part.Z]));
            continue;
        }
        if (part.Kind === "Sketch") {
            for (const [index,profile] of sketchProfiles(part).entries()) {
                const start = sketchTriangles.length;
                if (part.SketchRegions && !part.SketchRegions[index]) {
                    drawings.push([start,start]);
                    continue;
                }
                if (part.SketchRegions?.[index]?.Holes?.length) {
                    const caps = extrudeSketchRings(sketchRings(part,index),1).filter(face => face.every(point => point[2] === 1));
                    sketchTriangles.push(...caps.map(face => face.map(([x,y]) => modelPoint(part,[x,y,.008]))));
                    drawings.push([start,sketchTriangles.length]);
                    continue;
                }
                const caps = extrude(profile.map(({X,Y}) => [X,Y]), 1).slice(0, 2 * (profile.length - 2));
                for (let i = 1; i < caps.length; i += 2)
                    sketchTriangles.push(caps[i].map(([x,y]) => modelPoint(part, [x,y,0.008])));
                drawings.push([start, sketchTriangles.length]);
            }
            for (const path of part.OpenPaths ?? []) {
                const start = sketchTriangles.length;
                for (let i = 1; i < path.length; i++) {
                    const {X:x,Y:y} = path[i-1], {X:u,Y:v} = path[i];
                    const length = Math.hypot(u-x,v-y);
                    if (!length) continue;
                    const a = -(v-y)*0.18/length, b = (u-x)*0.18/length;
                    const [p,q,r,s] = [[x-a,y-b],[u-a,v-b],[u+a,v+b],[x+a,y+b]]
                        .map(([X,Y]) => modelPoint(part,[X,Y,0.008]));
                    sketchTriangles.push([p,q,r],[p,r,s]);
                }
                drawings.push([start, sketchTriangles.length]);
            }
            continue;
        }
        if (part.Kind === "Extrusion" &&
            !part.Holes && !part.Threads && !part.Bevel && !part.BevelCuts && Array.isArray(part.Profile)) {
            const solid = extrude(part.Profile.map(({X,Y}) => [X,Y]), part.Height);
            reserveGenerated(solid.length);
            for (const triangle of solid)
                triangles.push(triangle.map(point => modelPoint(part, point)));
            continue;
        }
        if (!Array.isArray(part.Mesh?.Triangles)) {
            if (geometryEngine && part.Kind !== "Sketch") {
                const mesh = JSON.parse(geometryEngine.buildPart(JSON.stringify(part)));
                reserveGenerated(mesh.length);
                for (const { A, B, C } of mesh)
                    triangles.push([A, B, C].map(({ X, Y, Z }) => [X, Y, Z]));
                continue;
            }
            skipped++;
            continue;
        }
        if (triangles.length+part.Mesh.Triangles.length > sceneTriangleLimit)
            throw new Error(`The project exceeds the ${sceneTriangleLimit.toLocaleString()}-triangle mesh limit.`);
        const shared = sharedMeshVertices.has(part.Mesh.Triangles) ? new WeakMap() : null;
        function worldPoint(point) {
            let world = shared?.get(point);
            if (!world) {
                world = [point.X+part.X,point.Y+part.Y,point.Z+part.Z];
                shared?.set(point,world);
            }
            return world;
        }
        for (const { A,B,C } of part.Mesh.Triangles) {
            triangles.push([worldPoint(A),worldPoint(B),worldPoint(C)]);
        }
    }
    const ranges = starts.map(([solid, sketch], i) => {
        const [nextSolid, nextSketch] = starts[i + 1] ?? [triangles.length, sketchTriangles.length];
        return solid < nextSolid ? [solid, nextSolid] :
            [triangles.length + sketch, triangles.length + nextSketch];
    });
    return { triangles, sketchTriangles, ranges, skipped,
        drawings: drawingRanges.map(items => items.map(range => range.map(i => i + triangles.length))) };
}

if (typeof module !== "undefined") module.exports = { parseStl, parseProject };
if (typeof document !== "undefined") startViewer();

function startViewer() {
    const canvas = document.querySelector("#view");
    const status = document.querySelector("#status");
    const gl = canvas.getContext("webgl");
    if (!gl) {
        status.textContent = "This browser needs WebGL enabled to display models.";
        return;
    }
    const program = gl.createProgram();
    function attach(type, source) {
        const shader = gl.createShader(type);
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        gl.attachShader(program, shader);
        gl.deleteShader(shader);
    }
    attach(gl.VERTEX_SHADER, `
        attribute vec3 position;
        attribute vec3 normal;
        uniform mat3 camera;
        uniform vec3 cameraTarget;
        uniform vec3 scale;
        uniform float pointSize;
        varying float light;
        void main() {
            gl_Position = vec4(camera * (position - cameraTarget) * scale, 1.0);
            gl_PointSize = pointSize;
            light = length(normal) == 0.0 ? 1.0 :
                0.42 + 0.58 * abs(dot(camera * normal, normalize(vec3(-0.35, 0.5, -1.0))));
        }`);
    attach(gl.FRAGMENT_SHADER, `
        precision mediump float;
        varying float light;
        uniform vec3 tint;
        uniform float opacity;
        void main() { gl_FragColor = vec4(tint * light, opacity); }`);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        status.textContent = "The browser could not initialize the 3D renderer.";
        return;
    }
    gl.useProgram(program);
    gl.enable(gl.DEPTH_TEST);
    let buffer = gl.createBuffer();
    const plateBuffer = gl.createBuffer();
    const previewBuffer = gl.createBuffer();
    const meshEditorBuffer = gl.createBuffer();
    const meshWireBuffer = gl.createBuffer();
    const meshSurfaceBuffer = gl.createBuffer();
    const attributes = ["position", "normal"].map(name => gl.getAttribLocation(program, name));
    function bindGeometry(source) {
        gl.bindBuffer(gl.ARRAY_BUFFER, source);
        attributes.forEach((location, index) => {
            gl.enableVertexAttribArray(location);
            gl.vertexAttribPointer(location, 3, gl.FLOAT, false, 24, index * 12);
        });
    }
    let plateVertices = 0, plateDepth = 1;
    const camera = gl.getUniformLocation(program, "camera"), scale = gl.getUniformLocation(program, "scale");
    const cameraTarget = gl.getUniformLocation(program, "cameraTarget");
    const tint = gl.getUniformLocation(program, "tint");
    const opacity = gl.getUniformLocation(program, "opacity");
    const pointSize = gl.getUniformLocation(program, "pointSize");
    let solidVertexCount = 0;
    let outsideRanges = [];
    let sceneTriangles = [], partRanges = [];
    let drawingRanges = [], selectedDrawing = -1;
    let extrusionPreview = null;
    const pointers = new Map();
    let panEnabled = false, spaceHeld = false;
    let dropdownDismissalPointer = null;
    let tapStart = null;
    let vertexCount = 0, yaw = -0.6, pitch = 0.5, zoom = 1, pending = false, loadSequence = 0;
    let buildView = null, roll = 0;
    let buildCameraOrigin = [0,0,0], viewRadius = 1;
    let cameraPan = [0,0,0], touchGesture = null;
    let selectedDetail = null, choosingSketchPlane = false;
    const selectedElements = new Map();
    let multiSelectEnabled = false;
    const dot = (a,b) => a[0]*b[0] + a[1]*b[1] + a[2]*b[2];
    const subtract = (a,b) => a.map((value,i) => value - b[i]);
    function cameraRows() {
        const cy = Math.cos(yaw), sy = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch);
        const right = [cy,-sy,0], up = [sy*sp,cy*sp,cp];
        const c = Math.cos(roll), s = Math.sin(roll);
        return [right.map((value,i) => c*value + s*up[i]),
            up.map((value,i) => c*value - s*right[i]), [sy*cp,cy*cp,-sp]];
    }
    function cameraFrame() {
        let rows = cameraRows();
        let origin = buildCameraOrigin, basis;
        if (!editor.hidden) {
            const part = sketchFrame();
            origin = modelPoint(part, [0,0,0]);
            basis = [[1,0,0],[0,1,0],[0,0,1]].map(axis => subtract(modelPoint(part, axis), origin));
            rows = rows.map(row => row.reduce((result, value, i) =>
                result.map((component, axis) => component + value * basis[i][axis]), [0,0,0]));
        }
        const target = origin.map((value,i) => value + cameraPan[i]);
        return {
            rows, target, origin, basis,
            depth: plateDepth + Math.abs(dot(rows[2],subtract(target,modelCenter))) / modelRadius
        };
    }
    function viewportScale(width, height) {
        return Math.min(width, height) * 0.88 * zoom * modelRadius / viewRadius;
    }
    function positionSketch(frame, width, height) {
        const [u,v] = frame.basis;
        const [right, up] = frame.rows;
        const k = viewportScale(width, height) / (2 * modelRadius);
        const a = k*dot(right,u), b = -k*dot(up,u);
        const c = -k*dot(right,v), d = k*dot(up,v);
        const [x,y] = screenProjector(frame,width,height)(frame.origin);
        const transform = `matrix(${a} ${b} ${c} ${d} ${x-110*(a+c)} ${y-110*(b+d)})`;
        if (sketchSurface.getAttribute("transform") !== transform) {
            clearSketchOverlap();
            projectedSketchSelection = null;
            sketchSurface.setAttribute("transform",transform);
        }
        constraintBadgeProjection = [a,b,c,d,x,y];
        if (!profileInspectorPanel.hidden) positionProfileMarkers(k);
        positionConstraintBadges();
        paintProjectionTargets(frame,width,height);
    }

    function draw() {
        pending = false;
        drawViewCube();
        const ratio = Math.min(devicePixelRatio || 1, 2);
        const width = Math.round(canvas.clientWidth * ratio), height = Math.round(canvas.clientHeight * ratio);
        if (!width || !height) return;
        if (canvas.width !== width) canvas.width = width;
        if (canvas.height !== height) canvas.height = height;
        gl.viewport(0, 0, width, height);
        gl.clearColor(10 / 255, 20 / 255, 34 / 255, 1);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
        const fit = viewportScale(width, height);
        const frame = cameraFrame();
        gl.uniformMatrix3fv(camera, false, [0,1,2].flatMap(axis => frame.rows.map(row => row[axis])));
        gl.uniform3fv(cameraTarget, subtract(frame.target, modelCenter).map(value => value / modelRadius));
        gl.uniform3f(scale, fit / width, fit / height, 0.9 / Math.max(frame.depth,
            meshDraft ? meshDraft.radius + Math.hypot(...subtract(frame.target,modelCenter))/modelRadius : 0,
            extrusionPreview ? extrusionPreview.radius + Math.hypot(...subtract(frame.target,modelCenter))/modelRadius : 0));
        gl.uniform1f(opacity, 1);
        if (!editor.hidden) positionSketch(frame, canvas.clientWidth, canvas.clientHeight);
        drawDetails(frame, canvas.clientWidth, canvas.clientHeight);
        drawMeasurement(frame,canvas.clientWidth,canvas.clientHeight);
        bindGeometry(plateBuffer);
        gl.uniform3f(tint, 0.16, 0.24, 0.34);
        gl.enable(gl.POLYGON_OFFSET_FILL);
        gl.polygonOffset(1, 1);
        gl.drawArrays(gl.TRIANGLES, 0, 6);
        gl.disable(gl.POLYGON_OFFSET_FILL);
        gl.uniform3f(tint, 0.32, 0.43, 0.56);
        gl.drawArrays(gl.LINES, 6, plateVertices - 10);
        gl.uniform3f(tint, 0.78, 0.35, 0.33);
        gl.drawArrays(gl.LINES, plateVertices - 4, 2);
        gl.uniform3f(tint, 0.35, 0.67, 0.47);
        gl.drawArrays(gl.LINES, plateVertices - 2, 2);
        bindGeometry(buffer);
        const range = selectedDrawing >= 0 ? drawingRanges[selected]?.[selectedDrawing] :
            drawingRanges[selected]?.length > 1 ? null : partRanges[selected];
        const activeRanges = selectedElements.size ? [...selectedElements.values()]
            .filter(item => item.profile >= 0).map(item => drawingRanges[item.index]?.[item.profile]) :
            selectedParts.size ? [...selectedParts].map(index => partRanges[index]) :
            selectedDetail ? [] : [range];
        const pickingExtrusion = !extrudePanel.hidden;
        const hover = pickingExtrusion && extrudePointer ?
            pickExtrudeRegion(extrudePointer,canvas.getBoundingClientRect(),frame) : null;
        const hoveredRange = hover && drawingRanges[hover.index][hover.profileIndex];
        const included = pickingExtrusion ? new Set(extrudeFootprints.map(({ index,profileIndex }) =>
            drawingRanges[index]?.[profileIndex]).filter(range => range?.[1] > range?.[0])) : new Set();
        const ordinaryHighlights = pickingExtrusion || meshMode ? [] : activeRanges.filter(item => item?.[1] > item?.[0]);
        const meshRange = meshDraft && partRanges[selected]?.map(value => value*3);
        const highlights = [...outsideRanges.filter(item => !ordinaryHighlights.includes(item)).map(range => [range,[1,.51,.26]]),
            ...ordinaryHighlights.map(range => [range,[1,.75,.53]]),
            ...[...included].map(range => [range,extrudeCut ? [1,.51,.54] : [.43,1,.69]]),
            ...(hoveredRange && !included.has(hoveredRange) ? [[hoveredRange,[1,.78,.49]]] : [])]
            .sort(([a],[b]) => a[0]-b[0]);
        function drawRange(first, last, color) {
            gl.uniform3f(tint, ...color);
            if (meshRange && first < meshRange[1] && last > meshRange[0]) {
                if (first < meshRange[0]) gl.drawArrays(gl.TRIANGLES,first,meshRange[0]-first);
                if (last > meshRange[1]) gl.drawArrays(gl.TRIANGLES,meshRange[1],last-meshRange[1]);
            } else gl.drawArrays(gl.TRIANGLES, first, last - first);
        }
        if (meshTopology) {
            gl.enable(gl.POLYGON_OFFSET_FILL);
            gl.polygonOffset(1,1);
        }
        for (const [first, last, color] of [
            [0, solidVertexCount, [0.76, 0.84, 0.94]],
            [solidVertexCount, vertexCount, [0.29, 0.85, 0.72]]
        ]) {
            let cursor = first;
            for (const [[start,end],tint] of highlights) {
                const from = Math.max(cursor,start*3), to = Math.min(last,end*3);
                if (to <= from) continue;
                drawRange(cursor,from,color);
                drawRange(from,to,tint);
                cursor = to;
            }
            drawRange(cursor,last,color);
        }
        drawMeshEditor(ratio);
        if (extrusionPreview) {
            bindGeometry(previewBuffer);
            gl.enable(gl.BLEND);
            gl.blendFunc(gl.SRC_ALPHA,gl.ONE_MINUS_SRC_ALPHA);
            gl.depthMask(false);
            if (extrusionPreview.cut) gl.disable(gl.DEPTH_TEST);
            gl.uniform1f(opacity,extrusionPreview.bevel ? 0.65 : 0.32);
            gl.uniform3fv(tint,extrusionPreview.color);
            gl.drawArrays(gl.TRIANGLES,0,extrusionPreview.count);
            if (extrusionPreview.cut) gl.enable(gl.DEPTH_TEST);
            gl.depthMask(true);
            gl.disable(gl.BLEND);
        }
        drawExtrudeFootprints(frame,canvas.clientWidth,canvas.clientHeight);
        drawExtrudeArrow(frame,canvas.clientWidth,canvas.clientHeight);
    }
    function redraw() {
        if (!pending) {
            pending = true;
            requestAnimationFrame(draw);
        }
    }
    function fit() {
        if (editor.hidden) buildCameraOrigin = modelCenter.slice();
        viewRadius = modelRadius * plateDepth;
        yaw = editor.hidden ? -0.6 : 0;
        pitch = editor.hidden ? 0.5 : Math.PI / 2;
        zoom = 1;
        roll = 0;
        cameraPan = [0,0,0];
        redraw();
    }
    function scaleBy(factor) {
        zoom = Math.max(0.15, Math.min(20, zoom * factor));
        redraw();
    }
    let model = [];
    let modelCenter = [0,0,0], modelRadius = 1, faceSketch = null, pickingFace = false;
    const emptyProject = () => ({ Version: 11, Bed: { X: 220, Y: 220, Z: 250 }, Parts: [] });
    let project = emptyProject(), selected = -1, editing = -1;
    const selectedParts = new Set();
    let measurement = null, areaSelection = null, selectionMode = "window", partBounds = [];
    let selectionReadout = null;
    const objectVolumes = new Map();
    let measurementGeometry;
    let copiedParts = [];
    const undo = [], redo = [];
    const collapsedGroups = new Set();
    const byId = id => document.getElementById(id);
    let units = "mm";
    const unitScale = () => units === "in" ? 25.4 : 1;
    const shownLength = (value,digits = 5) => Number((value/unitScale()).toFixed(digits));
    const readLength = input => input.valueAsNumber*unitScale();
    const writeLength = (input,value) => { input.value = shownLength(value); };
    function promptLengths(message, values, indices = null) {
        const isLength = index => indices === null || indices.includes(index);
        const initial = String(values).split(",").map((value,i) =>
            isLength(i) && Number.isFinite(Number(value)) ? shownLength(Number(value)) : value.trim());
        const answer = prompt(message.replaceAll("(mm)", "(" + units + ")"),initial.join(", "));
        return answer?.split(",").map((value,i) => {
            const field = value.trim();
            return isLength(i) && field && Number.isFinite(Number(field)) ? Number(field)*unitScale() : field;
        }).join(",") ?? null;
    }
    const save = document.querySelector("#save");
    const booleanReady = import("./boolean.mjs?v=12").then(module => {
        booleanEngine = module;
        if (selectionReadout?.objectIndex !== undefined) setSelectionReadout();
        refreshParts();
    }).catch(() => {
        booleanEngine = null;
        if (selectionReadout?.objectIndex !== undefined) setSelectionReadout();
        status.textContent = "The solid boolean engine could not load.";
    });
    const modeling = byId("model-tool");
    const engineReady = import("./engine/engine.js?v=features-7").then(engine => {
        geometryEngine = engine;
        modeling.disabled = !editor.hidden;
        refreshParts();
    }).catch(() => {
        status.textContent = "The advanced geometry engine could not load. Basic editing is available.";
    });
    function meshBuffer(triangles, center, radius, start = 0, end = triangles.length) {
        const data = new Float32Array((end-start)*18);
        let offset = 0;
        for (let i = start; i < end; i++) {
            const [a,b,c] = triangles[i];
            const x = b[0]-a[0], y = b[1]-a[1], z = b[2]-a[2];
            const u = c[0]-a[0], v = c[1]-a[1], w = c[2]-a[2];
            const normal = [y*w-z*v,z*u-x*w,x*v-y*u];
            const length = Math.hypot(...normal) || 1;
            for (const point of [a,b,c]) {
                for (let i = 0; i < 3; i++) data[offset++] = (point[i]-center[i])/radius;
                for (const value of normal) data[offset++] = value/length;
            }
        }
        return data;
    }
    function meshBounds(triangles, start = 0, end = triangles.length) {
        const min = [Infinity,Infinity,Infinity], max = [-Infinity,-Infinity,-Infinity];
        for (let i = start; i < end; i++) for (const point of triangles[i]) {
            for (let axis = 0; axis < 3; axis++) {
                min[axis] = Math.min(min[axis],point[axis]);
                max[axis] = Math.max(max[axis],point[axis]);
            }
        }
        return { min,max };
    }
    function upload(solids, sketches = [], ranges = [[0, solids.length]], drawings = []) {
    const triangles = sketches.length ? solids.concat(sketches) : solids;
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (const triangle of triangles) for (const point of triangle) for (let i = 0; i < 3; i++) {
        if (!Number.isFinite(point[i])) throw new Error("The model contains invalid coordinates.");
        min[i] = Math.min(min[i], point[i]);
        max[i] = Math.max(max[i], point[i]);
    }
    const center = min.map((value, i) => (value + max[i]) / 2);
    const radius = Math.max(0.001, Math.hypot(...max.map((value, i) => value - center[i])));
    const nextBuffer = gl.createBuffer(), batchSize = 32768, bytesPerFace = 18*Float32Array.BYTES_PER_ELEMENT;
    if (!nextBuffer) throw new Error("The model exceeds available graphics memory.");
    gl.bindBuffer(gl.ARRAY_BUFFER,nextBuffer);
    gl.bufferData(gl.ARRAY_BUFFER,triangles.length*bytesPerFace,gl.STATIC_DRAW);
    if (gl.getError() === gl.NO_ERROR) {
        for (let start = 0; start < triangles.length; start += batchSize) {
            const end = Math.min(start+batchSize,triangles.length);
            gl.bufferSubData(gl.ARRAY_BUFFER,start*bytesPerFace,meshBuffer(triangles,center,radius,start,end));
        }
    } else {
        gl.deleteBuffer(nextBuffer);
        throw new Error("The model exceeds available graphics memory.");
    }
    if (gl.getError() !== gl.NO_ERROR) {
        gl.deleteBuffer(nextBuffer);
        throw new Error("The model exceeds available graphics memory.");
    }
    gl.deleteBuffer(buffer);
    buffer = nextBuffer;
    vertexCount = triangles.length*3;
        sceneTriangles = triangles;
        objectVolumes.clear();
        measurementGeometry = null;
        if (measurement) measurement = {};
        setSelectionReadout(null);
        partRanges = ranges;
        drawingRanges = drawings;
        selectedDrawing = -1;
        solidVertexCount = solids.length * 3;
        modelCenter = triangles.length ? center : [0,0,0];
        modelRadius = triangles.length ? radius : 1;
        model = solids;
        document.querySelector("#export").disabled = !solids.length;
    }
    function uploadPlate() {
        const bed = project.Bed ?? emptyProject().Bed;
        partBounds = partRanges.map(([start,end]) => end > start ? meshBounds(sceneTriangles,start,end) : null);
        outsideRanges = partRanges.filter(([start,end],index) => {
            if (end <= start || start*3 >= solidVertexCount) return false;
            const { min,max } = partBounds[index];
            return min[0] < -bed.X/2-1e-5 || max[0] > bed.X/2+1e-5 ||
                min[1] < -bed.Y/2-1e-5 || max[1] > bed.Y/2+1e-5 || min[2] < -1e-5 || max[2] > bed.Z+1e-5;
        });
        byId("volume-label").textContent = `${[bed.X,bed.Y,bed.Z].map(value => shownLength(value,3)).join(" × ")} ${units} build volume`;
        const dimension = value => Number.isFinite(value) && value > 0 ? value : 220;
        const x = dimension(project.Bed?.X) / 2, y = dimension(project.Bed?.Y) / 2;
        if (!sceneTriangles.length) modelRadius = Math.hypot(x, y) * 0.8;
        const data = [];
        const point = (a, b, z) => {
            const p = [a, b, z].map((value, axis) => (value - modelCenter[axis]) / modelRadius);
            plateDepth = Math.max(plateDepth, Math.hypot(...p));
            data.push(...p, 0, 0, 1);
        };
        plateDepth = 1;
        for (const [a,b] of [[-x,-y],[x,-y],[x,y],[-x,-y],[x,y],[-x,y]]) point(a,b,-0.04);
        const line = (a,b,c,d) => { point(a,b,-0.04); point(c,d,-0.04); };
        for (const a of [-x, x]) line(a,-y,a,y);
        for (const b of [-y, y]) line(-x,b,x,b);
        for (let a = 10; a < x && a <= 1000; a += 10) { line(a,-y,a,y); line(-a,-y,-a,y); }
        for (let b = 10; b < y && b <= 1000; b += 10) { line(-x,b,x,b); line(-x,-b,x,-b); }
        line(-x,0,x,0);
        line(0,-y,0,y);
        gl.bindBuffer(gl.ARRAY_BUFFER, plateBuffer);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(data), gl.STATIC_DRAW);
        plateVertices = data.length / 6;
    }
    function refreshParts() {
        redraw();
        const panel = byId("parts");
        panel.replaceChildren();
        for (const [title, sketches] of [["Objects", false], ["Sketches", true]]) {
            const section = document.createElement("details");
            const heading = document.createElement("summary");
            heading.textContent = `${title} ${project.Parts.filter(part => (part.Kind === "Sketch") === sketches).length}`;
            section.open = !collapsedGroups.has(title);
            section.ontoggle = () => section.open ? collapsedGroups.delete(title) : collapsedGroups.add(title);
            section.append(heading);
            panel.append(section);
            project.Parts.forEach((part, index) => {
                if ((part.Kind === "Sketch") !== sketches) return;
                const row = document.createElement("div");
                row.className = "part-row";
                const pick = document.createElement("button");
                pick.textContent = part.Name;
                pick.setAttribute("aria-pressed", selectedParts.size ? selectedParts.has(index) : index === selected);
                pick.onclick = event => {
                    selectPart(index,-1,!meshMode && (event.ctrlKey || event.metaKey));
                    if (meshMode) describeMeshSelection();
                };
                row.oncontextmenu = event => {
                    if (meshMode) { event.preventDefault(); return; }
                    if (!selectedParts.has(index)) selectPart(index);
                    openPartMenu(event);
                };
                const visibility = document.createElement("button");
                visibility.className = "part-visibility";
                visibility.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6Z"/>
                    <circle cx="12" cy="12" r="2.6"/>${part.Hidden ? '<path d="m3 3 18 18"/>' : ""}</svg>`;
                visibility.setAttribute("aria-label", (part.Hidden ? "Show " : "Hide ") + part.Name);
                visibility.onclick = () => commitFeature("visibility",part.Hidden ? "Show " + part.Name : "Hide " + part.Name,
                    { Targets:[part.WebFeatureId],Hidden:!part.Hidden },selected);
                row.append(pick, visibility);
                section.append(row);
                const count = sketchProfiles(part).length;
                const paths = part.OpenPaths?.length ?? 0;
                if (sketchRegionIndices(part).length+paths < 2) return;
                for (let drawing = 0; drawing < count + paths; drawing++) {
                    if (drawing < count && !isSketchRegion(part,drawing)) continue;
                    const item = document.createElement("button");
                    item.className = "drawing-row";
                    item.textContent = drawing < count ? `Profile ${drawing + 1}` : `Path ${drawing - count + 1}`;
                    item.setAttribute("aria-pressed",selectedElements.size ?
                        selectedElements.has(selectionKey(index,drawing)) : index === selected && drawing === selectedDrawing);
                    item.onclick = event => {
                        if (!extrudePanel.hidden) {
                            if (canExtrude(part) && isSketchRegion(part,drawing)) toggleExtrudeRegion(index,drawing);
                            return;
                        }
                        if (event.ctrlKey || event.metaKey || multiSelectEnabled) toggleElement(index,drawing,null);
                        else selectPart(index,drawing);
                    };
                    section.append(item);
                }
            });
        }
        const part = project.Parts[selected];
        byId("edit-sketch").disabled = !editor.hidden || part?.Kind !== "Sketch" ||
            !(part.Profile?.length || part.OpenPaths?.length || part.ConstructionGeometry?.length);
        byId("extrude-part").disabled = !editor.hidden;
        updateExtrudeTarget();
        byId("move-part").disabled = !editor.hidden || !part;
        byId("face-sketch").disabled = !editor.hidden || !geometryEngine || !model.length;
        byId("face-sketch").setAttribute("aria-pressed", pickingFace);
        byId("pattern").disabled = !editor.hidden || !part || part.Kind === "Sketch";
        byId("hole").disabled = !editor.hidden || !geometryEngine || part?.Hidden ||
            !(["Box", "Cylinder", "Tube", "Extrusion"].includes(part?.Kind) || part?.Kind === "Mesh" && booleanEngine);
        byId("bevel").disabled = !editor.hidden || !geometryEngine || !part || part.Hidden || part.Kind === "Sketch";
        byId("thread").disabled = !editor.hidden || !geometryEngine ||
            !(part?.Kind === "Cylinder" || part?.Kind === "Tube" || part?.Holes?.length ||
                part?.Kind === "Extrusion" && part.Profile?.length >= 96 || part?.Kind === "Mesh" && booleanEngine);
        byId("combine").disabled = !editor.hidden || !booleanEngine || !part || part.Hidden ||
            part.Kind === "Sketch" || !project.Parts.some(item => item !== part && !item.Hidden && item.Kind !== "Sketch");
        byId("shell").disabled = !editor.hidden || !booleanEngine || !canShell(part);
        const solid = editor.hidden && part && !part.Hidden && part.Kind !== "Sketch";
        byId("split-body").disabled = !solid || !booleanEngine;
        byId("scale-body").disabled = !solid;
        byId("mirror-body").disabled = !solid;
        byId("circular-pattern").disabled = !solid;
        byId("remove-part").disabled = !editor.hidden || !part;
        byId("export-selected").disabled = !solid;
        byId("drop-to-bed").disabled = !solid;
        byId("hole-pattern").disabled = !solid || !part.Holes?.length;
        byId("undo").disabled = !editor.hidden || !undo.length;
        byId("redo").disabled = !editor.hidden || !redo.length;
        save.disabled = !project.Parts.length && !project.FeatureHistory?.Steps.length && !project.Parameters?.length;
        renderFeatureHistory();
        refreshModeling();
    }
    function loadScene(next) {
        const result = parseProject(next);
        upload(result.triangles, result.sketchTriangles, result.ranges, result.drawings);
        project = next;
        selectedParts.clear();
        selectedElements.clear();
        extrudeFace = selectedDetail = null;
        uploadPlate();
        refreshParts();
        redraw();
        return result;
    }
    function changeParts(parts, nextSelection = selected, minimumVersion = 11, bed = project.Bed, history = null,
        Parameters = project.Parameters) {
        const before = project;
        try {
            if (parts !== project.Parts && !history) {
                const step = { Id:crypto.randomUUID(), Type:"capture", Label:"Captured edit" };
                parts = assignFeatureIds(parts,step.Id);
                const prior = new Map(project.Parts.map(part => [part.WebFeatureId,part]));
                step.Input = featureFingerprint(project.Parts);
                step.Order = parts.map(part => part.WebFeatureId);
                step.Changes = parts.filter(part => prior.get(part.WebFeatureId) !== part);
                history = appendFeature(step);
            }
            loadScene({ ...project, Version: Math.max(minimumVersion, project.Version), Parts: parts, Bed: bed,
                FeatureHistory:history ?? project.FeatureHistory, Parameters });
        } catch (error) {
            status.textContent = error.message;
            return false;
        }
        undo.push(before);
        if (undo.length > 24) undo.shift();
        redo.length = 0;
        selected = nextSelection;
        showWholeObjectReadout();
        refreshParts();
        return true;
    }
    function assignFeatureIds(parts,prefix) {
        const seen = new Set();
        return parts.map((part,index) => {
            const existing = typeof part.WebFeatureId === "string" && part.WebFeatureId;
            const id = existing && !seen.has(existing) ? existing : prefix + ":" + index;
            seen.add(id);
            return id === existing ? part : { ...part,WebFeatureId:id };
        });
    }
    function featureFingerprint(parts,legacyHoleCenters = false) {
        // Canonical keys keep checkpoints stable after JSON save and reopen.
        const data = JSON.stringify(parts,(key,value) => {
            if (legacyHoleCenters && key === "WebHoleCenters" && Array.isArray(value))
                return value.map(({ Id,Point }) => ({ Id,Point }));
            return value && typeof value === "object" && !Array.isArray(value) ?
                Object.fromEntries(Object.keys(value).sort().map(field => [field,value[field]])) : value;
        });
        let first = 2166136261, second = 5381;
        for (let i = 0; i < data.length; i++) {
            const code = data.charCodeAt(i);
            first = Math.imul(first^code,16777619);
            second = Math.imul(second,33)^code;
        }
        return data.length + ":" + first + ":" + second;
    }
    function appendFeature(step) {
        const history = project.FeatureHistory ?? { Schema:1,Base:project.Parts,Steps:[] };
        return { ...history,Steps:[...history.Steps,step] };
    }
    function replayFeatureHistory(history,parameterReplay,trace) {
        const base = parameterReplay ? rebuildParameterSnapshot(history.Base,parameterReplay.values) : history.Base;
        let parts = base.slice();
        const moves = new Map();
        const trackMove = (step,sign) => {
            if (step.Type !== "move") return;
            for (const id of step.Args.Targets) {
                const before = moves.get(id) ?? [0,0,0];
                moves.set(id,before.map((value,i) => value+sign*step.Args.Offset[i]));
            }
        };
        for (const step of history.Steps) trackMove(step,1);
        const deleted = new Set(history.Steps.flatMap(step => step.Type === "delete" ? step.Args.Targets : []));
        for (const [index,step] of history.Steps.entries()) {
            trackMove(step,-1);
            const before = parts;
            try {
                parts = applyHistoryFeature(parts,step,moves,parameterReplay,deleted);
                parts = preservePositionalOutputs(before,parts,step,parameterReplay);
            }
            catch (error) {
                const message = `Step ${index+1} (${step.Label}) failed. ${error.message}`;
                if (error instanceof MissingSketchReference) {
                    error.message = message;
                    error.step = step;
                    throw error;
                }
                throw new Error(message);
            }
            trace?.set(step.Id,{ step,before,after:parts });
        }
        if (parameterReplay) parameterReplay.history = { ...history,Base:base,
            Steps:history.Steps.map(step => parameterReplay.steps.get(step) ?? step) };
        return parts;
    }
    function featureIndex(parts,id) {
        const index = parts.findIndex(part => part.WebFeatureId === id);
        if (index < 0) throw new Error("A required sketch or body is missing.");
        return index;
    }
    function sketchProfileIdentity(part,index) {
        if (index < 0) return undefined;
        const key = part?.SketchControls?.[index]?.Key;
        const loop = part?.LoopProfiles?.find(item => item.Profile === index);
        return part?.SketchProfileIds?.[index] ??
            (key ? "drawing:"+key : loop ? "loop:"+JSON.stringify(loop.Signature) : undefined);
    }
    function locateSketchProfile(part,key,index) {
        return key === undefined ? index : sketchProfiles(part).findIndex((_,i) => sketchProfileIdentity(part,i) === key);
    }
    const regionOutputToken = (part,index) => JSON.stringify([
        part.WebFeatureId,sketchProfileIdentity(part,index) ?? "index:"+index
    ]);
    class MissingSketchReference extends Error {
        constructor(message,choices,replace) {
            super(message);
            this.choices = choices;
            this.replace = replace;
        }
    }
    function referenceRegionChoices(sketch,excluded = []) {
        return sketchRegionIndices(sketch).flatMap(index => excluded.includes(index) ? [] : [{
            index,label:`${sketch.Name} · Profile ${index+1}`,closed:true,
            paths:sketchRings(sketch,index)
        }]);
    }
    function missingExtrusionProfile(slot,sketch,choices,loop) {
        const message = loop ? "The loop used by this extrusion no longer closes." :
            "A profile used by this extrusion was removed or became a hole.";
        return new MissingSketchReference(message,choices,
            (record,choice,baseline) => {
                const Profile = choice.index;
                const Sources = record.Args.Sources.map((input,i) => i === slot ?
                    { ...input,Profile,ProfileKey:sketchProfileIdentity(sketch,Profile) } : input);
                const RegionOutputs = { ...record.Args.RegionOutputs };
                if (record.Args.Operation === "add" && !record.Args.Body && baseline) {
                    const source = baseline.step.Args.Sources[slot];
                    const previous = baseline.before.find(item => item.WebFeatureId === source.Sketch);
                    const index = locateSketchProfile(previous,source.ProfileKey,source.Profile);
                    const existing = new Set(baseline.before.map(item => item.WebFeatureId));
                    const body = baseline.after.find(item => !existing.has(item.WebFeatureId) &&
                        item.SketchId === previous?.SketchId && item.SketchProfileIndex === index);
                    if (body) {
                        for (const token of Object.keys(RegionOutputs)) {
                            if (RegionOutputs[token] === body.WebFeatureId) delete RegionOutputs[token];
                        }
                        RegionOutputs[regionOutputToken(sketch,Profile)] = body.WebFeatureId;
                    }
                }
                return { ...record,Args:{ ...record.Args,Sources,RegionOutputs } };
            });
    }
    function extrusionReplayPlan(step,parts,replay) {
        const args = step.Args, baseline = replay?.baseline?.get(step.Id);
        const sources = args.Sources.map((record,slot) => {
            if (record.Target || record.Profile < 0) return record;
            const sketch = parts[featureIndex(parts,record.Sketch)];
            const before = baseline?.before.find(item => item.WebFeatureId === record.Sketch);
            const ProfileKey = record.ProfileKey ?? sketchProfileIdentity(before,record.Profile);
            const Profile = locateSketchProfile(sketch,ProfileKey,record.Profile);
            if (!isSketchRegion(sketch,Profile)) {
                const excluded = args.Sources.flatMap((other,i) => i !== slot && other.Sketch === record.Sketch ?
                    [locateSketchProfile(sketch,other.ProfileKey,other.Profile)] : []);
                throw missingExtrusionProfile(slot,sketch,referenceRegionChoices(sketch,excluded),
                    ProfileKey?.startsWith("loop:"));
            }
            return { ...record,Profile,ProfileKey };
        });
        const enabled = args.StableRegions || baseline || args.RegionOutputs;
        const RegionOutputs = { ...args.RegionOutputs };
        if (baseline && args.Operation === "add" && !args.Body) {
            const before = new Set(baseline.before.map(item => item.WebFeatureId));
            const oldBodies = baseline.after.filter(item => !before.has(item.WebFeatureId));
            const tokens = args.Sources.flatMap(record => {
                if (record.Target) return [];
                const sketch = baseline.before.find(item => item.WebFeatureId === record.Sketch);
                if (!sketch) return [];
                const index = locateSketchProfile(sketch,record.ProfileKey,record.Profile);
                const indices = record.Profile < 0 ? sketchRegionIndices(sketch) : [index];
                return indices.map(i => regionOutputToken(sketch,i));
            });
            if (tokens.length === oldBodies.length) {
                const remapped = new Set(Object.values(RegionOutputs));
                tokens.forEach((token,i) => {
                    if (!remapped.has(oldBodies[i].WebFeatureId)) RegionOutputs[token] = oldBodies[i].WebFeatureId;
                });
            }
        }
        if (baseline) replay.steps.set(step,{ ...step,Args:{ ...args,Sources:sources,RegionOutputs } });
        return { sources,tag(result,offset,source) {
            if (!enabled) return;
            for (let i = offset; i < result.length; i++) {
                const part = result[i];
                if (part.SketchProfileIndex === undefined) continue;
                const token = regionOutputToken(source,part.SketchProfileIndex);
                result[i] = { ...part,WebFeatureId:RegionOutputs[token] ?? step.Id+":region:"+encodeURIComponent(token) };
            }
        } };
    }
    function preservePositionalOutputs(before,after,step,replay) {
        if (step.Type !== "face-extrude" &&
            !(["extrude","batch-extrude"].includes(step.Type) && step.Args.Operation !== "add")) return after;
        const added = (before,after) => {
            const existing = new Set(before.map(item => item.WebFeatureId));
            return after.filter(item => !existing.has(item.WebFeatureId));
        };
        const baseline = replay?.baseline?.get(step.Id);
        const ids = step.Args.OutputIds ?? (baseline && added(baseline.before,baseline.after).map(item => item.WebFeatureId));
        if (!ids) return after;
        const outputs = added(before,after);
        if (ids.length !== outputs.length) throw new Error("The change alters the outputs of a dependent modeling operation.");
        const identities = new Map(outputs.map((part,i) => [part,ids[i]]));
        if (baseline && !step.Args.OutputIds) {
            const record = replay.steps.get(step) ?? step;
            replay.steps.set(step,{ ...record,Args:{ ...record.Args,OutputIds:ids } });
        }
        return after.map(part => identities.has(part) ? { ...part,WebFeatureId:identities.get(part) } : part);
    }
    function applyHistoryFeature(parts,step,moves,parameterReplay,deleted) {
        const { Args:args,Type:type } = step;
        if (type === "mesh-copy") {
            const source = featureIndex(parts,args.Target);
            return [...parts.map((part,i) => i === source ? { ...part,Hidden:true } : part),
                { ...args.Part,WebFeatureId:step.Id }];
        }
        if (type === "mesh-transform") {
            const index = featureIndex(parts,args.Target), part = parts[index];
            if (part.Kind !== "Mesh" || featureFingerprint([part.Mesh]) !== args.Input)
                throw new Error("The mesh changed before this edit. Restore its geometry to rebuild the mesh edit.");
            const topology = indexEditableMesh(meshVectors(part.Mesh.Triangles));
            const { vertices,faces } = topology;
            const ids = new Set(args.Ids ?? vertices.keys());
            let result = vertices, outputFaces = faces;
            if (args.Operation === "Fill Hole") {
                const { caps } = fillEditableMeshHoles(topology,ids,extrudeProfile);
                outputFaces = faces.concat(caps);
            } else if (args.Operation === "Smooth Brush") {
                result = vertices.slice();
                for (const [id,...point] of args.Coordinates) {
                    if (!Number.isInteger(id) || id < 0 || id >= vertices.length ||
                        point.length !== 3 || !point.every(Number.isFinite))
                        throw new Error("This brush stroke has invalid coordinates.");
                    result[id] = point;
                }
            } else if (args.Operation === "Smooth") {
                const smooth = editableMeshSmoother(topology,ids);
                const [passes] = args.Values;
                if (!smooth || !Number.isInteger(passes) || passes < 1 || passes > meshSmoothLimit)
                    throw new Error("This smoothing operation is invalid.");
                for (let i = 0; i < passes; i++) result = smooth(result);
            } else result = transformEditableVertices(vertices,ids,args.Operation,args.Values);
            const triangles = outputFaces.map(face => face.map(id => result[id]));
            const Mesh = { ...part.Mesh,Triangles:transformMesh(triangles,point => point) };
            return parts.map((item,i) => i === index ? { ...part,Mesh,WebHoleCenters:undefined } : item);
        }
        if (type === "capture") {
            // Earlier mesh-hole checkpoints recorded only the feature ID and center.
            if (featureFingerprint(parts) !== step.Input &&
                (!parts.some(part => part.WebHoleCenters?.some(hole => hole.Radius !== undefined)) ||
                    featureFingerprint(parts,true) !== step.Input))
                throw new Error("This captured operation can't rebuild after an upstream change.");
            const records = new Map([...parts,...step.Changes].map(part => [part.WebFeatureId,part]));
            const captured = step.Order.map(id => {
                if (!records.has(id)) throw new Error("A captured result is missing.");
                return records.get(id);
            });
            if (!parameterReplay) return captured;
            const changed = new Set(step.Changes.map(part => part.WebFeatureId));
            const rebuilt = rebuildParameterSnapshot(captured,parameterReplay.values,moves,changed);
            rebuilt.forEach((part,i) => { if (part !== captured[i]) changed.add(part.WebFeatureId); });
            const updated = new Map(rebuilt.map(part => [part.WebFeatureId,part]));
            const Changes = step.Changes.map(part => updated.get(part.WebFeatureId) ?? part);
            const recorded = new Set(Changes.map(part => part.WebFeatureId));
            for (const part of rebuilt) if (changed.has(part.WebFeatureId) && !recorded.has(part.WebFeatureId)) Changes.push(part);
            parameterReplay.steps.set(step,{ ...step,Changes });
            return rebuilt;
        }
        if (type === "primitive") {
            const { Kind,Width,Depth,Height } = args.Part;
            const values = Kind === "Cylinder" ? [Width,Height] : [Width,Depth,Height];
            if (!values.every(value => value >= .01 && value <= 10000) || Kind === "Tube" && Width-Depth < .02)
                throw new Error("Enter valid dimensions. A tube needs a larger outer diameter.");
            return [...parts,Kind === "Cylinder" ? { ...args.Part,Depth:Width } : args.Part];
        }
        if (type === "sketch") {
            let sketch = args.Part;
            if (args.Anchor) {
                const anchor = args.Anchor;
                const face = replayPlanarFace(parts[featureIndex(parts,anchor.Target)],anchor.Point,anchor.Frame);
                const [x,y,z] = subtract(worldPoint(face.Point),worldPoint(anchor.Point));
                sketch = { ...sketch,X:sketch.X+x,Y:sketch.Y+y,Z:sketch.Z+z };
            }
            const rebuilt = rebuildLinkedSketchGeometry(sketch,parts,moves,parameterReplay?.values,true,deleted);
            if (parameterReplay && (rebuilt.SketchRelations !== args.Part.SketchRelations ||
                updatedSketchCopies(args.Part,parameterReplay.values).length)) {
                const { X,Y,Z } = args.Part;
                parameterReplay.steps.set(step,{ ...step,Args:{ ...args,Part:{ ...rebuilt,X,Y,Z } } });
            }
            return [...parts,rebuilt];
        }
        if (type === "extrude") {
            let result = [...parts];
            const plan = extrusionReplayPlan(step,parts,parameterReplay);
            for (const { Sketch,Profile,Link } of plan.sources) {
                const index = featureIndex(result,Sketch);
                const regions = sketchRegionIndices(result[index]);
                if (!regions.length || Profile >= 0 && !regions.includes(Profile))
                    throw new Error("The selected sketch region is missing or is now a hole.");
                if (!result[index].SketchId) result[index] = { ...result[index],SketchId:Link };
                const body = args.Body ? featureIndex(result,args.Body) : -1;
                const offset = result.length, source = result[index];
                result = extrudeSketch(result,index,args.Distance,args.Operation,body,Profile);
                if (args.Operation === "add" && body < 0) plan.tag(result,offset,source);
            }
            return assignFeatureIds(result,step.Id);
        }
        if (type === "sweep") {
            if (!geometryEngine) throw new Error("The geometry engine is still loading.");
            const profile = sweepSketchInput(parts,args.Profile,false);
            const rail = sweepSketchInput(parts,args.Rail,true);
            const triangles = JSON.parse(geometryEngine.modelPart("Sweep",JSON.stringify([profile,rail]),0,0,0,0));
            return [...parts,{ ...meshBody(step.Label,triangles),WebFeatureId:step.Id }];
        }
        if (type === "face-extrude") {
            const index = featureIndex(parts,args.Target);
            const part = parts[index], face = replayPlanarFace(part,args.Point,args.Frame);
            const source = { ...faceExtrusionSource(face,part),SketchId:step.Id };
            const bodyIndex = args.Operation === "add" ? index : -1;
            const extended = bodyIndex >= 0 ? extendRegularBody(part,source,args.Distance) : null;
            if (extended) return parts.map((item,i) => i === index ? extended : item);
            const result = extrudeSketch([...parts,source],parts.length,args.Distance,args.Operation,bodyIndex,0)
                .filter(item => !(item.Kind === "Sketch" && item.SketchId === step.Id))
                .map(item => item.SketchId === step.Id ? { ...item,SketchId:undefined,SketchProfileIndex:undefined } : item);
            return assignFeatureIds(result,step.Id);
        }
        if (type === "batch-extrude") {
            const { Distance:distance,Operation:operation } = args;
            const plan = extrusionReplayPlan(step,parts,parameterReplay);
            if (!(Math.abs(distance) >= .01 && Math.abs(distance) <= 10000))
                throw new Error("Enter an extrusion distance between 0.01 and 10,000 mm.");
            const resolved = plan.sources.map(source => {
                if (source.Target) {
                    const body = parts[featureIndex(parts,source.Target)];
                    const face = replayPlanarFace(body,source.Point,source.Frame);
                    return { source,part:{ ...faceExtrusionSource(face,body),SketchId:step.Id },profile:0 };
                }
                const sketch = parts[featureIndex(parts,source.Sketch)];
                if (!isSketchRegion(sketch,source.Profile)) throw new Error("A selected sketch region is missing or is now a hole.");
                return { source,part:sketch,profile:source.Profile };
            });
            if (operation !== "add")
                return assignFeatureIds(applyExtrusionTools(parts,resolved.map(({ part,profile }) =>
                    extrusionTriangles(part,profile,distance)),operation),step.Id);
            let result = [...parts];
            const faceCounts = new Map();
            for (const { source } of resolved) if (source.Target)
                faceCounts.set(source.Target,(faceCounts.get(source.Target) ?? 0)+1);
            for (const { source,part,profile } of resolved) {
                if (!source.Target) {
                    const index = featureIndex(result,source.Sketch);
                    if (!result[index].SketchId) result[index] = { ...result[index],SketchId:source.Link };
                    const offset = result.length, sketch = result[index];
                    result = extrudeSketch(result,index,distance,"add",-1,profile);
                    plan.tag(result,offset,sketch);
                    continue;
                }
                const index = featureIndex(result,source.Target);
                const extended = faceCounts.get(source.Target) === 1 ? extendRegularBody(result[index],part,distance) : null;
                if (extended) result[index] = extended;
                else {
                    const count = result.length;
                    result = extrudeSketch([...result,part],count,distance,"add",index,0).slice(0,count);
                }
            }
            return assignFeatureIds(result,step.Id);
        }
        if (type === "move" || type === "visibility" || type === "delete") {
            const indices = new Set(args.Targets.map(id => featureIndex(parts,id)));
            const removedSketches = new Set(parts.filter((part,i) => indices.has(i) &&
                part.Kind === "Sketch" && part.SketchId).map(part => part.SketchId));
            return parts.flatMap((part,i) => {
                if (type === "delete") return indices.has(i) ? [] : [removedSketches.has(part.SketchId) ?
                    { ...part,SketchId:undefined,SketchProfileIndex:undefined } : part];
                if (!indices.has(i)) return [part];
                if (type === "visibility") return [{ ...part,Hidden:args.Hidden }];
                const [x,y,z] = args.Offset;
                return [{ ...part,X:part.X+x,Y:part.Y+y,Z:part.Z+z }];
            });
        }
        const index = featureIndex(parts,args.Target), part = parts[index];
        if (type === "mirror") {
            const mesh = transformMesh(solidMesh(part),
                vertex => vertex.map((value,i) => i === args.Axis ? 2*args.Position-value : value),true);
            return [...parts,{ ...meshBody(part.Name + " mirror",mesh),WebFeatureId:step.Id }];
        }
        if (type === "linear-pattern" || type === "circular-pattern") {
            const { Count:count,Angle:angle,Offset:offset,U:u,V:v } = args;
            if (!Number.isInteger(count) || count < 1 || count > 40)
                throw new Error("Enter 1–40 copies.");
            let copies;
            if (type === "linear-pattern") {
                if (!offset.some(Boolean) || ![part.X,part.Y,part.Z].every((value,i) => Math.abs(value+count*offset[i]) <= 10000))
                    throw new Error("Enter nonzero spacing within the project bounds.");
                copies = Array.from({ length:count },(_,i) => ({ ...part,
                    X:part.X+offset[0]*(i+1),Y:part.Y+offset[1]*(i+1),Z:part.Z+offset[2]*(i+1),
                    SketchId:undefined,SketchProfileIndex:undefined }));
            } else {
                if (!angle || Math.abs(angle)*count >= 360)
                    throw new Error("Enter a nonzero angle spacing spanning less than 360°.");
                const mesh = solidMesh(part);
                if (mesh.length*(count+1) > triangleLimit) throw new Error("Reduce the copy count to fit the project.");
                copies = Array.from({ length:count },(_,i) => {
                    const radians = angle*(i+1)*Math.PI/180, c = Math.cos(radians), s = Math.sin(radians);
                    return meshBody(part.Name,transformMesh(mesh,([x,y,z]) =>
                        [u+(x-u)*c-(y-v)*s,v+(x-u)*s+(y-v)*c,z]));
                });
            }
            return [...parts,...copies.map((item,i) => ({ ...item,Name:`${part.Name} copy ${i+1}`,
                WebFeatureId:step.Id+":"+i }))];
        }
        if (type === "split") {
            if (!booleanEngine) throw new Error("The solid modeling engine is still loading.");
            const pieces = booleanEngine.split(solidMesh(part),args.Axis,args.Position);
            if (pieces.some(piece => !piece.length)) throw new Error("Move the plane so it crosses the body.");
            return parts.flatMap((item,i) => i === index ? pieces.map((mesh,n) =>
                ({ ...meshBody(`${part.Name} ${n+1}`,mesh),WebFeatureId:step.Id+":"+n })) : [item]);
        }
        let updated;
        let consumed = -1;
        if (type === "scale") {
            const factors = args.Factors, pivot = [part.X,part.Y,part.Z];
            if (!factors.every(value => value >= .001 && value <= 1000))
                throw new Error("Enter three scale factors between 0.001 and 1000.");
            updated = meshBody(part.Name,transformMesh(solidMesh(part),vertex =>
                vertex.map((value,i) => pivot[i]+(value-pivot[i])*factors[i])));
        } else if (type === "hole-pattern") {
            updated = patternHoles(part,args);
        } else if (type === "shell" && part.Kind === "Mesh") {
            if (!booleanEngine) throw new Error("The solid modeling engine is still loading.");
            const face = args.Anchor ? replayPlanarFace(part,args.Anchor.Point,args.Anchor.Frame) : null;
            updated = meshBody(part.Name,booleanEngine.shellMesh(solidMesh(part),args.Thickness,face ? shellFace(face) : null));
        } else if (type === "combine" || type === "shell") {
            if (!booleanEngine) throw new Error("The solid modeling engine is still loading.");
            let tool;
            if (type === "combine") {
                consumed = featureIndex(parts,args.Tool);
                tool = parts[consumed];
            } else {
                const thickness = args.Thickness;
                if (!canShell(part) || !(thickness >= .01 && thickness < part.Height &&
                    2*thickness < part.Width && (part.Kind !== "Box" || 2*thickness < part.Depth)))
                    throw new Error("Reduce the wall thickness so the cavity fits.");
                tool = { ...part,Width:part.Width-2*thickness,Depth:part.Depth-2*thickness,
                    Z:part.Z+thickness,Height:part.Height-thickness+1 };
            }
            const triangles = booleanEngine.combine(solidMesh(part),solidMesh(tool),type === "shell" ? "subtract" : args.Operation);
            if (!triangles.length) throw new Error("The operation leaves no solid geometry.");
            updated = meshBody(part.Name,triangles);
        } else {
            updated = applyRecordedTool(type,part,args,step.Id);
        }
        return parts.flatMap((item,i) => i === consumed ? [] : [i === index ?
            { ...updated,WebFeatureId:part.WebFeatureId } : item]);
    }
    function commitFeature(type,label,args,nextSelection,minimumVersion = 11,onCommit) {
        const step = { Id:crypto.randomUUID(),Type:type,Label:label,Args:args };
        if (type === "primitive" || type === "sketch") step.Args.Part = { ...args.Part,WebFeatureId:step.Id };
        try {
            const history = appendFeature(step);
            const affectsProjection = ["move","delete"].includes(type) && project.Parts.some(part =>
                part.SketchProjections?.length && (type === "move" && args.Targets.includes(part.WebFeatureId) ||
                    !args.Targets.includes(part.WebFeatureId) && part.SketchProjections.some(ref => args.Targets.includes(ref.Target))));
            function commit(parts,draft) {
                const success = changeParts(parts,typeof nextSelection === "function" ? nextSelection(parts) : nextSelection,
                    minimumVersion,project.Bed,draft);
                if (success) onCommit?.();
                return success;
            }
            if (type === "delete" && affectsProjection) {
                if (project.Parts.some(part => !args.Targets.includes(part.WebFeatureId) &&
                    part.SketchProjections?.some(ref => args.Targets.includes(ref.Target) && !wholeProjection(ref))))
                    throw new Error("Remove the sketch projections that use this body before deleting it.");
                let success = false;
                rebuildWithReferenceRepair(history,replayFeatureHistory,(parts,draft) => { success = commit(parts,draft); });
                return success;
            }
            const parts = affectsProjection ? replayFeatureHistory(history) : applyHistoryFeature(project.Parts,step);
            return commit(parts,history);
        } catch (error) { status.textContent = error.message; return false; }
    }
    function historyFields(step) {
        const args = step.Args;
        switch (step.Type) {
            case "primitive": {
                const { Part:part } = args;
                return [
                    ["Width",part.Kind === "Box" ? "Width" : "Diameter",part.Width],
                    ...(part.Kind === "Cylinder" ? [] : [["Depth",part.Kind === "Tube" ? "Inner diameter" : "Depth",part.Depth]]),
                    ["Height","Height",part.Height]
                ];
            }
            case "extrude":
            case "batch-extrude":
            case "face-extrude": return [["Distance","Distance",args.Distance],
                ["Operation","Operation",args.Operation,true,[["add","Add"],["cut","Cut"],["merge","Merge"]]]];
            case "combine": return [["Operation","Operation",args.Operation,true,
                [["add","Join"],["subtract","Cut"],["intersect","Intersect"]]]];
            case "hole": return [
                ["Amount","Diameter",args.Amount],
                ...["X","Y","Z"].filter(axis => Number.isFinite(args.Request.Point?.[axis]) &&
                    Math.abs(args.Request.Frame?.Horizontal?.[axis] ?? 0)+Math.abs(args.Request.Frame?.Vertical?.[axis] ?? 0) > 1e-7)
                    .map(axis => ["Point"+axis,"Center "+axis,args.Request.Point[axis]]),
                ...(args.Request.Through ? [] : [["Depth","Depth",args.Request.Depth]]),
                ...(args.Request.HoleType === "Straight" ? [] : [["SeatDiameter","Opening diameter",args.Request.SeatDiameter],
                    ["SeatSize",args.Request.HoleType === "Countersink" ? "Included angle (°)" : "Seat depth",
                        args.Request.SeatSize,args.Request.HoleType === "Countersink"]])
            ];
            case "bevel": return [["Amount",args.Rounded ? "Radius" : "Size",args.Amount]];
            case "thread": return [["Amount","Length (0 for auto)",args.Amount],["Chamfer","Start chamfer",args.Chamfer]];
            case "shell": return [["Thickness","Wall thickness",args.Thickness]];
            case "mirror":
            case "split": return [["Position","Plane position",args.Position]];
            case "scale": return args.Factors.map((value,i) => [String(i),["X factor","Y factor","Z factor"][i],value,true]);
            case "linear-pattern": return [["Count","Copies",args.Count,true],
                ...args.Offset.map((value,i) => [String(i),["X spacing","Y spacing","Z spacing"][i],value])];
            case "circular-pattern": return [["Count","Copies",args.Count,true],["Angle","Spacing (°)",args.Angle,true],
                ["U","Center X",args.U],["V","Center Y",args.V]];
            case "hole-pattern": return [["Count","Instances",args.Count,true],["Angle","Total angle (°)",args.Angle,true],
                ["U","Center U",args.U],["V","Center V",args.V]];
            case "move": return args.Offset.map((value,i) => [String(i),["X offset","Y offset","Z offset"][i],value]);
            default: return [];
        }
    }
    function renderFeatureHistory() {
        const list = byId("feature-steps");
        list.replaceChildren();
        const steps = project.FeatureHistory?.Steps ?? [];
        for (const [index,step] of steps.entries()) {
            const row = document.createElement("li");
            const sketch = step.Type === "sketch" ?
                project.Parts.findIndex(part => part.WebFeatureId === step.Args.Part.WebFeatureId) : -1;
            if (historyFields(step).length || sketch >= 0) {
                const edit = document.createElement("button");
                edit.type = "button";
                edit.textContent = step.Label;
                edit.title = "Edit and rebuild later features";
                edit.onclick = () => {
                    if (sketch < 0) editHistoryFeature(index);
                    else { selectPart(sketch); byId("edit-sketch").click(); }
                };
                row.append(edit);
            } else {
                row.textContent = step.Label;
                if (step.Type === "capture") row.title = "This operation was saved as a captured result.";
            }
            list.append(row);
        }
        byId("feature-history").hidden = !steps.length;
    }
    function editHistoryFeature(index) {
        const dialog = byId("history-dialog");
        const step = project.FeatureHistory.Steps[index];
        const fields = byId("history-fields");
        byId("history-title").textContent = "Edit " + step.Label;
        byId("history-error").textContent = "";
        fields.replaceChildren();
        for (const [key,label,value,unitless,choices] of historyFields(step)) {
            const row = document.createElement("label");
            row.textContent = unitless ? label : label + " (" + units + ")";
            const input = document.createElement(choices ? "select" : "input");
            input.name = key;
            if (choices) {
                for (const [key,label] of choices) input.add(new Option(label,key,key === value,key === value));
            } else {
                input.type = "number";
                input.step = "any";
                input.required = true;
                input.defaultValue = unitless ? value : shownLength(value);
            }
            row.append(input);
            fields.append(row);
        }
        const before = project;
        byId("history-form").onsubmit = event => {
            event.preventDefault();
            const errorText = byId("history-error");
            try {
                if (project !== before) throw new Error("The project changed. Reopen this feature.");
                const args = structuredClone(step.Args);
                const inputs = [...fields.querySelectorAll("input,select")];
                for (const [i,[key,,,unitless,choices]] of historyFields(step).entries()) {
                    const input = inputs[i];
                    if (choices) { args[key] = input.value; continue; }
                    if (input.value === input.defaultValue) continue;
                    const value = unitless ? input.valueAsNumber : readLength(input);
                    if (!Number.isFinite(value)) throw new Error("Enter a valid number for each field.");
                    if (step.Type === "primitive") args.Part[key] = value;
                    else if (step.Type === "scale") args.Factors[Number(key)] = value;
                    else if ((step.Type === "move" || step.Type === "linear-pattern") && /^\d$/.test(key)) args.Offset[Number(key)] = value;
                    else if (step.Type === "hole" && key.startsWith("Point")) args.Request.Point[key.at(-1)] = value;
                    else if (step.Type === "hole" && key !== "Amount") args.Request[key] = value;
                    else args[key] = value;
                }
                const history = before.FeatureHistory;
                const operation = inputs.find(input => input.name === "Operation")?.selectedOptions[0];
                const label = operation ? step.Label.split(" · ")[0] + " · " + operation.textContent : step.Label;
                const steps = history.Steps.map((item,i) => i === index ? { ...item,Label:label,Args:args } : item);
                rebuildWithReferenceRepair({ ...history,Steps:steps },draft => replayFeatureHistory(draft),(parts,draft) => {
                    const selectedId = project.Parts[selected]?.WebFeatureId;
                    const nextSelection = parts.findIndex(part => part.WebFeatureId === selectedId);
                    const minimumVersion = step.Type === "thread" && args.Chamfer > 0 ? 23 : before.Version;
                    if (!changeParts(parts,nextSelection,minimumVersion,before.Bed,draft)) {
                        errorText.textContent = status.textContent;
                        return;
                    }
                    dialog.close();
                    status.textContent = `Rebuilt ${steps.length-index} features.`;
                });
            } catch (error) { errorText.textContent = error.message; }
        };
        dialog.showModal();
    }
    byId("history-cancel").onclick = () => byId("history-dialog").close();
    const referenceDialog = byId("reference-repair-dialog"), referenceChoice = byId("reference-repair-choice");
    const referencePreview = byId("reference-repair-preview"), referenceError = byId("reference-repair-error");
    const referenceForm = byId("reference-repair-form");
    byId("reference-repair-cancel").onclick = () => referenceDialog.close();
    referenceDialog.onclose = () => { referenceForm.onsubmit = null; };
    function showReferenceChoices(error,choose) {
        byId("reference-repair-message").textContent = error.message;
        referenceError.textContent = error.choices.length ? "" : "No compatible earlier curves are available.";
        referenceChoice.disabled = !error.choices.length;
        referenceForm.querySelector("[type=submit]").disabled = !error.choices.length;
        referenceChoice.replaceChildren(new Option("Choose a replacement",""),...error.choices.map(({ label },i) =>
            new Option(label,String(i))));
        const snaps = byId("reference-repair-snaps"), originalPaths = error.originalPaths ?? [], affected = error.affected ?? [];
        snaps.hidden = !error.originalPaths;
        snaps.textContent = affected.length ?
            `${affected.length} snapped ${affected.length === 1 ? "point" : "points"} in ${error.dependent}. Orange marks the current positions. Green marks their positions on your choice.` :
            `Projected curve in ${error.dependent}.`;
        const points = [...error.choices.flatMap(choice => choice.paths.flat()),...originalPaths.flat(),...affected];
        const xs = points.map(([x]) => x), ys = points.map(([,y]) => y);
        const left = Math.min(...xs), right = Math.max(...xs), bottom = Math.min(...ys), top = Math.max(...ys);
        const scale = Math.min(234/Math.max(right-left,1),134/Math.max(top-bottom,1));
        const at = ([x,y]) => [130+(x-(left+right)/2)*scale,80-(y-(top+bottom)/2)*scale].join(",");
        const pathData = (paths,closed) => paths.map(path => path.length === 1 ?
            `M${at(path[0])}m-3,0a3,3 0 1,0 6,0a3,3 0 1,0 -6,0` :
            "M"+path.map(at).join("L")+(closed ? "Z" : "")).join(" ");
        const svg = tag => document.createElementNS("http://www.w3.org/2000/svg",tag);
        const original = svg("path");
        original.classList.add("original");
        original.setAttribute("d",pathData(originalPaths,false));
        const markers = svg("g"), updated = svg("g");
        function mark(group,positions,type) {
            group.replaceChildren(...positions.map(position => {
                const circle = svg("circle"), [x,y] = at(position).split(",");
                circle.setAttribute("cx",x);
                circle.setAttribute("cy",y);
                circle.setAttribute("r",3);
                circle.classList.add(type);
                return circle;
            }));
        }
        mark(markers,affected,"snap");
        const graphics = error.choices.map(({ paths,closed },i) => {
            const graphic = document.createElementNS("http://www.w3.org/2000/svg","path");
            graphic.classList.toggle("closed",!!closed);
            graphic.setAttribute("fill-rule","evenodd");
            graphic.setAttribute("d",pathData(paths,closed));
            graphic.onclick = () => {
                referenceChoice.value = String(i);
                referenceChoice.dispatchEvent(new Event("change"));
            };
            return graphic;
        });
        referencePreview.replaceChildren(original,...graphics,markers,updated);
        referenceChoice.onchange = () => {
            graphics.forEach((path,i) => path.classList.toggle("candidate",referenceChoice.value === String(i)));
            mark(updated,error.choices[referenceChoice.value]?.positions ?? [],"replacement-snap");
            referenceError.textContent = "";
        };
        referenceForm.onsubmit = event => {
            event.preventDefault();
            if (referenceChoice.value) choose(error.choices[Number(referenceChoice.value)]);
        };
        if (!referenceDialog.open) referenceDialog.showModal();
        referenceChoice.focus();
    }
    function rebuildWithReferenceRepair(history,run,complete,baselineHistory = project.FeatureHistory) {
        const original = project;
        let baseline;
        function attempt(draft) {
            let result;
            try { result = run(draft); }
            catch (error) {
                if (!(error instanceof MissingSketchReference) || !error.step || !error.choices.length && !error.originalPaths) throw error;
                showReferenceChoices(error,choice => {
                    referenceError.textContent = "";
                    try {
                        if (project !== original) throw new Error("The project changed. Reopen the edit to try again.");
                        if (!baseline) {
                            const trace = new Map();
                            if (baselineHistory) {
                                try { replayFeatureHistory(baselineHistory,null,trace); }
                                catch (error) { if (!(error instanceof MissingSketchReference)) throw error; }
                            }
                            baseline = trace;
                        }
                        const steps = draft.Steps.map(step => step.Id === error.step.Id ?
                            error.replace(step,choice,baseline.get(step.Id)) : step);
                        attempt({ ...draft,Steps:steps });
                    } catch (failure) { referenceError.textContent = failure.message; }
                });
                return;
            }
            if (referenceDialog.open) referenceDialog.close();
            complete(result,draft);
        }
        attempt(history);
    }
    function stepHistory(from, to) {
        if (!from.length) return;
        const current = project;
        const previous = selected;
        const target = meshMode ? current.Parts[selected]?.WebFeatureId : null;
        selected = target ? from.at(-1).Parts.findIndex(part => part.WebFeatureId === target && !part.Hidden) : -1;
        try { loadScene(from.at(-1)); }
        catch (error) { selected = previous; status.textContent = error.message; return; }
        from.pop();
        to.push(current);
        refreshParts();
    }
    byId("undo").onclick = () => stepHistory(undo, redo);
    byId("redo").onclick = () => stepHistory(redo, undo);
    const meshTools = byId("mesh-tools"), meshOperation = byId("mesh-operation");
    const meshDragButton = byId("mesh-drag");
    const meshSmoothButton = byId("mesh-smooth"), meshFillButton = byId("mesh-fill-hole");
    const meshFields = ["mesh-x","mesh-y","mesh-z"].map(byId);
    const meshSelectButtons = [...meshTools.querySelectorAll("[data-mesh-select]")];
    const meshSelection = new Set();
    let meshMode = false, meshTopology = null, meshPart = null, meshCenter = null;
    let meshKind = "Vertex", meshDraft = null, meshWireCount = 0, meshSelectionCount = 0;
    let meshDrag = null, meshDragArmed = false;
    const meshBrushCursor = byId("mesh-brush-cursor"), meshBrushSize = byId("mesh-brush-size");
    let meshBrush = null, meshStroke = null, meshBrushAdjacency = null, meshBoundary = [];
    const meshSmoothLimit = 120;
    const workspaceModes = ["build","edit","modeling"];
    function updateWorkspaceMode() {
        const active = meshMode ? "modeling" : !editor.hidden || choosingSketchPlane ? "edit" : "build";
        for (const mode of workspaceModes) byId(mode+"-mode").setAttribute("aria-pressed",mode === active);
    }
    function switchWorkspaceMode(mode) {
        if (byId(mode+"-mode").getAttribute("aria-pressed") === "true") return;
        if (meshMode) {
            if (pendingMeshPreview) flushMeshPreview();
            if (meshDraft) {
                status.textContent = "Apply the mesh change or cancel its preview before switching modes.";
                return;
            }
            showModeling(false);
        }
        if (mode === "edit") {
            const edit = byId("edit-sketch");
            if (edit.disabled) byId("start-sketch").click();
            else edit.click();
            return;
        }
        const enterMode = () => { if (mode === "modeling") showModeling(true); };
        if (!editor.hidden) {
            if (!points.length && !drawings.length) {
                if (editing >= 0 || reference || sketchProjections.length) {
                    status.textContent = "Finish or cancel this sketch before switching modes.";
                    return;
                }
                showSketch(false);
                status.textContent = "Build Mode.";
            } else {
                finishSketch(false,false,enterMode);
                return;
            }
        }
        if (choosingSketchPlane && mode === "build") byId("cancel-plane").click();
        enterMode();
    }
    for (const mode of workspaceModes) byId(mode+"-mode").onclick = () => switchWorkspaceMode(mode);
    function showModeling(active) {
        meshMode = active;
        byId("build-tools").hidden = active || !editor.hidden;
        meshTools.hidden = !active;
        updateWorkspaceMode();
        byId("selection-tools").hidden = active;
        partMenu.hidden = true;
        if (active) {
            chooseSketchPlane(false);
            pickingFace = false;
            if (featureDialog.open) featureDialog.close();
            closeExtrude();
            if (measurement) byId("measure").click();
            selectedDetail = null;
            selectedParts.clear();
            selectedElements.clear();
            setSelectionReadout(null);
            describeMeshSelection();
        } else {
            status.textContent = "Build Mode.";
        }
        refreshParts();
    }

    function meshElements() {
        return meshKind === "Vertex" ? meshTopology.vertices :
            meshKind === "Edge" ? meshTopology.edges : meshTopology.faces;
    }
    function meshWorldPoint(point) {
        return [point[0]+meshPart.X,point[1]+meshPart.Y,point[2]+meshPart.Z];
    }
    function uploadMeshLines(buffer,groups,vertices,count) {
        const data = new Float32Array(count*6);
        let offset = 0;
        for (const group of groups) for (const id of group) {
            const point = meshWorldPoint(vertices[id]);
            for (let axis = 0; axis < 3; axis++) data[offset+axis] = (point[axis]-modelCenter[axis])/modelRadius;
            offset += 6;
        }
        gl.bindBuffer(gl.ARRAY_BUFFER,buffer);
        gl.bufferData(gl.ARRAY_BUFFER,data,gl.DYNAMIC_DRAW);
    }
    function uploadMeshWire() {
        const vertices = meshDraft?.vertices ?? meshTopology.vertices;
        meshWireCount = meshTopology.edges.length*2;
        uploadMeshLines(meshWireBuffer,meshTopology.edges,vertices,meshWireCount);
    }
    function uploadMeshSelection() {
        meshSelectionCount = 0;
        if (!meshTopology || !meshSelection.size) return;
        const groups = meshKind === "Vertex" ? [...meshSelection].map(id => [id]) :
            [...meshSelection].map(id => meshElements()[id]);
        meshSelectionCount = groups.length*groups[0].length;
        uploadMeshLines(meshEditorBuffer,groups,meshDraft?.vertices ?? meshTopology.vertices,meshSelectionCount);
    }
    function drawMeshEditor(ratio) {
        if (!meshTopology) return;
        if (meshDraft) {
            bindGeometry(meshSurfaceBuffer);
            const base = meshTopology.faces.length*3;
            gl.uniform3f(tint,...(meshDraft.caps ? [.76,.84,.94] : [.61,.86,.92]));
            gl.drawArrays(gl.TRIANGLES,0,base);
            if (meshDraft.caps) {
                gl.uniform3f(tint,.29,.96,.68);
                gl.drawArrays(gl.TRIANGLES,base,meshDraft.caps.length*3);
            }
        }
        gl.disable(gl.POLYGON_OFFSET_FILL);
        gl.depthFunc(gl.LEQUAL);
        if (meshSelectionCount && meshKind === "Face") {
            bindGeometry(meshEditorBuffer);
            gl.enable(gl.BLEND);
            gl.blendFunc(gl.SRC_ALPHA,gl.ONE_MINUS_SRC_ALPHA);
            gl.depthMask(false);
            gl.uniform1f(opacity,.52);
            gl.uniform3f(tint,1,.49,.19);
            gl.drawArrays(gl.TRIANGLES,0,meshSelectionCount);
            gl.uniform1f(opacity,1);
            gl.depthMask(true);
            gl.disable(gl.BLEND);
        }
        bindGeometry(meshWireBuffer);
        gl.uniform3f(tint,.22,.40,.52);
        gl.drawArrays(gl.LINES,0,meshWireCount);
        if (meshKind === "Vertex") {
            gl.uniform1f(pointSize,4*ratio);
            gl.uniform3f(tint,.46,.78,.91);
            gl.drawArrays(gl.POINTS,0,meshWireCount);
        }
        if (meshSelectionCount && meshKind !== "Face") {
            bindGeometry(meshEditorBuffer);
            gl.uniform1f(pointSize,8*ratio);
            gl.uniform3f(tint,1,.61,.27);
            gl.drawArrays(meshKind === "Vertex" ? gl.POINTS : gl.LINES,0,meshSelectionCount);
            if (meshKind === "Edge") gl.drawArrays(gl.POINTS,0,meshSelectionCount);
        }
        gl.depthFunc(gl.LESS);
    }
    function refreshModeling() {
        const part = meshMode ? project.Parts[selected] : null;
        const editable = part?.Kind === "Mesh" && !part.Hidden && part.Mesh?.Triangles?.length ? part : null;
        if (meshPart !== editable || (editable && meshCenter !== modelCenter)) {
            stopMeshDrag();
            setMeshBrush(null);
            meshBrushAdjacency = null;
            meshPart = editable;
            meshCenter = modelCenter;
            meshTopology = editable ? indexEditableMesh(meshVectors(editable.Mesh.Triangles)) : null;
            meshBoundary = meshTopology?.edgeUse.flatMap((uses,id) => uses === 1 ? [id] : []) ?? [];
            meshSelection.clear();
            meshDraft = null;
            resetMeshFields();
            if (meshTopology) uploadMeshWire();
            uploadMeshSelection();
        }
        if (!meshMode) return;
        byId("mesh-copy").hidden = !part || part.Hidden || ["Sketch","Mesh"].includes(part.Kind);
        for (const button of meshSelectButtons) {
            button.disabled = !meshTopology;
            button.setAttribute("aria-pressed",button.dataset.meshSelect === meshKind);
        }
        byId("mesh-select-all").disabled = !meshTopology;
        meshSmoothButton.disabled = meshFillButton.disabled = !meshTopology;
        meshOperation.disabled = !meshTopology || !!meshBrush;
        meshFields.forEach(input => { input.disabled = !meshSelection.size || !!meshBrush; });
        meshDragButton.disabled = !meshSelection.size || !!meshBrush;
        byId("mesh-apply").disabled = !meshDraft;
        byId("mesh-cancel-preview").hidden = !meshDraft;
        byId("mesh-undo").disabled = !undo.length;
        byId("mesh-redo").disabled = !redo.length;
    }
    function describeMeshSelection() {
        const part = project.Parts[selected];
        const [singular,label] = { Vertex:["vertex","vertices"], Edge:["edge","edges"], Face:["triangle face","triangle faces"] }[meshKind];
        status.textContent = meshSelection.size ?
            `${meshSelection.size.toLocaleString()} ${meshSelection.size === 1 ? singular : label} selected.` :
            !part || part.Hidden || part.Kind === "Sketch" ? "Select an STL mesh or a CAD body to start modeling." :
            part.Kind === "Mesh" ? `Pick ${label}. Hold Shift or Ctrl to select several.` :
                "Make an editable mesh copy of the selected CAD body.";
    }
    function resetMeshFields() {
        meshFields.forEach(input => { input.value = meshOperation.value === "Scale" ? 1 : 0; });
        byId("mesh-unit").textContent = meshOperation.value === "Rotate" ? "°" :
            meshOperation.value === "Scale" ? "×" : units;
    }
    function updateMeshDraft() {
        let draft = null;
        if (meshSelection.size) {
            const operation = meshOperation.value;
            const values = meshFields.map(input => input.valueAsNumber * (operation === "Move" ? unitScale() : 1));
            const neutral = operation === "Scale" ? 1 : 0;
            if (values.every(value => Math.abs(value) <= 10000 && (neutral === 0 || value > 0)) &&
                values.some(value => value !== neutral)) {
                const ids = selectedMeshVertices();
                const vertices = transformEditableVertices(meshTopology.vertices,ids,operation,values);
                draft = { vertices,operation,values,ids };
            }
        }
        setMeshDraft(draft);
    }
    function selectedMeshVertices() {
        return meshKind === "Vertex" ? new Set(meshSelection) :
            new Set([...meshSelection].flatMap(id => meshElements()[id]));
    }
    function setMeshDraft(draft) {
        if (draft) {
            const faces = draft.caps ? meshTopology.faces.concat(draft.caps) : meshTopology.faces;
            const triangles = faces.map(face => face.map(id => meshWorldPoint(draft.vertices[id])));
            const data = meshBuffer(triangles,modelCenter,modelRadius);
            let radius = 0;
            for (let i = 0; i < data.length; i += 6)
                radius = Math.max(radius,Math.hypot(data[i],data[i+1],data[i+2]));
            gl.bindBuffer(gl.ARRAY_BUFFER,meshSurfaceBuffer);
            gl.bufferData(gl.ARRAY_BUFFER,data,gl.DYNAMIC_DRAW);
            meshDraft = { ...draft,radius };
            if (draft.operation === "Smooth Brush")
                Object.assign(meshDraft,{ triangles,bounds:meshBounds(triangles) });
        } else if (meshDraft) meshDraft = null;
        else return;
        uploadMeshWire();
        uploadMeshSelection();
        byId("mesh-apply").disabled = !meshDraft;
        byId("mesh-cancel-preview").hidden = !meshDraft;
        redraw();
    }
    function changeMeshSelection() {
        stopMeshDrag();
        resetMeshFields();
        updateMeshDraft();
        uploadMeshSelection();
        refreshModeling();
        describeMeshSelection();
        redraw();
    }
    function selectMeshElement(x,y,pointer,bounds,frame,event) {
        const hit = pickScenePoint(x,y,frame,"solids");
        if (hit && hit.index !== selected) {
            selectPart(hit.index);
            describeMeshSelection();
            return;
        }
        if (!meshTopology) return;
        // The pending surface has different pick coordinates. Escape restores
        // the committed surface before selecting more elements.
        if (meshDraft) return;
        const toggle = event.shiftKey || event.ctrlKey || event.metaKey;
        let id;
        const fit = viewportScale(bounds.width,bounds.height);
        const tolerance = event.pointerType === "touch" ? 12 : 8;
        const nearHits = [hit];
        if (meshKind !== "Face" && !hit) {
            for (const [dx,dy] of [[-1,0],[1,0],[0,-1],[0,1]])
                nearHits.push(pickScenePoint(x+dx*tolerance/fit,y+dy*tolerance/fit,frame,"solids"));
        }
        const projectPoint = screenProjector(frame,bounds.width,bounds.height);
        const first = partRanges[selected][0];
        let distance = tolerance;
        for (const candidate of nearHits) {
            if (!candidate || candidate.index !== selected) continue;
            const face = candidate.i-first;
            if (meshKind === "Face") { id = face; break; }
            const candidates = meshKind === "Vertex" ? meshTopology.faces[face] : meshTopology.faceEdges[face];
            const screen = id => projectPoint(meshWorldPoint(meshTopology.vertices[id]));
            for (const element of candidates) {
                let nearest;
                if (meshKind === "Vertex") nearest = screen(element);
                else {
                    const [a,b] = meshTopology.edges[element].map(screen);
                    const [dx,dy] = subtract(b,a);
                    const [px,py] = subtract(pointer,a);
                    const length = dx*dx+dy*dy;
                    const t = length ? Math.max(0,Math.min(1,(px*dx+py*dy)/length)) : 0;
                    nearest = [a[0]+t*dx,a[1]+t*dy];
                }
                const gap = Math.hypot(...subtract(nearest,pointer));
                if (gap < distance) { distance = gap; id = element; }
            }
        }
        if (!toggle) meshSelection.clear();
        if (id !== undefined) {
            if (toggle && meshSelection.has(id)) meshSelection.delete(id);
            else meshSelection.add(id);
        }
        changeMeshSelection();
    }
    for (const button of meshSelectButtons) button.onclick = () => {
        if (meshDraft && meshBrush) {
            status.textContent = "Apply or cancel the brush preview before changing the selection.";
            return;
        }
        setMeshBrush(null);
        meshKind = button.dataset.meshSelect;
        meshSelection.clear();
        changeMeshSelection();
    };
    byId("mesh-select-all").onclick = () => {
        if (!meshTopology) return;
        if (meshDraft && meshBrush) {
            status.textContent = "Apply or cancel the brush preview before changing the selection.";
            return;
        }
        setMeshBrush(null);
        meshElements().forEach((_,i) => meshSelection.add(i));
        changeMeshSelection();
    };
    byId("mesh-copy").onclick = () => {
        const source = project.Parts[selected];
        try {
            const Part = meshBody(source.Name + " · Mesh",transformMesh(solidMesh(source),point => point));
            if (commitFeature("mesh-copy","Make Mesh Copy",{ Target:source.WebFeatureId,Part },parts => parts.length-1))
                describeMeshSelection();
        } catch (error) { status.textContent = error.message; }
    };
    meshOperation.onchange = () => { stopMeshDrag(); setMeshBrush(null); resetMeshFields(); updateMeshDraft(); };
    let pendingMeshPreview = 0;
    function queueMeshPreview() {
        if (!pendingMeshPreview) pendingMeshPreview = requestAnimationFrame(flushMeshPreview);
    }
    function flushMeshPreview() {
        cancelAnimationFrame(pendingMeshPreview);
        pendingMeshPreview = 0;
        setMeshBrush(null);
        updateMeshDraft();
    }
    function cancelMeshPreview() {
        stopMeshDrag();
        setMeshBrush(null);
        resetMeshFields();
        flushMeshPreview();
        describeMeshSelection();
    }
    byId("mesh-cancel-preview").onclick = cancelMeshPreview;
    function setMeshBrush(tool) {
        endMeshStroke();
        meshBrush = tool;
        meshSmoothButton.setAttribute("aria-pressed",tool === "smooth");
        meshFillButton.setAttribute("aria-pressed",tool === "fill");
        byId("mesh-brush-options").hidden = !tool;
        canvas.classList.toggle("mesh-brush-ready",!!tool);
        meshBrushCursor.dataset.tool = tool ?? "";
        meshBrushCursor.hidden = true;
        const transforming = !tool && !!meshSelection.size;
        meshFields.forEach(input => { input.disabled = !transforming; });
        meshOperation.disabled = !!tool || !meshTopology;
        meshDragButton.disabled = !transforming;
    }
    for (const [button,tool] of [[meshSmoothButton,"smooth"],[meshFillButton,"fill"]]) button.onclick = () => {
        if (pendingMeshPreview) flushMeshPreview();
        if (meshDraft) {
            status.textContent = "Apply or cancel the current preview before changing tools.";
            return;
        }
        stopMeshDrag();
        setMeshBrush(meshBrush === tool ? null : tool);
        if (!meshBrush) { describeMeshSelection(); return; }
        status.textContent = tool === "smooth" ? "Press or drag over the mesh to smooth under the brush." :
            "Brush over an open rim to preview its patch.";
    };
    function showMeshBrushCursor(pointer) {
        meshBrushCursor.hidden = !meshBrush || !pointer;
        if (meshBrushCursor.hidden) return;
        const circle = meshBrushCursor.firstElementChild;
        circle.setAttribute("cx",pointer[0]);
        circle.setAttribute("cy",pointer[1]);
        circle.setAttribute("r",meshBrushSize.valueAsNumber);
    }
    meshBrushSize.oninput = () => meshBrushCursor.firstElementChild.setAttribute("r",meshBrushSize.valueAsNumber);
    function nearestOpenRim(pointer,frame,bounds,fit) {
        const projectPoint = screenProjector(frame,bounds.width,bounds.height);
        const candidates = [];
        for (const id of meshBoundary) {
            if (meshDraft?.rimEdges?.has(id)) continue;
            const [a,b] = meshTopology.edges[id].map(id => meshWorldPoint(meshTopology.vertices[id]));
            const [p,q] = [projectPoint(a),projectPoint(b)];
            const [dx,dy] = subtract(q,p), [px,py] = subtract(pointer,p);
            const length = dx*dx+dy*dy;
            const t = length ? Math.max(0,Math.min(1,(px*dx+py*dy)/length)) : 0;
            const x = p[0]+dx*t, y = p[1]+dy*t;
            const gap = Math.hypot(pointer[0]-x,pointer[1]-y);
            if (gap > meshBrushSize.valueAsNumber) continue;
            const world = a.map((value,axis) => value+(b[axis]-value)*t);
            const depth = dot(frame.rows[2],subtract(world,frame.target))/modelRadius;
            candidates.push({ id,gap,depth,x,y });
        }
        candidates.sort((a,b) => a.gap-b.gap || a.depth-b.depth);
        for (const { id,depth,x,y } of candidates.slice(0,8)) {
            if (!pickScenePoint((2*x-bounds.width)/fit,(bounds.height-2*y)/fit,frame,"solids",depth-1e-7))
                return id;
        }
    }
    function paintMeshStroke() {
        const stroke = meshStroke;
        if (!stroke) return;
        stroke.painted = true;
        const frame = cameraFrame(), bounds = canvas.getBoundingClientRect();
        const fit = viewportScale(bounds.width,bounds.height);
        const radius = meshBrushSize.valueAsNumber;
        const delta = subtract(stroke.pointer,stroke.last);
        const count = Math.max(1,Math.min(4,Math.ceil(Math.hypot(...delta)/(radius*.55))));
        const points = Array.from({ length:count },(_,i) =>
            stroke.last.map((value,axis) => value+delta[axis]*(i+1)/count));
        stroke.last = stroke.pointer;
        if (meshBrush === "fill") {
            for (const pointer of points) {
                const rim = nearestOpenRim(pointer,frame,bounds,fit);
                if (rim === undefined) continue;
                try {
                    const ids = new Set([...(meshDraft?.ids ?? []),rim]);
                    const { caps,holes,rimEdges } = fillEditableMeshHoles(meshTopology,ids,extrudeProfile);
                    if (caps.length+model.length > sceneTriangleLimit) throw new Error("The patch exceeds the project’s triangle limit.");
                    setMeshDraft({ vertices:meshTopology.vertices,operation:"Fill Hole",values:[],ids,caps,rimEdges });
                    status.textContent = `Previewing ${holes} filled ${holes === 1 ? "opening" : "openings"}. Click Apply.`;
                } catch (error) { status.textContent = error.message; }
            }
            return;
        }
        let vertices = meshDraft?.vertices ?? meshTopology.vertices;
        const before = vertices;
        for (const [x,y] of points) {
            const hit = pickScenePoint((2*x-bounds.width)/fit,(bounds.height-2*y)/fit,frame,"solids",Infinity,meshDraft);
            if (hit?.index !== selected) continue;
            const center = subtract(hit.point,[meshPart.X,meshPart.Y,meshPart.Z]);
            const face = meshTopology.faces[hit.i-partRanges[selected][0]];
            vertices = smoothEditableMeshBrush(meshBrushAdjacency,vertices,face,center,
                radius*2*modelRadius/fit,stroke.mask);
        }
        if (vertices === before) return;
        setMeshDraft({ vertices,operation:"Smooth Brush" });
        status.textContent = "Smoothing preview. Keep brushing or click Apply.";
    }
    function beginMeshStroke(event) {
        const bounds = canvas.getBoundingClientRect();
        const point = [event.clientX-bounds.left,event.clientY-bounds.top];
        if (meshBrush === "smooth") meshBrushAdjacency ??= editableMeshAdjacency(meshTopology);
        const touch = event.pointerType === "touch";
        const stroke = { id:event.pointerId,pointer:point,last:point,before:meshDraft,
            mask:meshSelection.size ? selectedMeshVertices() : null };
        meshStroke = stroke;
        showMeshBrushCursor(point);
        if (!touch) paintMeshStroke();
        stroke.timer = setInterval(paintMeshStroke,90);
    }
    function endMeshStroke(cancel = false) {
        if (!meshStroke) return;
        const stroke = meshStroke;
        meshStroke = null;
        clearInterval(stroke.timer);
        if (cancel && stroke.before !== meshDraft) setMeshDraft(stroke.before);
    }
    canvas.addEventListener("pointermove",event => {
        if (!meshBrush || !event.isPrimary) return;
        const bounds = canvas.getBoundingClientRect();
        const point = [event.clientX-bounds.left,event.clientY-bounds.top];
        if (meshStroke?.id === event.pointerId) meshStroke.pointer = point;
        showMeshBrushCursor(pointers.size < 2 && !spaceHeld && !panEnabled && !(event.buttons & 4) ? point : null);
    });
    canvas.addEventListener("pointerleave",() => showMeshBrushCursor(null));
    window.addEventListener("blur",() => { endMeshStroke(); showMeshBrushCursor(null); });
    meshFields.forEach(input => {
        input.oninput = queueMeshPreview;
        input.onchange = flushMeshPreview;
    });
    function stopMeshDrag() {
        const id = meshDrag?.id;
        meshDrag = null;
        meshDragArmed = false;
        meshDragButton.setAttribute("aria-pressed",false);
        canvas.classList.remove("mesh-drag-ready");
        if (id !== undefined && canvas.hasPointerCapture(id)) canvas.releasePointerCapture(id);
    }
    meshDragButton.onclick = () => {
        if (meshDragArmed) { stopMeshDrag(); describeMeshSelection(); return; }
        meshOperation.value = "Move";
        resetMeshFields();
        flushMeshPreview();
        meshDragArmed = true;
        canvas.classList.add("mesh-drag-ready");
        meshDragButton.setAttribute("aria-pressed",true);
        status.textContent = "Drag in the viewport to move the selection, then click Apply.";
    };
    canvas.addEventListener("pointerdown",event => {
        if (!meshDragArmed || meshDrag || !event.isPrimary || event.button !== 0 || event.altKey || spaceHeld || panEnabled) return;
        const [right,up] = cameraFrame().rows;
        const scale = viewportScale(canvas.clientWidth,canvas.clientHeight)/(2*modelRadius);
        meshDrag = { id:event.pointerId,x:event.clientX,y:event.clientY,right,up,scale };
        canvas.setPointerCapture(event.pointerId);
        tapStart = null;
        event.preventDefault();
        event.stopImmediatePropagation();
    });
    canvas.addEventListener("pointermove",event => {
        if (meshDrag?.id !== event.pointerId) return;
        const { x,y,right,up,scale } = meshDrag;
        const dx = (event.clientX-x)/scale, dy = (y-event.clientY)/scale;
        meshFields.forEach((input,i) => writeLength(input,dx*right[i]+dy*up[i]));
        queueMeshPreview();
    });
    for (const type of ["pointerup","pointercancel","lostpointercapture"]) canvas.addEventListener(type,event => {
        if (meshDrag?.id !== event.pointerId) return;
        stopMeshDrag();
        if (type !== "pointerup") resetMeshFields();
        flushMeshPreview();
        if (meshDraft) status.textContent = "Click Apply to keep the move, or press Esc to cancel.";
        else describeMeshSelection();
    });
    byId("mesh-transform").onsubmit = event => {
        event.preventDefault();
        if (pendingMeshPreview) flushMeshPreview();
        if (!meshDraft || !meshPart) return;
        endMeshStroke();
        const { operation:Operation,values:Values,ids } = meshDraft;
        const action = Operation === "Fill Hole" ? "Fill Mesh Hole" :
            Operation === "Smooth Brush" ? "Smooth Mesh" : Operation + " Mesh Selection";
        const args = { Target:meshPart.WebFeatureId,Operation,Input:featureFingerprint([meshPart.Mesh]) };
        if (Operation === "Smooth Brush") {
            args.Coordinates = meshDraft.vertices.flatMap((point,id) =>
                point.some((value,axis) => value !== meshTopology.vertices[id][axis]) ? [[id,...point]] : []);
            if (!args.Coordinates.length) { cancelMeshPreview(); return; }
        } else {
            args.Values = Values;
            args.Ids = Operation !== "Fill Hole" && ids.size === meshTopology.vertices.length ? null : [...ids];
        }
        const brush = meshBrush;
        if (commitFeature("mesh-transform",action,args,selected)) {
            if (brush && meshTopology) setMeshBrush(brush);
            status.textContent = action + " applied.";
        }
    };
    byId("mesh-undo").onclick = () => { stepHistory(undo,redo); describeMeshSelection(); };
    byId("mesh-redo").onclick = () => { stepHistory(redo,undo); describeMeshSelection(); };
    function canShell(part) {
        return part && !part.Hidden && (part.Kind === "Mesh" || ["Box","Cylinder"].includes(part.Kind) &&
            !part.Bevel && !part.BevelCuts && !part.Holes && !part.Threads);
    }
    function solidMesh(part) {
        const mesh = parseProject({ Parts: [part] }).triangles;
        if (!mesh.length) throw new Error("The selected body has no supported solid geometry.");
        return mesh;
    }
    function meshBody(name, triangles) {
        return { Kind: "Mesh", Name: name, X: 0, Y: 0, Z: 0, Width: 0, Depth: 0, Height: 0,
            Mesh: { Triangles: triangles } };
    }
    function transformMesh(mesh, transform, reverse = false, shareVertices = false) {
        const shared = shareVertices ? new WeakMap() : null;
        const point = vertex => {
            const previous = shared?.get(vertex);
            if (previous) return previous;
            const [X,Y,Z] = transform(vertex);
            const result = { X,Y,Z };
            shared?.set(vertex,result);
            return result;
        };
        const triangles = mesh.map(([a,b,c]) => ({ A: point(a), B: point(reverse ? c : b), C: point(reverse ? b : c) }));
        if (shared) sharedMeshVertices.add(triangles);
        return triangles;
    }
    const meshVectors = triangles => triangles.map(({ A, B, C }) => [A, B, C].map(({ X,Y,Z }) => [X,Y,Z]));
    function sweepSketchReference(part,index) {
        return { Target:part.WebFeatureId,Index:index,Key:part.SketchControls?.[index]?.Key,
            Loop:part.LoopProfiles?.find(item => item.Profile === index)?.Signature };
    }
    function sweepSketchInput(parts,ref,rail) {
        const part = parts[featureIndex(parts,ref.Target)], closed = sketchProfiles(part);
        let index = ref.Index;
        if (ref.Key) index = part.SketchControls?.findIndex(item => item?.Key === ref.Key) ?? -1;
        else if (ref.Loop) index = part.LoopProfiles?.find(item => JSON.stringify(item.Signature) === JSON.stringify(ref.Loop))?.Profile ?? -1;
        const outline = rail ? part.OpenPaths?.[index-closed.length] : isSketchRegion(part,index) ? closed[index] : null;
        if (!outline) {
            const field = rail ? "Rail" : "Profile";
            const choices = rail ? (part.OpenPaths ?? []).map((path,i) => ({ index:closed.length+i,
                label:`${part.Name} · Path ${i+1}`,paths:[path.map(({X,Y}) => [X,Y])] })) : referenceRegionChoices(part);
            throw new MissingSketchReference(rail ? "The selected sweep path is missing or closed." :
                "The selected sweep profile is missing.",choices,(step,choice) => ({ ...step,
                Args:{ ...step.Args,[field]:sweepSketchReference(part,choice.index) }
            }));
        }
        return { ...part,Profile:rail ? null : outline,AdditionalProfiles:null,OpenPaths:rail ? [outline] : null,
            Constraints:null,Dimensions:null };
    }
    function selectPart(index,drawing = -1, toggle = false) {
        selectedElements.clear();
        extrudeFace = selectedDetail = null;
        if (toggle) {
            if (!selectedParts.size && selected >= 0) selectedParts.add(selected);
            if (selectedParts.has(index)) selectedParts.delete(index);
            else selectedParts.add(index);
            selected = selectedParts.has(index) ? index : [...selectedParts].at(-1) ?? -1;
            selectedDrawing = -1;
        } else {
            selectedParts.clear();
            selected = index;
            selectedDrawing = drawing;
        }
        showWholeObjectReadout();
        refreshParts();
    }
    function selectionKey(index,profile,detail = null) {
        if (profile >= 0) return index + ":profile:" + profile;
        const key = values => values.map(value => Math.round(value*1e5)).join(",");
        if (detail.kind === "Corner") return index + ":corner:" + key(detail.point);
        if (detail.kind === "Face") return index + ":face:" + key(worldPoint(detail.face.Center)) +
            ":" + key(worldPoint(detail.face.Frame.Horizontal)) + ":" + key(worldPoint(detail.face.Frame.Vertical));
        const edges = detail.edges.map(edge => edge.map(key).sort().join("/")).sort();
        return index + ":edge:" + edges.join(";");
    }
    function toggleElement(index,profile,detail) {
        if (!selectedElements.size && selected >= 0 && (selectedDrawing >= 0 || selectedDetail)) {
            selectedElements.set(selectionKey(selected,selectedDrawing,selectedDetail),
                { index:selected,profile:selectedDrawing,detail:selectedDetail });
        }
        const key = selectionKey(index,profile,detail);
        if (selectedElements.has(key)) selectedElements.delete(key);
        else selectedElements.set(key,{ index,profile,detail });
        finishElementSelection();
    }
    function finishElementSelection() {
        const active = [...selectedElements.values()].at(-1);
        selectedParts.clear();
        selected = active?.index ?? -1;
        selectedDrawing = active?.profile ?? -1;
        selectedDetail = active?.detail ?? null;
        extrudeFace = null;
        setSelectionReadout(null);
        status.textContent = selectedElements.size ? `${selectedElements.size} elements selected.` : "Selection cleared.";
        refreshParts();
    }
    function extrudeSketch(parts, sketchIndex, distance, operation, bodyIndex = -1, profileIndex = -1) {
        if (!["add", "cut", "merge"].includes(operation) || !Number.isFinite(distance) ||
            Math.abs(distance) < 0.01 || Math.abs(distance) > 10000)
            throw new Error("Choose Add, Cut, or Merge and a signed distance of 0.01–10,000 mm.");
        const source = parts[sketchIndex];
        const profiles = sketchProfiles(source);
        const link = source.SketchId ?? crypto.randomUUID();
        const prisms = profiles.flatMap((Profile, index) => {
            if (!isSketchRegion(source,index) || profileIndex >= 0 && index !== profileIndex) return [];
            const prism = { Kind: "Extrusion", Name: `Extrusion ${parts.length + index + 1}`,
                X: source.X, Y: source.Y, Z: source.Z, Width: 0, Depth: 0, Height: Math.abs(distance),
                Profile, SketchId: link, SketchProfileIndex: index, Plane: source.Plane, FaceFrame: source.FaceFrame };
            if (source.SketchRegions?.[index]?.Holes?.length)
                return { ...meshBody(prism.Name,transformMesh(extrusionTriangles(source,index,distance),point => point)),
                    SketchId:link,SketchProfileIndex:index };
            if (distance > 0) return prism;
            const [X,Y,Z] = modelPoint(source, [0,0,distance]);
            return { ...meshBody(prism.Name, transformMesh(solidMesh({ ...prism, X,Y,Z }), point => point)),
                SketchId:link,SketchProfileIndex:index };
        });
        if (operation === "add") {
            parts[sketchIndex] = { ...source, SketchId: link, Hidden: source.Hidden ||
                (!source.OpenPaths?.length && (profileIndex < 0 || sketchRegionIndices(source).length === 1)) };
            if (bodyIndex >= 0) {
                if (!booleanEngine) throw new Error("The solid modeling engine is still loading.");
                const body = parts[bodyIndex];
                let vertices = solidMesh(body), triangles;
                for (const prism of prisms) {
                    triangles = booleanEngine.applyExtrusion(vertices, solidMesh(prism), "merge");
                    if (!triangles?.length) throw new Error("The extrusion must connect to the selected body.");
                    vertices = meshVectors(triangles);
                }
                parts[bodyIndex] = { ...meshBody(body.Name,triangles),WebFeatureId:body.WebFeatureId };
                return parts;
            }
            return [...parts, ...prisms];
        }
        return applyExtrusionTools(parts,prisms.map(solidMesh),operation);
    }
    function applyExtrusionTools(parts,profilesToApply,operation) {
        if (operation !== "cut" && operation !== "merge") throw new Error("Choose Cut or Merge.");
        if (!booleanEngine) throw new Error("The solid modeling engine is still loading.");
        if (operation === "cut") {
            let changed = false;
            const result = parts.flatMap(part => {
                if (part.Hidden || part.Kind === "Sketch") return [part];
                let replacement = null;
                for (const tool of profilesToApply) {
                    if (replacement?.length === 0) break;
                    const cut = booleanEngine.applyExtrusion(replacement ? meshVectors(replacement) : solidMesh(part), tool, "cut");
                    if (cut !== null) replacement = cut;
                }
                if (replacement === null) return [part];
                changed = true;
                return replacement.length ? [{ ...meshBody(part.Name,replacement),WebFeatureId:part.WebFeatureId }] : [];
            });
            if (!changed) throw new Error("The extrusion does not cut any visible solid.");
            return result;
        }
        const result = [...parts];
        let merged = false;
        for (const tool of profilesToApply) {
            let vertices = tool, triangles = null, name = "Extrusion";
            for (let i = 0; i < result.length; i++) {
                const part = result[i];
                if (part.Hidden || part.Kind === "Sketch") continue;
                const joined = booleanEngine.applyExtrusion(solidMesh(part), vertices, "merge");
                if (joined === null) continue;
                name = triangles ? name : part.Name;
                triangles = joined;
                vertices = meshVectors(joined);
                result.splice(i, 1);
                i = -1;
            }
            if (triangles) merged = true;
            result.push(meshBody(name, triangles ?? transformMesh(vertices, point => point)));
        }
        if (!merged) throw new Error("The extrusion does not join any visible solid.");
        return result;
    }
    byId("mirror-body").onclick = () => {
        const answer = promptLengths("Mirror plane and position (mm): XY, XZ, or YZ", "YZ, 0",[1]);
        if (answer === null) return;
        const [plane, distance, ...extra] = answer.toUpperCase().split(",").map(value => value.trim());
        const axis = new Map([["XY",2],["XZ",1],["YZ",0]]).get(plane);
        const offset = Number(distance);
        if (axis === undefined || !distance || extra.length || !Number.isFinite(offset)) {
            status.textContent = "Choose a plane and a numeric position.";
            return;
        }
        try {
            const part = project.Parts[selected];
            commitFeature("mirror","Mirror · " + part.Name,
                { Target:part.WebFeatureId,Axis:axis,Position:offset },project.Parts.length);
        } catch (error) { status.textContent = error.message; }
    };
    byId("circular-pattern").onclick = () => {
        const answer = promptLengths("Copies, angle between copies (degrees), center X, center Y (mm)", "3, 90, 0, 0",[2,3]);
        if (answer === null) return;
        const values = answer.split(",").map(Number);
        const [count, angle, cx, cy] = values;
        if (values.length !== 4 || !values.every(Number.isFinite) ||
            !Number.isInteger(count) || count < 1 || count > 40 || !angle || Math.abs(angle)*count >= 360) {
            status.textContent = "Enter 1–40 copies and a nonzero spacing spanning less than 360°.";
            return;
        }
        try {
            const part = project.Parts[selected];
            commitFeature("circular-pattern","Circular pattern · " + part.Name,
                { Target:part.WebFeatureId,Count:count,Angle:angle,U:cx,V:cy },selected);
        } catch (error) { status.textContent = error.message; }
    };
    byId("hole-pattern").onclick = () => {
        const body = project.Parts[selected];
        if (!body?.Holes?.length) return;
        byId("part-menu").hidden = true;
        const answer = promptLengths("Hole number, instances, total angle (°), center U and V (mm)", "1, 4, 360, 0, 0",[3,4]);
        if (answer === null) return;
        const fields = answer.split(",").map(Number);
        const [number,count,angle,u,v] = fields;
        if (fields.length !== 5 || !fields.every(Number.isFinite)) {
            status.textContent = "Enter five numeric values.";
            return;
        }
        try {
            if (commitFeature("hole-pattern","Hole pattern · " + body.Name,
                { Target:body.WebFeatureId,Number:number,Count:count,Angle:angle,U:u,V:v },selected,17))
                status.textContent = `Added ${count-1} patterned holes.`;
        } catch (error) { status.textContent = error.message; }
    };
    function patternHoles(body,{ Number:number,Count:count,Angle:angle,U:u,V:v }) {
        const hole = body.Holes?.[number-1];
        if (!Number.isInteger(number) || !hole || !Number.isInteger(count) || count < 2 || count > 64 ||
            !(angle >= .1 && angle <= 360))
            throw new Error("Choose an existing hole, 2–64 instances, and an angle up to 360°.");
        const x = hole.Center.X-u, y = hole.Center.Y-v;
        if (Math.hypot(x,y) < 1e-6) throw new Error("Move the pattern center away from the original hole.");
        const radians = angle*Math.PI/180/(angle === 360 ? count : count-1);
        const holes = Array.from({length:count-1},(_,i) => {
            const a = radians*(i+1), c = Math.cos(a), s = Math.sin(a);
            return { ...hole, Center:{ X:u+x*c-y*s, Y:v+x*s+y*c } };
        });
        const thread = body.Threads?.find(item => item.Surface === number-1);
        const result = { ...body,Holes:[...body.Holes,...holes],Threads:thread ?
            [...body.Threads,...holes.map((_,i) => ({ ...thread, Surface:body.Holes.length+i }))] : body.Threads };
        solidMesh(result);
        return result;
    }
    byId("split-body").onclick = () => {
        const input = promptLengths("Split plane and position (mm): XY, XZ, or YZ", "XY, 5",[1]);
        if (input === null) return;
        const [plane, distance, ...extra] = input.toUpperCase().split(",").map(value => value.trim());
        const axis = new Map([["XY",[0,0,1]],["XZ",[0,1,0]],["YZ",[1,0,0]]]).get(plane);
        if (!axis || !distance || extra.length || !Number.isFinite(Number(distance))) {
            status.textContent = "Choose a plane and a numeric position.";
            return;
        }
        try {
            const stock = project.Parts[selected];
            if (commitFeature("split","Split · " + stock.Name,
                { Target:stock.WebFeatureId,Axis:axis,Position:Number(distance) },selected))
                status.textContent = "Body split into two pieces.";
        } catch (error) { status.textContent = error.message; }
    };
    byId("scale-body").onclick = () => {
        const input = prompt("Scale factors X, Y, Z", "1, 1, 1");
        if (input === null) return;
        const factors = input.split(",").map(Number);
        if (factors.length !== 3 || !factors.every(value => value >= 0.001 && value <= 1000)) {
            status.textContent = "Enter three scale factors between 0.001 and 1000.";
            return;
        }
        try {
            const part = project.Parts[selected];
            commitFeature("scale","Scale · " + part.Name,{ Target:part.WebFeatureId,Factors:factors },selected);
        } catch (error) { status.textContent = error.message; }
    };
    function applyBoolean(stock, tool, operation) {
        try {
            if (commitFeature("combine","Combine · " + { add:"Join",subtract:"Cut",intersect:"Intersect" }[operation],
                { Target:stock.WebFeatureId,Tool:tool.WebFeatureId,Operation:operation },
                parts => parts.findIndex(part => part.WebFeatureId === stock.WebFeatureId)))
                status.textContent = "Solid operation applied.";
        } catch (error) { status.textContent = error.message || "The selected meshes must be closed solids."; }
    }
    byId("combine").onclick = () => {
        const stock = project.Parts[selected];
        const tools = project.Parts.filter(part => part !== stock && !part.Hidden && part.Kind !== "Sketch");
        const selection = prompt("Choose a tool body by number:\n" + tools.map((part,i) => `${i+1}. ${part.Name}`).join("\n"), "1");
        if (selection === null) return;
        const tool = tools[Number(selection)-1];
        if (!tool) { status.textContent = "Choose an available body number."; return; }
        const operation = prompt("Operation: Join, Cut, or Intersect", "Join")?.trim().toLowerCase();
        if (!operation) return;
        const method = new Map([["join","add"],["cut","subtract"],["intersect","intersect"]]).get(operation);
        if (!method) { status.textContent = "Choose Join, Cut, or Intersect."; return; }
        applyBoolean(stock, tool, method);
    };
    byId("shell").onclick = () => {
        const stock = project.Parts[selected];
        const face = stock.Kind === "Mesh" && selectedDetail?.kind === "Face" ? selectedDetail.face : null;
        const answer = promptLengths(stock.Kind !== "Mesh" ? "Wall thickness (mm)" :
            face ? "Wall thickness (mm) for a shell with the selected face open" :
                "Wall thickness (mm) for a closed shell. Select a flat face first to leave it open.", "2");
        if (answer === null) return;
        const thickness = Number(answer);
        if (!(thickness >= .01 && thickness <= 10000) || stock.Kind !== "Mesh" &&
            !(thickness < stock.Height && 2*thickness < stock.Width && (stock.Kind !== "Box" || 2*thickness < stock.Depth))) {
            status.textContent = "Reduce the wall thickness so the cavity fits.";
            return;
        }
        try {
            const anchor = face ? { Point:face.Point,Frame:face.Frame } : null;
            if (commitFeature("shell","Shell · " + stock.Name,{ Target:stock.WebFeatureId,Thickness:thickness,Anchor:anchor },selected))
                status.textContent = "Shell applied.";
        } catch (error) { status.textContent = error.message; }
    };
    function shellFace(face) {
        const key = ({ X,Y }) => X + "," + Y;
        const edges = new Map(face.Guide.map(([a,b]) => [key(a),[a,b]]));
        if (!edges.size || edges.size !== face.Guide.length) throw new Error("Choose a face with closed boundaries.");
        const loops = [];
        while (edges.size) {
            const first = edges.keys().next().value, loop = [];
            let next = first;
            while (edges.has(next)) {
                const [a,b] = edges.get(next);
                loop.push([a.X,a.Y]);
                edges.delete(next);
                next = key(b);
            }
            if (next !== first || loop.length < 3) throw new Error("Choose a face with closed boundaries.");
            loops.push(loop);
        }
        const u = worldPoint(face.Frame.Horizontal), v = worldPoint(face.Frame.Vertical);
        return { loops,u,v,origin:worldPoint(face.Center),
            normal:[u[1]*v[2]-u[2]*v[1],u[2]*v[0]-u[0]*v[2],u[0]*v[1]-u[1]*v[0]] };
    }
    const featureDialog = byId("feature-dialog");
    function makePopupDraggable(panel, container = null) {
        const title = panel.querySelector(".popup-title");
        panel.classList.add("draggable-popup");
        let x = 0, y = 0, drag = null;
        function move(nextX, nextY) {
            if (!panel.getClientRects().length) return;
            const rect = panel.getBoundingClientRect();
            const bounds = container?.getBoundingClientRect() ??
                { left: 0, top: 0, right: document.documentElement.clientWidth, bottom: document.documentElement.clientHeight };
            const clamp = (value, minimum, maximum) => Math.max(minimum, Math.min(value, maximum));
            x = clamp(nextX, x + bounds.left - rect.left, x + bounds.right - rect.right);
            y = clamp(nextY, y + bounds.top - rect.top, y + bounds.bottom - rect.bottom);
            panel.style.translate = `${x}px ${y}px`;
        }
        panel.addEventListener("pointerdown", event => {
            if (!event.isPrimary || event.button !== 0 ||
                event.target.closest("input, textarea, select, option, button, label, a, p, [contenteditable]")) return;
            drag = { id: event.pointerId, startX: event.clientX - x, startY: event.clientY - y };
            panel.setPointerCapture(event.pointerId);
            event.preventDefault();
        });
        panel.addEventListener("pointermove", event => {
            if (drag?.id === event.pointerId) move(event.clientX - drag.startX, event.clientY - drag.startY);
        });
        panel.addEventListener("lostpointercapture", () => { drag = null; });
        title.addEventListener("keydown", event => {
            const direction = { ArrowLeft: [-1,0], ArrowRight: [1,0], ArrowUp: [0,-1], ArrowDown: [0,1] }[event.key];
            if (!direction) return;
            event.preventDefault();
            const [dx,dy] = direction;
            move(x + 12*dx,y + 12*dy);
        });
        const clampToBounds = () => move(x,y);
        const observer = new ResizeObserver(clampToBounds);
        observer.observe(panel);
        if (container) observer.observe(container);
        window.addEventListener("resize", clampToBounds);
    }
    makePopupDraggable(featureDialog);
    const featureAmount = byId("feature-amount");
    const featureSurface = byId("feature-surface");
    const featureMetric = byId("feature-metric");
    function customThread() {
        const custom = featureMetric.value.trim().toLowerCase() === "custom";
        byId("feature-pitch-label").hidden = byId("feature-depth-label").hidden = !custom;
        return custom;
    }
    featureMetric.oninput = customThread;
    let activeFeature = null;
    const holeHandle = byId("hole-handle");
    let holeDrag = null;
    const worldPoint = ({ X,Y,Z }) => [X,Y,Z];
    function holeOpen() {
        return featureDialog.open && activeFeature?.tool === "hole";
    }
    function bevelOpen() {
        return featureDialog.open && activeFeature?.tool === "bevel";
    }
    function openFeature(tool) {
        const part = project.Parts[selected];
        if (!part) return;
        const detail = selectedDetail;
        let cylinders;
        if (tool === "thread" && part.Kind === "Mesh") {
            try { cylinders = meshThreadSurfaces(solidMesh(part)); }
            catch (error) { status.textContent = error.message; return; }
            if (!cylinders.length) {
                status.textContent = "Thread needs a circular rim with a cylindrical wall on this mesh.";
                return;
            }
        }
        if (tool === "hole" && !detail?.face) {
            status.textContent = "Select a flat face, then choose Hole.";
            return;
        }
        if (featureDialog.open) featureDialog.close();
        closeExtrude();
        const thread = tool === "thread";
        const labels = { bevel: "Size (mm)", hole: "Diameter (mm)", thread: "Length (mm, 0 for auto)" };
        const names = { bevel: "Bevel", hole: "Hole", thread: "Thread" };
        byId("feature-title").textContent = names[tool];
        byId("feature-amount-label").firstElementChild.textContent = labels[tool].replace("mm",units);
        writeLength(featureAmount,{ bevel:2, hole:5, thread:0 }[tool]);
        byId("feature-error").textContent = "";
        byId("apply-feature").disabled = false;
        byId("hole-hint").hidden = tool !== "hole";
        byId("feature-surface-label").hidden = byId("feature-metric-label").hidden = !thread;
        byId("feature-chamfer-label").hidden = !thread;
        byId("feature-chamfer").value = "0";
        byId("thread-options").hidden = !thread;
        byId("thread-left").checked = byId("thread-reverse").checked = false;
        byId("hole-options").hidden = tool !== "hole";
        byId("hole-type").value = "Straight";
        byId("hole-through").checked = true;
        writeLength(byId("hole-depth"),5);
        byId("hole-depth-label").hidden = byId("hole-seat-label").hidden = byId("hole-seat-size-label").hidden = true;
        byId("feature-bevel-style-label").hidden = tool !== "bevel";
        byId("feature-bevel-style").value = "Flat";
        byId("bevel-options").hidden = tool !== "bevel";
        byId("bevel-perimeter").checked = false;
        byId("bevel-perimeter").disabled = !detail?.face || detail.kind === "Face";
        byId("bevel-centered").checked = true;
        byId("bevel-angle").value = 45;
        featureMetric.value = "";
        customThread();
        if (thread) {
            const surfaces = cylinders ? cylinders.map((surface,i) => {
                const location = surface.center.map(value => shownLength(value,2)).join(", ");
                return new Option(`${surface.external ? "Outer wall" : "Bore"} · Ø ${shownLength(2*surface.radius,2)} ${units} · (${location})`,i);
            }) : (part.Holes ?? []).map((_, i) => new Option("Hole " + (i+1), i));
            if (part.Kind === "Cylinder" || part.Kind === "Tube" || part.Kind === "Extrusion" && part.Profile?.length >= 96)
                surfaces.push(new Option("Outer cylindrical surface", -1));
            if (part.Kind === "Tube") surfaces.push(new Option("Tube bore", -2));
            featureSurface.replaceChildren(...surfaces);
        }
        const point = tool === "hole" ? detail.face.Center : detail?.point ??
            (detail?.kind === "Edge" ? detail.edges[0][0].map((value,i) => (value+detail.edges[0][1][i])/2) : null);
        if (cylinders && detail?.face) {
            const anchor = Array.isArray(point) ? point : worldPoint(point ?? detail.face.Point);
            const score = surface => {
                const delta = subtract(anchor,surface.center), along = dot(delta,surface.axis);
                return Math.hypot(along,Math.hypot(...delta.map((value,i) => value-along*surface.axis[i]))-surface.radius);
            };
            featureSurface.selectedIndex = cylinders.reduce((best,surface,i) => score(surface) < score(cylinders[best]) ? i : best,0);
        }
        const asPoint = ([X,Y,Z]) => ({ X,Y,Z });
        activeFeature = { tool, part, detail, cylinders, index: selected, request: {
            Part: part, Kind: detail?.kind, Frame: detail?.face.Frame,
            Point: Array.isArray(point) ? asPoint(point) : point
        }};
        featureDialog.classList.toggle("with-preview", !thread);
        featureDialog.classList.toggle("hole-placement",tool === "hole");
        if (!thread) {
            featureDialog.show();
            byId("feature-title").focus({ preventScroll: true });
        } else {
            featureDialog.showModal();
            featureAmount.select();
        }
        if (tool === "hole") {
            for (const point of [detail.face.Center, detail.face.Point]) {
                activeFeature.request.Point = point;
                try {
                    writeLength(featureAmount,geometryEngine.holeDefaultDiameter(JSON.stringify(activeFeature.request)));
                    break;
                } catch {
                    activeFeature.request.Point = detail.face.Center;
                }
            }
        }
        const valid = updateFeaturePreview();
        if (!valid && tool === "bevel") {
            for (let amount = 1; amount >= 0.015625; amount /= 2) {
                writeLength(featureAmount,amount);
                if (updateFeaturePreview()) return;
            }
            writeLength(featureAmount,2);
            updateFeaturePreview();
        }
    }
    function bevelPreview(feature, amount, rounded) {
        const { request, detail, part } = feature;
        const perimeter = byId("bevel-perimeter").checked;
        const centered = byId("bevel-centered");
        centered.disabled = rounded;
        byId("bevel-angle-label").hidden = rounded || centered.checked;
        const angle = !rounded && !centered.checked ? byId("bevel-angle").valueAsNumber : null;
        if (angle !== null && !(angle >= 1 && angle <= 89)) throw new Error("Enter a bevel angle between 1° and 89°.");
        const target = { ...request, Kind:perimeter ? "Face" : request.Kind, BevelAngle:angle };
        feature.bevelRequest = target;
        try {
            return JSON.parse(geometryEngine.bevelPreview(JSON.stringify(target),amount,rounded));
        } catch (error) {
            if (!detail) throw new Error("Select an edge, face, or corner to bevel.");
            if (!booleanEngine) throw error;
            if (!feature.meshEdges || feature.meshPerimeter !== perimeter) {
                feature.meshEdges = booleanEngine.bevelEdges(
                    meshVectors(JSON.parse(geometryEngine.buildPart(JSON.stringify(part)))),
                    perimeter ? worldFaceEdges(detail.face) : detail.edges ?? [],
                    !perimeter && detail.kind === "Corner" ? detail.point : null);
                feature.meshPerimeter = perimeter;
            }
            const data = booleanEngine.bevelMesh(feature.meshEdges,amount,rounded,angle ?? 45);
            const xyz = ([X,Y,Z]) => ({ X,Y,Z });
            feature.beveledMesh = data.triangles;
            return { Region:data.region, Origin:xyz(data.origin), End:xyz(data.end) };
        }
    }
    function meshHolePreview(feature, amount) {
        const { request,part,detail } = feature;
        const origin = worldPoint(request.Point);
        const u = worldPoint(request.Frame.Horizontal), v = worldPoint(request.Frame.Vertical);
        const normal = [u[1]*v[2]-u[2]*v[1],u[2]*v[0]-u[0]*v[2],u[0]*v[1]-u[1]*v[0]];
        feature.stockMesh ??= solidMesh(part);
        const bounds = feature.bounds ??= meshBounds(feature.stockMesh);
        const depth = request.Through ? Math.hypot(...subtract(bounds.max,bounds.min))+0.01 : request.Depth;
        const radius = amount/2;
        const seat = request.HoleType !== "Straight", opening = seat ? request.SeatDiameter/2 : radius;
        const planePoint = subtract(origin,worldPoint(detail.face.Center));
        const center = [dot(planePoint,u),dot(planePoint,v)];
        let inside = false, clearance = Infinity;
        for (const [a,b] of detail.face.Guide) {
            const [x,y] = center, dx = b.X-a.X, dy = b.Y-a.Y;
            if ((a.Y > y) !== (b.Y > y) && x < a.X + dx*(y-a.Y)/dy) inside = !inside;
            const length = dx*dx+dy*dy;
            if (!length) continue;
            const t = Math.max(0,Math.min(1,((x-a.X)*dx+(y-a.Y)*dy)/length));
            clearance = Math.min(clearance,Math.hypot(x-a.X-t*dx,y-a.Y-t*dy));
        }
        if (!inside || clearance < opening) throw new Error("Move the hole away from the edge or reduce its diameter.");
        const levels = [[-0.01,opening],[0,opening]];
        if (seat) {
            const angle = request.SeatSize;
            if (request.HoleType === "Countersink" && !(angle > 0 && angle < 180))
                throw new Error("Enter a countersink angle between 0° and 180°.");
            const seatDepth = request.HoleType === "Counterbore" ? request.SeatSize :
                (opening-radius)/Math.tan(angle*Math.PI/360);
            if (!(seatDepth < depth)) throw new Error("The seat must fit within the hole depth.");
            levels.push([seatDepth,opening]);
            if (request.HoleType === "Counterbore") levels.push([seatDepth,radius]);
            else levels.at(-1)[1] = radius;
        }
        levels.push([depth,radius]);
        const count = 96;
        const ring = ([z,r]) => Array.from({length:count},(_,i) => {
            const angle = i*2*Math.PI/count;
            return origin.map((value,axis) => value + r*(Math.cos(angle)*u[axis]+Math.sin(angle)*v[axis])-z*normal[axis]);
        });
        const rings = levels.map(ring), cutter = [];
        for (let i = 1; i < count-1; i++)
            cutter.push([rings[0][0],rings[0][i],rings[0][i+1]],[rings.at(-1)[0],rings.at(-1)[i+1],rings.at(-1)[i]]);
        for (let i = 1; i < rings.length; i++) {
            const a = rings[i-1], b = rings[i];
            for (let j = 0; j < count; j++) {
                const k = (j+1)%count;
                cutter.push([a[j],b[j],b[k]],[a[j],b[k],a[k]]);
            }
        }
        const region = booleanEngine.combine(feature.stockMesh,cutter,"intersect");
        if (!region.length) throw new Error("The hole must intersect a closed, watertight solid.");
        feature.editedMesh = booleanEngine.combine(feature.stockMesh,cutter,"subtract");
        if (!feature.editedMesh.length) throw new Error("The hole would remove the entire body.");
        const xyz = ([X,Y,Z]) => ({ X,Y,Z });
        const tip = request.Through ? meshVectors(region).reduce((max,triangle) =>
            Math.max(max,...triangle.map(point => dot(subtract(origin,point),normal))),0) : depth;
        return { Region:region, Origin:xyz(origin), End:xyz(origin.map((value,i) => value-tip*normal[i])) };
    }
    function replayPlanarFace(part,point,frame) {
        const u = worldPoint(frame.Horizontal), v = worldPoint(frame.Vertical);
        const normal = [u[1]*v[2]-u[2]*v[1],u[2]*v[0]-u[0]*v[2],u[0]*v[1]-u[1]*v[0]];
        const anchor = worldPoint(point), bounds = meshBounds(solidMesh(part));
        const beyond = dot(normal,subtract(normal.map((value,i) => value > 0 ? bounds.max[i] : bounds.min[i]),anchor))+1;
        const xyz = ([X,Y,Z]) => ({ X,Y,Z });
        const face = JSON.parse(geometryEngine.pickFace(JSON.stringify({ Part:part,
            Origin:xyz(anchor.map((value,i) => value+beyond*normal[i])),Direction:xyz(normal.map(value => -value)) })));
        if (face && dot(u,worldPoint(face.Frame.Horizontal))*dot(v,worldPoint(face.Frame.Vertical)) -
            dot(u,worldPoint(face.Frame.Vertical))*dot(v,worldPoint(face.Frame.Horizontal)) > .9999) return face;
        throw new Error("The recorded point no longer lies on the required face.");
    }
    function applyRecordedTool(type,part,args,stepId) {
        if (!geometryEngine) throw new Error("The geometry engine is still loading.");
        if (type === "thread") {
            const thread = (target,surface,reverse) => JSON.parse(geometryEngine.thread(JSON.stringify(target),surface,args.Metric,
                args.Amount,args.Pitch,args.Depth,args.Chamfer,args.Left,reverse));
            if (!args.MeshSurface) return thread(part,args.Surface,args.Reverse);
            if (!booleanEngine) throw new Error("The solid modeling engine is still loading.");
            const mesh = solidMesh(part), anchor = args.MeshSurface;
            const position = anchor.center.map((value,i) => value+[part.X,part.Y,part.Z][i]);
            const candidates = meshThreadSurfaces(mesh).filter(surface => {
                const d = subtract(surface.center,position), axial = dot(d,anchor.axis);
                return surface.external === anchor.external && dot(surface.axis,anchor.axis) > .9999 &&
                    Math.hypot(...d.map((value,i) => value-axial*anchor.axis[i])) < Math.max(.01,surface.radius*.005);
            });
            const score = surface => Math.hypot(...subtract(surface.center,position))+Math.abs(surface.radius-anchor.radius);
            const surface = candidates.sort((a,b) => score(a)-score(b))[0];
            if (!surface) throw new Error("The recorded cylindrical wall could not be found.");
            const diameter = 2*surface.radius;
            const stock = { Kind:surface.external ? "Cylinder" : "Tube",Name:"Thread dimensions",X:0,Y:0,Z:0,
                Width:surface.external ? diameter : Math.min(10000,diameter+Math.max(10,2*args.Chamfer+2*args.Depth)),
                Depth:diameter,Height:surface.length };
            const spec = thread(stock,surface.external ? -1 : -2,false).Threads[0];
            return meshBody(part.Name,booleanEngine.threadMesh(mesh,surface,{ ...spec,Reverse:args.Reverse }));
        }
        const request = { ...args.Request,Part:part };
        if (type === "hole") {
            const face = replayPlanarFace(part,request.Point,request.Frame);
            request.Point = face.Point;
            request.Frame = face.Frame;
            if (part.Kind !== "Mesh") return JSON.parse(geometryEngine.hole(JSON.stringify(request),args.Amount));
            if (!booleanEngine) throw new Error("The solid modeling engine is still loading.");
            const feature = { part,request,detail:{ face } };
            const { Origin } = meshHolePreview(feature,args.Amount);
            const offset = [part.X,part.Y,part.Z];
            const centers = (part.WebHoleCenters ?? []).map(center => ({ ...center,
                Point:center.Point.map((value,i) => value+offset[i]) }));
            const u = worldPoint(request.Frame.Horizontal), v = worldPoint(request.Frame.Vertical);
            const hole = { Id:stepId,Point:worldPoint(Origin),Through:request.Through,BoreRadius:args.Amount/2,
                Radius:(request.HoleType === "Straight" ? args.Amount : request.SeatDiameter)/2,
                Normal:[u[1]*v[2]-u[2]*v[1],u[2]*v[0]-u[0]*v[2],u[0]*v[1]-u[1]*v[0]] };
            return { ...meshBody(part.Name,feature.editedMesh),WebHoleCenters:[...centers,hole] };
        }
        if (type !== "bevel") throw new Error("Unsupported feature type.");
        try { return JSON.parse(geometryEngine.bevel(JSON.stringify(request),args.Amount,args.Rounded)); }
        catch (error) {
            if (!booleanEngine || !args.Detail) throw error;
            const { Detail:detail } = args;
            const edges = booleanEngine.bevelEdges(meshVectors(JSON.parse(geometryEngine.buildPart(JSON.stringify(part)))),
                detail.Edges,detail.Corner);
            return meshBody(part.Name,booleanEngine.bevelMesh(edges,args.Amount,args.Rounded,request.BevelAngle ?? 45).triangles);
        }
    }
    function updateFeaturePreview() {
        if (!featureDialog.open || activeFeature?.tool === "thread") return true;
        const errorText = byId("feature-error");
        errorText.textContent = "";
        extrusionPreview = null;
        try {
            const { tool, request } = activeFeature;
            activeFeature.beveledMesh = null;
            activeFeature.editedMesh = null;
            const amount = readLength(featureAmount);
            if (Number.isFinite(amount) && amount > 0) {
                if (tool === "hole") {
                    const type = byId("hole-type").value, through = byId("hole-through").checked;
                    const seat = type !== "Straight";
                    byId("hole-depth-label").hidden = through;
                    byId("hole-seat-label").hidden = byId("hole-seat-size-label").hidden = !seat;
                    byId("hole-seat-size-label").firstElementChild.textContent =
                        type === "Countersink" ? "Included angle (°)" : `Seat depth (${units})`;
                    const depth = readLength(byId("hole-depth"));
                    const diameter = readLength(byId("hole-seat-diameter"));
                    const size = (type === "Countersink" ? byId("hole-seat-size").valueAsNumber : readLength(byId("hole-seat-size")));
                    if (!through && !(depth >= 0.01)) throw new Error("Enter a positive hole depth.");
                    if (seat && (!(diameter > amount) || !(size >= 0.01)))
                        throw new Error("Enter a larger opening diameter and a positive seat depth or angle.");
                    Object.assign(request,{ Through:through, Depth:through ? 0 : depth,
                        HoleType:type, SeatDiameter:seat ? diameter : 0, SeatSize:seat ? size : 0 });
                }
                const data = tool === "bevel" ?
                    bevelPreview(activeFeature, amount, byId("feature-bevel-style").value === "Rounded") :
                    activeFeature.part.Kind === "Mesh" ? meshHolePreview(activeFeature,amount) :
                        JSON.parse(geometryEngine.holePreview(JSON.stringify(request),amount));
                setToolPreview(meshVectors(data.Region), worldPoint(data.Origin), worldPoint(data.End), true, tool === "bevel");
            }
        } catch (error) {
            errorText.textContent = error.message;
        }
        byId("apply-feature").disabled = !extrusionPreview;
        redraw();
        return !!extrusionPreview;
    }
    featureAmount.oninput = updateFeaturePreview;
    byId("feature-bevel-style").onchange = updateFeaturePreview;
    byId("bevel-options").oninput = updateFeaturePreview;
    byId("hole-options").oninput = event => {
        if (event.target.id === "hole-type") {
            byId("hole-seat-size").value = event.target.value === "Countersink" ? 90 : shownLength(2);
            writeLength(byId("hole-seat-diameter"),Math.max(0.02,readLength(featureAmount) * 1.5));
        }
        updateFeaturePreview();
    };
    featureDialog.onclose = () => {
        if (featureDialog.open) return;
        activeFeature = holeDrag = null;
        updateExtrudePreview();
    };
    holeHandle.addEventListener("pointerdown", event => {
        if (!holeOpen() || !event.isPrimary || event.button !== 0 || panEnabled || spaceHeld) return;
        if (featureDialog.contains(document.activeElement))
            byId("feature-title").focus({ preventScroll: true });
        const bounds = canvas.getBoundingClientRect();
        holeDrag = { id: event.pointerId, x: event.clientX-bounds.left-Number(holeHandle.getAttribute("cx")),
            y: event.clientY-bounds.top-Number(holeHandle.getAttribute("cy")),
            startX: event.clientX, startY: event.clientY, readyAt: performance.now()+250, moving: false };
        holeHandle.setPointerCapture(event.pointerId);
        event.preventDefault();
    });
    holeHandle.addEventListener("pointermove", event => {
        if (!holeOpen() || event.pointerId !== holeDrag?.id) return;
        if (!(event.buttons & 1)) { holeDrag = null; return; }
        if (!holeDrag.moving) {
            if (performance.now() < holeDrag.readyAt) {
                if (Math.hypot(event.clientX-holeDrag.startX,event.clientY-holeDrag.startY) > 7) holeDrag = null;
                return;
            }
            holeDrag.moving = true;
        }
        const bounds = canvas.getBoundingClientRect();
        const frame = cameraFrame();
        const [right,up,depth] = frame.rows;
        const scale = viewportScale(bounds.width,bounds.height)/(2*modelRadius);
        if (!scale) return;
        const x = (event.clientX-bounds.left-holeDrag.x-bounds.width/2)/scale;
        const y = (bounds.height/2-event.clientY+bounds.top+holeDrag.y)/scale;
        const point = frame.target.map((value,i) => value+x*right[i]+y*up[i]);
        const request = activeFeature.request;
        const u = worldPoint(request.Frame.Horizontal), v = worldPoint(request.Frame.Vertical);
        const normal = [u[1]*v[2]-u[2]*v[1],u[2]*v[0]-u[0]*v[2],u[0]*v[1]-u[1]*v[0]];
        const denominator = dot(normal,depth);
        if (Math.abs(denominator) < 0.02) return;
        const distance = dot(normal,subtract(worldPoint(request.Point),point))/denominator;
        const [X,Y,Z] = point.map((value,i) => value+distance*depth[i]);
        request.Point = { X,Y,Z };
        updateFeaturePreview();
    });
    for (const type of ["pointerup","pointercancel","lostpointercapture"])
        holeHandle.addEventListener(type, () => { holeDrag = null; });
    for (const tool of ["bevel","hole","thread"]) byId(tool).onclick = () => openFeature(tool);
    byId("cancel-feature").onclick = () => featureDialog.close();
    byId("feature-form").onsubmit = event => {
        event.preventDefault();
        if (byId("apply-feature").disabled) return;
        const { tool, part, index, request } = activeFeature;
        const amount = readLength(featureAmount);
        const errorText = byId("feature-error");
        try {
            if (project.Parts[index] !== part) throw new Error("The selected body changed. Reopen the tool.");
            const args = { Target:part.WebFeatureId,Amount:amount };
            if (tool === "thread") Object.assign(args,{ Surface:Number(featureSurface.value),
                Metric:customThread() ? "custom" : featureMetric.value,Pitch:readLength(byId("feature-pitch")),
                Depth:readLength(byId("feature-depth")),Chamfer:readLength(byId("feature-chamfer")),
                Left:byId("thread-left").checked,Reverse:byId("thread-reverse").checked });
            else {
                args.Request = { ...(activeFeature.bevelRequest ?? request),Part:undefined };
                if (tool === "bevel") {
                    const detail = activeFeature.detail;
                    const perimeter = byId("bevel-perimeter").checked;
                    args.Rounded = byId("feature-bevel-style").value === "Rounded";
                    if (detail) args.Detail = { Edges:perimeter ? worldFaceEdges(detail.face) : detail.edges ?? [],
                        Corner:!perimeter && detail.kind === "Corner" ? detail.point : null };
                }
            }
            if (tool === "thread" && activeFeature.cylinders) {
                const surface = activeFeature.cylinders[args.Surface];
                if (!surface) throw new Error("Select a cylindrical surface.");
                args.MeshSurface = { ...surface,center:subtract(surface.center,[part.X,part.Y,part.Z]) };
            }
            const version = tool === "thread" ? args.Chamfer > 0 ? 23 : 13 :
                tool === "hole" ? args.Request.HoleType === "Straight" ? 17 : 19 : 18;
            if (!commitFeature(tool,byId("feature-title").textContent + " · " + part.Name,args,index,version)) {
                errorText.textContent = status.textContent;
                return;
            }
            featureDialog.close();
            status.textContent = byId("feature-title").textContent + " applied to " + part.Name + ".";
        } catch (error) { errorText.textContent = error.message; }
    };
    modeling.onclick = event => {
        const tool = event.target.closest("[data-model-tool]")?.dataset.modelTool;
        if (!tool || !geometryEngine) return;
        modeling.closest("details").open = false;
        try {
            let sources = [], values = [];
            if (tool === "Loft") {
                sources = project.Parts.filter(part => part.Kind === "Sketch" && part.Profile && !part.Hidden);
                if (sources.length < 2) throw new Error("Show two or more closed sketches on parallel planes.");
                const guide = project.Parts[selected];
                if (guide?.Kind === "Sketch" && guide.OpenPaths?.length)
                    sources.push({ ...guide, Profile: null, AdditionalProfiles: null, Dimensions: null, Constraints: null });
            } else if (tool === "Rib" || tool === "Web") {
                const paths = project.Parts.flatMap(part => part.Hidden || part.Kind !== "Sketch" ? [] :
                    (part.OpenPaths ?? []).map(path => ({ ...part, Profile: null, AdditionalProfiles: null,
                        Constraints: null, Dimensions: null, OpenPaths: [path] })));
                if (paths.length < (tool === "Web" ? 2 : 1)) throw new Error("Show the open sketch paths to reinforce.");
                const answer = promptLengths(`Thickness and height (mm), then ${tool === "Web" ? "two or more path numbers" : "one path number"}\n` +
                    paths.map((part, index) => `${index + 1}. ${part.Name}`).join("\n"),
                    tool === "Web" ? "2, 8, 1, 2" : "2, 8, 1",[0,1]);
                if (answer === null) return;
                const [thickness, height, ...indices] = answer.split(",").map(Number);
                if (!(thickness >= 0.01 && thickness <= 10000 && height >= 0.01 && height <= 10000) ||
                    (tool === "Rib" ? indices.length !== 1 : indices.length < 2) ||
                    new Set(indices).size !== indices.length || indices.some(i => !Number.isInteger(i) || !paths[i - 1]))
                    throw new Error("Enter positive dimensions and the requested number of distinct paths.");
                if (tool === "Web" && !booleanEngine) throw new Error("The solid modeling engine is still loading.");
                const walls = indices.map(i => JSON.parse(geometryEngine.modelPart("Rib", JSON.stringify([paths[i - 1]]),
                    thickness, height, 0, 0)));
                const triangles = walls.reduce((wall, next) =>
                    booleanEngine.combine(meshVectors(wall), meshVectors(next), "add"));
                changeParts([...project.Parts, meshBody(tool, triangles)], project.Parts.length);
                return;
            } else if (tool === "Sweep" || tool === "Pipe") {
                const path = project.Parts[selected];
                if (path?.Kind !== "Sketch" || !path.OpenPaths?.length)
                    throw new Error("Select a sketch containing an open path.");
                if (tool === "Sweep") {
                    const picked = [...selectedElements.values()].find(({index,profile}) =>
                        profile >= 0 && !!sketchProfiles(project.Parts[index])[profile]);
                    const profile = picked ? project.Parts[picked.index] :
                        project.Parts.find(part => part.Kind === "Sketch" && part.Profile && !part.Hidden && part !== path) ??
                        (path.Profile ? path : null);
                    if (!profile) throw new Error("Show a closed profile for Sweep.");
                    const closedCount = sketchProfiles(path).length;
                    const railIndex = selectedDrawing >= closedCount ? selectedDrawing : closedCount;
                    commitFeature("sweep","Sweep",{ Profile:sweepSketchReference(profile,picked?.profile ?? 0),
                        Rail:sweepSketchReference(path,railIndex) },project.Parts.length);
                    return;
                } else {
                    const answer = promptLengths("Outer radius and wall thickness (mm)", "5, 1");
                    if (answer === null) return;
                    values = answer.split(",").map(Number);
                    if (values.length !== 2 || !values.every(Number.isFinite)) throw new Error("Enter a radius and wall thickness.");
                    sources = [path];
                }
            } else {
                const fields = {
                    Sphere: ["Diameter (mm)", "30"],
                    Torus: ["Center radius and tube radius (mm)", "20, 5"],
                    Coil: ["Center radius, wire radius, pitch (mm), turns", "15, 2, 6, 4"],
                    Revolve: ["Angle (degrees), axis (0 for vertical, 1 for horizontal)", "360, 0"]
                };
                if (tool === "Revolve") {
                    const sketch = project.Parts[selected];
                    if (sketch?.Kind !== "Sketch" || !sketch.Profile) throw new Error("Select a closed sketch to revolve.");
                    sources = [sketch];
                }
                const answer = ["Sphere","Torus","Coil"].includes(tool) ?
                    promptLengths(...fields[tool],tool === "Coil" ? [0,1,2] : null) : prompt(...fields[tool]);
                if (answer === null) return;
                values = answer.split(",").map(Number);
                if (values.length !== fields[tool][1].split(",").length || !values.every(Number.isFinite))
                    throw new Error("Enter the requested numeric values.");
            }
            const [a = 0, b = 0, c = 0, d = 0] = values;
            const triangles = JSON.parse(geometryEngine.modelPart(tool, JSON.stringify(sources), a, b, c, d));
            let lowest = Infinity;
            for (const { A, B, C } of triangles) lowest = Math.min(lowest, A.Z, B.Z, C.Z);
            changeParts([...project.Parts, { Kind: "Mesh", Name: tool, X: 0, Y: 0,
                Z: sources.length ? 0 : -lowest, Width: 0, Depth: 0, Height: 0, Mesh: { Triangles: triangles } }],
                project.Parts.length);
        } catch (error) { status.textContent = error.message; }
    };
    byId("primitive").onclick = () => {
        const kind = prompt("Primitive type: Box, Cylinder, or Tube", "Box")?.trim().toLowerCase();
        const types = { box: "Box", cylinder: "Cylinder", tube: "Tube" };
        if (!kind || !Object.hasOwn(types, kind)) return;
        const raw = promptLengths(kind === "box" ? "Width, depth, height (mm)" :
            kind === "tube" ? "Outer diameter, inner diameter, height (mm)" :
                "Diameter, height (mm)", kind === "cylinder" ? "30, 20" : "30, 20, 10");
        if (raw === null) return;
        const dimensions = raw.split(",").map(Number);
        if (dimensions.length !== (kind === "cylinder" ? 2 : 3) ||
            !dimensions.every(value => Number.isFinite(value) && value >= 0.01 && value <= 10000) ||
            kind === "tube" && dimensions[0] - dimensions[1] < 0.02) {
            status.textContent = "Enter valid dimensions. A tube needs a larger outer diameter.";
            return;
        }
        const Kind = types[kind], Width = dimensions[0], Height = dimensions.at(-1);
        const Depth = kind === "cylinder" ? Width : dimensions[1];
        const part = { Kind,Width,Depth,Height,X:0,Y:0,Z:0,Name:`${Kind} ${project.Parts.length+1}` };
        commitFeature("primitive",part.Name,{ Part:part },project.Parts.length);
    };
    byId("pattern").onclick = () => {
        const source = project.Parts[selected];
        const input = promptLengths("Number of copies, then X, Y, Z spacing (mm)", "3, 30, 0, 0",[1,2,3]);
        if (input === null) return;
        const values = input.split(",").map(Number);
        const [count, x, y, z] = values;
        if (values.length !== 4 || !values.every(Number.isFinite) || !Number.isInteger(count) ||
            count < 1 || count > 40 || ![x,y,z].some(value => value !== 0) ||
            ![source.X+x*count,source.Y+y*count,source.Z+z*count].every(value => Math.abs(value) <= 10000)) {
            status.textContent = "Enter 1–40 copies and a nonzero spacing within the project bounds.";
            return;
        }
        try {
            commitFeature("linear-pattern","Linear pattern · " + source.Name,
                { Target:source.WebFeatureId,Count:count,Offset:[x,y,z] },selected);
        } catch (error) { status.textContent = error.message; }
    };
    const extrudePanel = byId("build-extrude");
    makePopupDraggable(extrudePanel, byId("viewport"));
    const extrudeRegions = byId("extrude-regions"), extrudeOutlines = byId("extrude-region-outlines");
    let extrudeFace = null, extrudeFootprints = [], extrudePointer = null, extrudeCut = false;
    const canExtrude = part => part?.Kind === "Sketch" && !part.Hidden && !!part.Profile;
    function buildExtrudeSource() {
        if (extrudeFace) return { part: extrudeFace, profileIndex: 0 };
        const part = project.Parts[selected];
        const indices = sketchRegionIndices(part);
        const profileIndex = selectedDrawing < 0 && indices.length === 1 ? indices[0] : selectedDrawing;
        return canExtrude(part) && indices.includes(profileIndex) ? { part, profileIndex } : null;
    }
    function batchExtrudeSources() {
        if (selectedElements.size) return [...selectedElements.values()].flatMap(({ index,profile,detail }) => {
            const part = project.Parts[index];
            if (!part || part.Hidden) return [];
            if (detail?.kind === "Face")
                return [{ part:faceExtrusionSource(detail.face,part),profileIndex:0,body:part }];
            return canExtrude(part) && isSketchRegion(part,profile) ? [{ part,profileIndex:profile }] : [];
        });
        if (selectedParts.size < 2) return [];
        return [...selectedParts].flatMap(index => {
            const part = project.Parts[index];
            return part?.Kind === "Sketch" && !part.Hidden ?
                sketchRegionIndices(part).map(profileIndex => ({ part,profileIndex })) : [];
        });
    }
    function extrusionTriangles(part,profileIndex,distance) {
        const rings = sketchRings(part,profileIndex), height = Math.abs(distance);
        const triangles = rings.length === 1 ? extrudeProfile(rings[0],height) : extrudeSketchRings(rings,height);
        return triangles.map(triangle =>
            triangle.map(([x,y,z]) => modelPoint(part,[x,y,z+Math.min(0,distance)])));
    }
    function currentExtrusionPlan() {
        const batch = batchExtrudeSources(), target = selectedElements.size ? null : buildExtrudeSource();
        return { batch, target, sources:batch.length ? batch : target ? [target] : [] };
    }
    function toggleExtrudeRegion(index,profile) {
        if (!selectedElements.size) {
            for (const source of currentExtrusionPlan().sources) {
                const i = project.Parts.indexOf(source.part);
                if (i < 0) continue;
                selectedElements.set(selectionKey(i,source.profileIndex),
                    { index:i,profile:source.profileIndex,detail:null });
            }
            if (extrudeFace && selectedDetail?.kind === "Face") {
                selectedElements.set(selectionKey(selected,-1,selectedDetail),
                    { index:selected,profile:-1,detail:selectedDetail });
            }
        }
        const key = selectionKey(index,profile);
        if (selectedElements.has(key)) selectedElements.delete(key);
        else selectedElements.set(key,{ index,profile,detail:null });
        finishElementSelection();
    }
    function setExtrudeFootprints(sources) {
        extrudeFootprints = sources.flatMap(({ part,profileIndex }) => {
            const index = project.Parts.indexOf(part);
            if (index < 0 || !canExtrude(part)) return [];
            const outline = document.createElementNS("http://www.w3.org/2000/svg","path");
            outline.dataset.profile = profileIndex;
            return [{ index,profileIndex,outline,name:`${part.Name} · Profile ${profileIndex+1}`,
                rings:sketchRings(part,profileIndex).map(ring => ring.map(([x,y]) => modelPoint(part,[x,y,.008]))) }];
        });
        extrudeOutlines.classList.toggle("cut",extrudeCut);
        extrudeRegions.classList.toggle("cut",extrudeCut);
        extrudeOutlines.replaceChildren(...extrudeFootprints.map(item => item.outline));
        extrudeRegions.replaceChildren(...extrudeFootprints.map(({ name }) => {
            const row = document.createElement("li");
            row.textContent = name;
            return row;
        }));
        extrudeRegions.hidden = !extrudeFootprints.length;
    }
    function drawExtrudeFootprints(frame,width,height) {
        if (!extrudeFootprints.length) return;
        const projectPoint = screenProjector(frame,width,height);
        for (const { outline,rings } of extrudeFootprints)
            outline.setAttribute("d",rings.map(ring => "M "+ring.map(point => projectPoint(point).join(",")).join(" L ")+" Z").join(" "));
    }
    function updateExtrudePreview() {
        if (holeOpen() || bevelOpen()) return;
        extrusionPreview = null;
        let sources = [];
        if (!extrudePanel.hidden) {
            const error = byId("extrude-error");
            error.textContent = "";
            try {
                const distance = readLength(byId("build-extrude-distance"));
                const plan = currentExtrusionPlan();
                const { batch,target } = plan;
                sources = plan.sources;
                if (!selectedElements.size && !sources.length && selectedDetail?.kind === "Face")
                    throw new Error("Choose a face with one closed boundary.");
                const targetLabel = batch.length ? extrusionSelectionLabel(batch) : target ?
                    target.part.Name + (sketchProfiles(target.part).length > 1 ? ` · Profile ${target.profileIndex+1}` : "") : "";
                byId("extrude-target").textContent = targetLabel || "Select a closed sketch region or a planar face.";
                extrudeCut = byId("build-extrude-operation").value === "Cut";
                byId("apply-extrude").disabled = true;
                if (sources.length && Math.abs(distance) >= .01 && Math.abs(distance) <= 10000) {
                    const { part,profileIndex } = sources[0];
                    const profile = sketchProfiles(part)[profileIndex];
                    let center = profile.reduce(([x,y],point) =>
                        [x+point.X/profile.length,y+point.Y/profile.length],[0,0]);
                    const rings = sketchRings(part,profileIndex);
                    if (!selectionContains(center,pathEdges(rings[0],false)) ||
                        rings.slice(1).some(ring => selectionContains(center,pathEdges(ring,false)))) {
                        const range = drawingRanges[project.Parts.indexOf(part)]?.[profileIndex];
                        const cap = range && sceneTriangles[range[0]];
                        if (cap) {
                            const start = modelPoint(part,[0,0,.008]);
                            const axes = [[1,0,.008],[0,1,.008]].map(axis => subtract(modelPoint(part,axis),start));
                            const midpoint = cap.reduce((total,point) => total.map((value,i) => value+point[i]/3),[0,0,0]);
                            center = axes.map(axis => dot(axis,subtract(midpoint,start)));
                        }
                    }
                    setToolPreview(sources.flatMap(source => extrusionTriangles(source.part,source.profileIndex,distance)),
                        modelPoint(part,[...center,0]),modelPoint(part,[...center,distance]),
                        extrudeCut);
                    byId("apply-extrude").disabled = false;
                } else if (sources.length)
                    error.textContent = "Enter an extrusion distance between 0.01 and 10,000 mm.";
            } catch (failure) {
                error.textContent = failure.message;
                byId("apply-extrude").disabled = true;
            }
        }
        if (sources.length || extrudeFootprints.length) setExtrudeFootprints(sources);
        redraw();
    }
    function extrusionSelectionLabel(sources) {
        const faces = sources.filter(source => source.body).length, profiles = sources.length-faces;
        return [faces ? `${faces} selected ${faces === 1 ? "face" : "faces"}` : "",
            profiles ? `${profiles} selected sketch ${profiles === 1 ? "profile" : "profiles"}` : ""].filter(Boolean).join(" + ");
    }
    function setToolPreview(triangles, origin, end, cut, bevel = false) {
        let radius = 0;
        for (const triangle of triangles) for (const point of triangle)
            radius = Math.max(radius,Math.hypot(...subtract(point,modelCenter))/modelRadius);
        gl.bindBuffer(gl.ARRAY_BUFFER,previewBuffer);
        gl.bufferData(gl.ARRAY_BUFFER,meshBuffer(triangles,modelCenter,modelRadius),gl.DYNAMIC_DRAW);
        extrusionPreview = { count: triangles.length*3, radius, origin, end, bevel,
            color: cut ? [1,0.32,0.36] : [0.28,0.95,0.56], cut };
    }
    function drawExtrudeArrow(frame,width,height) {
        const arrow = byId("extrude-arrow");
        const hit = byId("extrude-arrow-hit");
        const project = screenProjector(frame,width,height);
        holeHandle.toggleAttribute("hidden",!holeOpen());
        if (holeOpen()) {
            const [x,y] = project(worldPoint(activeFeature.request.Point));
            holeHandle.setAttribute("cx",x);
            holeHandle.setAttribute("cy",y);
        }
        if (!extrusionPreview) {
            arrow.removeAttribute("d");
            hit.removeAttribute("d");
            return;
        }
        const a = project(extrusionPreview.origin), b = project(extrusionPreview.end);
        const [x,y] = subtract(b,a), length = Math.hypot(x,y);
        arrow.classList.toggle("cut",extrusionPreview.cut);
        arrow.classList.toggle("bevel-preview",extrusionPreview.bevel);
        if (length < 2) {
            arrow.setAttribute("d",`M${b[0]-4},${b[1]} a4,4 0 1 0 8,0 a4,4 0 1 0 -8,0`);
            if (!holeOpen()) hit.setAttribute("d",arrow.getAttribute("d"));
            else hit.removeAttribute("d");
            return;
        }
        const u = x/length, v = y/length;
        const tip = [a[0]+Math.max(25,length+10)*u,a[1]+Math.max(25,length+10)*v];
        arrow.setAttribute("d",`M${a} L${tip} M${tip[0]-12*u-5*v},${tip[1]-12*v+5*u} L${tip} L${tip[0]-12*u+5*v},${tip[1]-12*v-5*u}`);
        if (!holeOpen()) hit.setAttribute("d",arrow.getAttribute("d"));
        else hit.removeAttribute("d");
    }
    const arrowHandle = byId("extrude-arrow-hit");
    let arrowDrag = null;
    arrowHandle.addEventListener("pointerdown", event => {
        if (!event.isPrimary || event.button !== 0 || !extrusionPreview || holeOpen() || panEnabled || spaceHeld) return;
        const bevel = bevelOpen();
        const input = bevel ? featureAmount : byId("build-extrude-distance");
        if (!bevel && extrudePanel.hidden) return;
        const amount = readLength(input);
        if (!Number.isFinite(amount) || !amount) return;
        const { width, height } = canvas.getBoundingClientRect();
        const project = screenProjector(cameraFrame(),width,height);
        const origin = project(extrusionPreview.origin), end = project(extrusionPreview.end);
        let direction = subtract(end,origin).map(value => value/amount);
        const scale = viewportScale(width,height)/(2*modelRadius);
        if (Math.hypot(...direction) < scale*0.15) direction = [0,-scale];
        const sensitivity = direction[0]**2 + direction[1]**2;
        if (!sensitivity) return;
        arrowDrag = { id:event.pointerId, x:event.clientX, y:event.clientY, input, bevel, amount,
            direction, sensitivity, last:amount };
        arrowHandle.setPointerCapture(event.pointerId);
        event.preventDefault();
    });
    arrowHandle.addEventListener("pointermove", event => {
        const drag = arrowDrag;
        if (event.pointerId !== drag?.id || !(event.buttons & 1) ||
            (drag.bevel ? !bevelOpen() : extrudePanel.hidden)) return;
        const [x,y] = drag.direction;
        const change = ((event.clientX-drag.x)*x + (event.clientY-drag.y)*y)/drag.sensitivity;
        const step = units === "in" ? 2.54 : drag.bevel ? 0.1 : 1;
        const amount = Number((drag.amount+Math.round(change/step)*step).toFixed(2));
        const next = drag.bevel ? Math.max(0.01,amount) : Math.max(-10000,Math.min(10000,amount));
        if (next === drag.last || Math.abs(next) < 0.01) return;
        writeLength(drag.input,next);
        if (drag.bevel && !updateFeaturePreview()) {
            writeLength(drag.input,drag.last);
            updateFeaturePreview();
            return;
        }
        if (!drag.bevel) updateExtrudePreview();
        drag.last = next;
    });
    arrowHandle.addEventListener("lostpointercapture", () => { arrowDrag = null; });
    byId("build-extrude-distance").oninput = updateExtrudePreview;
    byId("build-extrude-operation").onchange = updateExtrudePreview;
    function updateExtrudeTarget() {
        byId("extrude-part").setAttribute("aria-pressed", !extrudePanel.hidden);
        updateExtrudePreview();
    }
    function closeExtrude() {
        extrudePanel.hidden = true;
        extrudeFace = null;
        extrudePointer = null;
        setExtrudeFootprints([]);
        updateExtrudeTarget();
    }
    function faceExtrusionSource(face, part) {
        const edges = new Map();
        const key = ({ X,Y }) => `${X},${Y}`;
        for (const [start, end] of face.Guide) {
            const id = key(start);
            if (edges.has(id)) throw new Error("Choose a face with one closed boundary.");
            edges.set(id, [start, end]);
        }
        const profile = [];
        const first = edges.keys().next().value;
        let next = first;
        while (edges.has(next)) {
            const [start, end] = edges.get(next);
            profile.push(start);
            edges.delete(next);
            next = key(end);
        }
        if (next !== first || edges.size || profile.length < 3)
            throw new Error("Choose a face with one closed boundary.");
        return { ...face.Center, Kind:"Sketch", Name:part.Name + " · planar face",
            Width:0,Depth:0,Height:0,Profile:profile,FaceFrame:face.Frame,SketchId:crypto.randomUUID(),
            Anchor:{ Point:face.Point,Frame:face.Frame } };
    }
    function extendRegularBody(body, source, amount) {
        if (!(amount >= 0.01 && amount <= 10000) || body.Bevel || body.BevelCuts?.length ||
            body.Holes?.length || body.Threads?.length) return null;
        const origin = modelPoint(source,[0,0,0]);
        const normal = subtract(modelPoint(source,[0,0,1]),origin);
        if (body.Kind === "Box") {
            const axis = normal.findIndex(value => Math.abs(value) > 0.999999);
            if (axis < 0 || source.Profile.length !== 4) return null;
            const dimension = ["Width","Depth","Height"][axis], coordinate = ["X","Y","Z"][axis];
            if (body[dimension]+amount > 10000) return null;
            const shift = axis === 2 ? Math.min(0,normal[axis])*amount : normal[axis]*amount/2;
            return { ...body, [dimension]: body[dimension]+amount, [coordinate]: body[coordinate]+shift };
        }
        if (body.Kind === "Extrusion" || body.Kind === "Cylinder") {
            const axis = subtract(modelPoint(body,[0,0,1]),modelPoint(body,[0,0,0]));
            const direction = dot(normal,axis);
            if (Math.abs(direction) < 0.999999 || body.Height+amount > 10000) return null;
            const [X,Y,Z] = modelPoint(body,[0,0,Math.min(0,direction)*amount]);
            return { ...body, X,Y,Z, Height: body.Height+amount, SketchId: direction < 0 ? undefined : body.SketchId,
                SketchProfileIndex: direction < 0 ? undefined : body.SketchProfileIndex };
        }
        return null;
    }
    function screenProjector(frame, width, height) {
        const length = viewportScale(width,height) / (2*modelRadius);
        return point => {
            const delta = subtract(point,frame.target);
            return [width/2 + length*dot(frame.rows[0],delta), height/2 - length*dot(frame.rows[1],delta)];
        };
    }
    function worldFaceEdges(face) {
        const part = { ...face.Center, FaceFrame: face.Frame };
        return face.Guide.map(edge => edge.map(({ X,Y }) => modelPoint(part,[X,Y,0])));
    }
    function pickDetail(face, x, y, bounds) {
        const edges = worldFaceEdges(face);
        const project = screenProjector(cameraFrame(), bounds.width, bounds.height);
        const pointer = [x,y];
        const pointDistance = point => Math.hypot(...subtract(project(point),pointer));
        const key = point => point.join(",");
        const starts = new Map(edges.map(edge => [key(edge[0]),edge]));
        const ends = new Map(edges.map(edge => [key(edge[1]),edge]));
        function smooth(first, second) {
            if (!first || !second) return false;
            const a = subtract(first[1],first[0]), b = subtract(second[1],second[0]);
            return dot(a,b) > 0.94*Math.hypot(...a)*Math.hypot(...b);
        }
        const corner = edges.map(edge => edge[0]).filter(point => !smooth(ends.get(key(point)),starts.get(key(point))))
            .filter(point => pointDistance(point) <= 8).sort((a,b) => pointDistance(a)-pointDistance(b))[0];
        if (corner) return { face, kind: "Corner", point: corner };
        const edgeDistance = ([a,b]) => {
            const [u,v] = [project(a),project(b)];
            const d = subtract(v,u), p = subtract(pointer,u);
            const length = d[0]**2+d[1]**2;
            const t = length ? Math.max(0,Math.min(1,(p[0]*d[0]+p[1]*d[1])/length)) : 0;
            return Math.hypot(p[0]-t*d[0],p[1]-t*d[1]);
        };
        const edge = edges.filter(item => edgeDistance(item) <= 7).sort((a,b) => edgeDistance(a)-edgeDistance(b))[0];
        if (!edge) return { face, kind: "Face", edges };
        const chain = new Set([edge]);
        for (let next = starts.get(key(edge[1])), previous = edge; smooth(previous,next) && !chain.has(next);
            previous = next, next = starts.get(key(next[1]))) chain.add(next);
        for (let previous = ends.get(key(edge[0])), next = edge; smooth(previous,next) && !chain.has(previous);
            next = previous, previous = ends.get(key(previous[0]))) chain.add(previous);
        return { face, kind: "Edge", edges: [...chain] };
    }
    function drawDetails(frame,width,height) {
        const overlay = byId("detail-overlay");
        overlay.replaceChildren();
        const targets = byId("plane-targets");
        targets.replaceChildren();
        if (choosingSketchPlane) {
            const project = screenProjector(frame,width,height);
            const extent = modelRadius * plateDepth * 0.23;
            for (const plane of ["XY","XZ","YZ"]) {
                const part = { Plane: plane, X:0, Y:0, Z:0 };
                const polygon = document.createElementNS(svgNamespace,"polygon");
                const points = [[0.23,0.23],[1,0.23],[1,1],[0.23,1]];
                polygon.setAttribute("points",points.map(([x,y]) => project(modelPoint(part,[x*extent,y*extent,0])).join(",")).join(" "));
                polygon.setAttribute("class",plane);
                polygon.onclick = () => beginSketch(plane);
                targets.append(polygon);
            }
        }
        if (!editor.hidden) return;
        const project = screenProjector(frame,width,height);
        const details = selectedElements.size ? [...selectedElements.values()].map(item => item.detail).filter(Boolean) :
            selectedDetail ? [selectedDetail] : [];
        for (const detail of details) drawSelectedDetail(overlay,project,detail);
    }
    function drawSelectedDetail(overlay,project,{ kind,point,edges }) {
        if (point) {
            const dot = document.createElementNS(svgNamespace,"circle");
            const [x,y] = project(point);
            for (const [name,value] of Object.entries({cx:x,cy:y,r:5})) dot.setAttribute(name,value);
            overlay.append(dot);
            return;
        }
        const path = document.createElementNS(svgNamespace,"path");
        if (kind === "Edge") {
            path.setAttribute("class","edge");
            path.setAttribute("d",edges.map(([a,b]) => `M${project(a)} L${project(b)}`).join(" "));
        } else {
            const ring = new Map(edges.map(([a,b]) => [a.join(","),[a,b]]));
            let data = "";
            while (ring.size) {
                let key = ring.keys().next().value;
                data += `M${project(ring.get(key)[0])}`;
                while (ring.has(key)) {
                    const end = ring.get(key)[1];
                    ring.delete(key);
                    data += ` L${project(end)}`;
                    key = end.join(",");
                }
                data += " Z ";
            }
            path.setAttribute("d",data);
        }
        overlay.append(path);
    }
    byId("extrude-part").onclick = () => {
        if (holeOpen() || bevelOpen()) featureDialog.close();
        if (!extrudePanel.hidden) { closeExtrude(); return; }
        pickingFace = false;
        extrudePanel.hidden = false;
        byId("extrude-error").textContent = "";
        if (!selectedElements.size && selectedDetail?.kind === "Face") {
            try { extrudeFace = faceExtrusionSource(selectedDetail.face, project.Parts[selected]); }
            catch (error) { byId("extrude-error").textContent = error.message; }
        }
        refreshParts();
    };
    byId("cancel-extrude").onclick = closeExtrude;
    extrudePanel.onsubmit = event => {
        event.preventDefault();
        const errorText = byId("extrude-error");
        errorText.textContent = "";
        try {
            const distance = readLength(byId("build-extrude-distance"));
            const operation = byId("build-extrude-operation").value.toLowerCase();
            if (!(Math.abs(distance) >= .01 && Math.abs(distance) <= 10000))
                throw new Error("Enter an extrusion distance between 0.01 and 10,000 mm.");
            const { batch,target,sources } = currentExtrusionPlan();
            if (!sources.length) throw new Error("Select a closed sketch region or a planar face.");
            if (batch.length) {
                const hasFaces = batch.some(source => source.body);
                if (!(hasFaces || batch.length > 1 ? commitBatchExtrusion(batch,distance,operation) :
                    commitSketchExtrusion(batch,distance,operation))) {
                    errorText.textContent = status.textContent;
                    return;
                }
                closeExtrude();
                status.textContent = `Extruded ${batch.length} ${batch.length === 1 ? "region" : "regions"} · ${shownLength(distance)} ${units} · ${operation}`;
                return;
            }
            if (!extrudeFace) {
                if (!commitSketchExtrusion([target],distance,operation)) {
                    errorText.textContent = status.textContent;
                    return;
                }
                closeExtrude();
                status.textContent = `Extruded ${shownLength(distance)} ${units} · ${operation}`;
                return;
            }
            const body = project.Parts[selected];
            const label = "Face extrude · " + { add:"Add",cut:"Cut",merge:"Merge" }[operation];
            if (!commitFeature("face-extrude",label,{ ...extrudeFace.Anchor,Target:body.WebFeatureId,
                Distance:distance,Operation:operation },parts => operation === "merge" ? parts.length-1 :
                    parts.findIndex(part => part.WebFeatureId === body.WebFeatureId))) {
                errorText.textContent = status.textContent;
                return;
            }
            closeExtrude();
            status.textContent = `Extruded ${shownLength(distance)} ${units} · ${operation}`;
        } catch (error) { errorText.textContent = error.message; }
    };
    function commitBatchExtrusion(sources,distance,operation) {
        const targets = sources.map(({ part,profileIndex,body }) => body ?
            { ...part.Anchor,Target:body.WebFeatureId } :
            { Sketch:part.WebFeatureId,Profile:profileIndex,ProfileKey:sketchProfileIdentity(part,profileIndex),
                Link:part.SketchId ?? crypto.randomUUID() });
        const label = "Batch extrude · " + { add:"Add",cut:"Cut",merge:"Merge" }[operation];
        return commitFeature("batch-extrude",label,{ Sources:targets,Distance:distance,Operation:operation,StableRegions:true },
            parts => parts.findIndex(part => part.WebFeatureId === (targets[0].Target ?? targets[0].Sketch)));
    }
    function commitSketchExtrusion(sources,distance,operation) {
        const list = sources.map(({part,profileIndex}) => ({
            Sketch:part.WebFeatureId,Profile:profileIndex,ProfileKey:sketchProfileIdentity(part,profileIndex),
            Link:part.SketchId ?? crypto.randomUUID()
        }));
        const label = "Extrude · " + { add:"Add",cut:"Cut",merge:"Merge" }[operation];
        return commitFeature("extrude",label,{ Sources:list,Distance:distance,Operation:operation,StableRegions:true },
            parts => operation === "cut" ? parts.findIndex(part => part.WebFeatureId === list[0].Sketch) : parts.length-1);
    }
    byId("move-part").onclick = () => {
        const indices = selectedParts.size ? selectedParts : new Set([selected]);
        const value = promptLengths("Move by X, Y, Z (mm)", "0, 0, 0");
        const offsets = value?.split(",").map(Number);
        if (!offsets || offsets.length !== 3 || !offsets.every(Number.isFinite)) return;
        const links = new Set([...indices].map(index => project.Parts[index])
            .filter(item => item?.Kind === "Sketch" && item.SketchId).map(item => item.SketchId));
        const targets = project.Parts.filter((item,index) => indices.has(index) || links.has(item.SketchId));
        commitFeature("move","Move",{ Targets:targets.map(item => item.WebFeatureId),Offset:offsets },selected);
    };
    byId("remove-part").onclick = () => {
        const indices = selectedParts.size ? selectedParts : new Set([selected]);
        const targets = project.Parts.filter((_,index) => indices.has(index));
        commitFeature("delete","Delete",{ Targets:targets.map(part => part.WebFeatureId) },-1);
    };
    const editor = document.querySelector("#sketch");
    const plane = document.querySelector("#sketch-plane");
    const sketchSurface = byId("sketch-surface");
    function sketchFrame() {
        if (project.Parts[editing]) return project.Parts[editing];
        if (faceSketch) return { ...faceSketch.Center, FaceFrame: faceSketch.Frame };
        const part = { Plane: byId("plane-choice").value, X: 0, Y: 0, Z: 0 };
        const [X,Y,Z] = modelPoint(part, [0,0,readLength(byId("plane-offset")) || 0]);
        return { ...part, X, Y, Z };
    }
    byId("plane-choice").onchange = () => { fit(); paintSketchProjections(); };
    byId("plane-offset").oninput = () => { redraw(); paintSketchProjections(); };
    const outline = document.querySelector("#outline");
    const preview = byId("sketch-preview");
    const vertices = document.querySelector("#vertices");
    const points = [];
    const redoPoints = [];
    const drawings = [];
    let activeDrawing = -1;
    let nestedSketchHoles = true;
    let constructionMode = false;
    const constructionButton = byId("sketch-construction");
    const drawingAsGuide = () => activeDrawing < 0 ? constructionMode : !!drawings[activeDrawing]?.construction;
    const drawingCenters = byId("drawing-centers");
    const sketchPointRadius = 1.4;
    const sketchOrigin = byId("sketch-origin");
    const drawingSnap = byId("drawing-snap");
    const modifyPreview = byId("sketch-modify-preview");
    const sketchCutReview = byId("sketch-cut-review"), extendLanding = byId("sketch-extend-landing");
    let sketchCutPlan = null;
    const topologyUndo = [], topologyRedo = [];
    let sketchModify = null, firstCombineProfile = -1;
    let drawingDrag = null, drawingMove = null;
    let geometryDrag = null, geometryDragFrame = 0, mobilityGeometry = [];
    const canceledGeometryPointers = new Set();
    let rules = [];
    let drawingLocks = null;
    let sketchProjections = [], drawingProjectionPins = [], projectionHover = null, projectionSnap = null;
    const projectGeometryButton = byId("project-geometry");
    const projectionOverlay = byId("sketch-projections");
    const projectionTargets = byId("sketch-projection-targets");
    const projectionRows = byId("sketch-projection-list");
    const sourceProjectionCache = new WeakMap();
    function projectionLocal(frame, world) {
        const origin = modelPoint(frame,[0,0,0]);
        const delta = subtract(world,origin);
        return [[1,0,0],[0,1,0]].map(axis => dot(delta,subtract(modelPoint(frame,axis),origin)));
    }
    // A full circle stores its center and two radius vectors as points. Projection can turn it into an ellipse.
    function projectionPoint(points,t,curve) {
        if (curve?.Kind === "Spline") {
            const spans = points.length/2-Number(!curve.Closed);
            const station = t*spans, span = Math.min(spans-1,Math.floor(station));
            return splineAt(points,span,station-span);
        }
        const [a,b,c] = points;
        if (!b || c && t === -1) return a;
        if (!c) return a.map((value,i) => value+(b[i]-value)*t);
        const angle = t*(curve?.Sweep ?? 2*Math.PI), u = Math.cos(angle), v = Math.sin(angle);
        return a.map((value,i) => value+(b[i]-value)*u+(c[i]-value)*v);
    }
    function projectionOutline(points,curve) {
        if (points.length < 3) return points;
        const count = curve?.Kind === "Spline" ? (points.length/2-Number(!curve.Closed))*
            splineSteps(curve.Closed ? "Closed spline" : "Spline",points) : 96;
        return Array.from({ length:count+1 },(_,i) => projectionPoint(points,i/count,curve));
    }
    function nearestProjection(points,cursor,limit,curve) {
        const [a,b,c] = points;
        if (!b) return { t:0,distance:Math.hypot(...subtract(cursor,a)) };
        function segment(start,end) {
            const [x,y] = subtract(end,start), [u,v] = subtract(cursor,start);
            const t = Math.max(0,Math.min(1,(x*u+y*v)/(x*x+y*y || 1)));
            return { t,distance:Math.hypot(u-x*t,v-y*t) };
        }
        if (!c) return segment(a,b);
        const u = subtract(b,a), v = subtract(c,a);
        if (curve?.Kind === "Spline") {
            // The control polygon, including reflected handles, bounds every span.
            if (cursor.some((value,axis) => {
                let min = Infinity, max = -Infinity;
                for (let i = 0; i < points.length; i += 2) {
                    const knot = points[i][axis], reach = Math.abs(points[i+1][axis]-knot);
                    min = Math.min(min,knot-reach);
                    max = Math.max(max,knot+reach);
                }
                return value < min-limit || value > max+limit;
            })) return null;
        } else if (cursor.some((value,i) => Math.abs(value-a[i]) > Math.hypot(u[i],v[i])+limit)) return null;
        const samples = projectionOutline(points,curve), count = samples.length-1;
        let best = { t:0,distance:Infinity };
        for (let i = 0; i < count; i++) {
            const hit = segment(samples[i],samples[i+1]);
            if (hit.distance < best.distance) best = { t:(i+hit.t)/count,distance:hit.distance };
        }
        if (curve) {
            const distance = t => Math.hypot(...subtract(projectionPoint(points,t,curve),cursor));
            let lo = Math.max(0,best.t-1/count), hi = Math.min(1,best.t+1/count);
            for (let i = 0; i < 36; i++) {
                const a = (2*lo+hi)/3, b = (lo+2*hi)/3;
                if (distance(a) > distance(b)) lo = a;
                else hi = b;
            }
            return [best.t,lo,hi,0,1].map(t => ({ t,distance:distance(t) }))
                .reduce((a,b) => a.distance <= b.distance ? a : b);
        }
        if (best.distance > limit+.5) return null;
        let angle = best.t*2*Math.PI;
        // Refine the sampled hit against the analytic ellipse in screen coordinates.
        for (let i = 0; i < 8; i++) {
            const cos = Math.cos(angle), sin = Math.sin(angle);
            const radial = u.map((value,j) => value*cos+v[j]*sin);
            const tangent = u.map((value,j) => -value*sin+v[j]*cos);
            const error = radial.map((value,j) => a[j]+value-cursor[j]);
            const curvature = tangent.reduce((sum,value,j) => sum+value*value-error[j]*radial[j],0);
            if (curvature <= 1e-9) break;
            const change = error.reduce((sum,value,j) => sum+value*tangent[j],0)/curvature;
            if (Math.abs(change) > .08) break;
            angle -= change;
            if (Math.abs(change) < 1e-10) break;
        }
        const t = ((angle/(2*Math.PI))%1+1)%1;
        return { t,distance:Math.hypot(...subtract(projectionPoint(points,t),cursor)) };
    }
    function sketchProjectionCurve(part,controls) {
        if (!controls?.Key || !Array.isArray(controls.Points) || !controls.Points.every(point =>
            Array.isArray(point) && point.length === 2 && point.every(Number.isFinite))) return null;
        const { Key:Control,Shape,Points,ProjectionSplit } = controls;
        const identity = { Control,Revision:ProjectionSplit?.Id };
        const world = points => points.map(([x,y]) => modelPoint(part,[x,y,0]));
        if (Shape === "Arc" && Points.length === 3) {
            const center = sketchCurveCenter(Points), [start,sweep] = sketchArcAngles(Points,center);
            const [x,y] = subtract(Points[0],center);
            if (!Number.isFinite(start) || !Number.isFinite(sweep) || Math.abs(sweep) < 1e-8) return null;
            return { locator:{ Type:"SketchArc",...identity },splitParent:ProjectionSplit?.Parent,curve:{ Kind:"Arc",Sweep:sweep },
                world:world([center,Points[0],[center[0]-y,center[1]+x]]) };
        }
        if (splineShape(Shape) && Points.length >= (Shape === "Closed spline" ? 6 : 4) && Points.length%2 === 0)
            return { locator:{ Type:"SketchSpline",...identity },splitParent:ProjectionSplit?.Parent,
                curve:{ Kind:"Spline",Closed:Shape === "Closed spline" },world:world(Points) };
        return null;
    }
    function projectionRoundFrame(center,radius,normal) {
        const axis = Math.abs(normal[0]) < .95 ? [1,0,0] : [0,1,0];
        const sign = Math.sign(normal.find(value => Math.abs(value) > 1e-6));
        const n = normal.map(value => value*sign/Math.hypot(...normal));
        const horizontal = axis.map((value,i) => value-dot(axis,n)*n[i]);
        const u = horizontal.map(value => value/Math.hypot(...horizontal));
        const v = [n[1]*u[2]-n[2]*u[1],n[2]*u[0]-n[0]*u[2],n[0]*u[1]-n[1]*u[0]];
        return [center,...[u,v].map(direction => center.map((value,i) => value+radius*direction[i]))];
    }
    function projectionCandidates(part) {
        if (sourceProjectionCache.has(part)) return sourceProjectionCache.get(part);
        const at = [part.X,part.Y,part.Z], candidates = [];
        const near = (a,b) => Math.hypot(...subtract(a,b)) < 1e-5;
        const boxVertex = signs => [part.Width*signs[0]/2,part.Depth*signs[1]/2,part.Height*signs[2]];
        if (part.Kind === "Sketch") {
            const closed = sketchProfiles(part);
            const profiles = [...closed,...(part.OpenPaths ?? [])];
            const edgeKey = (a,b) => [a,b].map(({ X,Y }) => `${Math.round(X*1e6)},${Math.round(Y*1e6)}`).sort().join("/");
            const curveEdges = new Set();
            for (const { Controls,Outline } of part.LoopSources ?? []) {
                const curve = sketchProjectionCurve(part,Controls);
                if (!curve || !Outline?.length) continue;
                candidates.push(curve);
                for (let i = 1; i < Outline.length; i++) curveEdges.add(edgeKey(Outline[i-1],Outline[i]));
            }
            profiles.forEach((points,profile) => {
                const open = profile >= closed.length;
                const control = part.SketchControls?.[profile]?.Key;
                const sketch = part.SketchControls?.[profile];
                const curve = sketchProjectionCurve(part,sketch);
                if (curve) candidates.push(curve);
                let wholeCurve = !!curve;
                if (!open && (["Circle","Three-point circle"].includes(sketch?.Shape) || !sketch?.Shape && points.length >= 48)) {
                    const analytic = ["Circle","Three-point circle"].includes(sketch?.Shape) && sketch.Points?.length >= 2;
                    const circle = analytic ? null : fitMeasurementCircle(points.map(({X,Y}) => [X,Y,0]));
                    if (analytic || circle) {
                        const center = analytic ? sketchCurveCenter(sketch.Points) : circle.center.slice(0,2);
                        const radius = analytic ? Math.hypot(...subtract(
                            sketch.Points[sketch.Shape === "Circle" ? 1 : 0],center)) : circle.radius;
                        if (radius > 1e-7) {
                            wholeCurve = true;
                            const identity = sketchProfileIdentity(part,profile);
                            candidates.push({ profileIndex:profile,
                                locator:{ Type:"SketchCircle",...(identity === undefined ? { Profile:profile } : { Identity:identity }) },
                                world:[center,[center[0]+radius,center[1]],[center[0],center[1]+radius]]
                                    .map(([x,y]) => modelPoint(part,[x,y,0])) });
                        }
                    }
                }
                const loop = part.LoopProfiles?.find(item => item.Profile === profile)?.Signature;
                for (let i = 0; i < points.length-(open ? 1 : 0); i++) {
                    const world = [points[i],points[(i+1)%points.length]].map(({X,Y}) => modelPoint(part,[X,Y,0]));
                    const identifier = control ? { Control:control } : loop ? { Loop:loop } :
                        { Profile:profile,Local:world.map(point => subtract(point,at)) };
                    candidates.push({ locator:{ Type:"SketchEdge",Edge:i,...identifier },world,
                        segmentOfCurve:wholeCurve || !!loop && curveEdges.has(edgeKey(points[i],points[(i+1)%points.length])) });
                }
            });
        } else {
            const mesh = solidMesh(part.Hidden ? { ...part,Hidden:false } : part);
            const { creases,centers } = buildMeasurementGeometry(mesh);
            const claimed = new Set();
            const rimNeighbors = new Map();
            for (const { vertices } of centers) for (const [i,point] of vertices.entries()) {
                if (!rimNeighbors.has(point)) rimNeighbors.set(point,new Set());
                rimNeighbors.get(point).add(vertices[(i+1)%vertices.length]);
            }
            function addRim(locator,center,radius,normal) {
                if (!(radius > 1e-7) || !normal || Math.hypot(...normal) < .5) return;
                candidates.push({ locator,world:projectionRoundFrame(center,radius,normal) });
                centers.filter(circle => near(circle.center,center) &&
                    Math.abs(circle.radius-radius) <= Math.max(1e-5,radius*1e-4) &&
                    Math.abs(dot(circle.normal,normal)) > .999).forEach(circle => claimed.add(circle));
            }
            const labeled = new Map();
            const labelVertex = point => {
                const key = point.map(value => Math.round(value*1e5)).join(",");
                return labeled.get(key);
            };
            function recordVertex(point, label) {
                labeled.set(point.map(value => Math.round(value*1e5)).join(","),label);
            }
            if (part.Kind === "Box") for (const x of [-1,1]) for (const y of [-1,1]) for (const z of [0,1])
                recordVertex(boxVertex([x,y,z]).map((value,i) => value+at[i]),[x,y,z]);
            if (part.Kind === "Extrusion") part.Profile.forEach(({X,Y},i) => {
                for (const z of [0,1]) recordVertex(modelPoint(part,[X,Y,z*part.Height]),[i,z]);
            });
            for (const { a,b } of creases) {
                // Keep endpoint order stable so a point snapped at a fraction of the edge can follow it.
                let world = [a.point,b.point].map(point => point.slice());
                world.sort((a,b) => a[0]-b[0] || a[1]-b[1] || a[2]-b[2]);
                let locator = { Type:"Edge",Local:world.map(point => subtract(point,at)) };
                const labels = world.map(labelVertex);
                if (labels.every(Boolean)) {
                    const paired = labels.map((label,i) => ({ label,point:world[i] }))
                        .sort((a,b) => a.label.join(",").localeCompare(b.label.join(",")));
                    locator = { Type:part.Kind === "Box" ? "BoxEdge" : "ExtrusionEdge",Vertices:paired.map(item => item.label) };
                    world = paired.map(item => item.point);
                }
                const segmentOfCurve = rimNeighbors.get(a.point)?.has(b.point) || rimNeighbors.get(b.point)?.has(a.point);
                candidates.push({ locator,world,segmentOfCurve });
            }
            for (const [index,hole] of (part.Holes ?? []).entries()) {
                const { X:u,Y:v } = hole.Center;
                const ends = hole.Through ? [false,true] : [!!hole.FromEnd];
                for (const end of ends) {
                    const world = hole.Axis === "Profile" && part.Kind === "Extrusion" ?
                        modelPoint(part,[u,v,end ? part.Height : 0]) :
                        hole.Axis === "X" ? [part.X+(end ? 1 : -1)*part.Width/2,part.Y+u,part.Z+part.Height/2+v] :
                        hole.Axis === "Y" ? [part.X+u,part.Y+(end ? -1 : 1)*part.Depth/2,part.Z+part.Height/2+v] :
                        [part.X+u,part.Y+v,part.Z+(end ? part.Height : 0)];
                    candidates.push({ locator:{ Type:"Hole",Index:index,Axis:hole.Axis,End:end },world:[world] });
                    const normal = hole.Axis === "Profile" ? subtract(modelPoint(part,[0,0,1]),at) :
                        hole.Axis === "X" ? [1,0,0] : hole.Axis === "Y" ? [0,1,0] : [0,0,1];
                    const diameter = end === !!hole.FromEnd && hole.Seat ? hole.Seat.Diameter : hole.Diameter;
                    addRim({ Type:"HoleCurve",Index:index,Axis:hole.Axis,End:end },world,diameter/2,normal);
                }
            }
            for (const hole of part.WebHoleCenters ?? []) {
                const world = hole.Point.map((value,i) => value+at[i]);
                candidates.push({ locator:{ Type:"MeshHole",Id:hole.Id },world:[world] });
                const opening = centers.find(circle => near(circle.center,world) &&
                    (!hole.Radius || Math.abs(circle.radius-hole.Radius) < Math.max(1e-5,hole.Radius*1e-4)));
                addRim({ Type:"MeshHoleCurve",Id:hole.Id,End:"Entry" },world,hole.Radius ?? opening?.radius,
                    hole.Normal ?? opening?.normal);
                if (hole.Through && hole.Normal && hole.BoreRadius) {
                    const exit = centers.map(circle => {
                        const offset = subtract(circle.center,world), along = dot(offset,hole.Normal);
                        return { circle,along,radial:Math.hypot(...offset.map((value,i) => value-along*hole.Normal[i])) };
                    }).filter(({ circle,along,radial }) => along < -1e-5 && radial < 1e-5 &&
                        Math.abs(dot(circle.normal,hole.Normal)) > .999 &&
                        Math.abs(circle.radius-hole.BoreRadius) < Math.max(1e-5,hole.BoreRadius*1e-4))
                        .sort((a,b) => a.along-b.along)[0]?.circle;
                    if (exit) addRim({ Type:"MeshHoleCurve",Id:hole.Id,End:"Exit" },exit.center,exit.radius,hole.Normal);
                }
            }
            const anonymous = centers.filter(circle => !claimed.has(circle)).sort((a,b) => a.radius-b.radius);
            for (const [index,circle] of anonymous.entries()) {
                const rank = anonymous.slice(0,index).filter(other => near(circle.center,other.center)).length;
                addRim({ Type:"RimCurve",Local:[subtract(circle.center,at)],Rank:rank },
                    circle.center,circle.radius,circle.normal);
            }
            for (const { center } of centers) {
                if (candidates.some(item => ["Hole","MeshHole"].includes(item.locator.Type) && near(item.world[0],center))) continue;
                candidates.push({ locator:{ Type:"Rim",Local:[subtract(center,at)] },world:[center] });
            }
        }
        sourceProjectionCache.set(part,candidates);
        return candidates;
    }
    const wholeProjection = ref => !!ref.Curve || ref.Points?.length === 3;
    function projectionWorld(parts,ref,projectPoint,recoverable,dependent) {
        const part = parts.find(item => item.WebFeatureId === ref.Target), locator = ref.Locator;
        const key = JSON.stringify(locator);
        let candidates = [];
        try { if (part) candidates = projectionCandidates(part); }
        catch (error) { if (!recoverable || !wholeProjection(ref)) throw error; }
        const feature = candidates.find(item => item.locator.Type === locator.Type &&
            (locator.Local ? locator.Rank === item.locator.Rank && item.locator.Local?.length === locator.Local.length &&
                item.locator.Local.every((point,i) => Math.hypot(...subtract(point,locator.Local[i])) < 1e-5) :
                locator.Type === "SketchCircle" && locator.Profile !== undefined ? item.profileIndex === locator.Profile :
                JSON.stringify(item.locator) === key));
        if (!feature) {
            const whole = wholeProjection(ref);
            const sourceName = part?.Name ?? project.Parts.find(item => item.WebFeatureId === ref.Target)?.Name ?? "the earlier source";
            const message = `A projected reference on ${sourceName} is missing. Restore the source or replace the projection.`;
            if (!recoverable || !ref.Points?.length) throw new Error(message);
            const previous = project.Parts.find(item => item.WebFeatureId === dependent.WebFeatureId)?.SketchProjections
                ?.find(item => item.Id === ref.Id) ?? ref;
            const affected = whole ? restoreSketchEntries(dependent).entries.flatMap(({ drawing }) =>
                (drawing.projectionPins ?? []).filter(pin => pin.Id === ref.Id).map(({ T }) =>
                    ({ t:T,point:projectionPoint(previous.Points,T,previous.Curve) }))) : [];
            const originalPath = projectionOutline(previous.Points,previous.Curve);
            const parent = locator.Control ?? locator.Identity?.replace(/^drawing:/,"");
            const sources = whole ? parts : part ? [part] : [];
            const choices = sources.flatMap(source => {
                let available;
                try { available = projectionCandidates(source); } catch { return []; }
                return available.flatMap(({ locator,world,curve,splitParent }) => {
                    if (whole ? world.length < 3 || curve?.Kind === "Spline" && affected.some(pin => pin.t === -1) :
                        curve || world.length !== ref.Points.length) return [];
                    const target = source.WebFeatureId;
                    const points = world.map(point => projectPoint(point,target));
                    if (points.length > 1 && points.slice(1).every(point => Math.hypot(...subtract(point,points[0])) < 1e-7))
                        return [];
                    const split = !!parent && target === ref.Target && splitParent === parent;
                    const remapped = new Map(affected.map(({ t,point }) => [t,split && t !== -1 ?
                        nearestProjection(points,point,Infinity,curve).t : t]));
                    return [{ locator,target,name:source.Name,curve,paths:[projectionOutline(points,curve)],points,remapped,
                        positions:affected.map(({ t }) => projectionPoint(points,remapped.get(t),curve)),split,
                        distance:nearestProjection(points,originalPath[0],Infinity,curve).distance }];
                });
            }).sort((a,b) => Number(b.split)-Number(a.split) || a.distance-b.distance).slice(0,64).map((choice,i) => ({
                ...choice,label:`${projectionLabel({ Locator:choice.locator })} ${i+1}${whole ? " · "+choice.name : ""} · ${choice.points.slice(0,choice.points.length === 3 ? 1 : 2)
                    .map(point => point.map(value => shownLength(value)).join(", ")).join(" to ")} ${units}`
            }));
            const error = new MissingSketchReference(message,choices,(step,choice) => {
                const draft = step.Args.Part;
                const rebind = controls => controls?.Pins?.some(pin => pin.Id === ref.Id) ?
                    { ...controls,Pins:controls.Pins.map(pin => pin.Id === ref.Id ?
                        { ...pin,T:choice.remapped.get(pin.T) ?? pin.T } : pin) } : controls;
                return { ...step,Args:{ ...step.Args,Part:{ ...draft,
                    SketchProjections:draft.SketchProjections.map(item => item.Id === ref.Id ?
                        { ...item,Target:choice.target,Locator:choice.locator,Points:choice.points,Curve:choice.curve } : item),
                    SketchControls:draft.SketchControls?.map(rebind),
                    LoopSources:draft.LoopSources?.map(item => ({ ...item,Controls:rebind(item.Controls) })),
                    ConstructionGeometry:draft.ConstructionGeometry?.map(item => ({ ...item,Controls:rebind(item.Controls) }))
                } } };
            });
            if (whole) Object.assign(error,{ originalPaths:[originalPath],affected:affected.map(item => item.point),dependent:dependent.Name });
            throw error;
        }
        return feature;
    }
    function projectReferences(refs,parts,frame,moves,recoverable,deleted) {
        const sketchMove = moves?.get(frame.WebFeatureId) ?? [0,0,0];
        return refs.map(ref => {
            const projectPoint = (point,target = ref.Target) => {
                const bodyMove = moves?.get(target) ?? [0,0,0];
                return projectionLocal(frame,point.map((value,i) => value+bodyMove[i]-sketchMove[i]));
            };
            const upstream = deleted?.size && !deleted.has(frame.WebFeatureId) && wholeProjection(ref) ?
                parts.filter(part => !deleted.has(part.WebFeatureId)) : parts;
            const feature = projectionWorld(upstream,ref,projectPoint,recoverable,frame);
            return { ...ref,Points:feature.world.map(point => projectPoint(point)),Curve:feature.curve };
        });
    }
    function projectionPinRelations(items,refs) {
        const byId = new Map(refs.map(ref => [ref.Id,ref]));
        return items.flatMap(drawing => (drawing.projectionPins ?? []).map(({ Vertex,Id,T }) => {
            const chart = byId.get(Id);
            if (!chart?.Points?.length || !drawing.points[Vertex]) throw new Error("A projected sketch point is missing.");
            const Position = projectionPoint(chart.Points,T,chart.Curve);
            return { Kind:"Fix", A:{ Drawing:drawing.key,Point:Vertex },Position,ProjectionId:Id };
        }));
    }
    function projectionSourceAllowed(part) {
        if (part.Hidden || part === project.Parts[editing] || !part.WebFeatureId) return false;
        if (editing < 0) return true;
        const history = project.FeatureHistory, sketch = project.Parts[editing];
        const sketchStep = history?.Steps.findIndex(step => step.Id === sketch.WebFeatureId) ?? -1;
        if (sketchStep < 0) return false;
        if (history.Base.some(item => item.WebFeatureId === part.WebFeatureId)) return true;
        const sourceStep = history.Steps.findIndex(step =>
            part.WebFeatureId === step.Id || part.WebFeatureId.startsWith(step.Id+":"));
        return sourceStep >= 0 && sourceStep < sketchStep;
    }
    function projectionHit(event) {
        const bounds = canvas.getBoundingClientRect(), frame = cameraFrame();
        const screen = screenProjector(frame,bounds.width,bounds.height);
        const cursor = [event.clientX-bounds.left,event.clientY-bounds.top];
        const tolerance = event.pointerType === "touch" ? 17 : 10, planeFrame = sketchFrame();
        let best;
        for (const part of project.Parts) {
            if (!projectionSourceAllowed(part)) continue;
            let candidates;
            try { candidates = projectionCandidates(part); } catch { continue; }
            for (const { locator,world,curve,segmentOfCurve } of candidates) {
                if (segmentOfCurve) continue;
                const hit = nearestProjection(world.map(screen),cursor,tolerance,curve);
                if (!hit || hit.distance > tolerance) continue;
                const local = world.map(point => projectionLocal(planeFrame,point));
                if (local.length > 1 && local.slice(1).every(point => Math.hypot(...subtract(point,local[0])) < 1e-7))
                    continue;
                const depth = dot(frame.rows[2],subtract(projectionPoint(world,hit.t,curve),frame.target));
                const priority = world.length === 2 ? 1 : 0;
                const score = hit.distance+priority*.75;
                if (best && (score > best.score+.1 || Math.abs(score-best.score) <= .1 && depth >= best.depth)) continue;
                best = { Target:part.WebFeatureId,Locator:locator,Points:local,Curve:curve,score,depth };
            }
        }
        return best;
    }
    function projectionLabel(ref) {
        const type = ref.Locator.Type;
        if (["HoleCurve","MeshHoleCurve"].includes(type)) return "Hole rim";
        if (["SketchCircle","RimCurve"].includes(type)) return "Circle";
        if (type === "SketchArc") return "Arc";
        if (type === "SketchSpline") return "Spline";
        return ["Hole","MeshHole"].includes(type) ? "Hole center" : type === "Rim" ? "Circle center" : "Edge";
    }
    function paintSketchProjections() {
        projectionOverlay.replaceChildren();
        for (const ref of [...sketchProjections,...(projectionHover ? [projectionHover] : [])]) {
            const path = document.createElementNS("http://www.w3.org/2000/svg","path");
            const [[x,y],end] = ref.Points;
            const a = 110+x, b = 110-y;
            const closed = ref.Curve ? ref.Curve.Closed : ref.Points.length === 3;
            path.setAttribute("d",ref.Points.length >= 3 ? "M "+svgPoints(projectionOutline(ref.Points,ref.Curve))+(closed ? " Z" : "") :
                end ? `M${a},${b} L${110+end[0]},${110-end[1]}` :
                `M${a-2},${b}h4 M${a},${b-2}v4 M${a-1.5},${b}a1.5,1.5 0 1 0 3,0a1.5,1.5 0 1 0 -3,0`);
            if (ref === projectionHover) path.classList.add("hover");
            projectionOverlay.append(path);
        }
    }
    function paintProjectionTargets(frame,width,height) {
        if (sketchModify !== "project") {
            if (projectionTargets.firstChild) projectionTargets.replaceChildren();
            return;
        }
        const screen = screenProjector(frame,width,height), marks = new Set();
        for (const part of project.Parts) if (projectionSourceAllowed(part)) {
            let candidates;
            try { candidates = projectionCandidates(part); } catch { continue; }
            for (const { world } of candidates) {
                if (world.length !== 1) continue;
                const [x,y] = screen(world[0]).map(Math.round);
                if (x < 0 || y < 0 || x > width || y > height) continue;
                marks.add(`M${x-3},${y}h6 M${x},${y-3}v6`);
            }
        }
        const path = document.createElementNS("http://www.w3.org/2000/svg","path");
        path.setAttribute("d",[...marks].join(" "));
        projectionTargets.replaceChildren(path);
    }
    function drawProjectionList() {
        projectionRows.hidden = !sketchProjections.length;
        projectionRows.replaceChildren(...sketchProjections.map(ref => {
            const row = document.createElement("li"), remove = document.createElement("button");
            row.dataset.projectionId = ref.Id;
            row.append(document.createTextNode(projectionLabel(ref)+" · "+
                (project.Parts.find(part => part.WebFeatureId === ref.Target)?.Name ?? "Source")));
            remove.type = "button";
            remove.textContent = "Remove";
            remove.onclick = () => {
                try {
                    const before = allDrawings();
                    const updated = before.map(drawing => ({ ...drawing,projectionPins:drawing.projectionPins?.filter(pin => pin.Id !== ref.Id) }));
                    commitRelationEdit(before,updated,relations,-1,sketchProjections.filter(item => item !== ref));
                    status.textContent = "Projection removed.";
                } catch (error) { status.textContent = error.message; }
            };
            row.append(remove);
            return row;
        }));
    }
    projectGeometryButton.onclick = () => {
        projectGeometryButton.closest("details").open = false;
        if (sketchModify === "project") { setSketchModify(null); sketchHint(); return; }
        if (startDrawing()) setSketchModify("project");
    };
    function addSketchProjection(event) {
        const hit = projectionHit(event);
        if (!hit) { status.textContent = "Pick an edge, curve, or hole center on an earlier body or sketch."; return; }
        const { Target,Locator,Points,Curve } = hit;
        if (sketchProjections.some(ref => ref.Target === Target && JSON.stringify(ref.Locator) === JSON.stringify(Locator))) return;
        topologyUndo.push(snapshot());
        topologyRedo.length = 0;
        sketchProjections = [...sketchProjections,{ Id:crypto.randomUUID(),Target,Locator,Points,Curve }];
        projectionHover = null;
        drawSketch();
        status.textContent = projectionLabel(hit)+" projected. Press Esc, then snap a drawing point to it to link the point.";
    }
    let relations = [], relationPicks = [], relationHover = null, inspectedRelation = null, replacingRelation = null;
    let failedConstraint = null;
    const dimensionTool = byId("sketch-dimension"), dimensionKind = byId("sketch-dimension-kind");
    const dimensionDialog = byId("sketch-dimension-dialog"), dimensionForm = byId("sketch-dimension-form");
    const dimensionValue = byId("sketch-dimension-value"), dimensionReference = byId("sketch-dimension-reference");
    const dimensionError = byId("sketch-dimension-error"), drivingDimensions = byId("sketch-driving-dimensions");
    const dimensionBlockers = byId("sketch-dimension-blockers"), dragLimit = byId("sketch-drag-limit");
    let dimensionEdit = null, dimensionInspecting = false;
    makePopupDraggable(dimensionDialog);
    const relationButtons = Object.fromEntries(["Coincident","Midpoint","PointOnCurve","Tangent","Equal","Parallel","Perpendicular","Concentric","Symmetry","Fix"].map(kind =>
        [kind,byId("constraint-"+kind.toLowerCase())]));
    const relationMarkers = byId("sketch-relation-markers");
    const constraintBadges = byId("sketch-constraint-badges");
    let constraintBadgeProjection = null, constraintBadgeAnchors = [];
    const relationList = byId("sketch-relations");
    const constraintStatus = byId("sketch-constraint-status");
    const conflictSummary = byId("sketch-conflict-summary");
    const mobilityPaths = [...byId("sketch-mobility").children];
    const mobilityKey = byId("sketch-mobility-key");
    let constraintStatusFrame = 0;
    const related = (drawing,includeReference = false) => !!drawing?.projectionPins?.length || drawing?.key && relations.some(relation =>
        (includeReference || sketchRelationActive(relation)) &&
        sketchRelationReferences(relation).some(ref => ref.Drawing === drawing.key));
    let sketchSelectionMode = null, sketchSelection = new Set(), sketchSelectionDrag = null;
    const overlapPicker = byId("sketch-overlap-picker"), overlapHighlight = byId("sketch-overlap-highlight");
    let sketchOverlap = null, projectedSketchSelection = null;
    function clearSketchOverlap() {
        if (!sketchOverlap) return;
        sketchOverlap = null;
        overlapPicker.hidden = true;
        overlapHighlight.setAttribute("hidden","");
    }
    function sketchOverlapChoice(event,scope,candidates) {
        if (sketchOverlap?.pinned && sketchOverlap.scope === scope && event.type === "pointermove")
            return sketchOverlap.candidates[sketchOverlap.active].value;
        candidates.sort((a,b) => a.distance-b.distance);
        if (candidates.length < 2) {
            clearSketchOverlap();
            return candidates[0]?.value;
        }
        const pointer = [event.clientX,event.clientY];
        const prior = sketchOverlap;
        const nearby = prior?.scope === scope && Math.hypot(...subtract(pointer,prior.pointer)) <= 7;
        const previous = nearby ? prior.candidates[prior.active] : null;
        const active = previous && prior.cycled ? candidates.findIndex(item => item.key === previous.key && item.source === previous.source) : -1;
        sketchOverlap = { scope,candidates,active:Math.max(0,active),cycled:active >= 0,pinned:nearby && prior.pinned,
            pointer:nearby ? prior.pointer : pointer,event };
        const target = candidates[sketchOverlap.active];
        if (!previous || target.key !== previous.key || target.source !== previous.source ||
            sketchOverlap.active !== prior.active || candidates.length !== prior.candidates.length ||
            event.pointerType !== prior.event.pointerType) paintSketchOverlap();
        return target.value;
    }
    function paintSketchOverlap() {
        const { candidates,active } = sketchOverlap;
        const { source,samples,label } = candidates[active];
        const [owner,edge,point] = overlapHighlight.children;
        const outline = source.outline.map(({X,Y}) => [X,Y]);
        owner.setAttribute("points",svgPoints(source.open ? outline : [...outline,outline[0]]));
        const vertex = samples.length === 1;
        edge.setAttribute("points",vertex ? "" : svgPoints(samples));
        point.toggleAttribute("hidden",!vertex);
        if (vertex) {
            const [x,y] = samples[0], matrix = sketchSurface.getScreenCTM();
            point.setAttribute("cx",110+x);
            point.setAttribute("cy",110-y);
            point.setAttribute("r",5/Math.max(.001,Math.hypot(matrix.a,matrix.b,matrix.c,matrix.d)/Math.SQRT2));
        }
        overlapHighlight.removeAttribute("hidden");
        const hint = sketchOverlap.event.pointerType === "touch" ? "" : " · Tab to cycle";
        const text = `${active+1}/${candidates.length} · Drawing ${drawings.indexOf(source)+1} · ${label}${hint}`;
        const readout = byId("sketch-overlap-label");
        if (readout.textContent !== text) readout.textContent = text;
        overlapPicker.hidden = false;
    }
    function cycleSketchOverlap(step) {
        if (!sketchOverlap) return;
        const { candidates } = sketchOverlap;
        sketchOverlap.active = (sketchOverlap.active+step+candidates.length)%candidates.length;
        sketchOverlap.cycled = true;
        paintSketchOverlap();
        if (sketchOverlap.scope === sketchModify) previewSketchModify(sketchOverlap.event);
    }
    byId("sketch-overlap-previous").onclick = () => cycleSketchOverlap(-1);
    byId("sketch-overlap-next").onclick = () => cycleSketchOverlap(1);
    byId("sketch-overlap-pick").onclick = () => {
        if (!sketchOverlap) return;
        const { scope,event,candidates,active } = sketchOverlap;
        const { source,value } = candidates[active];
        if (!drawings.includes(source)) { clearSketchOverlap(); return; }
        if (scope === "selection") selectSketchDrawing(value,event.ctrlKey || event.metaKey || event.shiftKey);
        else if (scope === sketchModify) applySketchModify(event);
        clearSketchOverlap();
        plane.focus({ preventScroll:true });
    };
    plane.addEventListener("contextmenu",event => {
        if (event.pointerType === "touch" || !sketchOverlap ||
            Math.hypot(...subtract([event.clientX,event.clientY],sketchOverlap.pointer)) > 7) return;
        event.preventDefault();
        sketchOverlap.pinned = true;
        byId("sketch-overlap-next").focus({ preventScroll:true });
    });
    let sketchClipboard = null;
    const selectionOutline = byId("selection-overlay").firstElementChild;
    const snapshot = (items = drawings) => ({
        drawings:items.slice(), relations, projections:sketchProjections, selection:new Set(sketchSelection)
    });
    const rulePicker = byId("constraint-rule");
    const vertexPicker = byId("constraint-vertex");
    rulePicker.onchange = () => {
        const rule = rulePicker.value;
        rulePicker.value = "";
        if (!rule || vertexPicker.selectedIndex < 0) return;
        displaySketchConflict(null);
        let before, attempted, candidates;
        try {
            before = allDrawings();
            const index = activeDrawing < 0 ? before.length-1 : activeDrawing;
            const drawing = before[index];
            if (rule === "clear") {
                const updated = before.slice();
                updated[index] = { ...drawing,rules:[] };
                commitRelationEdit(before,updated,relations,index);
                return;
            }
            const Vertex = Number(vertexPicker.value), Kind = Number(rule);
            if (rules.some(item => item.Vertex === Vertex && Number(item.Kind) === Kind)) return;
            attempted = { Kind:"VertexRule", A:conflictReference({ drawing:drawing.key,rule:{ Vertex,Kind } }),
                Rule:{ Vertex,Kind } };
            candidates = before.slice();
            if (Kind !== 2) {
                const endpoint = (Vertex+1)%drawing.points.length;
                const start = drawing.points[Vertex], delta = subtract(drawing.points[endpoint],start);
                const end = start.slice();
                end[Kind] += Math.sign(delta[Kind] || 1)*Math.hypot(...delta);
                candidates[index] = { ...drawing,points:drawing.points.map((point,i) => i === endpoint ? end : point) };
            }
            const next = [...relations,attempted];
            let solved;
            if (Kind === 2) solved = resolveRelations(candidates,next);
            else {
                try { solved = resolveRelations(candidates,next,{ drawing:drawing.key,point:Vertex }); }
                catch { solved = resolveRelations(candidates,next); }
            }
            solved[index] = { ...solved[index],rules:[...drawing.rules,attempted.Rule] };
            commitRelationEdit(before,solved,relations,index);
            status.textContent = "Constraint applied.";
        } catch (error) {
            if (candidates && attempted) showSketchConflict(candidates,attempted,before);
            status.textContent = error.message;
        }
    };
    const shape = document.querySelector("#shape");
    const shapeTools = [...document.querySelectorAll("[data-shape]")];
    for (const button of shapeTools) button.onclick = () => {
        if (sketchSelectionMode) setSketchSelectionMode(null);
        if (sketchModify || shape.value !== button.dataset.shape) {
            if (startDrawing(button.dataset.shape)) setSketchModify(null);
        }
    };
    const twoPointShape = (tool = shape.value) => ["Line","Rectangle","Circle","Triangle","Ellipse","Hexagon"].includes(tool);
    const straightPath = tool => tool === "Line" || tool === "Open path";
    const openSketchTool = tool => straightPath(tool) || tool === "Arc" || tool === "Spline";
    const splineKnots = () => points.filter((_,i) => i%2 === 0);
    const lastSketchAnchor = () => points.at(splineShape(shape.value) ? -2 : -1);
    const segmentDimensions = tool => straightPath(tool) || tool === "Polygon";
    function placementNames(tool) {
        if (["Rectangle","Triangle","Ellipse"].includes(tool)) return ["Width","Height"];
        if (tool === "Circle") return ["Diameter"];
        if (tool === "Hexagon") return ["Radius"];
        return segmentDimensions(tool) ? ["Length"] : [];
    }
    function readDrawingLocks(saved,vertexCount) {
        if (!Array.isArray(saved?.Values)) return null;
        const count = segmentDimensions(saved.Tool) ? vertexCount-1 : placementNames(saved.Tool).length;
        const Values = saved.Values.slice(0,count).map(value => Number.isFinite(value) && value > 0 ? value : null);
        return Values.some(Boolean) ? { Tool:saved.Tool,Values,
            FromMax:[saved.FromMax?.[0] === true,saved.FromMax?.[1] === true] } : null;
    }
    const threePointShape = (tool = shape.value) => ["Arc","Three-point circle","Three-point rectangle","Slot"].includes(tool);
    const shapePointCount = (tool = shape.value) => threePointShape(tool) ? 3 : twoPointShape(tool) ? 2 : 0;
    const requiresBothAxes = () => ["Rectangle", "Triangle", "Ellipse"].includes(shape.value);
    const undoPoint = document.querySelector("#undo-point");
    const drawingChoice = byId("sketch-drawing-choice");
    const placement = byId("placement-dimensions");
    const placementFields = [...placement.querySelectorAll("input")];
    let placementPointer = null;
    const placementLocks = [null,null];
    const lockedOutline = () => shape.value === "Polygon" && drawingLocks && !segmentDimensions(drawingLocks.Tool);
    const canUndoSketchPoint = () => points.length && !rules.length &&
        !(activeDrawing >= 0 && splineShape(shape.value)) && !related(drawings[activeDrawing],true) &&
        (!drawingLocks || points.length > (drawings[activeDrawing]?.points.length ?? 0));
    function placementLabels() {
        if (editor.hidden || !points.length || rules.length || lockedOutline() || related(drawings[activeDrawing],true) ||
            sketchModify || calibration || drawingDrag || geometryDrag?.moving)
            return [];
        if (shapePointCount() && points.length >= shapePointCount()) return [];
        return placementNames(shape.value);
    }
    function resetPlacement() {
        placementPointer = null;
        placementLocks.fill(null);
        const focused = document.activeElement;
        if (placementFields.includes(focused)) focused.blur();
        updatePlacementFields();
    }
    function lockedEndpoint(candidate) {
        const labels = placementLabels();
        if (!labels.length || placementLocks.every(value => value === null)) return candidate;
        const start = points.at(-1);
        const delta = candidate.map((value,axis) => value-start[axis]);
        if (labels.length === 2) return start.map((value,axis) => value +
            (placementLocks[axis] === null ? delta[axis] : Math.sign(delta[axis] || 1)*placementLocks[axis]));
        const radius = placementLocks[0]/(labels[0] === "Diameter" ? 2 : 1);
        const length = Math.hypot(...delta);
        return length ? start.map((value,axis) => value+delta[axis]*radius/length) : [start[0]+radius,start[1]];
    }
    function updatePlacementFields() {
        const labels = placementLabels();
        placement.hidden = !labels.length;
        if (!labels.length) return;
        const start = points.at(-1);
        const end = lockedEndpoint(placementPointer ?? start);
        const delta = end.map((value,axis) => Math.abs(value-start[axis]));
        placementFields.forEach((input,axis) => {
            const label = input.parentElement;
            label.hidden = !labels[axis];
            if (label.hidden) return;
            const description = `${labels[axis]} (${units})`;
            if (label.firstElementChild.textContent !== description) label.firstElementChild.textContent = description;
            input.toggleAttribute("data-locked",placementLocks[axis] !== null);
            if (document.activeElement !== input) {
                const length = labels.length === 2 ? delta[axis] :
                    Math.hypot(...delta)*(labels[0] === "Diameter" ? 2 : 1);
                writeLength(input,placementLocks[axis] ?? length);
            }
        });
    }
    placementFields.forEach((input,axis) => {
        input.oninput = () => {
            const length = readLength(input);
            if (input.validity.badInput) return;
            placementLocks[axis] = length > 0 && Number.isFinite(length) ? length : null;
            renderPlacement();
        };
    });
    function currentDrawing(closePolyline = false) {
        const tool = closePolyline ? "Polygon" : shape.value;
        const open = openSketchTool(tool);
        const outline = straightPath(tool) ? points : shapeProfile(tool, points);
        if (open && (outline.length < 2 || outline.some((point,i) => i &&
            point.every((value, axis) => value === outline[i-1][axis]))))
            throw new Error("Place at least two distinct consecutive points for the open path.");
        if (!open) extrudeProfile(outline,1);
        return { key:drawings[activeDrawing]?.key ?? crypto.randomUUID(),
            open, construction:drawingAsGuide(), points: points.slice(), outline: outline.map(([X,Y]) => ({X,Y})), shape: tool, rules,
            originalProfile: drawings[activeDrawing]?.originalProfile, dimensions:drawings[activeDrawing]?.dimensions,
            profileOrigin: drawings[activeDrawing]?.profileOrigin,
            axisAligned:drawings[activeDrawing]?.axisAligned, loopSource:drawings[activeDrawing]?.loopSource,
            projectionSplit:drawings[activeDrawing]?.projectionSplit,
            locks:drawingLocks,projectionPins:drawingProjectionPins };
    }
    function allDrawings(closePolyline = false) {
        const result = [...drawings];
        if (activeDrawing >= 0) result[activeDrawing] = currentDrawing(closePolyline);
        else if (points.length) result.push(currentDrawing(closePolyline));
        if (result.length > 64) throw new Error("A sketch can contain up to 64 drawings.");
        return regenerateLinkedDrawings(result);
    }
    function preparedSketchDrawings(next) {
        if (activeDrawing >= 0 || !points.length) return next;
        const split = splitDrawings(next,next.length-1);
        return split === next ? joinSketchDrawing(next,next.length-1) : split;
    }
    function sketchProfileBoundaries(items) {
        const regular = items.filter(drawing => !drawing.construction);
        const closed = regular.filter(drawing => !drawing.open);
        const allPaths = regular.filter(drawing => drawing.open);
        const loops = closedSketchLoops(allPaths);
        return { closed,allPaths,loops };
    }
    function isLinkedSource(drawing,items) {
        return !!drawing.key && items.some(item =>
            item.instance?.Source === drawing.key || item.instance?.Axis?.Drawing === drawing.key);
    }
    function sketchMirrorLine(axis,byKey) {
        if (!axis.Drawing) return [[0,0],axis.Kind === "Horizontal" ? [1,0] : [0,1]];
        const line = byKey.get(axis.Drawing);
        const start = line?.outline[axis.Edge], end = line?.outline[(axis.Edge+1)%line.outline.length];
        if (!start || !end) throw new Error("The linked mirror edge is missing.");
        return [[start.X,start.Y],[end.X,end.Y]];
    }
    const sketchOffsetCache = new WeakMap();
    function sketchOffsetGeometry(source,distance) {
        let geometries = sketchOffsetCache.get(source.outline);
        if (!geometries) sketchOffsetCache.set(source.outline,geometries = new Map());
        if (geometries.has(distance)) return geometries.get(distance);
        let shape, points, outline;
        if (isSketchCurve(source)) {
            const center = sketchCurveCenter(source.points);
            const rim = source.shape === "Circle" ? source.points[1] : source.points[0];
            const radius = Math.hypot(...subtract(rim,center));
            const sweep = source.open ? sketchArcAngles(source.points,center)[1] : 0;
            const next = radius+distance*(source.open ? -Math.sign(sweep) : 1);
            if (!(next >= .01)) throw new Error("The offset collapses the curve. Use a smaller distance.");
            shape = source.shape;
            points = source.points.map(point => point.map((value,i) => center[i]+(value-center[i])*next/radius));
            outline = shapeProfile(shape,points);
        } else {
            const original = source.outline.map(({X,Y}) => [X,Y]);
            if (source.open) {
                shape = source.shape === "Line" ? "Line" : "Open path";
                points = offsetOpenSketchPath(original,distance);
            } else {
                if (!booleanEngine) throw new Error("The geometry engine is still loading.");
                shape = "Polygon";
                points = booleanEngine.offsetSketchProfile(original,distance);
                extrudeProfile(points,1);
            }
            outline = points;
        }
        if (outline.length > 256) throw new Error("The offset exceeds 256 vertices.");
        if (outline.some(point => point.some(value => !Number.isFinite(value) || Math.abs(value) > 5000)))
            throw new Error("The offset must stay within 5,000 mm of the sketch origin.");
        const geometry = { shape,points,outline:outline.map(([X,Y]) => ({ X,Y })) };
        if (geometries.size >= 8) geometries.delete(geometries.keys().next().value);
        geometries.set(distance,geometry);
        return geometry;
    }
    function regenerateLinkedDrawings(items) {
        if (!items.some(drawing => drawing.instance)) return items;
        const byKey = new Map(items.map(drawing => [drawing.key,drawing]));
        return items.map(drawing => {
            const rule = drawing.instance;
            if (!rule) return drawing;
            const source = byKey.get(rule.Source);
            if (!source || source.instance) throw new Error("The original for a linked copy is missing.");
            if (rule.Type === "Offset") return { ...drawing,...sketchOffsetGeometry(source,rule.Distance),
                open:source.open,construction:source.construction,rules:[],locks:null,dimensions:undefined,
                axisAligned:false,projectionPins:[] };
            let transform;
            if (rule.Type === "Mirror") {
                const [a,b] = sketchMirrorLine(rule.Axis,byKey);
                const u = subtract(b,a), length = u[0]**2+u[1]**2;
                if (length < 1e-14) throw new Error("The linked mirror edge has collapsed.");
                transform = point => {
                    const offset = subtract(point,a), factor = (offset[0]*u[0]+offset[1]*u[1])/length;
                    return a.map((value,i) => 2*(value+u[i]*factor)-point[i]);
                };
            } else if (rule.Type === "Linear") {
                transform = point => point.map((value,i) => value+rule.Index*rule.Step[i]);
            } else if (rule.Type === "Circular") {
                const radians = rule.Index*rule.Angle*Math.PI/180, c = Math.cos(radians), s = Math.sin(radians);
                let radialShift = [0,0];
                if (rule.Radius !== undefined) {
                    const original = sketchDrawingCenter(source.outline.map(({X,Y}) => [X,Y]),source.open);
                    if (!original) throw new Error("Place a drawing with a defined center to set a copy radius.");
                    const offset = subtract(original,rule.Center), distance = Math.hypot(...offset);
                    radialShift = distance > 1e-9 ? offset.map(value => value*(rule.Radius/distance-1)) : [rule.Radius,0];
                }
                transform = point => {
                    const [x,y] = subtract(point,rule.Center).map((value,i) => value+radialShift[i]);
                    return [rule.Center[0]+c*x-s*y,rule.Center[1]+s*x+c*y];
                };
            } else throw new Error("The linked sketch copy has an unsupported transform.");
            const outline = source.outline.map(({X,Y}) => transform([X,Y]));
            if (outline.some(point => point.some(value => !Number.isFinite(value) || Math.abs(value) > 5000)))
                throw new Error("The linked copy must stay within 5,000 mm of the sketch origin.");
            const keepShape = isSketchCurve(source) || splineShape(source.shape) || straightPath(source.shape);
            return { ...drawing,open:source.open,construction:source.construction,shape:keepShape ? source.shape : "Polygon",
                points:keepShape ? source.points.map(transform) : outline,outline:outline.map(([X,Y]) => ({X,Y})),
                rules:[],locks:null,dimensions:undefined,axisAligned:false,projectionPins:[] };
        });
    }
    function extendSketchProfile(path, drawings) {
        if (!booleanEngine) return null;
        for (const [index,drawing] of drawings.entries()) {
            if (drawing.open || drawing.construction || drawing.instance || isLinkedSource(drawing,drawings) || drawing.rules.length || drawing.locks ||
                related(drawing,true)) continue;
            const outline = drawing.outline.map(({X,Y}) => [X,Y]);
            for (const arc of sketchProfileArcs(outline,path.at(-1),path[0])) {
                const loop = [...path,...arc];
                if (loop.length < 3 || loop.length > 256) continue;
                try { extrudeProfile(loop,1); }
                catch { continue; }
                const merged = booleanEngine.joinSketchProfiles(outline,loop,true,true);
                if (merged && merged.length <= 256) return { index, points:merged };
            }
        }
        return null;
    }
    function joinSketchDrawing(next, index, onlyIfClosed = false) {
        const drawing = next[index];
        if (drawing.construction || drawing.instance || isLinkedSource(drawing,next) || drawing.rules.length || drawing.locks ||
            isSketchCurve(drawing) || splineShape(drawing.shape) ||
            drawing.loopSource || related(drawing,true)) return next;
        let joined = drawing.open ? drawing.outline.map(({X,Y}) => [X,Y]) : drawing.points;
        let used = new Set([index]), open = drawing.open;
        if (open) {
            const path = stitchSketchPath(joined,next,index,other =>
                other.construction || other.instance || isLinkedSource(other,next) || other.loopSource || related(other,true));
            ({ points:joined, used } = path);
            open = !path.closed;
            if (open) {
                const extension = extendSketchProfile(joined,next);
                if (extension) {
                    joined = extension.points;
                    used.add(extension.index);
                    open = false;
                }
            }
            if (onlyIfClosed && open) return next;
        }
        if (!open) joined = drawing.open ? joined : drawing.outline.map(({X,Y}) => [X,Y]);
        if (!open && booleanEngine) {
            // Restart after each join so a bridge can connect several profiles.
            for (let i = 0; i < next.length; i++) {
                const other = next[i];
                if (used.has(i) || other.construction || other.instance || isLinkedSource(other,next) || other.open || isSketchCurve(other) || splineShape(other.shape) ||
                    other.rules.length || other.locks || related(other,true)) continue;
                const merged = booleanEngine.joinSketchProfiles(joined,other.outline.map(({X,Y}) => [X,Y]),true);
                if (!merged || merged.length > 256) continue;
                joined = merged;
                used.add(i);
                i = -1;
            }
        }
        if (used.size < 2 || joined.length > 256) return next;
        if (!open) {
            try { extrudeProfile(joined,1); }
            catch { return next; }
        }
        const first = Math.min(...used);
        const originalProfile = next.find((item,i) => used.has(i) && item.originalProfile !== undefined)?.originalProfile;
        return next.flatMap((item,i) => i === first ? [{
            open, points:joined, outline:joined.map(([X,Y]) => ({X,Y})),
            shape:open ? "Open path" : "Polygon", rules:[], originalProfile
        }] : used.has(i) ? [] : [item]);
    }
    function closeSketchPaths(next) {
        for (let index = 0; index < next.length; index++) {
            if (!next[index].open) continue;
            const joined = joinSketchDrawing(next,index,true);
            if (joined !== next) {
                next = joined;
                index = -1;
            }
        }
        return next;
    }
    function activateDrawing(index, tool = shape.value) {
        resetPlacement();
        drawingMove = null;
        if (drawings[index]?.instance) index = drawings.findIndex(drawing => drawing.key === drawings[index].instance.Source);
        activeDrawing = index;
        const drawing = drawings[index];
        shape.value = drawing?.shape ?? tool;
        rules = drawing?.rules ?? [];
        drawingLocks = drawing?.locks ?? null;
        drawingProjectionPins = drawing?.projectionPins ?? [];
        points.splice(0,points.length,...(drawing?.points ?? []));
        redoPoints.length = 0;
        drawSketch();
    }
    constructionButton.onclick = () => {
        if (geometryDrag || drawingDrag || sketchSelectionDrag) return;
        const targets = sketchSelectionMode ? drawings.filter(item => sketchSelection.has(item.key)) :
            activeDrawing >= 0 ? [drawings[activeDrawing]] : [];
        if (!targets.length) {
            const pointCount = shapePointCount();
            if (pointCount && points.length === pointCount && !startDrawing()) return;
            if (sketchSelectionMode) setSketchSelectionMode(null);
            if (sketchModify) setSketchModify(null);
            constructionMode = !constructionMode;
            drawSketch();
            status.textContent = constructionMode ? "New drawings are construction guides. Press X to draw regular geometry." :
                "New drawings are regular sketch geometry.";
            plane.focus({ preventScroll:true });
            return;
        }
        const keys = new Set(targets.filter(item => !item.instance).map(item => item.key));
        if (targets.some(item => item.instance && !keys.has(item.instance.Source))) {
            status.textContent = "Select the original drawing to change its linked copies.";
            return;
        }
        const construction = !targets.every(item => item.construction);
        try {
            const before = allDrawings();
            const next = regenerateLinkedDrawings(before.map(item =>
                keys.has(item.key) ? { ...item,construction } : item));
            commitRelationEdit(before,next,relations);
            status.textContent = construction ? "Converted selection to construction geometry." : "Converted selection to regular geometry.";
            plane.focus({ preventScroll:true });
        } catch (error) { status.textContent = error.message; }
    };
    function splitDrawings(next, index) {
        const cutter = next[index];
        if (!cutter?.open || cutter.construction || !straightPath(cutter.shape)) return next;
        const path = cutter.points;
        let split = false;
        const result = next.flatMap((drawing,i) => {
            if (i === index || drawing.open || drawing.construction) return [drawing];
            const regions = splitSketchProfile(drawing.outline.map(({X,Y}) => [X,Y]),path);
            if (regions.length < 2) return [drawing];
            if (drawing.instance || isLinkedSource(drawing,next))
                throw new Error("Remove linked copies before splitting this profile.");
            if (related(drawing,true)) throw new Error("Remove the affected constraints and dimensions before splitting this profile.");
            split = true;
            return regions.map((points,region) => ({
                open:false, points, outline:points.map(([X,Y]) => ({X,Y})),
                shape:"Polygon", rules:[], originalProfile:region === 0 ? drawing.originalProfile : undefined
            }));
        });
        if (!split) return next;
        const profiles = result.filter(drawing => drawing !== cutter);
        if (profiles.length > 64 || profiles.some(drawing => drawing.points.length > 256))
            throw new Error("The split exceeds the sketch's drawing or vertex limit.");
        return profiles;
    }
    function switchDrawing(index, tool, closePolyline = false, onlyIfJoined = false) {
        try {
            const next = allDrawings(closePolyline);
            const split = activeDrawing < 0 && points.length ? splitDrawings(next,next.length-1) : next;
            if (onlyIfJoined && split !== next) return false;
            const joined = split !== next ? split : activeDrawing < 0 && points.length ?
                joinSketchDrawing(next,next.length-1,onlyIfJoined) : next;
            if (onlyIfJoined && joined === next) return false;
            const placedPath = activeDrawing < 0 && (shape.value === "Line" && points.length === 2 ||
                splineShape(shape.value) && points.length >= 4);
            if (joined !== next || placedPath) {
                topologyUndo.push(snapshot(split !== next || placedPath ? drawings : next));
                topologyRedo.length = 0;
            }
            drawings.splice(0,drawings.length,...joined);
            activateDrawing(index < 0 ? -1 : joined.indexOf(next[index]),tool);
            if (joined === next) sketchHint();
            else status.textContent = split !== next ? "Profile split into separately selectable regions." :
                "Connected drawings combined.";
            return true;
        } catch (error) {
            drawingChoice.value = String(activeDrawing);
            status.textContent = error.message;
            return false;
        }
    }
    function startDrawing(tool = shape.value) {
        return switchDrawing(-1,tool);
    }
    function setSketchModify(mode) {
        clearSketchOverlap();
        clearSketchCutReview();
        extendLanding.setAttribute("hidden","");
        const wasRepair = isProfileRepair(sketchModify);
        if (mode && sketchSelectionMode) setSketchSelectionMode(null);
        sketchModify = mode;
        inspectedRelation = replacingRelation = null;
        plane.classList.toggle("sketch-modifying",!!mode);
        if (wasRepair || isProfileRepair(mode)) clearProfileRepair();
        projectionHover = projectionSnap = null;
        projectGeometryButton.setAttribute("aria-pressed",mode === "project");
        paintSketchProjections();
        redraw();
        failedConstraint = null;
        paintDragLimit(null);
        relationPicks = [];
        relationHover = null;
        for (const [kind,button] of Object.entries(relationButtons)) button.setAttribute("aria-pressed",mode === kind);
        paintRelationMarkers();
        firstCombineProfile = -1;
        modifyPreview.removeAttribute("points");
        editPreview.removeAttribute("points");
        for (const tool of sketchEditTools) byId("sketch-"+tool).setAttribute("aria-pressed",mode === tool);
        const cornerMode = mode === "fillet" || mode === "chamfer";
        byId("sketch-corner-options").hidden = !cornerMode;
        if (cornerMode) byId("sketch-corner-label").textContent = `${mode === "fillet" ? "Radius" : "Setback"} (${units})`;
        dimensionTool.setAttribute("aria-pressed",mode === "dimension");
        dimensionKind.hidden = mode !== "dimension";
        if (mode === "trim") status.textContent = "Hover or tap a segment to trim it.";
        if (mode === "combine") status.textContent = "Select two closed profiles to combine.";
        if (mode === "break") status.textContent = "Click an edge to split it at that point.";
        if (mode === "offset") status.textContent = "Select an original profile or path to offset.";
        if (mode === "extend") status.textContent = "Click near the end of a line, open polyline, arc, or spline to extend it to the nearest intersection.";
        if (cornerMode) status.textContent = `Enter a ${mode === "fillet" ? "radius" : "setback"} and click a shared corner between lines or arcs.`;
        if (mode === "project") status.textContent = "Click an existing edge, curve, or hole center to project it. Press Esc to draw.";
        if (mode === "dimension") sketchDimensionHint();
        if (relationButtons[mode]) showRelationHint();
        drawRelationList();
        drawDrivingDimensions();
    }
    const isSketchCurve = drawing => ["Circle","Three-point circle","Arc"].includes(drawing.shape);
    const isSketchStraight = drawing => straightPath(drawing.shape) || drawing.shape === "Polygon";
    const isPointOnCurve = kind => kind === "Midpoint" || kind === "PointOnCurve";
    const isPointDistance = kind => kind === "Distance" || sketchDimensionAxis(kind) >= 0;
    const canAttachSketchPoint = (point,curve,drawing) => point.Drawing !== curve.Drawing ||
        curve.Edge !== undefined && ![curve.Edge,(curve.Edge+1)%sketchDimensionVertices(drawing).length]
            .includes(point.ProfilePoint ?? point.Point);
    function regenerateDrawing(drawing, controls = drawing.points) {
        const profile = isSketchStraight(drawing) ? controls : shapeProfile(drawing.shape,controls);
        if (profile.length < 2 || profile.some((point,i) =>
            (i || !drawing.open) && Math.hypot(...subtract(point,profile.at(i-1))) < 1e-7))
            throw new Error("That change would collapse a sketch segment.");
        if (!drawing.open) extrudeProfile(profile,1);
        return { ...drawing,points:controls,outline:profile.map(([X,Y]) => ({X,Y})) };
    }
    function restoreSketchDrawing(drawing,saved) {
        const key = typeof saved?.Key === "string" ? saved.Key : crypto.randomUUID();
        drawing = { ...drawing,key,axisAligned:saved?.AxisAligned === true,projectionPins:saved?.Pins ?? [],
            instance:saved?.Instance,projectionSplit:saved?.ProjectionSplit };
        const count = saved?.Shape && shapePointCount(saved.Shape);
        const spline = splineShape(saved?.Shape);
        if ((count || spline) && openSketchTool(saved.Shape) === drawing.open &&
            Array.isArray(saved.Points) && (spline ? saved.Points.length <= 256 : saved.Points.length === count) &&
            saved.Points.every(point => Array.isArray(point) && point.length === 2 && point.every(Number.isFinite))) {
            try { return regenerateDrawing({ ...drawing,shape:saved.Shape },saved.Points); }
            catch { return drawing; }
        }
        if (drawing.locks?.Tool === "Rectangle" && !drawing.axisAligned && drawing.points.length === 4) {
            const [a,b,c,d] = drawing.points;
            if (a[1] === b[1] && b[0] === c[0] && c[1] === d[1] && d[0] === a[0])
                return { ...drawing,shape:"Rectangle",points:[a,c] };
        }
        if (!drawing.open && drawing.points.length === 96 &&
            (!drawing.locks || drawing.locks.Tool === "Circle")) {
            const center = [0,1].map(axis => drawing.points.reduce((sum,p) => sum+p[axis],0)/96);
            const radius = Math.hypot(...subtract(drawing.points[0],center));
            if (radius > .01 && drawing.points.every(point => Math.abs(Math.hypot(...subtract(point,center))-radius) < 1e-7))
                return { ...drawing,shape:"Circle",points:[center,[center[0]+radius,center[1]]] };
        }
        return drawing;
    }
    function saveSketchControls(drawing) {
        return { Key:drawing.key, AxisAligned:drawing.axisAligned || undefined,
            Pins:drawing.projectionPins?.length ? drawing.projectionPins : undefined,
            Instance:drawing.instance,ProjectionSplit:drawing.projectionSplit,
            ...(drawing.shape && (shapePointCount(drawing.shape) || splineShape(drawing.shape)) &&
                { Shape:drawing.shape, Points:drawing.points }) };
    }
    function readSketchRelations(saved,items) {
        if (!Array.isArray(saved)) return [];
        const byKey = new Map(items.map(drawing => [drawing.key,drawing]));
        const validPoint = (ref,drawing) => Number.isInteger(ref.Point) && ref.Point >= 0 && ref.Point < drawing.points.length;
        const validEdge = (ref,drawing) => isSketchStraight(drawing) && Number.isInteger(ref.Edge) &&
            ref.Edge >= 0 && ref.Edge < drawing.points.length-(drawing.open ? 1 : 0);
        const profileIndex = (index,drawing) => Number.isInteger(index) && index >= 0 &&
            index < sketchDimensionVertices(drawing).length;
        const dimensionEdge = (ref,drawing) => validEdge(ref,drawing) ||
            hasGeneratedDimensionEdges(drawing) && profileIndex(ref.Edge,drawing);
        const dimensionPoint = (ref,drawing) => ref.Center ? isSketchCurve(drawing) :
            ref.ProfilePoint !== undefined ? hasGeneratedDimensionEdges(drawing) &&
                profileIndex(ref.ProfilePoint,drawing) : validPoint(ref,drawing);
        return saved.slice(0,128).filter(relation => {
            const { Kind,A,B,Axis,Position,Value,Sense,Reference } = relation ?? {};
            const a = byKey.get(A?.Drawing);
            if (!a) return false;
            if (Kind === "Fix") return validPoint(A,a) && Array.isArray(Position) &&
                Position.length === 2 && Position.every(Number.isFinite);
            const b = byKey.get(B?.Drawing);
            if (isSketchDimension(relation)) {
                const axis = sketchDimensionAxis(Kind);
                if (a.instance || b?.instance || !Number.isFinite(Value) || Value < 0 ||
                    Value > (Kind === "Angle" ? 180 : 10000) ||
                    !Reference && axis < 0 && Kind !== "Angle" && Value === 0) return false;
                if (Kind === "Length") return dimensionEdge(A,a);
                if (Kind === "Radius" || Kind === "Diameter") return isSketchCurve(a);
                if (Kind === "Chamfer Setback") {
                    const leg = (ref,drawing) => dimensionEdge(ref,drawing) && Number.isInteger(ref.Point) &&
                        [ref.Edge,(ref.Edge+1)%sketchDimensionVertices(drawing).length].includes(ref.Point);
                    const arcEnd = (ref,drawing) => drawing.shape === "Arc" && [0,1].includes(ref.Point) &&
                        ref.Edge === undefined;
                    return b && (leg(A,a) && leg(B,b) || [1,-1].includes(Sense) &&
                        (leg(A,a) || arcEnd(A,a)) && arcEnd(B,b));
                }
                if (Kind === "Angle") return (Sense === 1 || Sense === -1) && b &&
                    dimensionEdge(A,a) && dimensionEdge(B,b);
                return b && (axis < 0 || Sense === 1 || Sense === -1) && dimensionPoint(A,a) && dimensionPoint(B,b);
            }
            if (!b) return false;
            if (isPointOnCurve(Kind)) return !a.instance && !b.instance && dimensionPoint(A,a) &&
                canAttachSketchPoint(A,B,b) && (B.Edge === undefined ?
                    Kind === "PointOnCurve" && (isSketchCurve(b) || splineShape(b.shape)) : dimensionEdge(B,b));
            if (Kind === "Coincident") return validPoint(A,a) && validPoint(B,b);
            if (Kind === "Equal") return validEdge(A,a) && validEdge(B,b) ||
                A.Edge === undefined && B.Edge === undefined && isSketchCurve(a) && isSketchCurve(b);
            if (Kind === "Parallel" || Kind === "Perpendicular") return validEdge(A,a) && validEdge(B,b);
            if (Kind === "Concentric") return isSketchCurve(a) && isSketchCurve(b);
            if (Kind === "Symmetry") {
                const axis = byKey.get(Axis?.Drawing);
                return !!axis && validEdge(Axis,axis) && validPoint(A,a) && validPoint(B,b);
            }
            const tangentValid = (ref,drawing) => validPoint(ref,drawing) && (ref.Edge !== undefined ?
                validEdge(ref,drawing) && [ref.Edge,(ref.Edge+1)%drawing.points.length].includes(ref.Point) :
                tangentEnds(drawing).includes(ref.Point));
            return Kind === "Tangent" && tangentValid(A,a) && tangentValid(B,b) && (A.Edge === undefined || B.Edge === undefined);
        });
    }
    function resolveRelations(items,next,pin,refs = sketchProjections) {
        const constraints = [...next,...projectionPinRelations(items,refs)];
        if (!constraints.length) return items;
        return solveSketchRelations(items,constraints,pin).map((drawing,i) =>
            drawing === items[i] ? drawing : regenerateDrawing(drawing));
    }
    function commitRelationEdit(before,next,nextRelations,index = -1,nextProjections = sketchProjections) {
        if (next.some(item => item.instance?.Type === "Offset")) next = regenerateLinkedDrawings(next);
        topologyUndo.push(snapshot(before));
        topologyRedo.length = 0;
        relations = nextRelations;
        sketchProjections = nextProjections;
        failedConstraint = null;
        paintDragLimit(null);
        drawings.splice(0,drawings.length,...next);
        if (sketchSelectionMode) {
            const keys = new Set(next.map(item => item.key));
            sketchSelection = new Set([...sketchSelection].filter(key => keys.has(key)));
        }
        activateDrawing(index);
    }
    const sketchCopyDialog = byId("sketch-copy-dialog");
    const sketchCopyForm = byId("sketch-copy-form");
    const sketchCopyFields = sketchCopyForm.elements;
    const sketchCopyList = byId("sketch-copy-list");
    const sketchMirrorPreview = byId("sketch-mirror-preview");
    const sketchPatternPreview = byId("sketch-pattern-preview"), sketchPatternSummary = byId("sketch-pattern-summary");
    makePopupDraggable(sketchCopyDialog);
    let sketchCopyEdit = null, sketchCopyMode = null, sketchMirrorAxes = [], sketchCopyGroup;
    const linkedCopyName = type => ({ Mirror:"Mirror",Linear:"Linear pattern",Circular:"Circular pattern",Offset:"Offset" })[type];
    function sketchDrawingName(drawing,index) {
        const name = drawing.instance ? drawing.instance.Type === "Offset" ? "Linked offset" :
            linkedCopyName(drawing.instance.Type) + " copy " + drawing.instance.Index :
            `${index+1}. ${drawing.shape}`;
        return name + (drawing.construction ? " (Construction)" : "");
    }
    function syncSketchCopyForm() {
        const mirror = sketchCopyMode === "Mirror", offset = sketchCopyMode === "Offset", pattern = sketchCopyMode === "Pattern";
        const linear = pattern && sketchCopyFields.Type.value === "Linear";
        byId("sketch-copy-axis").hidden = !mirror;
        byId("sketch-copy-pattern").hidden = !pattern;
        byId("sketch-copy-count").hidden = !pattern;
        byId("sketch-copy-linear").hidden = !linear;
        byId("sketch-copy-circular").hidden = !pattern || linear;
        byId("sketch-copy-offset").hidden = !offset;
        const direction = byId("sketch-offset-direction");
        direction.hidden = !offset;
        if (offset) {
            const source = drawings.find(drawing => drawing.key === sketchCopyFields.Source.value);
            direction.textContent = source?.open ? "Positive offsets go to the left along the path from start to end." :
                "Positive offsets go outward. Negative offsets go inward.";
        }
        byId("sketch-pattern-hint").hidden = mirror;
        sketchCopyFields.Count.disabled = !pattern;
        sketchCopyFields.Axis.disabled = !mirror;
        sketchCopyFields.Distance.disabled = !offset;
        for (const name of ["X","Y"]) sketchCopyFields[name].disabled = !linear;
        for (const name of ["CenterX","CenterY","Radius","Angle"]) sketchCopyFields[name].disabled = !pattern || linear;
        sketchPatternSummary.hidden = mirror;
    }
    function previewSketchMirror() {
        if (!sketchCopyDialog.open || sketchCopyMode !== "Mirror") {
            sketchMirrorPreview.removeAttribute("d");
            return;
        }
        const axis = sketchMirrorAxes[Number(sketchCopyFields.Axis.value)];
        if (!axis) return;
        const [a,b] = axis.Drawing ? sketchMirrorLine(axis,new Map(drawings.map(drawing => [drawing.key,drawing]))) :
            axis.Kind === "Horizontal" ? [[-110,0],[110,0]] : [[0,-110],[0,110]];
        sketchMirrorPreview.setAttribute("d","M "+svgPoints([a,b]));
    }
    function openSketchCopy(mode,rule = null,preferred = drawings[activeDrawing]?.key) {
        if (!startDrawing()) return;
        drawings.splice(0,drawings.length,...drawings.map(drawing => drawing.key ? drawing :
            { ...drawing,key:crypto.randomUUID() }));
        const originals = drawings.filter(drawing => !drawing.instance);
        if (!originals.length) {
            status.textContent = "Draw a shape first, then create linked copies.";
            return;
        }
        setSketchModify(null);
        sketchCopyEdit = rule;
        sketchCopyMode = mode;
        sketchCopyGroup = rule?.Group ?? crypto.randomUUID();
        byId("sketch-copy-apply").disabled = false;
        byId("sketch-copy-title").textContent = "Sketch "+mode;
        byId("sketch-copy-error").textContent = "";
        sketchCopyFields.Source.replaceChildren(...originals.map(drawing =>
            new Option(sketchDrawingName(drawing,drawings.indexOf(drawing)),drawing.key)));
        sketchCopyFields.Source.value = rule?.Source ?? preferred ?? originals.at(-1).key;
        if (!sketchCopyFields.Source.value) sketchCopyFields.Source.value = originals.at(-1).key;
        sketchMirrorAxes = [{ Kind:"Horizontal" },{ Kind:"Vertical" }];
        const axes = [new Option("Horizontal sketch axis","0"),new Option("Vertical sketch axis","1")];
        for (const drawing of mode === "Mirror" ? originals : []) {
            if (!isSketchStraight(drawing) && !["Rectangle","Triangle","Hexagon","Three-point rectangle"].includes(drawing.shape))
                continue;
            const name = sketchDrawingName(drawing,drawings.indexOf(drawing));
            for (let edge = 0; edge < drawing.outline.length-(drawing.open ? 1 : 0); edge++) {
                axes.push(new Option(`${name} · Edge ${edge+1}`,String(sketchMirrorAxes.length)));
                sketchMirrorAxes.push({ Drawing:drawing.key,Edge:edge });
            }
        }
        sketchCopyFields.Axis.replaceChildren(...axes);
        const axis = sketchMirrorAxes.findIndex(item => JSON.stringify(item) === JSON.stringify(rule?.Axis));
        sketchCopyFields.Axis.value = String(Math.max(0,axis));
        sketchCopyFields.Type.value = rule?.Type === "Circular" ? "Circular" : "Linear";
        sketchCopyFields.Count.value = rule?.Expressions?.Count?.Text ??
            (rule ? drawings.filter(drawing => drawing.instance?.Group === rule.Group).length : 2);
        for (const [name,value,label] of [["X",rule?.Step?.[0] ?? 25,"Step X"],["Y",rule?.Step?.[1] ?? 0,"Step Y"],
            ["CenterX",rule?.Center?.[0] ?? 0,"Center X"],["CenterY",rule?.Center?.[1] ?? 0,"Center Y"],
            ["Radius",rule?.Radius,"Copy radius"]]) {
            const input = sketchCopyFields[name];
            input.value = rule?.Expressions?.[name]?.Text ?? (value === undefined ? "" : shownLength(value));
            input.previousElementSibling.textContent = `${label} (${units})`;
        }
        sketchCopyFields.Angle.value = rule?.Expressions?.Angle?.Text ?? rule?.Angle ?? 90;
        sketchCopyFields.Distance.value = rule?.Expressions?.Distance?.Text ?? shownLength(rule?.Distance ?? 2);
        sketchCopyFields.Distance.previousElementSibling.textContent = "Distance ("+units+")";
        syncSketchCopyForm();
        sketchCopyDialog.showModal();
        previewSketchMirror();
        previewSketchPattern();
    }
    for (const mode of ["Mirror","Pattern"]) byId("sketch-"+mode.toLowerCase()).onclick = event => {
        event.currentTarget.closest("details").open = false;
        openSketchCopy(mode);
    };
    byId("sketch-copy-cancel").onclick = () => sketchCopyDialog.close();
    sketchCopyForm.onchange = () => { syncSketchCopyForm(); previewSketchMirror(); previewSketchPattern(); };
    sketchCopyForm.oninput = previewSketchPattern;
    sketchCopyDialog.addEventListener("close",() => { previewSketchMirror(); sketchPatternPreview.replaceChildren(); });
    const copyFieldKinds = { Count:"scalar",X:"length",Y:"length",CenterX:"length",CenterY:"length",
        Radius:"length",Angle:"angle",Distance:"length" };
    function evaluateSketchCopyRule(rule,count,values) {
        function field(name,fallback) {
            const expression = rule.Expressions?.[name];
            if (!expression) return fallback;
            const kind = copyFieldKinds[name];
            try {
                const result = evaluateSketchExpression(expression.Text,key => {
                    if (!values.has(key)) throw new Error(`Unknown parameter “${key}”.`);
                    return values.get(key);
                });
                if (result.kind !== "scalar" && result.kind !== kind)
                    throw new Error(kind === "scalar" ? "Use a unitless count." : `Use a ${kind}.`);
                return result.value*(result.kind === "scalar" && kind === "length" && expression.Units === "in" ? 25.4 : 1);
            } catch (error) { throw new Error(`${name === "Count" ? "Copies" : name}: ${error.message}`); }
        }
        if (rule.Type === "Offset") {
            const Distance = field("Distance",rule.Distance);
            if (!(Math.abs(Distance) >= .01 && Math.abs(Distance) <= 10000))
                throw new Error("Enter an offset of 0.01–10,000 mm in either direction.");
            return { rule:{ ...rule,Distance },count:1 };
        }
        count = field("Count",count);
        if (!Number.isInteger(count) || count < 1 || count > 63) throw new Error("Enter a whole copy count from 1 to 63.");
        if (rule.Type === "Linear") {
            const Step = ["X","Y"].map((name,i) => field(name,rule.Step?.[i]));
            if (!Step.every(Number.isFinite) || Math.hypot(...Step) < 1e-7) throw new Error("Enter a nonzero X or Y step.");
            return { rule:{ ...rule,Step },count };
        }
        const Center = ["CenterX","CenterY"].map((name,i) => field(name,rule.Center?.[i]));
        const Angle = field("Angle",rule.Angle), Radius = field("Radius",rule.Radius);
        if (!Center.every(Number.isFinite) || !Number.isFinite(Angle) || Math.abs(Angle) > 36000)
            throw new Error("Enter a valid center and angle.");
        if (Radius !== undefined && (!(Radius > 0) || !Number.isFinite(Radius) || Radius > 5000))
            throw new Error("Enter a copy radius above zero and at most 5,000 mm.");
        const angles = new Set([0]);
        for (let i = 1; i <= count; i++) {
            const angle = Math.round(((i*Angle%360+360)%360)*1e6)%360000000;
            if (angles.has(angle)) throw new Error("Choose an angle that gives each copy a distinct position.");
            angles.add(angle);
        }
        return { rule:{ ...rule,Center,Angle,Radius },count };
    }
    function resizeSketchCopyGroup(before,rule,count) {
        const previous = before.filter(drawing => drawing.instance?.Group === rule.Group);
        if (before.length-previous.length+count > 64) throw new Error("Choose a copy count that keeps the sketch within 64 drawings.");
        const next = before.filter(drawing => drawing.instance?.Group !== rule.Group);
        const copies = Array.from({length:count},(_,i) => ({
            ...(previous.find(drawing => drawing.instance.Index === i+1) ?? { key:`${rule.Group}:copy:${i+1}` }),
            instance:{ ...rule,Index:i+1 }
        }));
        next.splice(previous.length ? before.indexOf(previous[0]) : next.length,0,...copies);
        return next;
    }
    function sketchCopyPlan() {
        const before = allDrawings(), Source = sketchCopyFields.Source.value, Group = sketchCopyGroup;
        if (!before.some(drawing => !drawing.instance && drawing.key === Source)) throw new Error("Choose an original drawing.");
        const Type = sketchCopyMode === "Pattern" ? sketchCopyFields.Type.value : sketchCopyMode;
        let rule = { Type,Source,Group }, count = 1;
        if (Type === "Mirror") {
            rule.Axis = sketchMirrorAxes[Number(sketchCopyFields.Axis.value)];
            if (!rule.Axis) throw new Error("Choose a mirror line.");
        } else {
            const names = Type === "Offset" ? ["Distance"] :
                Type === "Linear" ? ["Count","X","Y"] : ["Count","CenterX","CenterY","Radius","Angle"];
            const fields = names.flatMap(name => {
                const Text = sketchCopyFields[name].value.trim(), prior = sketchCopyEdit?.Expressions?.[name];
                return name === "Radius" && !Text ? [] : [[name,{ Text,Units:prior?.Text === Text ? prior.Units : units }]];
            });
            ({ rule,count } = evaluateSketchCopyRule({ ...rule,Expressions:Object.fromEntries(fields) },0,
                evaluateSketchParameters(project.Parameters ?? [])));
            const expressions = fields.filter(([,entry]) => {
                const bare = entry.Text.replace(/^[+-]/,"");
                return !(bare && sketchNumberToken.exec(bare)?.[0] === bare);
            });
            rule.Expressions = expressions.length ? Object.fromEntries(expressions) : undefined;
        }
        const next = regenerateLinkedDrawings(resizeSketchCopyGroup(before,rule,count));
        return { before,next,Type,Group };
    }
    function sketchCopyDifference(before,after) {
        const old = new Map(before.map(item => [item.key,item])), current = new Map(after.map(item => [item.key,item]));
        return { added:after.filter(item => !old.has(item.key)), removed:before.filter(item => !current.has(item.key)),
            moved:after.filter(item => {
                const prior = old.get(item.key);
                return prior && (prior.outline.length !== item.outline.length || item.outline.some(({X,Y},i) =>
                    Math.hypot(X-prior.outline[i].X,Y-prior.outline[i].Y) > 1e-7));
            }) };
    }
    function previewSketchPattern() {
        if (!sketchCopyDialog.open || sketchCopyMode === "Mirror") return;
        sketchPatternPreview.replaceChildren();
        sketchPatternSummary.textContent = "";
        byId("sketch-copy-error").textContent = "";
        try {
            const { before,next,Type,Group } = sketchCopyPlan();
            const old = before.filter(item => item.instance?.Group === Group), after = next.filter(item => item.instance?.Group === Group);
            const { added,removed,moved } = sketchCopyDifference(old,after);
            const append = (item,style) => {
                const outline = item.outline.map(({X,Y}) => [X,Y]);
                const path = document.createElementNS("http://www.w3.org/2000/svg","path");
                path.setAttribute("d","M "+svgPoints(outline)+(item.open ? "" : " Z"));
                if (style) path.classList.add(style);
                sketchPatternPreview.append(path);
            };
            for (const item of after) append(item);
            for (const item of removed) append(item,"removed");
            sketchPatternSummary.textContent = Type === "Offset" ?
                "Offset "+shownLength(after[0].instance.Distance)+" "+units :
                `${after.length} copies · ${added.length} added · ${moved.length} changed · ${removed.length} removed`;
            byId("sketch-copy-apply").disabled = false;
        } catch (error) {
            byId("sketch-copy-error").textContent = error.message;
            byId("sketch-copy-apply").disabled = true;
        }
    }
    sketchCopyForm.onsubmit = event => {
        event.preventDefault();
        try {
            const { before,next,Type } = sketchCopyPlan();
            commitRelationEdit(before,next,relations);
            sketchCopyDialog.close();
            status.textContent = Type === "Offset" ? "Linked offset updated." :
                linkedCopyName(Type) + " updated. Edit the original to reshape the linked copies.";
        } catch (error) { byId("sketch-copy-error").textContent = error.message; }
    };
    function drawSketchCopyList() {
        const groups = new Map();
        for (const drawing of drawings) if (drawing.instance) {
            const id = drawing.instance.Group;
            if (!groups.has(id)) groups.set(id,[]);
            groups.get(id).push(drawing);
        }
        sketchCopyList.hidden = !groups.size;
        sketchCopyList.replaceChildren(...[...groups.values()].map(items => {
            const { instance } = items[0], original = drawings.findIndex(drawing => drawing.key === instance.Source);
            const row = document.createElement("li"), label = document.createElement("span");
            label.textContent = instance.Type === "Offset" ?
                `Offset · ${shownLength(instance.Distance)} ${units} · Drawing ${original+1}` :
                `${linkedCopyName(instance.Type)} · ${items.length} ${items.length === 1 ? "copy" : "copies"} of drawing ${original+1}`;
            row.append(label);
            const mode = ["Mirror","Offset"].includes(instance.Type) ? instance.Type : "Pattern";
            for (const [text,action] of [["Edit",() => openSketchCopy(mode,instance)],
                ["Remove",() => {
                    try {
                        const before = allDrawings();
                        commitRelationEdit(before,before.filter(drawing => drawing.instance?.Group !== instance.Group),relations);
                        status.textContent = "Linked copies removed.";
                    } catch (error) { status.textContent = error.message; }
                }]]) {
                const button = document.createElement("button");
                button.type = "button";
                button.textContent = text;
                button.setAttribute("aria-label",text+" "+linkedCopyName(instance.Type));
                button.onclick = action;
                row.append(button);
            }
            return row;
        }));
    }
    function showRelationHint() {
        const text = {
            Coincident:["Pick the first point.","Pick the point to join to it."],
            Midpoint:["Pick the point to constrain.","Pick a straight segment to use its midpoint."],
            PointOnCurve:["Pick the point to constrain.","Pick a segment, circle, arc, or spline to keep it on."],
            Tangent:["Pick a line near an end, or an arc or spline endpoint.","Pick the line, arc, or spline to join tangentially."],
            Equal:["Pick a line segment, circle, or arc.","Pick another segment or round curve of the same type."],
            Parallel:["Pick the first line segment.","Pick a second line segment to make parallel."],
            Perpendicular:["Pick the first line segment.","Pick a second line segment to make perpendicular."],
            Concentric:["Pick the first circle or arc.","Pick a second circle or arc to share its center."],
            Symmetry:["Pick the first point to mirror.","Pick its matching point.","Pick a straight edge as the mirror axis."],
            Fix:["Pick a point to fix in place."]
        };
        status.textContent = (replacingRelation ? "Edit constraint. " : "") + text[sketchModify][relationPicks.length];
    }
    function relationEntity(drawing) {
        if (!["Rectangle","Triangle"].includes(drawing.shape)) return drawing;
        if (drawing.shape === "Triangle" && drawing.projectionPins?.length) return drawing;
        return { ...drawing,shape:"Polygon",axisAligned:drawing.shape === "Rectangle",
            projectionPins:drawing.projectionPins?.map(pin => ({ ...pin,Vertex:pin.Vertex === 1 ? 2 : pin.Vertex })),
            points:drawing.outline.map(({X,Y}) => [X,Y]) };
    }
    for (const [kind,button] of Object.entries(relationButtons)) button.onclick = () => {
        button.closest("details").open = false;
        if (sketchModify === kind) { setSketchModify(null); sketchHint(); return; }
        if (!startDrawing()) return;
        drawings.splice(0,drawings.length,...drawings.map(drawing =>
            drawing.key ? drawing : { ...drawing,key:crypto.randomUUID() }));
        setSketchModify(kind);
        drawSketch();
    };
    function tangentEnds(drawing) {
        return drawing.shape === "Arc" ? [0,1] : drawing.shape === "Spline" ? [0,drawing.points.length-2] : [];
    }
    function sketchDimensionHint() {
        const kind = dimensionKind.value, second = relationPicks.length > 0;
        status.textContent = ({
            Auto: second ? "Pick the second point or center." : "Pick an edge, circle, arc, or the first point.",
            Distance:second ? "Pick the second point or center." : "Pick the first point or center.",
            "Horizontal Distance":second ? "Pick the second point for the horizontal distance." : "Pick the first point or center.",
            "Vertical Distance":second ? "Pick the second point for the vertical distance." : "Pick the first point or center.",
            Length:"Pick a straight edge.", Angle:second ? "Pick the second straight edge." : "Pick the first straight edge.",
            Radius:"Pick a circle or arc.", Diameter:"Pick a circle or arc."
        })[kind];
    }
    dimensionTool.onclick = () => {
        if (sketchModify === "dimension") {
            setSketchModify(null);
            sketchHint();
        } else if (startDrawing()) {
            ensureDrawingKeys();
            setSketchModify("dimension");
            drawSketch();
        }
    };
    dimensionKind.onchange = () => {
        setSketchModify("dimension");
        plane.focus({ preventScroll:true });
    };
    function relationAt(event) {
        const matrix = sketchSurface.getScreenCTM();
        const screen = ([x,y]) => {
            const p = new DOMPoint(x+110,110-y).matrixTransform(matrix);
            return [p.x,p.y];
        };
        const pointer = [event.clientX,event.clientY];
        const candidates = [], tolerance = event.pointerType === "touch" ? 19 : 12;
        const attach = isPointOnCurve(sketchModify);
        function consider(drawing,samples,ref) {
            if (attach && relationPicks.length &&
                !canAttachSketchPoint(relationPicks[0],{ ...ref,Drawing:drawing.key },drawing)) return;
            let best = tolerance, value;
            for (let i = 0; i < Math.max(1,samples.length-1); i++) {
                const a = screen(samples[i]), b = screen(samples[i+1] ?? samples[i]);
                const [dx,dy] = subtract(b,a), [x,y] = subtract(pointer,a);
                const t = Math.max(0,Math.min(1,(x*dx+y*dy)/(dx*dx+dy*dy || 1)));
                const distance = Math.hypot(x-t*dx,y-t*dy);
                const Point = sketchModify === "Tangent" && ref.Edge !== undefined ?
                    (t <= .5 ? ref.Edge : (ref.Edge+1)%drawing.points.length) : ref.Point;
                const candidate = { Drawing:drawing.key,...ref,Point };
                if (distance >= best || relationPicks.some(pick => sameRelationReference(pick,candidate))) continue;
                best = distance;
                value = candidate;
            }
            if (!value) return;
            const label = ref.Edge !== undefined ? `Edge ${ref.Edge+1}` : ref.Center ? "Center" :
                samples.length === 1 ? `Point ${(ref.Point ?? ref.ProfilePoint)+1}` : "Curve";
            candidates.push({ key:JSON.stringify(value),source:drawings.find(item => item.key === drawing.key),
                label,samples,value,distance:best });
        }
        for (const item of drawings) {
            if (item.instance) continue;
            const drawing = relationEntity(item);
            const { points } = drawing;
            const straight = isSketchStraight(drawing);
            if (sketchModify === "dimension" || attach && !relationPicks.length) {
                const kind = dimensionKind.value;
                const pointMode = attach || isPointDistance(kind) || kind === "Auto";
                const generated = hasGeneratedDimensionEdges(drawing);
                const vertices = sketchDimensionVertices(drawing);
                if (pointMode) {
                    const indices = straight ? points.map((_,i) => i) : splineShape(drawing.shape) ?
                        points.flatMap((_,i) => i%2 === 0 ? [i] : []) : tangentEnds(drawing);
                    for (const i of indices) consider(drawing,[points[i]],{ Point:i });
                    if (generated) vertices.forEach((point,i) => consider(drawing,[point],{ ProfilePoint:i }));
                    if (isSketchCurve(drawing)) consider(drawing,[sketchCurveCenter(points)],{ Center:true });
                }
                if (!attach && (straight || generated) && (["Length","Angle"].includes(kind) || kind === "Auto" && !relationPicks.length)) {
                    for (let i = 0; i < vertices.length-(drawing.open ? 1 : 0); i++)
                        consider(drawing,[vertices[i],vertices[(i+1)%vertices.length]],{ Edge:i });
                }
                if (!attach && isSketchCurve(drawing) && (["Radius","Diameter"].includes(kind) || kind === "Auto" && !relationPicks.length)) {
                    const curve = drawing.outline.map(({X,Y}) => [X,Y]);
                    if (!drawing.open) curve.push(curve[0]);
                    consider(drawing,curve,{});
                }
                continue;
            }
            if (attach) {
                if (straight || hasGeneratedDimensionEdges(drawing)) {
                    const vertices = sketchDimensionVertices(drawing);
                    for (let i = 0; i < vertices.length-Number(drawing.open); i++)
                        consider(drawing,[vertices[i],vertices[(i+1)%vertices.length]],{ Edge:i });
                } else if (sketchModify === "PointOnCurve" && (isSketchCurve(drawing) || splineShape(drawing.shape))) {
                    const samples = drawing.outline.map(({X,Y}) => [X,Y]);
                    if (!drawing.open) samples.push(samples[0]);
                    consider(drawing,samples,{});
                }
                continue;
            }
            if (sketchModify === "Tangent") {
                if (straight && relationPicks[0]?.Edge === undefined) {
                    for (let i = 0; i < points.length-(drawing.open ? 1 : 0); i++)
                        consider(drawing,[points[i],points[(i+1)%points.length]],{ Edge:i });
                }
                if (drawing.key !== relationPicks[0]?.Drawing)
                    for (const i of tangentEnds(drawing)) consider(drawing,[points[i]],{ Point:i });
                continue;
            }
            const pickPoint = ["Coincident","Fix"].includes(sketchModify) ||
                sketchModify === "Symmetry" && relationPicks.length < 2;
            const equalCurve = sketchModify === "Equal" && relationPicks.length && relationPicks[0].Edge === undefined;
            if (pickPoint) {
                const indices = straight ? points.map((_,i) => i) : splineShape(drawing.shape) ?
                    points.flatMap((_,i) => i%2 === 0 ? [i] : []) :
                    drawing.shape === "Arc" ? [0,1] : drawing.shape === "Circle" ? [0] : [];
                for (const i of indices) consider(drawing,[points[i]],{ Point:i });
            } else if (straight && sketchModify !== "Concentric" && !equalCurve) {
                for (let i = 0; i < points.length-(drawing.open ? 1 : 0); i++)
                    consider(drawing,[points[i],points[(i+1)%points.length]],{ Edge:i });
            } else if (isSketchCurve(drawing) && (sketchModify === "Concentric" ||
                sketchModify === "Equal" && (!relationPicks.length || equalCurve))) {
                const curve = drawing.outline.map(({X,Y}) => [X,Y]);
                if (!drawing.open) curve.push(curve[0]);
                consider(drawing,curve,{});
            }
        }
        return sketchOverlapChoice(event,sketchModify,candidates) ?? null;
    }
    function relationSamples(ref) {
        const index = (failedConstraint?.sources ?? drawings).findIndex(item => item.key === ref.Drawing);
        const source = (failedConstraint?.sources ?? drawings)[index];
        if (!source) return [];
        let drawing = relationEntity(source);
        if (!failedConstraint && index === activeDrawing && points.length === source.points.length &&
            points.some((point,i) => point !== source.points[i])) {
            try { drawing = relationEntity(regenerateDrawing(source,points)); }
            catch { /* Keep the last valid location if a draft is degenerate. */ }
        }
        if (ref.Center) return [sketchCurveCenter(drawing.points)];
        if (ref.Edge !== undefined || ref.ProfilePoint !== undefined) {
            const vertices = sketchDimensionVertices(drawing);
            if (ref.ProfilePoint !== undefined) return [vertices[ref.ProfilePoint]];
            const ends = [vertices[ref.Edge],vertices[(ref.Edge+1)%vertices.length]];
            return ref.Midpoint && ends.every(Boolean) ? [sketchMix(...ends,.5)] : ends;
        }
        if (ref.Point !== undefined) return [drawing.points[ref.Point]];
        const curve = drawing.outline.map(({X,Y}) => [X,Y]);
        if (!drawing.open) curve.push(curve[0]);
        return curve;
    }
    function paintRelationMarkers() {
        relationMarkers.replaceChildren();
        const markers = [[relationHover,""],...relationPicks.map(ref => [ref,"selected"])];
        if (sketchModify === "Midpoint" && relationHover?.Edge !== undefined)
            markers.push([{ ...relationHover,Midpoint:true },"selected"]);
        if (inspectedRelation && relations.includes(inspectedRelation)) {
            for (const ref of sketchRelationReferences(inspectedRelation)) markers.push([ref,"inspected"]);
        }
        for (const item of sketchCutPlan?.result?.discardedDetails ?? repairPlan?.result.discardedDetails ?? []) {
            for (const ref of item.relation ? sketchRelationReferences(item.relation) : [conflictReference(item)])
                markers.push([ref,"cut-incompatible"]);
        }
        if (failedConstraint) {
            for (const item of failedConstraint.items) {
                const refs = item.relation ? sketchRelationReferences(item.relation) : [conflictReference(item)];
                for (const ref of refs) markers.push([ref,"conflict"]);
            }
            if (!failedConstraint.drag) {
                for (const ref of sketchRelationReferences(failedConstraint.attempted)) markers.push([ref,"attempted"]);
            }
        }
        for (const [ref,style] of markers) {
            if (!ref) continue;
            const samples = relationSamples(ref).filter(point => point?.every(Number.isFinite));
            if (!samples.length) continue;
            const addPoint = ([x,y]) => {
                const marker = document.createElementNS("http://www.w3.org/2000/svg","circle");
                marker.setAttribute("cx",110+x);
                marker.setAttribute("cy",110-y);
                marker.setAttribute("r",2.4);
                if (style) marker.classList.add(style);
                relationMarkers.append(marker);
            };
            if (samples.length === 1) addPoint(samples[0]);
            else {
                const marker = document.createElementNS("http://www.w3.org/2000/svg","polyline");
                marker.setAttribute("points",svgPoints(samples));
                if (style) marker.classList.add(style);
                relationMarkers.append(marker);
                if (ref.Point !== undefined) addPoint(samples[ref.Point === ref.Edge ? 0 : 1]);
            }
        }
    }
    function sameRelationReference(a,b) {
        return (!a || !b) ? a === b : a.Drawing === b.Drawing && a.Edge === b.Edge &&
            a.Point === b.Point && a.Center === b.Center && a.ProfilePoint === b.ProfilePoint;
    }
    function pickSketchDimension(event) {
        const hit = relationAt(event);
        if (!hit) return;
        const item = drawings.find(drawing => drawing.key === hit.Drawing);
        const kind = dimensionKind.value;
        const Kind = kind !== "Auto" ? kind : hit.Point !== undefined || hit.Center || hit.ProfilePoint !== undefined ? "Distance" :
            hit.Edge !== undefined ? "Length" : item.shape === "Arc" ? "Radius" : "Diameter";
        if ((isPointDistance(Kind) || Kind === "Angle") && !relationPicks.length) {
            relationPicks = [hit];
            relationHover = null;
            paintRelationMarkers();
            sketchDimensionHint();
            return;
        }
        const [A,B] = [...relationPicks,hit];
        const duplicate = relations.find(relation =>
            (relation.Kind === Kind || ["Radius","Diameter"].includes(relation.Kind) &&
                ["Radius","Diameter"].includes(Kind)) &&
            (sameRelationReference(A,relation.A) && sameRelationReference(B,relation.B) ||
                B && sameRelationReference(A,relation.B) && sameRelationReference(B,relation.A)));
        if (duplicate) editSketchDimension(duplicate,duplicate.Kind === Kind ? duplicate : { Kind,A,B });
        else editSketchDimension(null,{ Kind,A,B });
    }
    function dimensionEntityMap(items = drawings) {
        return new Map(items.map(item => [item.key,relationEntity(item)]));
    }
    function editSketchDimension(existing,definition = existing) {
        if (sketchSelectionDrag || geometryDrag || dimensionDialog.open) return;
        if (!startDrawing()) return;
        const { Kind } = definition;
        const measured = sketchDimensionGeometry(dimensionEntityMap(),definition).measure();
        if (!Number.isFinite(measured)) {
            status.textContent = "The selected geometry has no measurable dimension.";
            return;
        }
        const value = existing?.Kind === Kind && !existing.Reference ? existing.Value : Math.abs(measured);
        dimensionEdit = { existing,definition,measured };
        byId("sketch-dimension-title").textContent = Kind;
        byId("sketch-dimension-unit").textContent = `Value (${Kind === "Angle" ? "°" : units})`;
        dimensionValue.value = existing?.Kind === Kind && existing.Formula ?
            existing.Formula : Number((Kind === "Angle" ? value : value/unitScale()).toPrecision(12));
        dimensionReference.checked = existing?.Reference === true;
        dimensionValue.disabled = dimensionReference.checked;
        dimensionError.hidden = true;
        drawDimensionBlockers([]);
        updateSketchFormulaResult();
        dimensionDialog.showModal();
        if (!dimensionValue.disabled) {
            dimensionValue.focus();
            dimensionValue.select();
        }
    }
    function readDimensionExpression() {
        const { existing,definition:{ Kind } } = dimensionEdit;
        const source = dimensionValue.value.trim();
        const inputUnits = existing?.Kind === Kind && existing.Formula === source ? existing.FormulaUnits : units;
        const Value = sketchFormulaDimension(source,Kind,inputUnits,evaluateSketchParameters(project.Parameters ?? []));
        const number = source.replace(/^[+-]/,"");
        const Formula = sketchNumberToken.exec(number)?.[0] === number ? undefined : source;
        return { Value,Formula,FormulaUnits:Formula ? inputUnits : undefined };
    }
    function updateSketchFormulaResult() {
        const output = byId("sketch-formula-result");
        output.textContent = "";
        if (dimensionReference.checked || !dimensionValue.value.trim()) return;
        try {
            const { Value,Formula } = readDimensionExpression();
            if (Formula) output.textContent = "Result " + dimensionCaption({ Kind:dimensionEdit.definition.Kind,Value });
        } catch { /* Display formula errors when the user applies the dimension. */ }
    }
    dimensionValue.oninput = () => {
        dimensionError.hidden = true;
        drawDimensionBlockers([]);
        updateSketchFormulaResult();
    };
    dimensionReference.onchange = () => {
        dimensionValue.disabled = dimensionReference.checked;
        dimensionError.hidden = true;
        drawDimensionBlockers([]);
        updateSketchFormulaResult();
    };
    byId("sketch-dimension-cancel").onclick = () => dimensionDialog.close();
    dimensionDialog.onclose = () => {
        dimensionEdit = null;
        drawDimensionBlockers([]);
        relationPicks = [];
        relationHover = null;
        paintRelationMarkers();
        if (sketchModify === "dimension" && !failedConstraint) sketchDimensionHint();
        if (!dimensionInspecting) plane.focus({ preventScroll:true });
        dimensionInspecting = false;
    };
    dimensionForm.onsubmit = event => {
        event.preventDefault();
        const { existing,definition,measured } = dimensionEdit;
        const { Kind,A,B } = definition;
        const Reference = dimensionReference.checked;
        dimensionError.hidden = true;
        let dimension;
        try { dimension = Reference ? { Value:Math.abs(measured) } : readDimensionExpression(); }
        catch (error) {
            dimensionError.textContent = error.message;
            dimensionError.hidden = false;
            return;
        }
        if (!existing && relations.length >= 128) {
            dimensionError.textContent = "A sketch can contain up to 128 constraints and dimensions.";
            dimensionError.hidden = false;
            return;
        }
        const relation = { Kind,A,B,...dimension,Reference:Reference || undefined,Suppressed:existing?.Suppressed,
            Sense:Kind === "Chamfer Setback" ? definition.Sense : Kind === "Angle" || sketchDimensionAxis(Kind) >= 0 ?
                definition.Sense ?? (measured < -1e-8 ? -1 : 1) : undefined };
        const base = relations.filter(item => item !== existing);
        const next = existing ? relations.map(item => item === existing ? relation : item) : [...relations,relation];
        const affected = new Set(sketchRelationReferences(relation).map(ref => ref.Drawing));
        const candidates = drawings.map(item => affected.has(item.key) ? relationEntity(item) : item);
        try {
            const solved = sketchRelationActive(relation) ? solveDrivingDimension(candidates,next,relation,base) : candidates;
            if (existing && inspectedRelation === existing) inspectedRelation = relation;
            commitRelationEdit(drawings,solved,next);
            dimensionDialog.close();
            status.textContent = Reference ? "Reference dimension saved." : `${Kind} dimension applied.`;
        } catch (error) {
            showSketchConflict(candidates,relation,drawings,base);
            dimensionError.textContent = error.message;
            dimensionError.hidden = false;
            drawDimensionBlockers(failedConstraint.items);
        }
    };
    function resizeTangentFillet(items,arc,size,relations) {
        const legs = relations.flatMap(relation => {
            if (relation.Kind !== "Tangent" || !sketchRelationActive(relation)) return [];
            const [curve,edge] = relation.A.Drawing === arc.key ? [relation.A,relation.B] :
                relation.B.Drawing === arc.key ? [relation.B,relation.A] : [];
            if (!curve || ![0,1].includes(curve.Point)) return [];
            const drawing = items.find(item => item.key === edge.Drawing);
            if (edge.Edge === undefined) return drawing?.shape === "Arc" ?
                [{ end:curve.Point,drawing,point:edge.Point,circular:true }] : [];
            const other = edge.Point === edge.Edge ? (edge.Edge+1)%drawing.points.length : edge.Edge;
            return [{ end:curve.Point, drawing, point:edge.Point, near:drawing.points[edge.Point], far:drawing.points[other] }];
        }).sort((a,b) => a.end-b.end);
        if (legs.length !== 2 || legs[0].end !== 0 || legs[1].end !== 1) return null;
        const [a,b] = legs;
        const radius = Math.hypot(...sketchDelta(sketchCurveCenter(arc.points),arc.points[0]));
        if (a.circular && b.circular) {
            const supports = legs.map(({ drawing }) => {
                const center = sketchCurveCenter(drawing.points);
                return [center,Math.hypot(...sketchDelta(center,drawing.points[0]))];
            });
            const args = legs.map(({ drawing,point }) => ({ points:drawing.points,vertex:point }));
            for (const corner of sketchCircleIntersections(...supports.flat())) {
                try {
                    const old = filletSketchArcs(...args,corner,radius).controls;
                    if (!old.every((point,i) => sketchPointsMatch(point,i === 2 ? sketchEditCurve(arc).at(.5) : arc.points[i])))
                        continue;
                    const points = filletSketchArcs(...args,corner,size).controls;
                    return items.map(item => {
                        if (item === arc) return { ...item,points };
                        const leg = legs.find(entry => entry.drawing === item);
                        return leg ? { ...item,points:moveSketchArcEndpoint(item.points,leg.point,points[leg.end]) } : item;
                    });
                } catch { /* The other intersection may be the original corner. */ }
            }
            return null;
        }
        if (a.circular || b.circular) return null;
        const hit = sketchLineIntersection(a.near,a.far,b.near,b.far);
        if (!hit) return null;
        const vertex = sketchMix(a.near,a.far,hit[0]);
        try {
            const old = sketchCornerPoints(vertex,a.far,b.far,radius,true);
            if (!sketchPointsMatch(old[0],arc.points[0]) || !sketchPointsMatch(old[1],arc.points[1]) ||
                !sketchPointsMatch(old[2],sketchEditCurve(arc).at(.5))) return null;
            const points = sketchCornerPoints(vertex,a.far,b.far,size,true);
            return items.map(item => {
                if (item === arc) return { ...item,points };
                const contacts = legs.filter(leg => leg.drawing === item);
                return contacts.length ? { ...item,points:item.points.map((point,i) => {
                    const contact = contacts.find(leg => leg.point === i);
                    return contact ? points[contact.end] : point;
                }) } : item;
            });
        } catch { return null; }
    }
    function solveDrivingDimension(candidates,relations,relation,existing,refs = sketchProjections) {
        const resolve = (items,pin) => resolveRelations(items,relations,pin,refs);
        const { Kind,A,B,Value,Sense } = relation;
        const moving = candidates.find(item => item.key === (B ?? A).Drawing);
        if (Kind === "Chamfer Setback") {
            const legs = sketchChamferLegs(dimensionEntityMap(candidates),A,B);
            const corner = sketchChamferCorner(legs,Sense);
            if (!corner) throw new Error("The chamfer sides must meet at a corner.");
            const [a,b] = legs;
            const contacts = a.drawing ? chamferSketchArcs({ points:a.drawing.points,vertex:A.Point },
                { points:b.drawing.points,vertex:B.Point },corner,Value).controls : b.drawing ?
                chamferSketchLineArc(corner,a.far,b.drawing,B.Point,Value).controls :
                sketchCornerPoints(corner,a.far,b.far,Value,false);
            const seed = candidates.map(item => {
                const arcLeg = legs.findIndex(({ ref,drawing }) => drawing && ref.Drawing === item.key);
                if (arcLeg >= 0)
                    return { ...item,points:moveSketchArcEndpoint(item.points,legs[arcLeg].ref.Point,contacts[arcLeg]) };
                const changes = legs.flatMap(({ ref },i) => ref.Drawing === item.key ? [[ref.Point,contacts[i]]] : []);
                if (!changes.length) return item;
                const points = item.points.slice();
                for (const [index,point] of changes) points[index] = point;
                return { ...item,points };
            });
            return resolve(seed);
        }
        if (moving.shape === "Arc" && ["Radius","Diameter"].includes(Kind)) {
            const seed = resizeTangentFillet(candidates,moving,Kind === "Diameter" ? Value/2 : Value,existing);
            if (seed) {
                try { return resolve(seed); }
                catch { /* Other constraints may need a different solution. */ }
            }
        }
        const free = !moving.rules.length && !moving.locks && !moving.projectionPins?.length &&
            !existing.some(item => sketchRelationActive(item) && sketchRelationReferences(item).some(ref => ref.Drawing === moving.key));
        let seed = candidates;
        if (free && Kind === "Angle" && A.Drawing !== B.Drawing && moving.shape === "Line") {
            const source = sketchDimensionVertices(candidates.find(item => item.key === A.Drawing));
            const [x,y] = sketchDelta(source[A.Edge],source[(A.Edge+1)%source.length]);
            const [a,b] = moving.points;
            const angle = Math.atan2(y,x)+Sense*Value*Math.PI/180;
            const length = Math.hypot(...subtract(b,a));
            seed = candidates.map(item => item === moving ? { ...item,points:[a,[a[0]+length*Math.cos(angle),a[1]+length*Math.sin(angle)]] } : item);
        } else if (free && ["Radius","Diameter"].includes(Kind) && moving.shape !== "Circle") {
            const { measure } = sketchDimensionGeometry(new Map(candidates.map(item => [item.key,item])),relation);
            const ratio = Value/measure(), center = sketchCurveCenter(moving.points);
            seed = candidates.map(item => item === moving ? { ...item,points:item.points.map(point =>
                point.map((value,i) => center[i]+(value-center[i])*ratio)) } : item);
        } else if (free && Kind === "Distance" && A.Drawing !== B.Drawing &&
            sketchDimensionGeometry(new Map(candidates.map(item => [item.key,item])),relation).measure() < 1e-8) {
            seed = candidates.map(item => item === moving ?
                { ...item,points:item.points.map(([x,y]) => [x+Value,y]) } : item);
        }
        const pin = Kind === "Length" ? { drawing:A.Drawing,point:hasGeneratedDimensionEdges(moving) ? 0 : A.Edge } :
            B && A.Drawing !== B.Drawing ? { drawing:A.Drawing } : null;
        if (pin) {
            try { return resolve(seed,pin); }
            catch { /* Allow other geometry to move if the preferred anchor is overconstrained. */ }
        }
        return resolve(seed);
    }
    function applySketchRelation(event) {
        const hit = relationAt(event);
        if (!hit) return;
        if (failedConstraint) {
            failedConstraint = null;
            drawRelationList();
            paintRelationMarkers();
        }
        const Kind = sketchModify;
        const required = Kind === "Fix" ? 1 : Kind === "Symmetry" ? 3 : 2;
        if (relationPicks.length+1 < required) {
            relationPicks.push(hit);
            paintRelationMarkers();
            showRelationHint();
            return;
        }
        const [A,B,Axis] = [...relationPicks,hit];
        const same = sameRelationReference;
        if (relations.some(item => item !== replacingRelation && item.Kind === Kind && same(item.Axis,Axis) &&
            (same(item.A,A) && same(item.B,B) || Kind !== "Tangent" && same(item.A,B) && same(item.B,A)))) {
            status.textContent = "That constraint is already applied.";
            return;
        }
        const original = replacingRelation;
        const relation = { Kind,A,B,Axis,Suppressed:original?.Suppressed };
        let candidates;
        try {
            if (!original && relations.length >= 128) throw new Error("A sketch can contain up to 128 geometric constraints.");
            const affected = new Set(sketchRelationReferences(relation).map(ref => ref.Drawing));
            candidates = drawings.map(drawing =>
                affected.has(drawing.key) ? relationEntity(drawing) : drawing);
            const first = candidates.find(drawing => drawing.key === A.Drawing);
            if (Kind === "Fix") relation.Position = first.points[A.Point].slice();
            if (Kind === "Concentric" && sketchRelationActive(relation)) {
                const second = candidates.findIndex(drawing => drawing.key === B.Drawing);
                const offset = subtract(sketchCurveCenter(first.points),sketchCurveCenter(candidates[second].points));
                candidates[second] = { ...candidates[second],points:candidates[second].points.map(point =>
                    point.map((value,i) => value+offset[i])) };
            } else if (sketchRelationActive(relation) && (Kind === "Parallel" || Kind === "Perpendicular") && A.Drawing !== B.Drawing) {
                const second = candidates.findIndex(drawing => drawing.key === B.Drawing);
                const target = candidates[second];
                if (straightPath(target.shape) && target.points.length === 2 && !related(target) && !target.rules.length) {
                    const [a,b] = target.points;
                    const [x,y] = subtract(first.points[(A.Edge+1)%first.points.length],first.points[A.Edge]);
                    const direction = Kind === "Perpendicular" ? [-y,x] : [x,y];
                    const delta = subtract(b,a), dotProduct = dot(delta,direction);
                    const scale = (dotProduct < 0 ? -1 : 1)*Math.hypot(...delta)/Math.hypot(...direction);
                    candidates[second] = { ...target,points:[a,a.map((value,i) => value+direction[i]*scale)] };
                }
            }
            const next = original ? relations.map(item => item === original ? relation : item) : [...relations,relation];
            const pin = Kind === "Symmetry" ? [{ drawing:A.Drawing,point:A.Point },{ drawing:Axis.Drawing }] :
                B && A.Drawing !== B.Drawing ? { drawing:isPointOnCurve(Kind) ? B.Drawing : A.Drawing } : null;
            let solved;
            if (pin) {
                try { solved = resolveRelations(candidates,next,pin); }
                catch { solved = resolveRelations(candidates,next); }
            } else solved = resolveRelations(candidates,next);
            relationPicks = [];
            relationHover = null;
            if (original) {
                setSketchModify(null);
                inspectedRelation = relation;
            }
            commitRelationEdit(drawings,solved,next);
            status.textContent = relationButtons[Kind].textContent+(original ? " updated." : " applied.");
        } catch (error) {
            if (candidates) showSketchConflict(candidates,relation,drawings,relations.filter(item => item !== original));
            status.textContent = error.message;
        }
    }
    function showSketchConflict(candidates,attempted,sources = candidates,existing = relations,solve) {
        const rule = attempted.Rule;
        const opposite = rule && rule.Kind < 2 && candidates.find(drawing => drawing.key === attempted.A.Drawing)
            ?.rules.find(item => item.Vertex === rule.Vertex && Number(item.Kind) === 1-rule.Kind);
        const diagnosis = opposite ? { items:[{ drawing:attempted.A.Drawing,rule:opposite }],complete:true } :
            findSketchConflict(candidates,[...existing,...projectionPinRelations(candidates,sketchProjections)],attempted,
                (items,next) => {
                    try {
                        if (solve) solve(items,next.filter(item => item !== attempted),[]);
                        else if (isSketchDimension(attempted)) solveDrivingDimension(items,next,attempted,
                            next.filter(item => item !== attempted),[]);
                        else resolveRelations(items,next,null,[]);
                        return true;
                    } catch { return false; }
                });
        displaySketchConflict({ attempted,sources,...diagnosis });
    }
    function displaySketchConflict(conflict) {
        failedConstraint = conflict;
        relationPicks = [];
        relationHover = null;
        paintDragLimit(conflict?.drag);
        drawRelationList();
        paintRelationMarkers();
        drawDrivingDimensions();
    }
    const vertexRuleName = rule => ["Horizontal Edge","Vertical Edge","Coincident with Origin"][Number(rule.Kind)];
    function conflictReference(item) {
        if (item.rule) return Number(item.rule.Kind) === 2 ? { Drawing:item.drawing,Point:item.rule.Vertex } :
            { Drawing:item.drawing,Edge:item.rule.Vertex };
        return { Drawing:item.drawing,...(segmentDimensions(item.tool) && { Edge:item.axis }) };
    }
    const constraintLabel = relation => relation.ProjectionId ? "Projected point" :
        relationButtons[relation.Kind]?.textContent ?? relation.Kind+" dimension";
    const constraintSelection = byId("sketch-constraint-selection");
    function selectConstraint(relation) {
        inspectedRelation = relation;
        paintRelationMarkers();
        drawDrivingDimensions();
        drawRelationList();
    }
    function constraintGeometryLabel(ref) {
        const index = drawings.findIndex(drawing => drawing.key === ref.Drawing);
        if (index < 0) return "Missing drawing";
        const name = sketchDrawingName(drawings[index],index);
        const feature = ref.Center ? "Center" : ref.Edge !== undefined ? "Edge "+(ref.Edge+1) :
            ref.Point !== undefined || ref.ProfilePoint !== undefined ? "Point "+((ref.Point ?? ref.ProfilePoint)+1) : "";
        return feature ? name+" · "+feature : name;
    }
    function blockerText(item) {
        const { relation,rule,tool,axis } = item;
        const kind = relation ? constraintLabel(relation) : rule ? vertexRuleName(rule) :
            "Locked "+(placementNames(tool)[segmentDimensions(tool) ? 0 : axis] ?? "Dimension").toLowerCase();
        const refs = relation ? sketchRelationReferences(relation) : [conflictReference(item)];
        return kind+" · "+refs.map(constraintGeometryLabel).join(" / ");
    }
    function inspectSketchBlocker(item) {
        if (dimensionDialog.open) {
            dimensionInspecting = true;
            dimensionDialog.close();
        }
        const conflict = failedConstraint;
        if (sketchModify) setSketchModify(null);
        const { relation } = item;
        if (relation && relations.includes(relation)) {
            inspectedRelation = relation;
            displaySketchConflict(conflict);
            byId("sketch-constraint-edit").focus({ preventScroll:true });
            return;
        }
        const ref = relation?.A ?? conflictReference(item);
        const index = drawings.findIndex(drawing => drawing.key === ref.Drawing);
        if (index >= 0 && !switchDrawing(index)) return;
        displaySketchConflict(conflict);
        if (relation?.ProjectionId) {
            [...projectionRows.querySelectorAll("li")].find(row => row.dataset.projectionId === relation.ProjectionId)
                ?.querySelector("button")?.focus();
            status.textContent = "The highlighted point is tied to the source projection.";
        } else {
            if (Number.isInteger(ref.Point ?? ref.Edge)) vertexPicker.value = ref.Point ?? ref.Edge;
            if (item.rule) vertexPicker.focus();
            else {
                const label = byId("sketch-dimensions").querySelector(`text[data-locked][data-placement-axis="${item.axis}"]`);
                if (label) openPlacementDimension(label);
            }
            status.textContent = item.rule ? "The highlighted geometry uses a vertex constraint." :
                "The highlighted geometry uses a locked placement dimension.";
        }
    }
    function drawDimensionBlockers(items) {
        dimensionBlockers.hidden = !items.length;
        dimensionBlockers.replaceChildren(...items.map(item => {
            const row = document.createElement("li"), button = document.createElement("button");
            button.type = "button";
            button.textContent = "Inspect "+blockerText(item);
            button.onclick = () => inspectSketchBlocker(item);
            row.append(button);
            return row;
        }));
    }
    const constraintSymbols = { Coincident:"●",Midpoint:"△",PointOnCurve:"×",Tangent:"⟋○",Equal:"=",Parallel:"∥",Perpendicular:"⊥",
        Concentric:"◎",Symmetry:"↔",Fix:"◆" };
    function positionConstraintBadges() {
        if (!constraintBadgeProjection) return;
        const [a,b,c,d,cx,cy] = constraintBadgeProjection;
        for (const { group,x,y,position } of constraintBadgeAnchors) {
            const left = cx+a*x-c*y+12+position%3*22;
            const top = cy+b*x-d*y-14-Math.floor(position/3)*20;
            group.setAttribute("transform",`translate(${left} ${top})`);
        }
    }
    function drawConstraintBadges(conflicts) {
        const counts = new Map();
        const svg = name => document.createElementNS("http://www.w3.org/2000/svg",name);
        const placing = activeDrawing < 0 && points.length > 0;
        constraintBadgeAnchors = [];
        constraintBadges.classList.toggle("placing",placing);
        constraintBadges.replaceChildren(...relations.flatMap((relation,index) => {
            if (!constraintSymbols[relation.Kind]) return [];
            const samples = relationSamples(relation.A).filter(point => point?.every(Number.isFinite));
            if (!samples.length) return [];
            const anchor = samples.length <= 2 ?
                sketchMix(samples[0],samples.at(-1),.5) : samples[Math.floor(samples.length/8)];
            const [x,y] = anchor;
            const key = `${Math.round(x/6)},${Math.round(y/6)}`;
            const position = counts.get(key) ?? 0;
            counts.set(key,position+1);
            const group = svg("g"), rect = svg("rect"), text = svg("text"), title = svg("title");
            constraintBadgeAnchors.push({ group,x,y,position });
            group.setAttribute("role","button");
            group.setAttribute("aria-label",constraintLabel(relation)+" constraint "+(index+1)+(relation.Suppressed ? ", disabled" : ""));
            group.setAttribute("aria-pressed",relation === inspectedRelation);
            group.classList.toggle("suppressed",!!relation.Suppressed);
            group.classList.toggle("conflict",conflicts.has(relation));
            group.dataset.constraintIndex = index;
            title.textContent = constraintLabel(relation);
            rect.setAttribute("x",-10);
            rect.setAttribute("y",-9);
            rect.setAttribute("width",20);
            rect.setAttribute("height",18);
            rect.setAttribute("rx",3);
            text.setAttribute("font-size",13);
            text.textContent = constraintSymbols[relation.Kind];
            const inspectable = !sketchModify || conflicts.has(relation);
            group.setAttribute("tabindex",!inspectable || sketchSelectionMode || placing ? -1 : 0);
            const canInspect = event => event.isPrimary && event.button === 0 && inspectable && !sketchSelectionMode && !placing &&
                !geometryDrag && !calibration && !panEnabled && !spaceHeld && event.pointerId !== dropdownDismissalPointer;
            const inspect = () => {
                if (conflicts.has(relation)) { inspectSketchBlocker({ relation }); return; }
                selectConstraint(relation);
                byId("sketch-constraint-edit").focus({ preventScroll:true });
            };
            for (const type of ["pointerdown","pointerup"]) group.addEventListener(type,event => {
                if (!canInspect(event)) return;
                event.preventDefault();
                event.stopPropagation();
                if (type === "pointerdown") group.setPointerCapture(event.pointerId);
                else inspect();
            });
            group.onkeydown = event => {
                if (!["Enter"," "].includes(event.key) || !inspectable || sketchSelectionMode || placing) return;
                event.preventDefault();
                event.stopPropagation();
                inspect();
            };
            group.append(title,rect,text);
            return [group];
        }));
        positionConstraintBadges();
    }
    byId("sketch-constraint-edit").onclick = () => {
        const relation = inspectedRelation;
        if (!relation || !relations.includes(relation)) return;
        if (isSketchDimension(relation)) { editSketchDimension(relation); return; }
        if (!startDrawing()) return;
        setSketchModify(relation.Kind);
        replacingRelation = inspectedRelation = relation;
        showRelationHint();
        drawRelationList();
        paintRelationMarkers();
        plane.focus({ preventScroll:true });
    };
    byId("sketch-constraint-toggle").onclick = () => {
        const existing = inspectedRelation;
        if (!existing || !relations.includes(existing)) return;
        try {
            const before = allDrawings(), relation = { ...existing,Suppressed:existing.Suppressed ? undefined : true };
            const remaining = relations.filter(item => item !== existing);
            const next = relations.map(item => item === existing ? relation : item);
            let solved = before;
            if (sketchRelationActive(relation)) {
                try {
                    solved = isSketchDimension(relation) ? solveDrivingDimension(before,next,relation,remaining) :
                        resolveRelations(before,next);
                } catch (error) {
                    showSketchConflict(before,relation,before,remaining);
                    throw error;
                }
            }
            inspectedRelation = relation;
            commitRelationEdit(before,solved,next);
            status.textContent = relation.Suppressed ? "Constraint disabled." : "Constraint enabled.";
            byId("sketch-constraint-toggle").focus({ preventScroll:true });
        } catch (error) { status.textContent = error.message; }
    };
    byId("sketch-constraint-remove").onclick = () => {
        const relation = inspectedRelation;
        if (!relation || !relations.includes(relation)) return;
        try {
            const before = allDrawings();
            selectConstraint(null);
            commitRelationEdit(before,before,relations.filter(item => item !== relation));
            status.textContent = "Sketch constraint removed.";
            plane.focus({ preventScroll:true });
        } catch (error) { status.textContent = error.message; }
    };
    function drawRelationList() {
        relationList.hidden = !relations.length && !failedConstraint;
        const conflicts = new Set(failedConstraint?.items.map(item => item.relation));
        const number = ref => (failedConstraint?.sources ?? drawings).findIndex(drawing => drawing.key === ref.Drawing)+1;
        if (!relations.includes(inspectedRelation)) inspectedRelation = null;
        constraintSelection.hidden = !inspectedRelation || !!replacingRelation;
        if (!constraintSelection.hidden) {
            byId("sketch-selected-constraint-name").textContent = constraintLabel(inspectedRelation);
            byId("sketch-selected-constraint-geometry").textContent = sketchRelationReferences(inspectedRelation)
                .map(constraintGeometryLabel).join(" / ");
            byId("sketch-constraint-toggle").textContent = inspectedRelation.Suppressed ? "Enable" : "Disable";
        }
        drawConstraintBadges(conflicts);
        relationList.replaceChildren(...relations.map(relation => {
            const row = document.createElement("li");
            const button = document.createElement("button");
            const label = constraintLabel(relation);
            row.classList.toggle("conflict",conflicts.has(relation));
            button.type = "button";
            button.textContent = `${label} · ${sketchRelationReferences(relation).map(number).join(", ")}`+
                (relation.Suppressed ? " · Disabled" : "");
            button.setAttribute("aria-pressed",relation === inspectedRelation);
            button.onclick = () => {
                if (conflicts.has(relation)) { inspectSketchBlocker({ relation }); return; }
                if (sketchModify) setSketchModify(null);
                selectConstraint(relation);
                byId("sketch-constraint-edit").focus({ preventScroll:true });
            };
            row.append(button);
            return row;
        }));
        conflictSummary.hidden = !failedConstraint;
        if (!failedConstraint) return;
        const { Kind,Rule } = failedConstraint.attempted;
        const name = Rule ? vertexRuleName(Rule) : Kind === "Resize" ? "the placement dimension" :
            relationButtons[Kind]?.textContent ?? Kind.toLowerCase()+" dimension";
        const opening = failedConstraint.drag ? "The sketch could only move to the highlighted position. " : `Couldn’t apply ${name}. `;
        conflictSummary.textContent = opening + (failedConstraint.items.length ?
            (failedConstraint.complete ? "Conflicts highlighted below." : "Possible conflicts highlighted below.") :
            failedConstraint.drag ? "Check the geometry at the drag limit." : "Check the highlighted geometry.");
        function addConflict(text, attempted = false) {
            const row = document.createElement("li");
            row.classList.add("conflict");
            row.toggleAttribute("data-attempted",attempted);
            row.textContent = text;
            relationList.append(row);
        }
        addConflict(failedConstraint.drag ? "Requested position" : `Attempted ${name}`,true);
        for (const item of failedConstraint.items) {
            if (item.relation && relations.includes(item.relation)) continue;
            const row = document.createElement("li"), button = document.createElement("button");
            row.className = "conflict";
            button.type = "button";
            button.textContent = blockerText(item);
            button.onclick = () => inspectSketchBlocker(item);
            row.append(button);
            relationList.append(row);
        }
    }
    const sketchEditTools = ["trim","combine","break","offset","extend","fillet","chamfer"];
    const cornerSize = byId("sketch-corner-size"), editPreview = byId("sketch-edit-preview");
    const curveTrimCache = new Map();
    const extendCache = new Map();
    const cornerShape = drawing => isSketchStraight(drawing) ||
        ["Rectangle","Triangle","Hexagon","Three-point rectangle"].includes(drawing.shape);
    const analyticTrim = drawing => isSketchCurve(drawing) || splineShape(drawing.shape);
    for (const mode of sketchEditTools) {
        byId("sketch-"+mode).onclick = event => {
            const menu = event.currentTarget.closest("details");
            if (menu) menu.open = false;
            if (sketchModify === mode) { setSketchModify(null); sketchHint(); return; }
            if (startDrawing()) {
                ensureDrawingKeys();
                setSketchModify(mode);
            }
        };
    }
    function replaceSketchDrawings(next, message) {
        if (next.length > 64) throw new Error("A sketch can contain up to 64 drawings.");
        const retained = new Set(next.map(drawing => drawing.key));
        if (drawings.some(drawing => !retained.has(drawing.key) &&
            (drawing.instance || isLinkedSource(drawing,drawings))))
            throw new Error("Remove the linked copies before changing their source topology.");
        if (relations.some(relation => sketchRelationReferences(relation).some(ref => !retained.has(ref.Drawing))))
            throw new Error("Remove the affected sketch constraints before changing this outline.");
        topologyUndo.push(snapshot());
        topologyRedo.length = 0;
        drawings.splice(0,drawings.length,...next);
        setSketchModify(sketchModify);
        drawSketch();
        status.textContent = message;
    }
    function combinedSketchDrawings(first,second) {
        if (!booleanEngine) throw new Error("The solid modeling engine is still loading.");
        const [a,b] = [first,second].sort((x,y)=>x-y);
        const points = booleanEngine.joinSketchProfiles(...[a,b].map(i => drawings[i].outline.map(({X,Y})=>[X,Y])));
        if (points.length > 256) throw new Error("The combined outline exceeds 256 vertices.");
        extrudeProfile(points,1);
        const next = drawings.slice();
        const originalProfile = drawings[a].originalProfile ?? drawings[b].originalProfile;
        next[a] = { open:false, construction:drawings[a].construction,
            points, outline: points.map(([X,Y])=>({X,Y})), shape:"Polygon", rules:[], originalProfile };
        next.splice(b,1);
        return next;
    }
    function sketchEdgeHit(event,eligible = () => true) {
        const matrix = sketchSurface.getScreenCTM();
        const pointer = [event.clientX,event.clientY];
        const candidates = [], tolerance = event.pointerType === "touch" ? 16 : 10;
        for (const [index,drawing] of drawings.entries()) {
            if (!eligible(drawing)) continue;
            const outline = drawing.outline;
            const samples = outline.map(({X,Y}) => [X,Y]);
            const curve = isSketchCurve(drawing) || drawing.shape === "Ellipse" || drawing.shape === "Slot" || splineShape(drawing.shape);
            let closestCurve;
            const projected = outline.map(({X,Y}) => {
                const point = new DOMPoint(X+110,110-Y).matrixTransform(matrix);
                return [point.x,point.y];
            });
            for (let edge = 0; edge < outline.length-(drawing.open ? 1 : 0); edge++) {
                const a = projected[edge], b = projected[(edge+1)%outline.length];
                const [dx,dy] = subtract(b,a), [x,y] = subtract(pointer,a);
                const length = dx*dx+dy*dy;
                if (!length) continue;
                const t = Math.max(0,Math.min(1,(x*dx+y*dy)/length));
                const distance = Math.hypot(x-t*dx,y-t*dy);
                if (distance > tolerance) continue;
                const value = { index,edge,t,distance };
                if (curve) {
                    if (distance < (closestCurve?.distance ?? Infinity)) closestCurve = value;
                } else candidates.push({ key:edge,source:drawing,label:`Edge ${edge+1}`,
                    samples:[samples[edge],samples[(edge+1)%samples.length]],value,distance });
            }
            if (closestCurve) candidates.push({ key:"curve",source:drawing,label:"Curve",
                samples:drawing.open ? samples : [...samples,samples[0]],value:closestCurve,distance:closestCurve.distance });
        }
        return sketchOverlapChoice(event,sketchModify,candidates) ?? null;
    }
    function sketchSegmentAt(event) {
        const nearest = sketchEdgeHit(event);
        if (!nearest) return null;
        const drawing = drawings[nearest.index], construction = !!drawing.construction;
        if (!curveTrimCache.has(drawing) && (analyticTrim(drawing) || cornerShape(drawing)))
            curveTrimCache.set(drawing,sketchCurveCuts(drawing,drawings.filter(other =>
                other !== drawing && (!construction || other.construction))));
        if (analyticTrim(drawing)) {
            return { ...nearest, ...trimmedSketchCurve(drawing,curveTrimCache.get(drawing),nearest.edge,nearest.t),analytic:true };
        }
        return { ...nearest, ...trimSketchSegment(drawings.map(drawing => ({
            ...drawing, points:!!drawing.construction === construction ? drawing.outline.map(({X,Y})=>[X,Y]) : []
        })),nearest.index,nearest.edge,nearest.t,curveTrimCache.get(drawing)?.cuts) };
    }
    function sketchProfileAt(event,eligible = () => true) {
        const local = new DOMPoint(event.clientX,event.clientY).matrixTransform(sketchSurface.getScreenCTM().inverse());
        const x = local.x-110, y = 110-local.y;
        for (let i = drawings.length-1; i >= 0; i--) {
            const drawing = drawings[i];
            if (drawing.open || drawing.construction || i === firstCombineProfile || !eligible(drawing)) continue;
            let inside = false;
            drawing.outline.forEach((a,j) => {
                const b = drawing.outline[(j+1)%drawing.outline.length];
                if ((a.Y > y) !== (b.Y > y) && x < a.X+(b.X-a.X)*(y-a.Y)/(b.Y-a.Y)) inside = !inside;
            });
            if (inside) return i;
        }
        return -1;
    }
    function sketchOffsetSourceAt(event) {
        const original = drawing => !drawing.instance;
        return sketchEdgeHit(event,original)?.index ?? sketchProfileAt(event,original);
    }
    function straightEditSource(drawing) {
        const entity = relationEntity(drawing);
        return isSketchStraight(entity) ? entity : { ...entity,shape:"Polygon",
            points:entity.outline.map(({X,Y}) => [X,Y]) };
    }
    const identitySketchIndices = count => new Map(Array.from({length:count},(_,i) => [i,i]));
    const sketchPointsMatch = (a,b) => Math.hypot(...sketchDelta(a,b)) < 1e-7;

    function prepareSketchEdits(plans,addRelations,conflictMessage,transfer,items = drawings) {
        const mappedEdges = (map,i) => {
            const value = map.get(i);
            return value === undefined ? [] : Array.isArray(value) ? value : [value];
        };
        const byKey = new Map(), byIndex = new Map(), retained = [], previous = project.Parts[editing];
        const discardedDetails = [];
        for (const { index,source,pieces } of plans) {
            if (source.instance) throw new Error("Edit the original drawing to update its linked copies.");
            if (pieces.length !== 1 && items.some(item => item.instance?.Source === source.key))
                throw new Error("Remove the linked copies before splitting or removing their original.");
            if (source.open && pieces.length > 1 && project.FeatureHistory?.Steps.some(step =>
                step.Type === "sweep" && step.Args.Rail.Target === previous?.WebFeatureId &&
                step.Args.Rail.Key === source.key))
                throw new Error("This path drives a sweep. Use a copy to split the path.");
            byKey.set(source.key,pieces);
            byIndex.set(index,pieces);
            const oldLoops = (previous?.LoopProfiles ?? []).filter(loop => loop.Keys.includes(source.key));
            const profileOrigin = source.originalProfile ?? source.profileOrigin ??
                (oldLoops.length === 1 ? oldLoops[0].Profile : undefined);
            const keptRules = new Set(), keptLocks = new Set(), keptPins = new Set();
            for (const [i,piece] of pieces.entries()) {
                const { shape,open = true,points,pointMap = new Map(),edgeMap = new Map() } = piece;
                piece.pointMap = pointMap;
                piece.edgeMap = edgeMap;
                const edge = j => [points[j],points[(j+1)%points.length]];
                const rules = source.rules.flatMap((rule,i) => {
                    const kind = Number(rule.Kind);
                    const vertices = kind === 2 ? [pointMap.get(rule.Vertex)] : mappedEdges(edgeMap,rule.Vertex);
                    return vertices.flatMap(Vertex => {
                        if (Vertex === undefined || (kind === 2 ? !sketchPointsMatch(points[Vertex],[0,0]) :
                            Math.abs(edge(Vertex)[0][1-kind]-edge(Vertex)[1][1-kind]) > 1e-7)) return [];
                        keptRules.add(i);
                        return [{ ...rule,Vertex }];
                    });
                });
                if (source.axisAligned) for (const oldEdge of edgeMap.keys()) for (const Vertex of mappedEdges(edgeMap,oldEdge)) {
                    const Kind = oldEdge%2;
                    if (!rules.some(rule => rule.Vertex === Vertex && Number(rule.Kind) === Kind))
                        rules.push({ Vertex,Kind });
                }
                const projectionPins = (source.projectionPins ?? []).flatMap((pin,i) => {
                    const Vertex = pointMap.get(pin.Vertex);
                    if (Vertex === undefined || !sketchPointsMatch(source.points[pin.Vertex],points[Vertex])) return [];
                    keptPins.add(i);
                    return [{ ...pin,Vertex }];
                });
                let locks = null;
                if (source.locks) {
                    if (segmentDimensions(source.locks.Tool)) {
                        const Values = [];
                        source.locks.Values.forEach((value,j) => {
                            const mapped = mappedEdges(edgeMap,j).find(index => value &&
                                Math.abs(Math.hypot(...sketchDelta(...edge(index)))-value) <= 1e-7);
                            if (mapped === undefined) return;
                            Values[mapped] = value;
                            keptLocks.add(j);
                        });
                        if (Values.some(Boolean)) locks = { Tool:shape,Values:Array.from(Values,value => value ?? null) };
                    } else if (!open && source.locks.Tool === "Rectangle") {
                        const Values = source.locks.Values.map((value,axis) => {
                            const values = points.map(point => point[axis]);
                            if (!value || Math.abs(Math.max(...values)-Math.min(...values)-value) > 1e-7) return null;
                            keptLocks.add(axis);
                            return value;
                        });
                        if (Values.some(Boolean)) locks = { ...source.locks,Values };
                    }
                }
                if (points.length > 256) throw new Error("The edited drawing exceeds 256 points.");
                piece.drawing = regenerateDrawing({ ...source,shape,open,points,rules,projectionPins,locks,axisAligned:false,
                    projectionSplit:piece.projectionSplit ?? source.projectionSplit,
                    key:i === 0 ? source.key : crypto.randomUUID(),
                    originalProfile:open ? undefined : profileOrigin,profileOrigin:open ? profileOrigin : undefined,
                    dimensions:open ? undefined : source.dimensions });
            }
            retained.push({ source,keptRules,keptLocks,keptPins });
        }
        for (const { source,keptRules,keptLocks,keptPins } of retained) {
            transfer?.recover(source,keptRules,keptLocks,keptPins);
            source.rules.forEach((rule,i) => {
                if (!keptRules.has(i)) discardedDetails.push({ drawing:source.key,rule });
            });
            source.locks?.Values.forEach((value,axis) => {
                if (value && !keptLocks.has(axis)) discardedDetails.push({ drawing:source.key,axis,tool:source.locks.Tool });
            });
            source.projectionPins?.forEach(({ Vertex,Id },i) => {
                if (!keptPins.has(i)) discardedDetails.push({ relation:{ Kind:"Fix",ProjectionId:Id,
                    A:{ Drawing:source.key,Point:Vertex } } });
            });
        }
        const next = items.flatMap((drawing,i) => byIndex.has(i) ? byIndex.get(i).map(piece => piece.drawing) : [drawing]);
        function remap(ref) {
            const pieces = byKey.get(ref.Drawing);
            if (!pieces) return [ref];
            const mapped = pieces.flatMap(piece => {
                const mapped = { ...ref,Drawing:piece.drawing.key };
                if (ref.Point !== undefined) mapped.Point = piece.pointMap.get(ref.Point);
                if (ref.ProfilePoint !== undefined) {
                    mapped.Point = piece.pointMap.get(ref.ProfilePoint);
                    delete mapped.ProfilePoint;
                }
                if ((ref.Point !== undefined || ref.ProfilePoint !== undefined) && mapped.Point === undefined ||
                    ref.Center && piece.drawing.shape !== "Arc") return [];
                return ref.Edge === undefined ? [mapped] : mappedEdges(piece.edgeMap,ref.Edge)
                    .filter(Edge => mapped.Point === undefined || [Edge,(Edge+1)%piece.drawing.points.length].includes(mapped.Point))
                    .map(Edge => ({ ...mapped,Edge }));
            });
            return transfer?.remap(ref,mapped) ?? mapped;
        }
        for (const [i,drawing] of next.entries()) {
            const axis = drawing.instance?.Axis;
            if (!byKey.has(axis?.Drawing)) continue;
            const [mapped] = remap(axis);
            if (!mapped) throw new Error("This edit would remove an edge used as a mirror axis.");
            next[i] = { ...drawing,instance:{ ...drawing.instance,Axis:mapped } };
        }
        const nextRelations = relations.flatMap(relation => {
            const fields = ["A","B","Axis"].filter(field => relation[field]);
            if (!fields.some(field => byKey.has(relation[field].Drawing))) return [relation];
            let candidates = [relation];
            for (const field of fields) candidates = candidates.flatMap(item =>
                remap(item[field]).map(ref => ({ ...item,[field]:ref })));
            if (transfer) candidates.push(...transfer.rewrite(relation,remap));
            const valid = candidates.find(item => {
                if (!readSketchRelations([item],next).length) return false;
                const keys = new Set(sketchRelationReferences(item).map(ref => ref.Drawing));
                return sketchConstraintRows(next.filter(drawing => keys.has(drawing.key)),[item])
                    .every(row => Math.abs(row.value()) <= 1e-7);
            });
            if (!valid) discardedDetails.push({ relation });
            return valid ? [valid] : [];
        });
        if (conflictMessage && discardedDetails.length) throw new Error(conflictMessage);
        const additions = addRelations(nextRelations);
        if (nextRelations.length+additions.length > 128 || next.length > 64)
            throw new Error("This edit would exceed the sketch's drawing or constraint limit.");
        return { drawings:regenerateLinkedDrawings(next),relations:[...nextRelations,...additions],
            discarded:discardedDetails.length,discardedDetails };
    }
    function cutSourceEdge(source,edge) {
        return { source,edge,a:source.points[edge],b:source.points[(edge+1)%source.points.length] };
    }
    function planSketchTrim(hit) {
        const source = hit.analytic ? drawings[hit.index] : straightEditSource(drawings[hit.index]);
        const pieces = hit.analytic ? hit.pieces : hit.retain.flatMap(stops => splitStraightBoundary(source,stops));
        const result = preparePartitionRepair([{ index:hit.index,source,pieces }],
            hit.analytic ? [] : [cutSourceEdge(source,hit.edge)],[],{ projectionSplit:hit.analytic,
                connectCurves:plans => connectSplitCurves(plans,false) });
        if (!hit.analytic && !result.relations.length && result.drawings.every(item => item.profileOrigin === undefined))
            result.drawings = closeSketchPaths(result.drawings);
        return result;
    }
    function planSketchBreak(hit) {
        const analytic = analyticTrim(drawings[hit.index]);
        const source = analytic ? drawings[hit.index] : straightEditSource(drawings[hit.index]);
        const curve = sketchEditCurve(source);
        let station = curve.station(hit.edge,hit.t);
        if (!analytic && Math.abs(station-Math.round(station)) < 1e-8) station = Math.round(station);
        if (source.open && (station <= 1e-8 || station >= curve.end-1e-8))
            throw new Error("Pick a point inside the path to split it.");
        if (!source.open && Math.abs(station-curve.end) < 1e-8) station = 0;
        const stops = source.open ? [0,station,curve.end] : [station,station+curve.end];
        if (!source.open && isSketchCurve(source)) stops.splice(1,0,station+curve.end/2);
        const pieces = analytic ? sketchCurvePieces(source,curve,stops.slice(1).map((end,i) => [stops[i],end])) :
            splitStraightBoundary(source,stops);
        const changes = !analytic && !Number.isInteger(station) ? [cutSourceEdge(source,hit.edge)] : [];
        const nodes = [curve.at(station)];
        if (!source.open && isSketchCurve(source)) nodes.push(curve.at(stops[1]));
        return { point:nodes[0],result:preparePartitionRepair([{ index:hit.index,source,pieces }],changes,nodes,
            { connectCurves:connectSplitCurves,projectionSplit:analytic }) };
    }
    function paintSketchBreakPoint([x,y]) {
        editPreview.setAttribute("points",svgPoints([[x,y+.9],[x+.9,y],[x,y-.9],[x-.9,y],[x,y+.9]]));
    }
    function clearSketchCutReview() {
        if (!sketchCutPlan) return;
        sketchCutPlan = null;
        sketchCutReview.hidden = true;
        extendLanding.setAttribute("hidden","");
        modifyPreview.removeAttribute("points");
        editPreview.removeAttribute("points");
    }
    function listIncompatibleConstraints(list,items) {
        list.hidden = !items.length;
        list.replaceChildren(...items.map(item => {
            const row = document.createElement("li");
            row.textContent = blockerText(item);
            return row;
        }));
    }
    function commitSketchCut(result,message) {
        modifyPreview.removeAttribute("points");
        editPreview.removeAttribute("points");
        commitRelationEdit(drawings,result.drawings,result.relations);
        status.textContent = message+(result.discarded ? ` Removed ${result.discarded} incompatible constraint${result.discarded === 1 ? "" : "s"}.` : "");
    }
    function applyOrReviewSketchCut(result,message,{ corner = null,landing = null,note = "" } = {}) {
        if (!result.discarded && !corner && !landing) { commitSketchCut(result,message); return; }
        sketchCutPlan = { result,message,corner,landing,base:drawings.slice(),baseRelations:relations,baseProjections:sketchProjections };
        const title = byId("sketch-cut-title"), apply = byId("sketch-cut-apply"), location = byId("sketch-cut-location");
        location.hidden = !landing && !note;
        if (landing) {
            title.textContent = result.discarded ? "These constraints block the extension" : "Review extension";
            location.textContent = `Landing point (${landing.map(value => shownLength(value)).join(", ")}) ${units}`+note;
            apply.textContent = result.discarded ? "Remove & Extend" : "Apply Extend";
        } else {
            location.textContent = note;
            title.textContent = result.discarded ? "This edit removes the highlighted constraints" : "This edit keeps the existing constraints";
            apply.textContent = "Apply Edit";
        }
        listIncompatibleConstraints(byId("sketch-cut-constraints"),result.discardedDetails);
        sketchCutReview.hidden = false;
        apply.disabled = false;
        paintRelationMarkers();
    }
    byId("sketch-cut-cancel").onclick = () => {
        clearSketchCutReview();
        paintRelationMarkers();
        plane.focus({ preventScroll:true });
    };
    function currentSketchCut({ base,baseRelations,baseProjections }) {
        return baseRelations === relations && baseProjections === sketchProjections && base.length === drawings.length &&
            base.every((item,i) => item.instance || item === drawings[i]);
    }
    byId("sketch-cut-apply").onclick = () => {
        if (!sketchCutPlan?.result) return;
        const { result,message,corner,landing } = sketchCutPlan;
        try {
            if (!currentSketchCut(sketchCutPlan))
                throw new Error("The sketch changed. Pick the cut again.");
            clearSketchCutReview();
            commitSketchCut(result,message);
            if (corner || landing) setSketchModify(null);
        } catch (error) { status.textContent = error.message; }
        plane.focus({ preventScroll:true });
    };
    function extendEditAt(event) {
        const hit = sketchEdgeHit(event,item => item.open && !item.instance &&
            (isSketchStraight(item) || item.shape === "Arc" || item.shape === "Spline"));
        if (!hit) return null;
        const source = drawings[hit.index], last = source.points.length-1;
        const arc = source.shape === "Arc", spline = source.shape === "Spline";
        const secondHalf = hit.edge+hit.t >= (source.outline.length-1)/2;
        const vertex = spline ? (secondHalf ? last-1 : 0) : arc ? Number(secondHalf) :
            last === 1 ? Number(hit.t >= .5) : hit.edge === 0 ? 0 : hit.edge === last-1 ? last : -1;
        if (vertex < 0) return null;
        const key = source.key + ":" + vertex;
        if (!extendCache.has(key)) {
            const targets = drawings.filter(item => item !== source);
            if (arc) extendCache.set(key,extendSketchArc(source,vertex,targets));
            else if (spline) extendCache.set(key,extendSketchSpline(source,vertex,targets));
            else {
                const end = extendSketchEnd(source,vertex,targets);
                extendCache.set(key,end && { end,preview:[source.points[vertex],end] });
            }
        }
        const landing = extendCache.get(key);
        return landing && { index:hit.index,source,vertex,...landing };
    }
    function paintExtendLanding({ end,preview }) {
        editPreview.setAttribute("points",svgPoints(preview));
        extendLanding.setAttribute("cx",110+end[0]);
        extendLanding.setAttribute("cy",110-end[1]);
        extendLanding.removeAttribute("hidden");
    }
    function sketchCornerAt(event) {
        const matrix = sketchSurface.getScreenCTM();
        const tolerance = event.pointerType === "touch" ? 18 : 12;
        const candidates = [];
        const sources = drawings.flatMap((drawing,index) => cornerShape(drawing) && !drawing.instance ?
            [{ index,source:straightEditSource(drawing) }] : []);
        const arcs = drawings.flatMap((source,index) => source.open &&
            source.shape === "Arc" && !source.instance ? [{ index,source }] : []);
        const peers = [...sources,...arcs];
        for (const { index,source } of peers) {
            const points = source.points;
            const arc = source.shape === "Arc";
            for (const [vertex,point] of points.entries()) {
                if (arc && vertex > 1) continue;
                const x = 110+point[0], y = 110-point[1];
                const distance = Math.hypot(matrix.a*x+matrix.c*y+matrix.e-event.clientX,
                    matrix.b*x+matrix.d*y+matrix.f-event.clientY);
                if (distance >= tolerance) continue;
                const atEnd = source.open && (arc || vertex === 0 || vertex === points.length-1);
                let peer;
                if (atEnd) {
                    peer = peers.flatMap(other => {
                        const b = other.source;
                        if (other.index === index || !b.open || !!b.construction !== !!source.construction) return [];
                        return [0,b.shape === "Arc" ? 1 : b.points.length-1].filter(i => sketchPointsMatch(b.points[i],point))
                            .map(vertex => ({ ...other,vertex }));
                    });
                    if (peer.length !== 1) continue;
                    if (arc && (peer[0].source.shape !== "Arc" || peer[0].index < index)) continue;
                }
                const value = { index,source,vertex,peer:peer?.[0] };
                candidates.push({ source:drawings[index],key:vertex,distance,value,samples:[point],label:`Corner ${vertex+1}` });
            }
        }
        return sketchOverlapChoice(event,sketchModify,candidates) ?? null;
    }
    function planCurvedSketchCorner({ index,source,vertex,peer },size,rounded) {
        const corner = source.points[vertex], bothArcs = source.shape === "Arc";
        const edge = vertex === 0 ? 0 : vertex-1;
        const neighbor = source.points[vertex === 0 ? 1 : vertex-1];
        const arcCorner = rounded ? filletSketchArcs : chamferSketchArcs;
        const geometry = bothArcs ? arcCorner({ points:source.points,vertex },
            { points:peer.source.points,vertex:peer.vertex },corner,size) : rounded ?
            filletSketchLineArc(corner,neighbor,peer.source,peer.vertex,size) :
            chamferSketchLineArc(corner,neighbor,peer.source,peer.vertex,size);
        const { controls,sense } = geometry;
        function trimArc(drawing,end,station,contact) {
            const curve = sketchEditCurve(drawing);
            const [piece] = sketchCurvePieces(drawing,curve,[end === 0 ? [station,1] : [0,station]]);
            piece.points[end] = contact;
            piece.pointMap.set(end,end);
            const steps = Math.max(1,Math.ceil(Math.abs(station-end)*curve.count));
            const trim = [corner,...Array.from({ length:steps-1 },(_,i) => curve.at(end+(station-end)*(i+1)/steps)),contact];
            return { piece,trim };
        }
        const stations = geometry.fractions?.map((fraction,i) => [vertex,peer.vertex][i] === 0 ? fraction : 1-fraction);
        const first = bothArcs ? trimArc(source,vertex,stations[0],controls[0]) : {
            piece:{ shape:source.shape,points:source.points.map((point,i) => i === vertex ? controls[0] : point),
                pointMap:identitySketchIndices(source.points.length),edgeMap:identitySketchIndices(source.points.length-1) },
            trim:[corner,controls[0]]
        };
        const second = trimArc(peer.source,peer.vertex,stations?.[1] ?? geometry.station,controls[1]);
        const trimmedFirst = first.piece, trimmedArc = second.piece;
        const connector = { shape:rounded ? "Arc" : "Line",points:controls };
        const trimmed = [...first.trim.slice(1).reverse(),...second.trim];
        const setback = `${shownLength(size)} ${units}`;
        const note = rounded ? "" : bothArcs ?
            `First arc length setback ${setback} · Second arc length setback ${setback}` :
            `Line setback ${setback} · Arc length setback ${setback}`;
        return { preview:rounded ? shapeProfile("Arc",controls) : controls,trimmed,note,plans:[
            { index,source,pieces:[trimmedFirst,connector] },
            { index:peer.index,source:peer.source,pieces:[trimmedArc] }
        ],addRelations:existing => {
            const Drawing = connector.drawing.key;
            const a = { Drawing:trimmedFirst.drawing.key,Point:vertex,Edge:bothArcs ? undefined : edge };
            const b = { Drawing:trimmedArc.drawing.key,Point:peer.vertex };
            const Kind = rounded ? "Tangent" : "Coincident";
            const next = [
                { Kind,A:rounded ? a : { Drawing:a.Drawing,Point:a.Point },B:{ Drawing,Point:0 } },
                { Kind,A:b,B:{ Drawing,Point:1 } },
                rounded ? { Kind:"Radius",A:{ Drawing },Value:size } :
                    { Kind:"Chamfer Setback",A:a,B:b,Value:size,Sense:sense }
            ];
            const remaining = drawings.filter((item,i) => i !== index && i !== peer.index);
            remaining.push(trimmedFirst.drawing,trimmedArc.drawing);
            const knots = remaining.flatMap(item => {
                if (!item.open || item.instance || !!item.construction !== !!source.construction) return [];
                return item.points.flatMap((point,Point) => (item.shape === "Arc" ? Point < 2 :
                    item.shape === "Spline" ? Point%2 === 0 : isSketchStraight(item)) ?
                    [{ point,ref:{ Drawing:item.key,Point } }] : []);
            });
            const joinKey = (a,b) => [a,b].map(({ Drawing,Point }) => JSON.stringify([Drawing,Point])).sort().join("|");
            const joins = new Set(existing.filter(relation => sketchRelationActive(relation) &&
                ["Coincident","Tangent"].includes(relation.Kind)).map(({ A,B }) => joinKey(A,B)));
            // Existing shared knots stay joined when editing the corner size moves its neighbors.
            for (const [leg,replaced] of [[trimmedFirst.drawing,vertex],[trimmedArc.drawing,peer.vertex]]) {
                for (const { point,ref:A } of knots) {
                    if (A.Drawing !== leg.key || A.Point === replaced) continue;
                    for (const { point:other,ref:B } of knots) {
                        if (A.Drawing === B.Drawing || !sketchPointsMatch(point,other)) continue;
                        const key = joinKey(A,B);
                        if (joins.has(key)) continue;
                        joins.add(key);
                        next.push({ Kind:"Coincident",A,B });
                    }
                }
            }
            return next;
        } };
    }
    function planSketchCorner(target) {
        const { index,source,vertex,peer } = target;
        const Value = readLength(cornerSize);
        const points = source.points, rounded = sketchModify === "fillet";
        if (peer?.source.shape === "Arc") return planCurvedSketchCorner(target,Value,rounded);
        const previous = peer ? points[vertex ? vertex-1 : 1] : points[(vertex-1+points.length)%points.length];
        const next = peer ? peer.source.points[peer.vertex ? peer.vertex-1 : 1] : points[(vertex+1)%points.length];
        const controls = sketchCornerPoints(points[vertex],previous,next,Value,rounded);
        const [a,b] = controls;
        const connector = { shape:rounded ? "Arc" : "Line",points:controls };
        const preview = rounded ? shapeProfile("Arc",controls) : controls;
        const leg = (piece,end) => {
            const { key,points } = piece.drawing;
            return { Drawing:key,Point:end ? points.length-1 : 0,Edge:end ? points.length-2 : 0 };
        };
        const join = (piece,end,connectorEnd) => {
            const { Drawing,Point,Edge } = leg(piece,end);
            return { Kind:rounded ? "Tangent" : "Coincident",
                A:{ Drawing,Point,Edge:rounded ? Edge : undefined },
                B:{ Drawing:connector.drawing.key,Point:connectorEnd } };
        };
        const radius = () => ({ Kind:"Radius",A:{ Drawing:connector.drawing.key },Value });
        const setback = (A,B) => ({ Kind:"Chamfer Setback",A,B,Value });
        if (peer) {
            const shorten = (path,vertex,end) => {
                const pointMap = identitySketchIndices(path.points.length);
                pointMap.delete(vertex);
                return { shape:path.shape,points:path.points.map((point,i) => i === vertex ? end : point),
                    pointMap,edgeMap:identitySketchIndices(path.points.length-1) };
            };
            const first = shorten(source,vertex,a), second = shorten(peer.source,peer.vertex,b);
            const aEnd = vertex > 0, bEnd = peer.vertex > 0;
            return { preview,plans:[{ index,source,pieces:[first,connector] },
                { index:peer.index,source:peer.source,pieces:[second] }],
                addRelations:() => [join(first,aEnd,0),join(second,bEnd,1),
                    rounded ? radius() : setback(leg(first,aEnd),leg(second,bEnd))] };
        }
        if (!rounded) {
            const pointMap = new Map(), edgeMap = new Map();
            for (let i = 0; i < points.length; i++) {
                if (i !== vertex) pointMap.set(i,i+Number(i > vertex));
                if (!source.open || i < points.length-1) edgeMap.set(i,i+Number(i >= vertex));
            }
            const piece = { shape:source.open ? "Open path" : "Polygon",open:source.open,
                points:[...points.slice(0,vertex),a,b,...points.slice(vertex+1)],pointMap,edgeMap };
            return { preview,plans:[{ index,source,pieces:[piece] }],addRelations:() => {
                const Drawing = piece.drawing.key;
                return [setback({ Drawing,Point:vertex,Edge:(vertex+points.length)%(points.length+1) },
                    { Drawing,Point:vertex+1,Edge:vertex+1 })];
            } };
        }
        if (!source.open) {
            const indices = Array.from({ length:points.length-1 },(_,i) => (vertex+i+1)%points.length);
            const pointMap = new Map(indices.map((i,j) => [i,j+1]));
            const path = { shape:"Open path",points:[b,...indices.map(i => points[i]),a],
                pointMap,edgeMap:new Map([[vertex,0],...pointMap]) };
            return { preview,plans:[{ index,source,pieces:[path,connector] }],
                addRelations:() => [join(path,true,0),join(path,false,1),radius()] };
        }
        const before = { shape:"Open path",points:[...points.slice(0,vertex),a],
            pointMap:identitySketchIndices(vertex),edgeMap:identitySketchIndices(vertex) };
        const afterMap = new Map(points.slice(vertex+1).map((_,i) => [vertex+i+1,i+1]));
        const after = { shape:"Open path",points:[b,...points.slice(vertex+1)],
            pointMap:afterMap,edgeMap:new Map([[vertex,0],...[...afterMap].slice(0,-1)]) };
        return { preview,plans:[{ index,source,pieces:[before,connector,after] }],
            addRelations:() => [join(before,true,0),join(after,false,1),radius()] };
    }
    function reviewSketchCorner(target) {
        const plan = planSketchCorner(target);
        const result = preparePartitionRepair(plan.plans,[],[],{ connectCurves:plan.addRelations });
        paintSketchCornerPreview(plan);
        applyOrReviewSketchCut(result,sketchModify === "fillet" ? "Rounded the sketch corner." : "Chamfered the sketch corner.",
            { corner:target,note:plan.note });
    }
    function paintSketchCornerPreview({ preview,trimmed }) {
        editPreview.setAttribute("points",svgPoints(preview));
        if (trimmed) modifyPreview.setAttribute("points",svgPoints(trimmed));
        else modifyPreview.removeAttribute("points");
    }
    cornerSize.oninput = () => {
        const plan = sketchCutPlan;
        if (!plan?.corner) return;
        try {
            if (!currentSketchCut(plan))
                throw new Error("The sketch changed. Pick the corner again.");
            reviewSketchCorner(plan.corner);
        }
        catch (error) {
            plan.result = null;
            byId("sketch-cut-title").textContent = error.message;
            byId("sketch-cut-location").hidden = true;
            listIncompatibleConstraints(byId("sketch-cut-constraints"),[]);
            byId("sketch-cut-apply").disabled = true;
            editPreview.removeAttribute("points");
            modifyPreview.removeAttribute("points");
            paintRelationMarkers();
        }
    };
    function applyEdgeEdit(event) {
        if (sketchModify === "extend") {
            const hit = extendEditAt(event);
            if (!hit?.end) { status.textContent = "No intersection ahead of this endpoint."; return; }
            const { index,source,vertex,end } = hit;
            const points = hit.points ?? source.points.map((point,i) => i === vertex ? end : point);
            const piece = { shape:source.shape,points,pointMap:hit.pointMap ?? identitySketchIndices(points.length),
                edgeMap:isSketchStraight(source) ? identitySketchIndices(points.length-1) : undefined };
            const result = prepareSketchEdits([{ index,source,pieces:[piece] }],() => []);
            paintExtendLanding(hit);
            const note = hit.shortenedHandle ? ". The nearby landing shortens the original end handle." : "";
            applyOrReviewSketchCut(result,"Extended to the nearest intersection.",{ landing:end,note });
            return;
        }
        const target = sketchCornerAt(event);
        if (!target) {
            status.textContent = "Pick a shared corner between lines or arcs.";
            return;
        }
        reviewSketchCorner(target);
    }
    function paintEdgeEditPreview(event) {
        editPreview.removeAttribute("points");
        if (sketchModify === "fillet" || sketchModify === "chamfer") modifyPreview.removeAttribute("points");
        extendLanding.setAttribute("hidden","");
        try {
            if (sketchModify === "extend") {
                const hit = extendEditAt(event);
                if (hit?.end) paintExtendLanding(hit);
            } else {
                const target = sketchCornerAt(event);
                if (target) paintSketchCornerPreview(planSketchCorner(target));
            }
        } catch { /* A radius or setback that does not fit has no preview. */ }
    }
    function applySketchModify(event) {
        if (sketchCutPlan) return;
        if (isProfileRepair(sketchModify)) { pickProfileRepair(event); return; }
        if (sketchModify === "dimension") { pickSketchDimension(event); return; }
        if (sketchModify === "project") { addSketchProjection(event); return; }
        if (relationButtons[sketchModify]) { applySketchRelation(event); return; }
        try {
            if (["extend","fillet","chamfer"].includes(sketchModify)) { applyEdgeEdit(event); return; }
            if (sketchModify === "offset") {
                const index = sketchOffsetSourceAt(event);
                if (index < 0) return;
                openSketchCopy("Offset",null,drawings[index].key);
                return;
            }
            if (sketchModify === "combine") {
                const selected = sketchProfileAt(event);
                if (selected < 0) return;
                if (firstCombineProfile < 0) {
                    firstCombineProfile = selected;
                    const outline = drawings[selected].outline.map(({X,Y})=>[X,Y]);
                    modifyPreview.setAttribute("points",svgPoints([...outline,outline[0]]));
                    status.textContent = "Select the second closed profile.";
                } else {
                    replaceSketchDrawings(combinedSketchDrawings(firstCombineProfile,selected),"Combined into one closed profile.");
                }
                return;
            }
            if (sketchModify === "break") {
                const hit = sketchEdgeHit(event);
                if (!hit) return;
                const { result,point } = planSketchBreak(hit);
                paintSketchBreakPoint(point);
                applyOrReviewSketchCut(result,"Sketch edge split at the selected point.");
                return;
            }
            const hit = sketchSegmentAt(event);
            if (!hit?.removed.length) return;
            if (hit.shared >= 0) {
                replaceSketchDrawings(combinedSketchDrawings(hit.index,hit.shared),"Trimmed the shared edge and joined the profiles.");
                return;
            }
            modifyPreview.setAttribute("points",svgPoints(hit.removed));
            applyOrReviewSketchCut(planSketchTrim(hit),hit.analytic ? "Trimmed the curve." : "Trimmed sketch segment.");
        } catch (error) { status.textContent = error.message; }
    }
    function stepSketchTopology(from,to) {
        if (!from.length) return false;
        const current = snapshot();
        if (from === topologyRedo && from.at(-1).consumesDraft) current.draft = captureRepairDraft();
        const previous = from.pop();
        if (previous.draft) current.consumesDraft = true;
        to.push(current);
        drawings.splice(0,drawings.length,...previous.drawings);
        relations = previous.relations;
        sketchProjections = previous.projections ?? [];
        setSketchModify(previous.draft || replacingRelation ? null : sketchModify);
        if (sketchSelectionMode) {
            ensureDrawingKeys();
            sketchSelection = previous.selection;
        }
        const draft = previous.draft;
        activateDrawing(draft?.index ?? -1,draft?.tool ?? shape.value);
        if (draft) {
            points.splice(0,points.length,...draft.points);
            rules = draft.rules;
            drawingLocks = draft.locks;
            drawingProjectionPins = draft.pins;
            drawSketch();
        }
        return true;
    }
    function cancelSketchDrawing() {
        if (geometryDrag) {
            stopGeometryDrag(false);
            status.textContent = "Sketch drag canceled.";
            return;
        }
        if (drawingDrag) {
            const { id, before, moving } = drawingDrag;
            drawingDrag = null;
            if (moving) applyDrawingPositions(before);
            if (drawingCenters.hasPointerCapture(id)) drawingCenters.releasePointerCapture(id);
            drawSketch();
            status.textContent = "Drawing move canceled.";
            return;
        }
        if (calibration) {
            calibration = null;
            drawSketch();
            status.textContent = "Reference image calibration canceled.";
            return;
        }
        activateDrawing(activeDrawing);
        status.textContent = "Drawing canceled. Pick a tool or place a new point.";
    }
    byId("add-sketch-drawing").onclick = () => startDrawing();
    drawingChoice.onchange = () => {
        const index = Number(drawingChoice.value);
        if (sketchSelectionMode) setSketchSelectionMode(null);
        switchDrawing(index);
    };
    const referenceOverlay = byId("reference-overlay");
    let reference = null, referenceSequence = 0, calibration = null;

    function drawReference() {
        for (const id of ["reference-settings", "reference-calibrate", "reference-remove"])
            byId(id).disabled = !reference;
        if (!reference) {
            referenceOverlay.removeAttribute("href");
            return;
        }
        referenceOverlay.setAttribute("href", "data:image/png;base64," + reference.Png);
        referenceOverlay.setAttribute("x", 110 + reference.X - reference.Width / 2);
        referenceOverlay.setAttribute("y", 110 - reference.Y - reference.Height / 2);
        referenceOverlay.setAttribute("width", reference.Width);
        referenceOverlay.setAttribute("height", reference.Height);
        referenceOverlay.setAttribute("opacity", reference.Opacity);
    }

    function updateReference(scale, x, y, opacity) {
        const Width = reference.Width * scale, Height = reference.Height * scale;
        if (![Width, Height].every(value => value >= 0.01 && value <= 10000) ||
            ![x, y].every(value => Number.isFinite(value) && Math.abs(value) <= 10000) ||
            !(opacity >= 0 && opacity <= 1)) {
            status.textContent = "Enter a valid image size, position, and opacity.";
            return false;
        }
        reference = { ...reference, Width, Height, X: x, Y: y, Opacity: opacity };
        drawReference();
        return true;
    }

    byId("reference-file").onchange = async event => {
        const file = event.target.files[0];
        event.target.value = "";
        if (!file) return;
        const sequence = ++referenceSequence;
        const url = URL.createObjectURL(file);
        try {
            if (file.size > 32 * 1024 * 1024) throw new Error("Choose an image up to 32 MB.");
            const image = new Image();
            image.src = url;
            await image.decode();
            if (sequence !== referenceSequence || editor.hidden) return;
            const bitmap = document.createElement("canvas");
            const ratio = Math.min(1, 1200 / Math.max(image.naturalWidth, image.naturalHeight));
            bitmap.width = Math.max(1, Math.round(image.naturalWidth * ratio));
            bitmap.height = Math.max(1, Math.round(image.naturalHeight * ratio));
            bitmap.getContext("2d").drawImage(image, 0, 0, bitmap.width, bitmap.height);
            const span = Math.max(bitmap.width, bitmap.height);
            reference = { Png: bitmap.toDataURL("image/png").split(",")[1],
                Width: bitmap.width * 100 / span, Height: bitmap.height * 100 / span, X: 0, Y: 0, Opacity: 0.55 };
            calibration = null;
            drawReference();
            status.textContent = "Image attached. Adjust its settings or calibrate from two points.";
        } catch (error) {
            if (sequence === referenceSequence) status.textContent = error.message || "Could not decode the image.";
        } finally {
            URL.revokeObjectURL(url);
        }
    };
    byId("reference-settings").onclick = () => {
        const answer = promptLengths("Image width, center X, center Y (mm), and opacity (%)",
            [reference.Width, reference.X, reference.Y, reference.Opacity * 100].join(", "),[0,1,2]);
        if (answer === null) return;
        const [width, x, y, opacity] = answer.split(",").map(Number);
        updateReference(width / reference.Width, x, y, opacity / 100);
    };
    byId("reference-calibrate").onclick = () => {
        if (sketchSelectionMode) setSketchSelectionMode(null);
        calibration = [];
        status.textContent = "Tap two points on the image a known distance apart.";
    };
    byId("reference-remove").onclick = () => {
        referenceSequence++;
        reference = calibration = null;
        drawReference();
    };
    function sketchDrawingCenter(profile,open) {
        if (profile.length < (open ? 2 : 3)) return;
        let x = 0, y = 0, weight = 0;
        for (let i = 0; i < profile.length - (open ? 1 : 0); i++) {
            const [a,b] = profile[i], [c,d] = profile[(i+1)%profile.length];
            const w = open ? Math.hypot(c-a,d-b) : a*d-c*b;
            x += (a+c)*w;
            y += (b+d)*w;
            weight += w;
        }
        if (Math.abs(weight) < 1e-9) return;
        const divisor = (open ? 2 : 3)*weight;
        return [x/divisor,y/divisor];
    }
    function addDrawingCenter(profile, open, index) {
        const center = sketchDrawingCenter(profile,open);
        if (!center) return;
        const marker = document.createElementNS("http://www.w3.org/2000/svg","circle");
        marker.dataset.drawing = index;
        marker.setAttribute("cx",110+center[0]);
        marker.setAttribute("cy",110-center[1]);
        marker.setAttribute("r",sketchPointRadius);
        const title = document.createElementNS("http://www.w3.org/2000/svg","title");
        title.textContent = "Hold to move drawing";
        marker.append(title);
        drawingCenters.append(marker);
    }
    function drawingPoints(index) {
        return index === activeDrawing ? points : drawings[index].points;
    }
    function setDrawingPoints(index, next) {
        if (index === activeDrawing) {
            points.splice(0,points.length,...next);
        } else {
            const drawing = drawings[index];
            const [dx,dy] = subtract(next[0],drawing.points[0]);
            drawings[index] = { ...drawing, points: next,
                outline: drawing.outline.map(({X,Y}) => ({ X:X+dx,Y:Y+dy })) };
        }
    }
    function connectedDrawingKeys(keys) {
        for (let count = 0; count !== keys.size;) {
            count = keys.size;
            for (const relation of relations) {
                if (!sketchRelationActive(relation)) continue;
                const refs = sketchRelationReferences(relation);
                if (refs.some(ref => keys.has(ref.Drawing))) for (const ref of refs) keys.add(ref.Drawing);
            }
        }
        return keys;
    }
    function connectedDrawings(index) {
        if (!related(drawings[index])) return [index];
        const keys = connectedDrawingKeys(new Set([drawings[index].key]));
        return drawings.flatMap((drawing,i) => keys.has(drawing.key) ? [i] : []);
    }
    function applyDrawingPositions(positions) {
        for (const [index,points] of positions) setDrawingPoints(index,points);
    }
    drawingCenters.addEventListener("pointerdown",event => {
        const marker = event.target.closest("[data-drawing]");
        if (!marker || sketchSelectionMode || !event.isPrimary || event.button !== 0 || calibration || sketchModify ||
            panEnabled || spaceHeld || event.pointerId === dropdownDismissalPointer) return;
        if (canStartGeometryDrag(event) && geometryHandleAt(event)) return;
        event.stopPropagation();
        event.preventDefault();
        const index = Number(marker.dataset.drawing);
        const group = connectedDrawings(index);
        const groupKeys = new Set(group.map(i => drawings[i]?.key));
        if (group.some(i => (i === activeDrawing ? rules : drawings[i].rules).some(rule => Number(rule.Kind) === 2)) ||
            group.some(i => (i === activeDrawing ? drawingProjectionPins : drawings[i].projectionPins)?.length) ||
            relations.some(relation => relation.Kind === "Fix" && sketchRelationActive(relation) && groupKeys.has(relation.A.Drawing))) {
            status.textContent = "Clear the fixed point or origin constraint before moving these drawings.";
            return;
        }
        drawingDrag = { id:event.pointerId, readyAt:performance.now()+250,
            start:[event.clientX,event.clientY], position:sketchPoint(event),
            center:[Number(marker.getAttribute("cx"))-110,110-Number(marker.getAttribute("cy"))],
            before:group.map(i => [i,drawingPoints(i).slice()]), moving:false };
        drawingCenters.setPointerCapture(event.pointerId);
    });
    drawingCenters.addEventListener("pointermove",event => {
        if (event.pointerId !== drawingDrag?.id) return;
        event.stopPropagation();
        if (!(event.buttons & 1)) return;
        if (!drawingDrag.moving && performance.now() < drawingDrag.readyAt) {
            if (Math.hypot(event.clientX-drawingDrag.start[0],event.clientY-drawingDrag.start[1]) > 7)
                drawingDrag = null;
            return;
        }
        drawingDrag.moving = true;
        let [dx,dy] = subtract(sketchPoint(event),drawingDrag.position);
        const [x,y] = drawingDrag.center;
        const snapped = withinSketchSnapRange([x+dx,y+dy],event.pointerType);
        if (snapped) { dx = -x; dy = -y; }
        applyDrawingPositions(drawingDrag.before.map(([index,points]) => [index,points.map(([x,y]) => [x+dx,y+dy])]));
        drawSketch();
        sketchOrigin.classList.toggle("snapped",snapped);
    });
    drawingCenters.addEventListener("pointerup",event => {
        if (calibration || geometryDrag?.id === event.pointerId || canceledGeometryPointers.has(event.pointerId)) return;
        event.stopPropagation();
        if (event.pointerId !== drawingDrag?.id) return;
        const { before,moving } = drawingDrag;
        if (moving) {
            drawingMove = { before,after:before.map(([i]) => [i,drawingPoints(i).slice()]),undone:false };
            redoPoints.length = 0;
        }
        drawingDrag = null;
        drawSketch();
    });
    for (const event of ["pointercancel","lostpointercapture"]) drawingCenters.addEventListener(event,() => {
        if (drawingDrag?.moving) {
            applyDrawingPositions(drawingDrag.before);
            drawSketch();
        }
        drawingDrag = null;
    });
    function drawSketch() {
        projectedSketchSelection = null;
        if (sketchOverlap?.candidates.some(({ source }) => !drawings.includes(source))) clearSketchOverlap();
        curveTrimCache.clear();
        extendCache.clear();
        paintSketchProjections();
        drawProjectionList();
        sketchOrigin.classList.remove("snapped");
        drawingSnap.setAttribute("hidden","");
        preview.removeAttribute("points");
        const fixedShape = shapePointCount();
        let profile = points;
        if (fixedShape && points.length === fixedShape && shape.value !== "Line" ||
            splineShape(shape.value) && points.length >= 4) {
            try { profile = shapeProfile(shape.value,points); }
            catch { profile = points; }
        }
        if (splineShape(shape.value) && points.length === 2) profile = points.slice(0,1);
        const open = openSketchTool(shape.value) || fixedShape && points.length < fixedShape;
        if (drawings.some(drawing => drawing.instance)) {
            const working = drawings.map((drawing,index) => {
                if (index !== activeDrawing || drawing.points.length === points.length &&
                    points.every(([x,y],i) => drawing.points[i][0] === x && drawing.points[i][1] === y) &&
                    drawing.outline.length === profile.length && profile.every(([x,y],i) =>
                        drawing.outline[i].X === x && drawing.outline[i].Y === y)) return drawing;
                return { ...drawing,points,outline:profile.map(([X,Y]) => ({X,Y})) };
            });
            try {
                regenerateLinkedDrawings(working).forEach((drawing,index) => {
                    if (drawing.instance) drawings[index] = drawing;
                });
            } catch { /* Keep the last valid copies until the edited source has a usable outline. */ }
        }
        drawSketchCopyList();
        drawSketchDimensions(profile,open);
        drawDrivingDimensions();
        const selectedGuides = sketchSelectionMode && sketchSelection.size;
        constructionButton.setAttribute("aria-pressed",selectedGuides ?
            drawings.every(drawing => !sketchSelection.has(drawing.key) || drawing.construction) : drawingAsGuide());
        for (const element of [outline,preview]) element.classList.toggle("construction",drawingAsGuide());
        outline.setAttribute("points", svgPoints(open ? [] : profile));
        if (open) preview.setAttribute("points", svgPoints(profile));
        const drawingGroup = byId("sketch-drawings");
        drawingGroup.replaceChildren();
        drawingCenters.replaceChildren();
        drawings.forEach((drawing,index) => {
            if (index === activeDrawing) return;
            const element = document.createElementNS("http://www.w3.org/2000/svg", drawing.open ? "polyline" : "polygon");
            element.setAttribute("points",svgPoints(drawing.outline.map(({X,Y}) => [X,Y])));
            element.classList.toggle("linked-copy",!!drawing.instance);
            element.classList.toggle("construction",!!drawing.construction);
            element.classList.toggle("sketch-selected",!!sketchSelectionMode && sketchSelection.has(drawing.key));
            drawingGroup.append(element);
            if (!drawing.instance) addDrawingCenter(drawing.outline.map(({X,Y}) => [X,Y]),drawing.open,index);
        });
        paintRelationMarkers();
        drawRelationList();
        addDrawingCenter(profile,open,activeDrawing);
        drawingChoice.replaceChildren(...drawings.map((drawing,index) =>
            new Option(sketchDrawingName(drawing,index),String(index))), new Option("New drawing","-1"));
        drawingChoice.value = String(activeDrawing);
        byId("add-sketch-drawing").disabled = !points.length;
        vertices.replaceChildren();
        for (const [x, y] of splineShape(shape.value) ? splineKnots() : points) {
            const dot = document.createElementNS("http://www.w3.org/2000/svg", "circle");
            dot.setAttribute("cx", x + 110);
            dot.setAttribute("cy", 110 - y);
            dot.setAttribute("r", sketchPointRadius);
            vertices.append(dot);
        }
        undoPoint.disabled = !topologyUndo.length && !(drawingMove && !drawingMove.undone) && !canUndoSketchPoint();
        byId("redo-point").disabled = !topologyRedo.length && !drawingMove?.undone && (!redoPoints.length || !!rules.length);
        shape.disabled = !!rules.length;
        for (const button of shapeTools) {
            button.setAttribute("aria-pressed", !sketchSelectionMode && button.dataset.shape === shape.value);
        }
        const vertex = vertexPicker.value;
        vertexPicker.replaceChildren(...points.map(([x,y], i) => new Option(
            `${splineShape(shape.value) ? (i%2 ? "Handle " : "Point ")+ (Math.floor(i/2)+1) : i+1}   ${shownLength(x)}, ${shownLength(y)}`,String(i))));
        if (vertex && Number(vertex) < points.length) vertexPicker.value = vertex;
        rulePicker.disabled = shape.value !== "Polygon" || points.length < 3;
        byId("move-vertex").disabled = !points.length || !!rules.length || !!drawingLocks;
        byId("remove-vertex").disabled = !points.length || !!rules.length || !!drawingLocks ||
            splineShape(shape.value) || !!related(drawings[activeDrawing],true);
        byId("add-vertex").disabled = !!rules.length || !!lockedOutline() || !!related(drawings[activeDrawing],true) ||
            activeDrawing >= 0 && splineShape(shape.value);
        renderPlacement();
        updateSelectionTools();
        scheduleProfileInspector();
        scheduleConstraintStatus();
    }
    const profileInspectorButton = byId("sketch-profile-inspector"), profileInspectorPanel = byId("sketch-profile-panel");
    const profileRegions = byId("sketch-inspected-regions"), profileMarkers = byId("sketch-profile-markers");
    const profileIssues = byId("sketch-profile-issues"), nestedHolesControl = byId("sketch-nested-holes");
    const repairPreview = byId("sketch-repair-preview"), repairControls = byId("sketch-repair-controls");
    const repairMessage = byId("sketch-repair-message"), repairApply = byId("sketch-repair-apply");
    let repairFirst = null, repairPlan = null, intersectionDraft = null;
    const profileRepairModes = ["join-endpoints","remove-duplicate","resolve-overlap","split-intersection"];
    const isProfileRepair = mode => profileRepairModes.includes(mode);
    let profileInspectorFrame = 0, focusedProfileIssue = null;
    profileInspectorButton.onclick = () => showProfileInspector(profileInspectorPanel.hidden);
    nestedHolesControl.onchange = () => {
        nestedSketchHoles = nestedHolesControl.checked;
        scheduleProfileInspector();
    };
    function showProfileInspector(active) {
        profileInspectorButton.setAttribute("aria-pressed",active);
        profileInspectorPanel.hidden = !active;
        editor.classList.toggle("inspecting-profiles",active);
        nestedHolesControl.checked = nestedSketchHoles;
        if (active) scheduleProfileInspector();
        else {
            focusedProfileIssue = null;
            if (isProfileRepair(sketchModify)) setSketchModify(null);
            profileRegions.replaceChildren();
            profileMarkers.replaceChildren();
            profileIssues.replaceChildren();
        }
    }
    function positionProfileMarkers(scale) {
        profileMarkers.style.setProperty("--profile-marker-radius",`${3.5/scale}px`);
    }
    function focusProfileIssue(points) {
        const viewport = canvas.getBoundingClientRect(), panel = profileInspectorPanel.getBoundingClientRect();
        const width = canvas.clientWidth, height = canvas.clientHeight, padding = 24;
        if (!width || !height) return;
        let left = padding, top = padding;
        const right = width-padding, bottom = height-padding;
        const panelRight = panel.right-viewport.left+padding;
        if (right-panelRight > width*.4) left = Math.max(left,panelRight);
        else top = Math.max(top,panel.bottom-viewport.top+padding);
        const [x,y] = [0,1].map(axis => {
            const values = points.map(point => point[axis]);
            return [Math.min(...values),Math.max(...values)];
        });
        const center = [x,y].map(([min,max]) => (min+max)/2);
        const baseScale = Math.min(width,height)*.88/(2*viewRadius);
        const scale = Math.min((right-left)*.84/Math.max(8,x[1]-x[0]),(bottom-top)*.84/Math.max(8,y[1]-y[0]));
        zoom = Math.max(.15,Math.min(20,scale/baseScale));
        yaw = roll = 0;
        pitch = Math.PI/2;
        const frame = sketchFrame();
        const { origin,rows:[screenRight,screenUp] } = cameraFrame();
        const dx = (left+right-width)/2, dy = (top+bottom-height)/2;
        cameraPan = subtract(modelPoint(frame,[...center,0]),origin).map((value,i) =>
            value+(-dx*screenRight[i]+dy*screenUp[i])/(baseScale*zoom));
        positionProfileMarkers(baseScale*zoom);
        redraw();
    }
    function clearProfileRepair() {
        repairFirst = repairPlan = intersectionDraft = null;
        listIncompatibleConstraints(byId("sketch-repair-constraints"),[]);
        const mode = sketchModify;
        const active = isProfileRepair(mode);
        repairControls.hidden = !active;
        repairApply.disabled = true;
        repairPreview.replaceChildren();
        for (const key of profileRepairModes)
            byId("sketch-"+key).setAttribute("aria-pressed",mode === key);
        repairMessage.textContent = mode === "join-endpoints" ?
            "Pick the first endpoint, then the endpoint to join to it." :
            mode === "resolve-overlap" ? "Click a partial overlap in the sketch or choose it in the issue list." :
                mode === "split-intersection" ? "Click a crossing in the sketch or choose it in the issue list." :
                    "Click where two full edges coincide.";
    }
    function captureRepairDraft() {
        return { index:activeDrawing,tool:shape.value,points:points.slice(),
            rules,locks:drawingLocks,pins:drawingProjectionPins };
    }
    for (const mode of profileRepairModes) byId("sketch-"+mode).onclick = () => {
        if (sketchModify === mode) { setSketchModify(null); return; }
        let draft = null;
        if (!startDrawing()) {
            if (mode !== "split-intersection" || shape.value !== "Polygon" || points.length < 4) {
                status.textContent = "Finish or cancel the current drawing before repairing profiles.";
                return;
            }
            draft = captureRepairDraft();
        }
        ensureDrawingKeys();
        setSketchModify(mode);
        if (draft) {
            const old = drawings[draft.index], drawing = {
                ...old,key:old?.key ?? crypto.randomUUID(),shape:"Polygon",open:false,construction:drawingAsGuide(),
                points:draft.points,outline:draft.points.map(([X,Y]) => ({X,Y})),
                rules:draft.rules,locks:draft.locks,projectionPins:draft.pins
            };
            intersectionDraft = { draft,drawing };
            status.textContent = "Pick a crossing to repair the unfinished outline.";
        }
        plane.focus({ preventScroll:true });
        scheduleProfileInspector();
    };
    byId("sketch-repair-cancel").onclick = () => {
        setSketchModify(null);
        plane.focus({ preventScroll:true });
    };
    repairApply.onclick = () => {
        if (!repairPlan || !isProfileRepair(sketchModify)) return;
        const { base,baseRelations,baseProjections,result,description,draft } = repairPlan;
        const validDraft = draft && activeDrawing === draft.index && shape.value === draft.tool &&
            draft.rules === rules && draft.locks === drawingLocks && draft.pins === drawingProjectionPins &&
            draft.points.length === points.length && draft.points.every((point,i) => point === points[i]);
        if ((draft ? !validDraft : points.length) || base.length !== drawings.length || baseRelations !== relations ||
            baseProjections !== sketchProjections || base.some((item,i) => !item.instance && item !== drawings[i])) {
            clearProfileRepair();
            repairMessage.textContent = "The sketch changed. Pick the repair again to refresh its preview.";
            return;
        }
        commitRelationEdit(drawings,result.drawings,result.relations);
        if (draft) topologyUndo.at(-1).draft = draft;
        clearProfileRepair();
        repairMessage.textContent = description;
        status.textContent = description;
        plane.focus({ preventScroll:true });
    };
    function repairEndpointAt(event) {
        const matrix = sketchSurface.getScreenCTM();
        let best = event.pointerType === "touch" ? 19 : 12, match = null;
        for (const item of drawings) {
            if (item.instance || item.construction || !item.open) continue;
            const end = item.shape === "Arc" ? 1 : item.shape === "Spline" ? item.points.length-2 : item.points.length-1;
            for (const Point of [0,end]) {
                const [x,y] = item.points[Point];
                const p = new DOMPoint(110+x,110-y).matrixTransform(matrix);
                const distance = Math.hypot(p.x-event.clientX,p.y-event.clientY);
                if (distance >= best) continue;
                best = distance;
                match = { Drawing:item.key,Point };
            }
        }
        return match;
    }
    function repairStroke(points,kind = "") {
        const line = document.createElementNS("http://www.w3.org/2000/svg","path");
        line.setAttribute("d","M "+svgPoints(points));
        if (kind) line.classList.add(kind);
        repairPreview.append(line);
    }
    function repairDot([x,y]) {
        const dot = document.createElementNS("http://www.w3.org/2000/svg","circle");
        dot.setAttribute("cx",110+x);
        dot.setAttribute("cy",110-y);
        dot.setAttribute("r",2.4);
        repairPreview.append(dot);
    }
    function readyProfileRepair(result,description,instruction) {
        repairPlan = { base:drawings.slice(),baseRelations:relations,baseProjections:sketchProjections,
            result,description,draft:intersectionDraft?.draft };
        repairApply.disabled = false;
        repairMessage.textContent = instruction;
        listIncompatibleConstraints(byId("sketch-repair-constraints"),result.discardedDetails ?? []);
        paintRelationMarkers();
    }
    function previewEndpointJoin(A,B) {
        const point = (items,ref) => items.find(item => item.key === ref.Drawing)?.points[ref.Point];
        const a = point(drawings,A), b = point(drawings,B);
        if (!a || !b) throw new Error("One endpoint changed. Pick the endpoints again.");
        if (sketchPointsMatch(a,b)) throw new Error("Those endpoints already meet.");
        if (relations.length >= 128) throw new Error("The sketch already has 128 constraints and dimensions.");
        const next = [...relations,{ Kind:"Coincident",A,B }];
        let solved;
        try { solved = resolveRelations(drawings,next,{ drawing:A.Drawing,point:A.Point }); }
        catch { solved = resolveRelations(drawings,next); }
        const result = regenerateLinkedDrawings(solved);
        const joined = point(result,A);
        repairPreview.replaceChildren();
        repairStroke([a,b],"removed");
        for (const [i,item] of result.entries()) {
            const before = drawings[i];
            if (item === before || item.outline.every(({X,Y},j) =>
                before.outline[j]?.X === X && before.outline[j]?.Y === Y)) continue;
            const outline = item.outline.map(({X,Y}) => [X,Y]);
            repairStroke(item.open ? outline : [...outline,outline[0]]);
        }
        repairDot(joined);
        readyProfileRepair({ drawings:result,relations:next },"Joined endpoints with a coincident constraint.",
            "Apply Repair to join the endpoints at the green marker.");
    }
    function duplicateCurve(first,second) {
        if (first.open !== second.open) return false;
        if (isSketchCurve(first) && isSketchCurve(second)) {
            const a = sketchCurveCenter(first.points), b = sketchCurveCenter(second.points);
            const radius = (center,{ X,Y }) => Math.hypot(...sketchDelta(center,[X,Y]));
            if (!sketchPointsMatch(a,b) || Math.abs(radius(a,first.outline[0])-radius(b,second.outline[0])) > 1e-7) return false;
            if (!first.open) return true;
            const f = sketchEditCurve(first), s = sketchEditCurve(second);
            return sketchPointsMatch(f.at(.5),s.at(.5)) &&
                (sketchPointsMatch(f.at(0),s.at(0)) && sketchPointsMatch(f.at(1),s.at(1)) ||
                    sketchPointsMatch(f.at(0),s.at(1)) && sketchPointsMatch(f.at(1),s.at(0)));
        }
        if (first.outline.length !== second.outline.length) return false;
        const [a,b] = [first,second].map(item => item.outline.map(({X,Y}) => [X,Y]));
        const n = a.length;
        return b.some((point,index) => (!first.open || index === 0 || index === n-1) && sketchPointsMatch(a[0],point) &&
            [1,-1].some(sign => a.every((p,i) => sketchPointsMatch(p,b[(index+sign*i+n)%n]))));
    }
    function withoutDuplicateEdge(source,edge) {
        const n = source.points.length;
        const indices = Array.from({length:n},(_,i) => i);
        const runs = source.open ? [indices.slice(0,edge+1),indices.slice(edge+1)] :
            [indices.slice(edge+1).concat(indices.slice(0,edge+1))];
        return runs.filter(run => run.length > 1).map(run => ({
            shape:run.length === 2 ? "Line" : "Open path",points:run.map(i => source.points[i]),
            pointMap:new Map(run.map((i,point) => [i,point])),
            edgeMap:new Map(run.slice(0,-1).map((i,edge) => [i,edge]))
        }));
    }
    function previewDuplicateRemoval(hit) {
        const original = drawings[hit.index];
        const points = original.outline.map(({X,Y}) => [X,Y]);
        const straight = cornerShape(original);
        const [a,b] = [points[hit.edge],points[(hit.edge+1)%points.length]];
        const duplicates = [];
        for (const [index,item] of drawings.entries()) {
            if (item.construction || cornerShape(item) !== straight) continue;
            if (!straight) {
                if (index === hit.index || duplicateCurve(original,item)) duplicates.push({ index,source:item,pieces:[] });
                continue;
            }
            const source = straightEditSource(item);
            for (let edge = 0; edge < source.points.length-Number(source.open); edge++) {
                const [c,d] = [source.points[edge],source.points[(edge+1)%source.points.length]];
                if (sketchPointsMatch(a,c) && sketchPointsMatch(b,d) ||
                    sketchPointsMatch(a,d) && sketchPointsMatch(b,c))
                    duplicates.push({ index,source,pieces:withoutDuplicateEdge(source,edge) });
            }
        }
        if (duplicates.length < 2) throw new Error("Pick a full duplicate edge. Partially overlapping edges are separate segments.");
        duplicates.sort((a,b) => Number(b.source.open)-Number(a.source.open) ||
            Number(!!a.pieces.length)-Number(!!b.pieces.length) || b.index-a.index);
        let failure;
        for (const plan of duplicates) {
            try {
                const previous = project.Parts[editing];
                if (previous) checkSketchProfileDependencies(previous,[plan.source],
                    "A linked extrusion uses this outline. Remove a duplicate that leaves the linked profile intact.");
                const result = prepareSketchEdits([plan],() => [],
                    "The duplicate edges carry constraints. Remove the affected constraint before deleting an edge.");
                repairPreview.replaceChildren();
                const boundary = plan.source.outline.map(({X,Y}) => [X,Y]);
                repairStroke(straight ? [a,b] : plan.source.open ? boundary : [...boundary,boundary[0]],"removed");
                readyProfileRepair(result,"Removed one duplicate edge.",
                    `Apply Repair to remove the dashed edge from drawing ${plan.index+1}.` +
                    (!plan.source.open && straight ? " That outline will open at the selected edge." : ""));
                return;
            } catch (error) { failure = error; }
        }
        throw failure;
    }
    function partialOverlapAt(hit) {
        const source = straightEditSource(drawings[hit.index]);
        const a = source.points[hit.edge], b = source.points[(hit.edge+1)%source.points.length];
        const delta = sketchDelta(a,b), length = Math.hypot(...delta), tolerance = 1e-7;
        if (!(length > tolerance)) return null;
        const station = (origin,[x,y],point) => {
            const [u,v] = sketchDelta(origin,point);
            return (u*x+v*y)/(x*x+y*y);
        };
        for (const [index,drawing] of drawings.entries()) {
            if (drawing.construction || !cornerShape(drawing)) continue;
            const other = index === hit.index ? source : straightEditSource(drawing);
            for (let edge = 0; edge < other.points.length-Number(other.open); edge++) {
                if (index === hit.index && edge === hit.edge) continue;
                const c = other.points[edge], d = other.points[(edge+1)%other.points.length];
                if (![c,d].every(p => Math.abs(sketchCross2(delta,sketchDelta(a,p))) <= length*tolerance)) continue;
                const [start,end] = [c,d].map(p => station(a,delta,p)).sort((l,r) => l-r);
                const lo = Math.max(0,start), hi = Math.min(1,end);
                const slop = tolerance/length;
                if ((hi-lo)*length <= tolerance || hit.t < lo-slop || hit.t > hi+slop ||
                    Math.abs(start) < slop && Math.abs(end-1) < slop) continue;
                const points = [sketchMix(a,b,lo),sketchMix(a,b,hi)];
                const direction = sketchDelta(c,d);
                return { points, edges:[
                    { index:hit.index, source, edge:hit.edge, a,b, interval:[lo,hi] },
                    { index, source:other, edge, a:c,b:d, interval:points.map(p => station(c,direction,p)).sort((l,r) => l-r) }
                ] };
            }
        }
        return null;
    }
    function overlapPieces(source,cut,keep,openBoundary) {
        const n = source.points.length;
        let edges = [];
        for (let edge = 0; edge < n-Number(source.open); edge++) {
            const isCut = cut?.edge === edge, isKeep = keep?.edge === edge, end = (edge+1)%n;
            const [a,b] = [source.points[edge],source.points[end]];
            const stations = [0,...(isCut ? cut.interval : isKeep ? keep.interval : []).filter(t =>
                !sketchPointsMatch(sketchMix(a,b,t),a) && !sketchPointsMatch(sketchMix(a,b,t),b)),1];
            for (let i = 0; i < stations.length-1; i++) {
                const [lo,hi] = stations.slice(i,i+2), mid = (lo+hi)/2;
                const removed = isCut && mid > cut.interval[0] && mid < cut.interval[1];
                edges.push({ edge, a:sketchMix(a,b,lo),b:sketchMix(a,b,hi), from:i === 0 ? edge : null,
                    to:i === stations.length-2 ? end : null, removed });
            }
        }
        if (!source.open && (cut || openBoundary)) {
            const pivot = cut ? edges.findIndex(item => item.removed)+1 : edges.findIndex(item =>
                item.edge === keep.edge && sketchPointsMatch(item.a,sketchMix(keep.a,keep.b,keep.interval[0])));
            if (pivot > 0) edges = edges.slice(pivot).concat(edges.slice(0,pivot));
        }
        const open = source.open || !!cut || openBoundary;
        const pieces = [];
        let path;
        for (const edge of edges) {
            if (edge.removed) { path = null; continue; }
            if (!path) {
                path = { shape:"Open path",open,points:[edge.a],pointMap:new Map(),edgeMap:new Map() };
                pieces.push(path);
            }
            const i = path.points.length-1;
            if (edge.from !== null && !path.pointMap.has(edge.from)) path.pointMap.set(edge.from,i);
            const indices = path.edgeMap.get(edge.edge) ?? [];
            indices.push(i);
            path.edgeMap.set(edge.edge,indices);
            path.points.push(edge.b);
            if (edge.to !== null && !path.pointMap.has(edge.to)) path.pointMap.set(edge.to,i+1);
        }
        for (const piece of pieces) {
            if (!open) {
                piece.points.pop();
                piece.shape = "Polygon";
            } else if (piece.points.length === 2) piece.shape = "Line";
        }
        return pieces;
    }
    function planPartialOverlap(keep,cut,points) {
        const same = keep.index === cut.index, openBoundary = !same && !keep.source.open && !cut.source.open;
        const previous = project.Parts[editing];
        if (previous) checkSketchProfileDependencies(previous,openBoundary ? [cut.source,keep.source] : [cut.source],
            "This overlap is part of a linked extrusion. Repair an unused copy to keep the linked profile intact.");
        const plans = same ? [{ index:cut.index,source:cut.source,pieces:overlapPieces(cut.source,cut,keep,false) }] : [
            { index:keep.index,source:keep.source,pieces:overlapPieces(keep.source,null,keep,openBoundary) },
            { index:cut.index,source:cut.source,pieces:overlapPieces(cut.source,cut,null,false) }
        ];
        return preparePartitionRepair(plans,[keep,cut],points,{ overlap:true });
    }
    function preparePartitionRepair(plans,changes,points,{ overlap = false,connectCurves = () => [],items = drawings,
        projectionSplit = false } = {}) {
        if (projectionSplit) for (const { source,pieces } of plans) {
            if (!isSketchCurve(source) && !splineShape(source.shape)) continue;
            if (pieces.length === 1 && pieces[0].points.length === source.points.length &&
                pieces[0].points.every((point,i) => sketchPointsMatch(point,source.points[i]))) continue;
            for (const piece of pieces) piece.projectionSplit = { Id:crypto.randomUUID(),Parent:source.key };
        }
        const pieces = plans.flatMap(plan => plan.pieces);
        const local = (a,b,point) => {
            const [x,y] = sketchDelta(a,b), [u,v] = sketchDelta(a,point), length = Math.hypot(x,y);
            const along = x*u+y*v;
            return Math.abs(x*v-y*u) <= length*1e-7 && along >= -length*1e-7 && along <= length*(length+1e-7);
        };
        const pointRefs = point => pieces.flatMap(({drawing}) => drawing.points.flatMap((p,Point) =>
            sketchPointsMatch(p,point) ? [{ Drawing:drawing.key,Point }] : []));
        const edgeRefs = ({a,b},point) => pieces.flatMap(({drawing}) => isSketchStraight(drawing) ? drawing.points.slice(0,
            drawing.points.length-Number(drawing.open)).flatMap((p,Edge) => {
            const end = (Edge+1)%drawing.points.length, q = drawing.points[end];
            if (!local(a,b,p) || !local(a,b,q)) return [];
            const Point = point === undefined ? undefined : sketchPointsMatch(point,p) ? Edge :
                sketchPointsMatch(point,q) ? end : -1;
            return Point === -1 ? [] : [{ Drawing:drawing.key,Edge,Point }];
        }) : []);
        const selected = (key,edge) => changes.find(change => change.source.key === key && change.edge === edge);
        function lengthRecords(change,base) {
            const ends = [change.a,change.b].map(pointRefs);
            return ends[0].flatMap(A => ends[1].map(B => ({ ...base,Kind:"Distance",A,B })));
        }
        const carried = [];
        const transfer = {
            remap(ref,mapped) {
                const change = selected(ref.Drawing,ref.Edge);
                const source = plans.find(item => item.source.key === ref.Drawing)?.source;
                const point = source?.points[ref.Point ?? ref.ProfilePoint];
                if (change) return [...mapped,...edgeRefs(change,point)];
                if (ref.Edge === undefined && point && (overlap ? local(...points,point) :
                    points.some(marker => sketchPointsMatch(marker,point)))) return [...mapped,...pointRefs(point)];
                return mapped;
            },
            rewrite(relation) {
                if (relation.Kind !== "Length") return [];
                const change = selected(relation.A.Drawing,relation.A.Edge);
                return change ? lengthRecords(change,relation) : [];
            },
            recover(source,keptRules,keptLocks,keptPins) {
                const target = ref => pieces.find(piece => piece.drawing.key === ref.Drawing).drawing;
                source.locks?.Values.forEach((Value,i) => {
                    if (!Value || keptLocks.has(i)) return;
                    if (source.locks.Tool === "Circle") {
                        const first = plans.find(plan => plan.source === source)?.pieces[0]?.drawing;
                        if (first?.shape === "Arc") {
                            keptLocks.add(i);
                            carried.push({ Kind:"Diameter",A:{ Drawing:first.key },Value });
                        }
                        return;
                    }
                    const span = segmentDimensions(source.locks.Tool) ? selected(source.key,i) : null;
                    let record = span && lengthRecords(span,{ Value })[0];
                    if (!record && source.locks.Tool === "Rectangle" && source.axisAligned) {
                        const values = source.points.map(point => point[i]);
                        const lo = Math.min(...values), hi = Math.max(...values);
                        if (Math.abs(hi-lo-Value) <= 1e-7) {
                            const left = source.points.filter(point => point[i] === lo);
                            const right = source.points.filter(point => point[i] === hi);
                            record = left.flatMap(a => right.filter(b => b[1-i] === a[1-i])
                                .flatMap(b => lengthRecords({ a,b },{ Value })))[0];
                        }
                    }
                    if (record) { keptLocks.add(i); carried.push(record); }
                });
                source.rules.forEach((rule,i) => {
                    if (keptRules.has(i)) return;
                    const origin = Number(rule.Kind) === 2;
                    const change = selected(source.key,rule.Vertex);
                    const refs = origin ? pointRefs(source.points[rule.Vertex]) : change ? edgeRefs(change) : [];
                    for (const ref of refs) {
                        const item = target(ref), Vertex = origin ? ref.Point : ref.Edge;
                        if (!item.rules.some(existing => existing.Vertex === Vertex && Number(existing.Kind) === Number(rule.Kind)))
                            item.rules.push({ ...rule,Vertex });
                        keptRules.add(i);
                    }
                });
                source.projectionPins?.forEach((pin,i) => {
                    if (keptPins.has(i)) return;
                    const ref = pointRefs(source.points[pin.Vertex])[0];
                    if (!ref) return;
                    const item = target(ref);
                    item.projectionPins.push({ ...pin,Vertex:ref.Point });
                    keptPins.add(i);
                });
            }
        };
        function connections(existing) {
            const added = [...carried,...connectCurves(plans)];
            function tie(Kind,refs) {
                const [A,...others] = refs;
                for (const B of others) {
                    const duplicate = [...existing,...added].some(relation => relation.Kind === Kind &&
                        (sameRelationReference(A,relation.A) && sameRelationReference(B,relation.B) ||
                            sameRelationReference(A,relation.B) && sameRelationReference(B,relation.A)));
                    if (!duplicate && !sameRelationReference(A,B)) added.push({ Kind,A,B });
                }
            }
            for (const point of points) tie("Coincident",pointRefs(point).filter(ref => {
                const item = pieces.find(piece => piece.drawing.key === ref.Drawing).drawing;
                return item.shape === "Arc" ? ref.Point < 2 : item.shape === "Spline" ? ref.Point%2 === 0 : true;
            }));
            for (const change of changes) tie("Parallel",edgeRefs(change));
            return added;
        }
        return prepareSketchEdits(plans,connections,null,transfer,items);
    }
    function paintRepairRegions(items) {
        const { closed,loops } = sketchProfileBoundaries(items);
        const outlines = [...closed.map(item => item.outline),...loops.map(loop => loop.points.map(([X,Y]) => ({X,Y})))];
        const regions = nestedSketchHoles ? sketchNestedRegions(outlines) : outlines.map(() => ({ Holes:[] }));
        for (const [i,region] of regions.entries()) if (region) {
            const path = document.createElementNS("http://www.w3.org/2000/svg","path");
            path.classList.add("region");
            path.setAttribute("d",[i,...region.Holes].map(j => "M "+svgPoints(outlines[j].map(({X,Y}) => [X,Y]))+" Z").join(" "));
            repairPreview.append(path);
        }
    }
    function previewPartialOverlap(hit) {
        const overlap = partialOverlapAt(hit);
        if (!overlap) throw new Error("Pick a partial overlap between straight edges.");
        const [a,b] = overlap.edges;
        const favorB = a.source.open !== b.source.open ? !b.source.open :
            Math.hypot(...sketchDelta(b.a,b.b)) > Math.hypot(...sketchDelta(a.a,a.b))+1e-7;
        const directions = favorB ? [[b,a],[a,b]] : [[a,b],[b,a]];
        let best, failure;
        for (const [keep,cut] of directions) {
            try {
                const result = planPartialOverlap(keep,cut,overlap.points);
                if (!best || result.discarded < best.discarded) best = result;
                if (!best.discarded) break;
            } catch (error) { failure = error; }
        }
        if (!best) throw failure;
        repairPreview.replaceChildren();
        paintRepairRegions(best.drawings);
        for (const change of overlap.edges) repairStroke([change.a,change.b]);
        repairStroke(overlap.points,"removed");
        overlap.points.forEach(repairDot);
        const incompatible = best.discarded ? `${best.discarded} incompatible constraint${best.discarded === 1 ? "" : "s"}` : "";
        readyProfileRepair(best,"Resolved the partial overlap."+(incompatible ? ` Removed ${incompatible}.` : ""),
            "Apply Repair to remove one copy of the dashed segment and keep the green geometry."+
            (incompatible ? ` This will remove ${incompatible}.` : ""));
    }
    function profileIntersectionAt(event,items) {
        const matrix = sketchSurface.getScreenCTM(), screen = ([x,y]) => {
            const point = new DOMPoint(x+110,110-y).matrixTransform(matrix);
            return [point.x,point.y];
        };
        const radius = event.pointerType === "touch" ? 21 : 14;
        const pointer = [event.clientX,event.clientY], segments = [];
        for (const [index,drawing] of items.entries()) {
            if (drawing.instance || drawing.construction || !(cornerShape(drawing) ||
                isSketchCurve(drawing) || splineShape(drawing.shape))) continue;
            const source = cornerShape(drawing) ? straightEditSource(drawing) : drawing;
            const curve = sketchEditCurve(source), projected = curve.outline.map(screen);
            for (let side = 0; side < curve.count; side++) {
                const a = projected[side], b = projected[(side+1)%projected.length];
                if (distanceFromSegment(pointer,a,b) > radius) continue;
                segments.push({ index,source,curve,side });
            }
        }
        let nearest = null;
        for (let i = 0; i < segments.length; i++) for (let j = i+1; j < segments.length; j++) {
            const pair = [segments[i],segments[j]];
            const [first,second] = pair;
            const sides = Math.abs(first.side-second.side);
            if (first.index === second.index &&
                (sides === 1 || !first.source.open && sides === first.curve.count-1)) continue;
            const samples = pair.flatMap(({ side,curve }) => [curve.outline[side],curve.outline[(side+1)%curve.outline.length]]);
            const hit = sketchLineIntersection(...samples);
            if (!hit || hit.some(t => t < -1e-7 || t > 1+1e-7)) continue;
            const stations = refineSketchIntersection(first.curve,second.curve,
                first.curve.station(first.side,hit[0]),second.curve.station(second.side,hit[1]));
            if (!stations || stations.some((t,i) => t < -1e-7 || t > pair[i].curve.end+1e-7)) continue;
            const point = first.curve.at(stations[0]);
            const distance = Math.hypot(...sketchDelta(screen(point),pointer));
            if (distance > radius && !event.profileIssue) continue;
            const sidesAtPoint = pair.map((item,i) => {
                const { curve,source } = item;
                const t = Math.max(0,Math.min(curve.end,stations[i]));
                const station = !source.open && Math.abs(t-curve.end) < 1e-7 ? 0 : t;
                return { ...item,station };
            });
            const hasNodes = sidesAtPoint.every(({ source,curve,side,station }) =>
                [side,(side+1)%curve.outline.length].some(sample =>
                    sketchTopologyNode(source,sample) !== null && sketchPointsMatch(curve.outline[sample],curve.at(station))));
            if (hasNodes) continue;
            if (nearest && sketchPointsMatch(nearest.point,point)) {
                for (const item of sidesAtPoint) if (!nearest.hits.some(other =>
                    other.index === item.index && Math.abs(other.station-item.station) < 1e-7)) nearest.hits.push(item);
            } else if (!nearest || distance < nearest.distance) nearest = { point,distance,hits:sidesAtPoint };
        }
        return nearest;
    }
    function splitStraightBoundary(source,stops) {
        const n = source.points.length, count = n-Number(source.open);
        const at = station => {
            const edge = Math.floor(station);
            return sketchMix(source.points[edge%n],source.points[(edge+1)%n],station-edge);
        };
        return stops.slice(1).map((to,i) => {
            const from = stops[i], stations = [from];
            for (let j = Math.floor(from)+1; j < to-1e-8; j++) stations.push(j);
            stations.push(to);
            const pointMap = new Map(), edgeMap = new Map();
            for (const [i,station] of stations.entries()) {
                if (Number.isInteger(station) && !pointMap.has(station%n)) pointMap.set(station%n,i);
                if (!i) continue;
                const edge = Math.floor((station+stations[i-1])/2)%count;
                edgeMap.set(edge,[...(edgeMap.get(edge) ?? []),i-1]);
            }
            return { shape:stations.length === 2 ? "Line" : "Open path",points:stations.map(at),pointMap,edgeMap };
        });
    }
    function prepareIntersectionRepair(intersection,items) {
        const groups = new Map(), changes = [];
        for (const hit of intersection.hits) {
            if (!groups.has(hit.index)) groups.set(hit.index,[]);
            groups.get(hit.index).push(hit);
        }
        const previous = project.Parts[editing];
        const plans = [...groups].map(([index,hits]) => {
            const { source,curve } = hits[0], straight = isSketchStraight(source);
            const round = ["Circle","Three-point circle"].includes(source.shape);
            const stations = hits.map(({ station }) => !round && Math.abs(station-Math.round(station)) < 1e-8 ?
                Math.round(station) : station).sort((a,b) => a-b);
            const cuts = stations.filter((t,i) => (i === 0 || t > stations[i-1]+1e-8) &&
                (!source.open || t > 1e-8 && t < curve.end-1e-8));
            const stops = source.open ? [0,...cuts,curve.end] : [...cuts,cuts[0]+curve.end];
            if (round && stops.length === 2) stops.splice(1,0,(stops[0]+stops[1])/2);
            if (straight) for (const { station } of hits) {
                if (Math.abs(station-Math.round(station)) < 1e-8) continue;
                const edge = Math.floor(station), n = source.points.length;
                changes.push({ source,edge,a:source.points[edge],b:source.points[(edge+1)%n] });
            }
            const pieces = straight ? splitStraightBoundary(source,stops) :
                sketchCurvePieces(source,curve,stops.slice(1).map((to,i) => [stops[i],to]));
            if (pieces.length !== 1 && previous?.WebFeatureId && project.FeatureHistory?.Steps.some(step =>
                step.Type === "sweep" && [step.Args.Profile,step.Args.Rail].some(ref =>
                    ref.Target === previous.WebFeatureId && ref.Key === source.key)))
                throw new Error("A linked sweep uses this drawing. Split a copy to keep that sweep intact.");
            return { index,source,pieces };
        });
        return preparePartitionRepair(plans,changes,[intersection.point],{ connectCurves:connectSplitCurves,items,
            projectionSplit:true });
    }
    function connectSplitCurves(plans,keepClosed = true) {
        const additions = [];
        for (const { source,pieces } of plans) {
            const items = pieces.map(piece => piece.drawing);
            if (isSketchStraight(source) || !items.length) continue;
            if (items[0].shape === "Arc") for (const item of items.slice(1)) {
                const A = { Drawing:items[0].key }, B = { Drawing:item.key };
                additions.push({ Kind:"Concentric",A,B },{ Kind:"Equal",A,B });
            }
            const neighbors = source.open || !keepClosed ? items.slice(1) : [...items.slice(1),items[0]];
            for (const [i,next] of neighbors.entries()) {
                const prior = items[i], arc = prior.shape === "Arc";
                const A = { Drawing:prior.key,Point:arc ? 1 : prior.points.length-2 };
                const B = { Drawing:next.key,Point:0 };
                if (!sameRelationReference(A,B) && sketchPointsMatch(prior.points[A.Point],next.points[B.Point]))
                    additions.push({ Kind:arc ? "Coincident" : "Tangent",A,B });
            }
        }
        return additions;
    }
    function previewIntersection(event) {
        let items = drawings;
        if (intersectionDraft) {
            const { draft,drawing } = intersectionDraft;
            items = draft.index < 0 ? [...drawings,drawing] : drawings.map((item,i) => i === draft.index ? drawing : item);
        }
        const intersection = profileIntersectionAt(event,items);
        if (!intersection) throw new Error("Pick a crossing of lines, arcs, circles, or splines.");
        if (intersectionDraft && !intersection.hits.some(hit => hit.source.key === intersectionDraft.drawing.key))
            throw new Error("Pick a crossing on the unfinished outline.");
        const result = prepareIntersectionRepair(intersection,items);
        repairPreview.replaceChildren();
        paintRepairRegions(result.drawings);
        const altered = new Set(intersection.hits.map(hit => hit.source.key));
        for (const drawing of result.drawings) if (altered.has(drawing.key) || !drawings.some(item => item.key === drawing.key))
            repairStroke(drawing.outline.map(({X,Y}) => [X,Y]));
        repairDot(intersection.point);
        const incompatible = result.discarded ? `${result.discarded} incompatible constraint${result.discarded === 1 ? "" : "s"}` : "";
        readyProfileRepair(result,"Split the crossing at its intersection."+(incompatible ? ` Removed ${incompatible}.` : ""),
            "Apply Repair to split the highlighted edges at the green point."+
            (incompatible ? ` This will remove ${incompatible}.` : ""));
    }
    function pickProfileRepair(event) {
        repairPlan = null;
        listIncompatibleConstraints(byId("sketch-repair-constraints"),[]);
        paintRelationMarkers();
        repairApply.disabled = true;
        repairPreview.replaceChildren();
        try {
            if (points.length && !intersectionDraft) throw new Error("Finish or cancel the current drawing before repairing profiles.");
            if (sketchModify === "split-intersection") { previewIntersection(event); return; }
            if (sketchModify === "join-endpoints") {
                const ref = repairEndpointAt(event);
                if (!ref) throw new Error("Pick an endpoint of a line, open path, arc, or spline.");
                if (repairFirst && !sameRelationReference(repairFirst,ref)) {
                    previewEndpointJoin(repairFirst,ref);
                    return;
                }
                repairFirst = ref;
                repairDot(drawings.find(item => item.key === ref.Drawing).points[ref.Point]);
                repairMessage.textContent = "Pick the second endpoint.";
                return;
            }
            const partial = sketchModify === "resolve-overlap";
            const hit = sketchEdgeHit(event,item => !item.construction && (!partial || cornerShape(item)));
            if (!hit) throw new Error(partial ? "Click an overlapping straight edge in the viewport." :
                "Click a duplicate edge in the viewport.");
            if (partial) previewPartialOverlap(hit);
            else previewDuplicateRemoval(hit);
        } catch (error) {
            const first = repairFirst && drawings.find(item => item.key === repairFirst.Drawing)?.points[repairFirst.Point];
            if (first) repairDot(first);
            else repairFirst = null;
            repairMessage.textContent = error.message;
        }
    }
    function scheduleProfileInspector() {
        if (profileInspectorPanel.hidden || profileInspectorFrame) return;
        profileInspectorFrame = requestAnimationFrame(() => {
            profileInspectorFrame = 0;
            if (!profileInspectorPanel.hidden) paintProfileInspector();
        });
    }
    function paintProfileInspector() {
        let raw = drawings, prepared = drawings, incomplete = false;
        try {
            raw = allDrawings();
            prepared = preparedSketchDrawings(raw);
        } catch {
            incomplete = true;
            if (points.length >= 2 && !drawingAsGuide()) {
                let outline = points;
                try {
                    if (shape.value !== "Line" && shape.value !== "Open path") outline = shapeProfile(shape.value,points);
                } catch { /* Incomplete controls can still show open endpoints. */ }
                const draft = { shape:shape.value,points,outline:outline.map(([X,Y]) => ({X,Y})),
                    open:openSketchTool(shape.value) || points.length < (shapePointCount() || 3) };
                raw = activeDrawing < 0 ? [...drawings,draft] : drawings.map((item,i) => i === activeDrawing ? draft : item);
                prepared = drawings.filter((_,i) => i !== activeDrawing);
            }
        }
        const { closed,loops } = sketchProfileBoundaries(prepared);
        const boundaries = [...closed.map(drawing => drawing.outline),...loops.map(loop => loop.points.map(([X,Y]) => ({X,Y})))];
        const regions = nestedSketchHoles ? sketchNestedRegions(boundaries) : boundaries.map(() => ({ Holes:[] }));
        const issues = sketchProfileProblems(raw);
        if (!issues.some(issue => issue.key === focusedProfileIssue)) focusedProfileIssue = null;
        const activeIssueButton = profileIssues.contains(document.activeElement) ? document.activeElement.dataset.issue : null;
        const svg = name => document.createElementNS("http://www.w3.org/2000/svg",name);
        const toPath = outline => "M "+svgPoints(outline.map(({X,Y}) => [X,Y]))+" Z";
        profileRegions.replaceChildren(...regions.map((region,i) => {
            const path = svg("path");
            path.classList.add(region ? "region" : "hole");
            path.setAttribute("d",[i,...(region?.Holes ?? [])].map(index => toPath(boundaries[index])).join(" "));
            return path;
        }));
        const fills = regions.filter(Boolean).length, holes = regions.length-fills;
        byId("sketch-profile-summary").textContent = `${fills} extrudable ${fills === 1 ? "region" : "regions"} · ${holes} ${holes === 1 ? "hole" : "holes"}` +
            (issues.length ? ` · ${issues.length}${issues.length === 100 ? "+" : ""} ${issues.length === 1 ? "issue" : "issues"}` : "") +
            (incomplete ? " · Active drawing needs attention" : "");
        const markers = [], rows = [];
        let focusedMarker, restoreFocus;
        for (const { key,kind,points,edges } of issues) {
            const group = svg("g");
            group.dataset.kind = kind;
            const focused = key === focusedProfileIssue;
            group.classList.toggle("focused",focused);
            if (focused) focusedMarker = group;
            for (const edge of focused ? edges : []) {
                const line = svg("path");
                line.classList.add("affected-edge");
                line.setAttribute("d","M "+svgPoints(edge));
                group.append(line);
            }
            if (points.length > 1) {
                const span = svg("path");
                span.classList.add("issue-span");
                span.setAttribute("d","M "+svgPoints(points));
                group.append(span);
            }
            for (const [x,y] of points) {
                const marker = svg("circle");
                marker.setAttribute("cx",110+x);
                marker.setAttribute("cy",110-y);
                group.append(marker);
            }
            const label = kind === "Gap" ? points.length === 2 ?
                `Gap · ${shownLength(Math.hypot(...sketchDelta(...points)),4)} ${units}` : "Open endpoint" :
                kind === "Overlap" ? "Overlapping edges" : kind === "Crossing" ? "Crossing edges" : "Self-intersection";
            const row = document.createElement("li"), button = document.createElement("button");
            button.textContent = `${label} · ${points[0].map(value => shownLength(value,2)).join(", ")}`;
            button.type = "button";
            button.dataset.issue = key;
            button.setAttribute("aria-pressed",focused);
            if (activeIssueButton === key) restoreFocus = button;
            button.onclick = () => {
                const matrix = sketchSurface.getScreenCTM();
                const at = ([x,y]) => {
                    const p = new DOMPoint(110+x,110-y).matrixTransform(matrix);
                    return { clientX:p.x,clientY:p.y,profileIssue:true };
                };
                if (points.length === 2 && sketchModify === "join-endpoints" && kind === "Gap") {
                    clearProfileRepair();
                    pickProfileRepair(at(points[0]));
                    pickProfileRepair(at(points[1]));
                } else if (points.length === 2 && ["remove-duplicate","resolve-overlap"].includes(sketchModify) && kind === "Overlap") {
                    pickProfileRepair(at(sketchMix(points[0],points[1],.5)));
                } else if (sketchModify === "split-intersection" && ["Crossing","Self-intersection"].includes(kind)) {
                    pickProfileRepair(at(points[0]));
                }
                focusedProfileIssue = key;
                focusProfileIssue(points);
                scheduleProfileInspector();
            };
            row.append(button);
            rows.push(row);
            if (!focused) markers.push(group);
        }
        if (focusedMarker) markers.push(focusedMarker);
        profileMarkers.replaceChildren(...markers);
        profileIssues.replaceChildren(...rows);
        restoreFocus?.focus({ preventScroll:true });
    }
    function scheduleConstraintStatus() {
        if (constraintStatusFrame) return;
        constraintStatusFrame = requestAnimationFrame(updateConstraintStatus);
    }
    function updateConstraintStatus() {
        constraintStatusFrame = 0;
        if (editor.hidden) return;
        const indexed = drawings.map((drawing,index) => ({ drawing,index })).filter(entry =>
            entry.index !== activeDrawing && !entry.drawing.instance);
        let analysis = null, label = "No sketch geometry";
        const count = shapePointCount() || (splineShape(shape.value) ? 4 : straightPath(shape.value) ? 2 : 3);
        const drawingInProgress = points.length && points.length < count;
        if (points.length && !drawingInProgress) indexed.push({ index:activeDrawing < 0 ? drawings.length : activeDrawing,
            drawing:{ ...drawings[activeDrawing],key:drawings[activeDrawing]?.key ?? "draft",points,shape:shape.value,
                open:openSketchTool(shape.value),locks:drawingLocks,rules,projectionPins:drawingProjectionPins } });
        if (indexed.length) {
            try {
                const items = indexed.map(entry => entry.drawing);
                analysis = analyzeSketchFreedom(items,[...relations,...projectionPinRelations(items,sketchProjections)],true);
            }
            catch { analysis = null; }
            const degrees = analysis?.degrees;
            label = degrees === undefined ? "Constraint status unavailable" : degrees === 0 ? "Fully constrained" :
                `${degrees} ${degrees === 1 ? "degree" : "degrees"} of freedom`;
        }
        if (drawingInProgress) label = "Drawing in progress";
        mobilityGeometry = analysis?.geometry.map((item,i) => ({ ...item,index:indexed[i].index })) ?? [];
        paintSketchMobility(mobilityGeometry);
        constraintStatus.toggleAttribute("data-fully-constrained",!drawingInProgress && analysis?.degrees === 0);
        if (constraintStatus.textContent !== label) constraintStatus.textContent = label;
    }
    function paintSketchMobility(geometry) {
        const paths = [[],[],[],[]];
        const splinePaths = [[],[],[]];
        const svg = ([x,y]) => `${110+x},${110-y}`;
        for (const { path,vertices,handles,open,movable,index } of geometry) {
            if (!(index === activeDrawing ? drawingAsGuide() : drawings[index]?.construction)) {
                const count = path.length-(open ? 1 : 0);
                if (movable !== undefined) paths[Number(movable)].push(`M ${path.map(svg).join(" ")}${open ? "" : " Z"}`);
                else for (let i = 0; i < count; i++) {
                    const next = (i+1)%path.length;
                    const free = vertices[i].movable || vertices[next].movable;
                    paths[Number(free)].push(`M ${svg(path[i])} L ${svg(path[next])}`);
                }
            }
            for (const { position:[x,y],movable } of vertices) {
                const cx = 110+x, cy = 110-y, r = movable ? 1.6 : 1.25;
                paths[2+Number(movable)].push(`M ${cx-r},${cy} a ${r},${r} 0 1 0 ${2*r},0 a ${r},${r} 0 1 0 ${-2*r},0 Z`);
            }
            for (const { position,anchor,movable } of handles ?? []) {
                const [x,y] = [110+position[0],110-position[1]];
                splinePaths[0].push(`M ${svg(anchor)} L ${svg(position)}`);
                splinePaths[movable ? 2 : 1].push(`M${x},${y-1.7}l1.7,1.7 -1.7,1.7 -1.7,-1.7 Z`);
            }
        }
        mobilityPaths.forEach((element,i) => element.setAttribute("d",paths[i].join(" ")));
        [...byId("spline-handles").children].forEach((element,i) => element.setAttribute("d",splinePaths[i].join(" ")));
        mobilityKey.hidden = !geometry.length;
    }
    const inlineDimension = byId("inline-dimension");
    const dimensionLayer = byId("sketch-dimensions");
    function dimensionCaption({ Kind,Value,Reference },measured = Value) {
        const rounded = Kind === "Angle" ? Number(measured.toFixed(2))+"°" :
            shownLength(measured,units === "in" ? 4 : 3)+" "+units;
        const prefix = { Radius:"R ",Diameter:"⌀ ","Horizontal Distance":"H ","Vertical Distance":"V ","Chamfer Setback":"Setback " };
        const label = (prefix[Kind] ?? "") + rounded;
        return Reference ? "(" + label + ")" : label;
    }
    function dimensionAnnotation(relation,guides,angle) {
        const [a,b] = guides[0];
        const [x,y] = sketchDelta(a,b), length = Math.hypot(x,y);
        const svg = ([x,y]) => `${110+x},${110-y}`;
        const line = (a,b) => `M ${svg(a)} L ${svg(b)} `;
        const axisIndex = sketchDimensionAxis(relation.Kind);
        if (axisIndex >= 0) {
            const across = 1-axisIndex;
            const level = Math.max(a[across],b[across])+6;
            const at = (point,offset = 0) => point.map((value,i) => i === across ? level+offset : value);
            const start = at(a), end = at(b);
            const path = line(a,start)+line(b,end)+line(start,end)+
                line(at(a,-1.2),at(a,1.2))+line(at(b,-1.2),at(b,1.2));
            return { path,label:at(sketchMix(a,b,.5),axisIndex === 0 ? 2 : 9) };
        }
        if (relation.Kind === "Angle") {
            const [c,d] = guides[1];
            const [u,v] = sketchDelta(c,d);
            const cross = x*v-y*u;
            const [dx,dy] = sketchDelta(a,c);
            const t = Math.abs(cross) > 1e-7 ? (dx*v-dy*u)/cross : Infinity;
            const intersection = [a[0]+t*x,a[1]+t*y];
            const near = [a,b,c,d].some(point => Math.hypot(...sketchDelta(intersection,point)) < 35);
            const center = near ? intersection : [(a[0]+b[0]+c[0]+d[0])/4,(a[1]+b[1]+c[1]+d[1])/4];
            const start = Math.atan2(y,x), sweep = angle*Math.PI/180;
            const at = (angle,radius) => [center[0]+Math.cos(angle)*radius,center[1]+Math.sin(angle)*radius];
            const radius = 10, first = at(start,radius), second = at(start+sweep,radius);
            return { path:line(center,first)+line(center,second)+
                `M ${svg(first)} A ${radius} ${radius} 0 0 ${sweep < 0 ? 1 : 0} ${svg(second)}`,
            label:at(start+sweep/2,radius+5) };
        }
        const radial = ["Radius","Diameter"].includes(relation.Kind);
        const normal = length ? [-y/length,x/length] : [0,1];
        const offset = radial ? 0 : 6;
        const shift = (point,amount) => point.map((value,i) => value+normal[i]*amount);
        const start = shift(a,offset), end = shift(b,offset);
        const mark = point => line(shift(point,-1.2),shift(point,1.2));
        const axis = length ? [x/length,y/length] : [1,0];
        const label = radial ? shift(b.map((value,i) => value+axis[i]*5),3) :
            shift([(a[0]+b[0])/2,(a[1]+b[1])/2],offset+2);
        return { path:(radial ? "" : line(a,start)+line(b,end))+line(start,end)+mark(start)+mark(end),label };
    }
    function drawDrivingDimensions() {
        const items = relations.filter(isSketchDimension);
        if (!items.length) { drivingDimensions.replaceChildren(); return; }
        const entities = dimensionEntityMap();
        const conflicts = new Set(failedConstraint?.items.map(item => item.relation));
        const svg = name => document.createElementNS("http://www.w3.org/2000/svg",name);
        drivingDimensions.replaceChildren(...items.flatMap(relation => {
            const { A,B,Kind } = relation;
            if (!entities.has(A.Drawing) || B && !entities.has(B.Drawing)) return [];
            const { guides,measure } = sketchDimensionGeometry(entities,relation);
            const measured = measure();
            if (!Number.isFinite(measured)) return [];
            const annotation = dimensionAnnotation(relation,guides(),measured);
            const group = svg("g"), path = svg("path"), label = svg("text");
            group.dataset.dimension = Kind;
            group.classList.toggle("reference",!!relation.Reference);
            group.classList.toggle("conflict",conflicts.has(relation));
            group.classList.toggle("suppressed",!!relation.Suppressed);
            group.classList.toggle("inspected",relation === inspectedRelation);
            path.setAttribute("d",annotation.path);
            label.setAttribute("x",110+annotation.label[0]);
            label.setAttribute("y",110-annotation.label[1]);
            label.setAttribute("text-anchor","middle");
            label.setAttribute("font-size",4);
            label.setAttribute("role","button");
            label.setAttribute("tabindex",0);
            label.textContent = dimensionCaption(relation,relation.Reference ? Math.abs(measured) : relation.Value);
            if (relation.Formula) label.dataset.formula = relation.Formula;
            label.setAttribute("aria-label",`Edit ${Kind.toLowerCase()} dimension ${label.textContent}`+
                (relation.Formula ? `, formula ${relation.Formula}` : "")+(relation.Suppressed ? ", disabled" : ""));
            label.onpointerdown = event => {
                if (event.button !== 0 || sketchSelectionMode || panEnabled || spaceHeld ||
                    sketchModify && sketchModify !== "dimension") return;
                event.preventDefault();
                event.stopPropagation();
                if (conflicts.has(relation)) { inspectSketchBlocker({ relation }); return; }
                selectConstraint(relation);
                editSketchDimension(relation);
            };
            label.onkeydown = event => {
                if (event.key !== "Enter" && event.key !== " ") return;
                event.preventDefault();
                event.stopPropagation();
                if (conflicts.has(relation)) { inspectSketchBlocker({ relation }); return; }
                selectConstraint(relation);
                editSketchDimension(relation);
            };
            group.append(path,label);
            return [group];
        }));
    }
    function addDimensionLabel(index,axis,x,y,distance,name,locked,center = false) {
        const label = document.createElementNS("http://www.w3.org/2000/svg","text");
        label.setAttribute("x",x);
        label.setAttribute("y",y);
        label.setAttribute("font-size",3.8);
        if (center) label.setAttribute("text-anchor","middle");
        if (locked) label.setAttribute("data-locked","");
        label.dataset.placementAxis = axis;
        label.dataset.placementIndex = index;
        label.dataset.placementValue = distance;
        label.textContent = (locked ? "🔒 " : "") + (name ? name+" " : "") +
            shownLength(distance,units === "in" ? 3 : 2)+" "+units;
        label.addEventListener("pointerdown",event => {
            if (event.button !== 0 || sketchModify) return;
            event.stopPropagation();
            event.preventDefault();
            openPlacementDimension(label);
        });
        dimensionLayer.append(label);
    }
    function openPlacementDimension(label) {
        const bounds = label.getBoundingClientRect();
        inlineDimension.style.left = Math.max(0,Math.min(bounds.left,innerWidth-90)) + "px";
        inlineDimension.style.top = Math.max(0,Math.min(bounds.top-6,innerHeight-32)) + "px";
        const { placementValue,placementAxis,placementIndex } = label.dataset;
        writeLength(inlineDimension,Number(placementValue));
        inlineDimension.dataset.axis = placementAxis;
        inlineDimension.dataset.index = placementIndex;
        inlineDimension.hidden = false;
        inlineDimension.focus();
        inlineDimension.select();
    }
    function drawSketchDimensions(profile,open) {
        dimensionLayer.replaceChildren();
        const index = points.length ? activeDrawing : drawings.length-1;
        const drawing = drawings[index];
        const locks = points.length ? drawingLocks : drawing?.locks;
        if (!points.length && index >= 0) {
            profile = drawings[index].outline.map(({X,Y}) => [X,Y]);
            open = drawings[index].open;
        }
        if (profile.length < 2) return;
        if (locks && segmentDimensions(locks.Tool)) {
            locks.Values.forEach((size,axis) => {
                if (!size || !profile[axis+1]) return;
                const [a,b] = profile.slice(axis,axis+2);
                const [dx,dy] = subtract(b,a);
                addDimensionLabel(index,axis,110+(a[0]+b[0])/2-5*dy/size,
                    110-(a[1]+b[1])/2-5*dx/size,size,"",true,true);
            });
            return;
        }
        const tool = points.length ? shape.value : drawing?.shape;
        const controls = points.length ? points : drawing?.points;
        if (tool === "Arc" && controls?.length === 3) {
            const radius = Math.hypot(...subtract(controls[0],sketchCurveCenter(controls)));
            const [x,y] = controls[2];
            if (Number.isFinite(radius)) addDimensionLabel(index,0,110+x,105-y,radius,"Radius",false,true);
            return;
        }
        if (open && straightPath(tool) && profile.length === 2) {
            const [a,b] = profile;
            addDimensionLabel(index,0,110+(a[0]+b[0])/2,105-(a[1]+b[1])/2,Math.hypot(...subtract(a,b)),"",false,true);
            return;
        }
        if (open) return;
        const [xs,ys] = [0,1].map(axis => profile.map(point => point[axis]));
        const left = Math.min(...xs)+110, right = Math.max(...xs)+110;
        const top = 110-Math.max(...ys), bottom = 110-Math.min(...ys);
        const names = locks ? placementNames(locks.Tool) :
            ["Circle","Three-point circle"].includes(tool) ? ["Diameter"] : [];
        if (names.length === 1) {
            const diameter = tool === "Three-point circle" ?
                2*Math.hypot(...subtract(controls[0],sketchCurveCenter(controls))) : right-left;
            addDimensionLabel(index,0,(left+right)/2,top-6,locks?.Values[0] ?? diameter,names[0],!!locks,true);
            return;
        }
        for (const axis of [0,1]) {
            const width = axis === 0, distance = width ? right-left : bottom-top;
            if (!(distance > 0)) continue;
            const path = document.createElementNS("http://www.w3.org/2000/svg","path");
            const x = width ? (left+right)/2 : right+6, y = width ? top-6 : (top+bottom)/2;
            const line = width ? `M${left} ${top}v-5h${distance}v5 M${left+1.4} ${top-6}l-1.4 1 1.4 1 M${right-1.4} ${top-6}l1.4 1 -1.4 1` :
                `M${right} ${top}h5v${distance}h-5 M${right+4} ${top+1.4}l1 -1.4 1 1.4 M${right+4} ${bottom-1.4}l1 1.4 1 -1.4`;
            path.setAttribute("d",line);
            dimensionLayer.append(path);
            addDimensionLabel(index,axis,x,y,locks?.Values[axis] ?? distance,"",!!locks?.Values[axis],width);
        }
    }
    function resizeDimensionedDrawing(drawing,axis,size) {
        const locks = drawing.locks;
        if (isSketchCurve(drawing)) {
            const center = sketchCurveCenter(drawing.points);
            const radialPoint = drawing.points[drawing.shape === "Circle" ? 1 : 0];
            const diameter = drawing.open ? 2*size : size;
            const factor = diameter/(2*Math.hypot(...subtract(radialPoint,center)));
            const dimensions = drawing.dimensions ? { ...drawing.dimensions,Width:diameter,Height:diameter } : undefined;
            return regenerateDrawing({ ...drawing,dimensions,locks:locks ? { ...locks,Values:[size] } : null },
                drawing.points.map(point => point.map((value,i) => center[i]+(value-center[i])*factor)));
        }
        const vertices = drawing.outline.map(({X,Y}) => [X,Y]);
        let resized, resizedControls, dimensions = drawing.dimensions;
        if (drawing.open && vertices.length === 2 || locks && segmentDimensions(locks.Tool)) {
            const delta = subtract(vertices[axis+1],vertices[axis]);
            const factor = size/Math.hypot(...delta)-1;
            resized = vertices.map((point,i) => i <= axis ? point : point.map((value,j) => value+factor*delta[j]));
        } else {
            const low = [0,1].map(i => Math.min(...vertices.map(point => point[i])));
            const span = low.map((value,i) => Math.max(...vertices.map(point => point[i]))-value);
            const center = low.map((value,i) => value+span[i]/2);
            const radii = vertices.map(point => Math.hypot(...subtract(point,center)));
            const radial = locks && placementNames(locks.Tool).length === 1;
            const round = !locks && (drawing.shape === "Circle" || vertices.length >= 96 &&
                radii.every(value => Math.abs(value-radii[0]) <= radii[0]*1e-8));
            const desired = span.map((value,i) => i === axis || round ? size : value);
            const resize = point => point.map((value,i) => {
                const anchor = dimensions?.Centered || round || radial ? center[i] :
                    low[i]+(locks?.FromMax?.[i] ? span[i] : 0);
                return anchor+(value-anchor)*(radial ? size/locks.Values[0] : desired[i]/span[i]);
            });
            resized = vertices.map(resize);
            if (splineShape(drawing.shape) || drawing.projectionPins?.length &&
                ["Rectangle","Triangle","Ellipse"].includes(drawing.shape))
                resizedControls = drawing.points.map(resize);
            if (!locks || dimensions) dimensions = { ...dimensions,
                Width:radial ? span[0]*size/locks.Values[0] : desired[0],
                Height:radial ? span[1]*size/locks.Values[0] : desired[1] };
        }
        if (!drawing.open) extrudeProfile(resized,1);
        else if (resized.some((point,i) => i && point.every((value,j) => value === resized[i-1][j])))
            throw new Error("That size would collapse a path segment.");
        const Values = locks?.Values.slice();
        if (Values) Values[axis] = size;
        if (resizedControls) return regenerateDrawing({ ...drawing,dimensions,locks:locks ? { ...locks,Values } : null },resizedControls);
        return { ...drawing, points:resized, outline:resized.map(([X,Y])=>({X,Y})),
            shape:drawing.open ? drawing.shape : "Polygon", dimensions, locks:locks ? { ...locks,Values } : null };
    }
    inlineDimension.onblur = () => { inlineDimension.hidden = true; };
    inlineDimension.onkeydown = event => {
        if (event.key === "Escape") { event.stopPropagation(); inlineDimension.blur(); return; }
        if (event.key !== "Enter") return;
        event.preventDefault();
        event.stopPropagation();
        try {
            const axis = Number(inlineDimension.dataset.axis), size = readLength(inlineDimension);
            if (!(size >= 0.01 && size <= 10000)) throw new Error("Enter a size between 0.01 and 10,000 mm.");
            const before = allDrawings();
            const index = Number(inlineDimension.dataset.index);
            const target = index < 0 ? before.length-1 : index;
            const drawing = before[target];
            if (!drawing || drawing.rules.length ||
                drawing.open && !drawing.locks && drawing.outline.length !== 2 && drawing.shape !== "Arc")
                throw new Error("Select an editable drawing dimension.");
            const next = [...before];
            next[target] = resizeDimensionedDrawing(drawing,axis,size);
            const constrained = related(drawing);
            let updated = next;
            if (constrained) {
                const solveResize = (items,active,refs) => {
                    try { return resolveRelations(items,active,{ drawing:drawing.key },refs); }
                    catch (error) {
                        if (!next[target].locks) throw error;
                        return resolveRelations(items,active,null,refs);
                    }
                };
                try { updated = solveResize(next,relations,sketchProjections); }
                catch (error) {
                    const lock = next[target].locks;
                    const attempted = { Kind:"Resize", A:{ Drawing:drawing.key,
                        ...(drawing.open && segmentDimensions(drawing.shape) && { Edge:axis }) },
                        ProtectedLock:lock ? axis : undefined };
                    showSketchConflict(next,attempted,before,relations,solveResize);
                    throw error;
                }
            }
            commitRelationEdit(before,updated,relations,drawing.locks || constrained ? target : -1);
            inlineDimension.blur();
            status.textContent = "Sketch dimension updated.";
        } catch (error) { status.textContent = error.message; }
    };
    function showSketch(active) {
        if (meshMode) showModeling(false);
        if (!active && geometryDrag) stopGeometryDrag(false);
        selectedElements.clear();
        multiSelectEnabled = false;
        byId("multi-select").setAttribute("aria-pressed",false);
        if (holeOpen() || bevelOpen()) featureDialog.close();
        chooseSketchPlane(false);
        ++referenceSequence;
        calibration = null;
        if (active) {
            if (editor.hidden) buildView = [yaw,pitch,roll,zoom,cameraPan,viewRadius];
            reference = project.Parts[editing]?.ReferenceImage ?? null;
            drawReference();
            const guide = faceSketch?.Guide ?? [];
            byId("face-guide").setAttribute("d", guide.map(([a,b]) =>
                `M ${110+a.X} ${110-a.Y} L ${110+b.X} ${110-b.Y}`).join(" "));
        }
        editor.hidden = !active;
        byId("project-parameters").disabled = active;
        byId("project-parameters").title = active ? "Finish Sketch to edit project parameters." : "Edit project parameters";
        showProfileInspector(false);
        resetPlacement();
        inlineDimension.hidden = true;
        setSketchSelectionMode(null,false);
        setSelectionReadout(null);
        measurement = null;
        byId("measure").setAttribute("aria-pressed",false);
        byId("measure-points").hidden = true;
        if (!active) setSketchModify(null);
        if (active) fit();
        else if (buildView) {
            [yaw,pitch,roll,zoom,cameraPan,viewRadius] = buildView;
            buildView = null;
        }
        closeExtrude();
        byId("build-tools").hidden = active;
        byId("sketch-tools").hidden = !active;
        byId("vertices-panel").hidden = !active;
        byId("parts-panel").hidden = active;
        byId("volume-label").hidden = active;
        for (const detail of byId("sketch-tools").querySelectorAll("details")) detail.open = false;
        document.querySelector("#start-sketch").disabled = active;
        updateWorkspaceMode();
        byId("primitive").disabled = active;
        modeling.disabled = active || !geometryEngine;
        refreshParts();
        if (!active) redraw();
    }
    function chooseSketchPlane(active) {
        choosingSketchPlane = active;
        byId("plane-selector").hidden = !active;
        byId("start-sketch").setAttribute("aria-pressed",active);
        updateWorkspaceMode();
        redraw();
    }
    function beginSketch(sketchPlane = "XY", face = null) {
        ++loadSequence;
        editing = -1;
        constructionMode = false;
        nestedSketchHoles = true;
        rules = [];
        drawingLocks = null;
        sketchProjections = [];
        drawingProjectionPins = [];
        relations = [];
        shape.value = "Open path";
        faceSketch = face;
        pickingFace = false;
        byId("plane-choice").disabled = byId("plane-offset").disabled = !!face;
        byId("plane-choice").value = sketchPlane;
        byId("plane-offset").value = 0;
        drawings.length = 0;
        topologyUndo.length = topologyRedo.length = 0;
        drawingMove = null;
        activeDrawing = -1;
        points.length = redoPoints.length = 0;
        drawSketch();
        showSketch(true);
        if (face) status.textContent = "Sketch origin is at the face center.";
        else sketchHint();
    }
    byId("start-sketch").onclick = () => {
        if (selectedDetail?.kind === "Face") {
            beginSketch("XY",selectedDetail.face);
            return;
        }
        closeExtrude();
        pickingFace = !choosingSketchPlane;
        chooseSketchPlane(pickingFace);
        refreshParts();
        status.textContent = pickingFace ? "Select an origin plane or click a planar face." : "Plane selection canceled.";
    };
    for (const button of document.querySelectorAll("[data-plane]"))
        button.onclick = () => beginSketch(button.dataset.plane);
    byId("cancel-plane").onclick = () => {
        pickingFace = false;
        chooseSketchPlane(false);
        refreshParts();
        status.textContent = "Plane selection canceled.";
    };
    function restoreSketchEntries(part) {
        const closed = sketchProfiles(part);
        const paths = part.OpenPaths ?? [];
        const storedLoops = new Map((part.LoopProfiles ?? []).map(loop => [loop.Profile,loop.Keys]));
        function restore(outline,open,rules,dimensions,locks,controls,originalProfile) {
            return restoreSketchDrawing({ open,outline,points:outline.map(({X,Y}) => [X,Y]),
                shape:open ? "Open path" : "Polygon", rules:rules ?? [], dimensions,originalProfile,
                locks:readDrawingLocks(locks,outline.length) },controls);
        }
        const entries = [...closed,...paths].flatMap((outline,index) => storedLoops.has(index) ? [] : [{
            index, drawing:restore(outline,index >= closed.length,part.Constraints?.[index],part.Dimensions?.[index],
                part.LockedDimensions?.[index],part.SketchControls?.[index],index < closed.length ? index : undefined)
        }]);
        for (const [loopIndex,source] of (part.LoopSources ?? []).entries()) {
            if (!Array.isArray(source.Outline) || source.Outline.length < 2) continue;
            const drawing = restore(source.Outline,true,source.Constraints,undefined,source.Locks,source.Controls);
            entries.push({ index:-1,loopIndex,drawing:{ ...drawing,loopSource:true } });
        }
        for (const [guideIndex,guide] of (part.ConstructionGeometry ?? []).entries()) {
            if (!Array.isArray(guide?.Outline) || guide.Outline.length < (guide.Open ? 2 : 3)) continue;
            const drawing = restore(guide.Outline,guide.Open === true,guide.Constraints,guide.Dimensions,guide.Locks,guide.Controls);
            entries.push({ index:-1,guideIndex,drawing:{ ...drawing,construction:true } });
        }
        return { entries,storedLoops };
    }
    function saveSketchSource(drawing) {
        return { Outline:drawing.outline, Controls:saveSketchControls(drawing), Locks:drawing.locks ?? undefined,
            Constraints:drawing.rules.length ? drawing.rules : undefined };
    }
    function evaluatePartDimensions(part,values) {
        const original = part.SketchRelations;
        if (!values || !original?.some(relation => relation && !relation.Reference && relation.Formula !== undefined)) return original;
        let changed = false;
        const evaluated = original.map(relation => {
            if (!relation || relation.Reference || relation.Formula === undefined) return relation;
            try {
                const Value = sketchFormulaDimension(relation.Formula,relation.Kind,relation.FormulaUnits,values);
                if (Math.abs(Value-relation.Value) <= 1e-9) return relation;
                changed = true;
                return { ...relation,Value };
            } catch (error) {
                throw new Error(`${part.Name} · ${relation.Kind}: ${error.message}`);
            }
        });
        return changed ? evaluated : original;
    }
    function savedSketchCopies(part) {
        const groups = new Map();
        const outlines = [...sketchProfiles(part),...(part.OpenPaths ?? [])];
        const sources = [...(part.SketchControls ?? []).map((Controls,i) => ({ Controls,Outline:outlines[i] })),
            ...(part.LoopSources ?? []),...(part.ConstructionGeometry ?? [])];
        for (const { Controls,Outline } of sources) {
            const rule = Controls?.Instance;
            if (!rule || rule.Type === "Mirror") continue;
            if (!groups.has(rule.Group)) groups.set(rule.Group,{ rule,copies:[] });
            groups.get(rule.Group).copies.push({ key:Controls.Key,outline:Outline ?? [] });
        }
        return groups;
    }
    function updatedSketchCopies(part,values) {
        if (!values || part.Kind !== "Sketch") return [];
        const updated = [];
        for (const { rule,copies } of savedSketchCopies(part).values()) {
            if (!rule.Expressions) continue;
            const count = copies.length;
            try {
                const next = evaluateSketchCopyRule(rule,count,values);
                const measures = item => item.Type === "Offset" ? [item.Distance] :
                    item.Type === "Linear" ? item.Step : [...item.Center,item.Angle,item.Radius ?? 0];
                const before = measures(rule), after = measures(next.rule);
                if (next.count !== count || before.some((value,i) => Math.abs(value-after[i]) > 1e-9))
                    updated.push({ ...next,oldCount:count });
            } catch (error) { throw new Error(`${part.Name} · ${linkedCopyName(rule.Type)}: ${error.message}`); }
        }
        return updated;
    }
    function saveSketchCopyGeometry(part,items) {
        const { closed,allPaths,loops } = sketchProfileBoundaries(items);
        const LoopProfiles = loops.map((loop,i) => ({ Profile:closed.length+i,Keys:loop.keys,Signature:loop.signature }));
        const loopKeys = new Set(loops.flatMap(loop => loop.keys));
        const paths = allPaths.filter(item => !loopKeys.has(item.key));
        const closedEntities = [...closed,...loops.map(({ points }) => ({
            outline:points.map(([X,Y]) => ({X,Y})),rules:[]
        }))];
        const records = [...closedEntities,...paths], profiles = closedEntities.map(item => item.outline);
        const guides = items.filter(item => item.construction);
        const constraints = records.map(item => item.rules.length ? item.rules : null);
        const locks = records.map(item => item.locks ?? null);
        const dimensions = closedEntities.map(item => item.dimensions ?? null);
        const SketchProfileIds = closed.map(item => item.originalProfile === undefined ? null :
            sketchProfileIdentity(part,item.originalProfile) ?? null);
        for (const loop of loops) {
            const original = part.LoopProfiles?.find(item => JSON.stringify(item.Signature) === JSON.stringify(loop.signature));
            SketchProfileIds.push(original ? sketchProfileIdentity(part,original.Profile) ?? null : null);
        }
        if (records.length > 64) throw new Error("The linked copies exceed 64 profiles and paths.");
        return { ...part,
            Profile:profiles[0] ?? null,AdditionalProfiles:profiles.length > 1 ? profiles.slice(1) : undefined,
            OpenPaths:paths.length ? paths.map(item => item.outline) : undefined,
            Constraints:constraints.some(Boolean) ? constraints : undefined,LockedDimensions:locks.some(Boolean) ? locks : undefined,
            Dimensions:dimensions.some(Boolean) ? dimensions : undefined,
            SketchControls:records.map(item => item.key ? saveSketchControls(item) : null),
            SketchProfileIds:SketchProfileIds.some(Boolean) ? SketchProfileIds : undefined,
            SketchRegions:part.SketchRegions ? sketchNestedRegions(profiles) : undefined,
            LoopProfiles:LoopProfiles.length ? LoopProfiles : undefined,
            LoopSources:loopKeys.size ? allPaths.filter(item => loopKeys.has(item.key)).map(saveSketchSource) : undefined,
            ConstructionGeometry:guides.length ? guides.map(item => ({
                ...saveSketchSource(item),Open:item.open,Dimensions:item.dimensions
            })) : undefined
        };
    }
    function rebuildParameterSnapshot(parts,values,moves,eligible) {
        const rebuilt = parts.slice(), resolved = new Set(), resolving = new Set();
        const sourceIndex = part => part.SketchId ? rebuilt.findIndex(item =>
            item.Kind === "Sketch" && item.SketchId === part.SketchId) : -1;
        function update(i) {
            if (i < 0 || resolved.has(i)) return;
            if (resolving.has(i)) throw new Error("The parameter change encounters a circular sketch dependency.");
            resolving.add(i);
            const part = rebuilt[i];
            if (part.Kind === "Sketch" && (!eligible || eligible.has(part.WebFeatureId))) {
                let changed = evaluatePartDimensions(part,values) !== part.SketchRelations || updatedSketchCopies(part,values).length > 0;
                for (const ref of part.SketchProjections ?? []) {
                    const target = rebuilt.findIndex(item => item.WebFeatureId === ref.Target);
                    update(target);
                    if (target >= 0 && rebuilt[target] !== parts[target]) changed = true;
                }
                if (changed) rebuilt[i] = rebuildLinkedSketchGeometry(part,rebuilt,moves,values);
            } else if (part.Kind === "Extrusion" || part.Kind === "Mesh") {
                const index = sourceIndex(part);
                update(index);
                if (index >= 0 && rebuilt[index] !== parts[index]) {
                    const original = part.SketchProfileIndex ?? 0, source = rebuilt[index];
                    const profile = locateSketchProfile(source,sketchProfileIdentity(parts[index],original),original);
                    if (part.Kind !== "Extrusion" || source.SketchRegions?.[profile]?.Holes?.length ||
                        !isSketchRegion(source,profile))
                        throw new Error(`${part.Name} needs a recorded extrusion step to rebuild this profile.`);
                    rebuilt[i] = { ...part,Profile:sketchProfiles(source)[profile],SketchProfileIndex:profile };
                }
            }
            resolving.delete(i);
            resolved.add(i);
        }
        for (let i = 0; i < parts.length; i++) update(i);
        return rebuilt;
    }
    const parametersDialog = byId("parameters-dialog"), parametersRows = byId("parameters-rows");
    const parametersSummary = byId("parameters-summary"), parametersError = byId("parameters-error");
    const parametersChanges = byId("parameters-changes"), parametersApply = byId("parameters-apply");
    const parameterUsage = byId("parameter-usage"), usageChoice = byId("parameter-usage-choice");
    const usageSummary = byId("parameter-usage-summary"), usageList = byId("parameter-usage-list");
    const copyParameterLabels = { Count:"Copies",X:"Step X",Y:"Step Y",CenterX:"Center X",CenterY:"Center Y",
        Radius:"Copy radius",Angle:"Angle per copy",Distance:"Distance" };
    let parameterPreview = null;
    makePopupDraggable(parametersDialog);
    function parameterSketchSources({ Parts,FeatureHistory }) {
        const sources = new Set([...Parts,...(FeatureHistory?.Base ?? [])]);
        for (const step of FeatureHistory?.Steps ?? []) {
            if (step.Type === "sketch") sources.add(step.Args.Part);
            else if (step.Type === "capture") step.Changes.forEach(part => sources.add(part));
        }
        return [...sources].filter(part => part.Kind === "Sketch");
    }
    function mapParameterFormulas(part,edit) {
        const result = {};
        function mapField(field,change) {
            const items = part[field];
            if (!items?.length) return;
            const next = items.map(change);
            if (next.some((item,i) => item !== items[i])) result[field] = next;
        }
        mapField("SketchRelations",(relation,i) => {
            if (!relation?.Formula) return relation;
            const Formula = edit(relation.Formula,relation.Kind+" dimension "+(i+1),"dimension:"+i);
            return Formula === relation.Formula ? relation : { ...relation,Formula };
        });
        function controls(item) {
            const rule = item?.Instance;
            if (!rule?.Expressions) return item;
            const Expressions = {};
            for (const [field,entry] of Object.entries(rule.Expressions)) {
                if (typeof entry?.Text !== "string") continue;
                const Text = edit(entry.Text,linkedCopyName(rule.Type)+" · "+copyParameterLabels[field],
                    "copy:"+rule.Group+":"+field);
                if (Text !== entry.Text) Expressions[field] = { ...entry,Text };
            }
            return Object.keys(Expressions).length ? { ...item,Instance:{ ...rule,Expressions:{ ...rule.Expressions,...Expressions } } } : item;
        }
        mapField("SketchControls",controls);
        for (const field of ["LoopSources","ConstructionGeometry"]) mapField(field,source => {
            const Controls = controls(source?.Controls);
            return Controls === source?.Controls ? source : { ...source,Controls };
        });
        return Object.keys(result).length ? { ...part,...result } : part;
    }
    function parameterUses(snapshot,records) {
        const uses = new Map();
        function record(formula,owner,label,key) {
            const names = new Set();
            editSketchFormulaNames(formula,name => { names.add(name); });
            for (const name of names) {
                if (!uses.has(name)) uses.set(name,new Map());
                uses.get(name).set(key+":"+formula,{ owner,text:label+" · "+formula });
            }
        }
        for (const { Name,Formula } of records) record(Formula,Name,"Parameter "+Name,"parameter:"+Name);
        for (const part of parameterSketchSources(snapshot)) mapParameterFormulas(part,(formula,label,key) => {
            record(formula,null,part.Name+" · "+label,part.WebFeatureId+":"+key);
            return formula;
        });
        return uses;
    }
    function renderParameterUsage() {
        const records = project.Parameters ?? [], name = usageChoice.value;
        const uses = parameterUses(project,records), seen = new Set([name]), items = new Map();
        const queue = [name];
        for (const parent of queue) for (const [key,entry] of uses.get(parent) ?? []) {
            if (!items.has(key)) items.set(key,entry.text+(parent === name ? "" : " (via "+parent+")"));
            if (entry.owner && !seen.has(entry.owner)) {
                seen.add(entry.owner);
                queue.push(entry.owner);
            }
        }
        usageSummary.textContent = items.size ? `${items.size} saved ${items.size === 1 ? "use" : "uses"} of ${name}` : "No saved formulas use "+name+".";
        usageList.replaceChildren(...[...items.values()].map(text => {
            const item = document.createElement("li");
            item.textContent = text;
            return item;
        }));
        usageList.hidden = !items.size;
    }
    function renameParameterSources(renames) {
        if (!renames.size) return project;
        const rewritten = new Map();
        function renamePart(part) {
            if (!rewritten.has(part)) rewritten.set(part,part.Kind === "Sketch" ?
                mapParameterFormulas(part,formula => editSketchFormulaNames(formula,name => renames.get(name))) : part);
            return rewritten.get(part);
        }
        const Parts = project.Parts.map(renamePart);
        const history = project.FeatureHistory;
        if (!history) return Parts.some((part,i) => part !== project.Parts[i]) ?
            { ...project,Parts,FeatureHistory:{ Schema:1,Base:Parts,Steps:[] } } : project;
        const trace = new Map();
        if (history.Steps.some(step => step.Type === "capture") &&
            parameterSketchSources(project).some(part => renamePart(part) !== part)) replayFeatureHistory(history,null,trace);
        const Steps = history.Steps.map(step => {
            if (step.Type === "sketch") return { ...step,Args:{ ...step.Args,Part:renamePart(step.Args.Part) } };
            if (step.Type === "capture" && trace.has(step.Id)) return { ...step,
                Input:featureFingerprint(trace.get(step.Id).before.map(renamePart)),Changes:step.Changes.map(renamePart) };
            return step;
        });
        return { ...project,Parts,FeatureHistory:{ ...history,Base:history.Base.map(renamePart),Steps } };
    }
    function invalidateParameterPreview() {
        parameterPreview = null;
        parametersApply.disabled = true;
        parametersError.hidden = parametersChanges.hidden = true;
        parametersSummary.textContent = "Preview changes before applying.";
        for (const row of parametersRows.children) row.querySelector("output").textContent = "";
    }
    function parameterRow({ Name = "",Formula = "" } = {}) {
        const row = document.createElement("div");
        row.className = "parameter-row";
        row.dataset.originalName = Name;
        for (const [text,value,placeholder,maxLength] of [["Name",Name,"wall",48],["Formula",Formula,"2 mm",256]]) {
            const label = document.createElement("label"), input = document.createElement("input");
            input.name = text;
            input.value = value;
            input.placeholder = placeholder;
            input.maxLength = maxLength;
            input.spellcheck = false;
            input.required = true;
            label.append(text,input);
            row.append(label);
        }
        const remove = document.createElement("button");
        remove.type = "button";
        remove.textContent = "Remove";
        remove.onclick = () => {
            row.remove();
            invalidateParameterPreview();
            byId("parameter-add").disabled = false;
            if (Name) {
                usageChoice.value = Name;
                parameterUsage.open = true;
                renderParameterUsage();
            }
        };
        row.append(document.createElement("output"),remove);
        parametersRows.append(row);
        byId("parameter-add").disabled = parametersRows.childElementCount >= 64;
        return row;
    }
    byId("project-parameters").onclick = () => {
        if (!editor.hidden) return;
        parametersRows.replaceChildren();
        byId("parameter-add").disabled = false;
        for (const parameter of project.Parameters ?? []) parameterRow(parameter);
        usageChoice.replaceChildren(...(project.Parameters ?? []).map(({ Name }) => new Option(Name,Name)));
        parameterUsage.hidden = !usageChoice.options.length;
        parameterUsage.open = false;
        invalidateParameterPreview();
        parametersDialog.showModal();
    };
    byId("parameter-add").onclick = () => {
        invalidateParameterPreview();
        parameterRow().querySelector("input").focus();
    };
    byId("parameters-cancel").onclick = () => parametersDialog.close();
    parametersDialog.onclose = invalidateParameterPreview;
    parametersRows.oninput = invalidateParameterPreview;
    parameterUsage.ontoggle = () => { if (parameterUsage.open && usageChoice.value) renderParameterUsage(); };
    usageChoice.onchange = renderParameterUsage;
    function formatParameter({ value,kind }) {
        return kind === "length" ? shownLength(value)+" "+units :
            Number(value.toPrecision(9))+(kind === "angle" ? "°" : "");
    }
    function previewParameterChanges(records,values,snapshot,originalHistory) {
        const { Parts,FeatureHistory:priorHistory } = snapshot;
        let changed = false, patternTopology = false;
        for (const part of parameterSketchSources(snapshot)) {
            const copies = updatedSketchCopies(part,values);
            if (evaluatePartDimensions(part,values) !== part.SketchRelations || copies.length) changed = true;
            if (copies.some(copy => copy.count !== copy.oldCount)) patternTopology = true;
        }
        if (!changed) return { records,parts:Parts,history:priorHistory,rebuilt:false };
        if (!priorHistory) {
            const parts = rebuildParameterSnapshot(Parts,values);
            return { records,parts,history:{ Schema:1,Base:parts,Steps:[] },rebuilt:true };
        }
        const baseline = patternTopology ? new Map() : null;
        if (baseline) replayFeatureHistory(originalHistory,null,baseline);
        const replay = { values,steps:new Map(),baseline };
        const parts = replayFeatureHistory(priorHistory,replay);
        return { records,parts,history:replay.history,rebuilt:true };
    }
    byId("parameters-form").onsubmit = event => {
        event.preventDefault();
        invalidateParameterPreview();
        try {
            const rows = [...parametersRows.children];
            const draft = rows.map(row => ({
                Name:row.querySelector('[name="Name"]').value.trim(),Formula:row.querySelector('[name="Formula"]').value.trim()
            }));
            const renames = new Map(rows.flatMap((row,i) => {
                const original = row.dataset.originalName, name = draft[i].Name;
                return original && name !== original ? [[original,name]] : [];
            }));
            const records = draft.map(item => renames.size ? {
                ...item,Formula:editSketchFormulaNames(item.Formula,name => renames.get(name))
            } : item);
            const names = new Set(records.map(item => item.Name));
            const removed = (project.Parameters ?? []).filter(({ Name }) => !names.has(Name) && !renames.has(Name));
            const snapshot = renameParameterSources(renames);
            if (removed.length) {
                const uses = parameterUses(snapshot,records);
                for (const { Name } of removed) {
                    const dependent = [...(uses.get(Name)?.values() ?? [])];
                    if (dependent.length) throw new Error(`“${Name}” is used by ${dependent[0].text}${dependent.length > 1 ?
                        ` and ${dependent.length-1} more. See Parameter usage.` : "."}`);
                }
            }
            const values = evaluateSketchParameters(records);
            rows.forEach((row,i) => { row.querySelector("output").textContent = formatParameter(values.get(records[i].Name)); });
            rebuildWithReferenceRepair(snapshot.FeatureHistory,history => previewParameterChanges(records,values,
                { ...snapshot,FeatureHistory:history },snapshot.FeatureHistory),
                preview => showParameterChangePreview(records,draft,renames,snapshot,preview),snapshot.FeatureHistory);
        } catch (error) {
            parametersError.textContent = error.message;
            parametersError.hidden = false;
        }
    };
    function showParameterChangePreview(records,draft,renames,snapshot,preview) {
        const before = new Map(snapshot.Parts.map(part => [part.WebFeatureId,part]));
        const changes = [...renames].map(([original,name]) => `Rename ${original} → ${name}. Update references in saved formulas.`);
        records.forEach((item,i) => {
            if (item.Formula !== draft[i].Formula) changes.push(`${item.Name} · ${draft[i].Formula} → ${item.Formula}`);
        });
        let dimensions = 0, bodies = 0, patterns = 0, sketches = 0, offsets = 0;
        for (const part of preview.parts) {
            const prior = before.get(part.WebFeatureId);
            if (part === prior) continue;
            if (part.Kind === "Sketch") {
                const outlines = sketch => [sketch?.Profile,sketch?.AdditionalProfiles,sketch?.OpenPaths,
                    sketch?.ConstructionGeometry?.map(guide => guide.Outline)];
                if (JSON.stringify(outlines(prior)) !== JSON.stringify(outlines(part))) {
                    sketches++;
                    changes.push(part.Name+" · Sketch geometry updated");
                }
                part.SketchRelations?.forEach((item,i) => {
                    const original = prior?.SketchRelations?.[i];
                    if (item.Formula && original && Math.abs(item.Value-original.Value) > 1e-9) {
                        dimensions++;
                        changes.push(`${part.Name} · ${item.Kind} · ${dimensionCaption(original)} → ${dimensionCaption(item)}`);
                    }
                });
                const previousCopies = prior ? savedSketchCopies(prior) : new Map();
                for (const [group,{ rule,copies }] of savedSketchCopies(part)) {
                    const previous = previousCopies.get(group);
                    const original = previous?.copies ?? [];
                    const { added,removed,moved } = sketchCopyDifference(original,copies);
                    if (!added.length && !removed.length && !moved.length) continue;
                    if (rule.Type === "Offset") {
                        offsets++;
                        const old = previous?.rule.Distance;
                        const change = old === undefined || old === rule.Distance ? "Rebuilt" :
                            `${shownLength(old)} → ${shownLength(rule.Distance)} ${units}`;
                        changes.push(`${part.Name} · Offset · ${change}`);
                        continue;
                    }
                    patterns++;
                    changes.push(`${part.Name} · ${linkedCopyName(rule.Type)} · ${original.length} → ${copies.length} copies · ${added.length} added · ${moved.length} changed · ${removed.length} removed`);
                }
            } else if (!prior || featureFingerprint([part]) !== featureFingerprint([prior])) {
                bodies++;
                changes.push(`${part.Name} · ${prior ? "Rebuilt" : "Added"}`);
            }
        }
        const remaining = new Set(preview.parts.map(part => part.WebFeatureId));
        for (const part of project.Parts) if (part.Kind !== "Sketch" && !remaining.has(part.WebFeatureId)) {
            bodies++;
            changes.push(`${part.Name} · Removed by rebuild`);
        }
        parametersChanges.replaceChildren(...changes.slice(0,100).map(change => {
            const item = document.createElement("li");
            item.textContent = change;
            return item;
        }));
        parametersChanges.hidden = !changes.length;
        const sketchSummary = sketches ? ` · ${sketches} ${sketches === 1 ? "sketch" : "sketches"}` : "";
        const patternSummary = patterns ? ` · ${patterns} ${patterns === 1 ? "pattern" : "patterns"}` : "";
        const offsetSummary = offsets ? ` · ${offsets} ${offsets === 1 ? "offset" : "offsets"}` : "";
        parametersSummary.textContent = dimensions || bodies || patterns || sketches || offsets ?
            `${dimensions} ${dimensions === 1 ? "dimension" : "dimensions"} and ${bodies} ${bodies === 1 ? "body" : "bodies"} will update${sketchSummary}${patternSummary}${offsetSummary}.` :
            renames.size ? "No geometry changes. Formula references will update." : "No geometry changes.";
        parameterPreview = { ...preview,project };
        parametersApply.disabled = JSON.stringify(records) === JSON.stringify(project.Parameters ?? []) && !preview.rebuilt && !renames.size;
    }
    parametersApply.onclick = () => {
        if (!parameterPreview || parameterPreview.project !== project) { invalidateParameterPreview(); return; }
        const { records,parts,history,rebuilt } = parameterPreview, target = project.Parts[selected]?.WebFeatureId;
        if (!changeParts(parts,parts.findIndex(part => part.WebFeatureId === target),project.Version,project.Bed,
            history,records)) {
            parametersError.textContent = status.textContent;
            parametersError.hidden = false;
            return;
        }
        parametersDialog.close();
        status.textContent = rebuilt ? "Project parameters saved and dependent geometry rebuilt." : "Project parameters saved.";
    };
    function rebuildLinkedSketchGeometry(part,upstream,moves,values,recoverable = false,deleted) {
        const hasCopies = part.SketchControls?.some(controls => controls?.Instance) ||
            part.LoopSources?.some(source => source.Controls?.Instance) ||
            part.ConstructionGeometry?.some(guide => guide.Controls?.Instance);
        const SketchRelations = evaluatePartDimensions(part,values);
        const dimensionChanged = SketchRelations !== part.SketchRelations;
        const copyUpdates = updatedSketchCopies(part,values);
        if (!part.SketchProjections?.length && !hasCopies && !dimensionChanged && !copyUpdates.length) return part;
        const SketchProjections = part.SketchProjections?.length &&
            projectReferences(part.SketchProjections,upstream,part,moves,recoverable,deleted);
        const { entries } = restoreSketchEntries(part);
        const items = entries.map(entry => entry.drawing);
        const explicit = readSketchRelations(SketchRelations,items);
        if (dimensionChanged && SketchRelations.some(relation => relation?.Formula && !explicit.includes(relation)))
            throw new Error("A formula-driven dimension references geometry that is missing.");
        const pins = projectionPinRelations(items,SketchProjections || []);
        let seeds = items.map(drawing => {
            const pin = pins.find(relation => relation.A.Drawing === drawing.key);
            if (!pin) return drawing;
            const delta = subtract(pin.Position,drawing.points[pin.A.Point]);
            return { ...drawing,points:drawing.points.map(point => point.map((value,i) => value+delta[i])) };
        });
        const changedDimensions = dimensionChanged ? SketchRelations.filter((item,i) =>
            item !== part.SketchRelations[i] && sketchRelationActive(item)) : [];
        for (const relation of changedDimensions.length > 1 ? changedDimensions : []) {
            if (!["Radius","Diameter"].includes(relation.Kind)) continue;
            const arc = seeds.find(item => item.key === relation.A.Drawing && item.shape === "Arc");
            if (arc) seeds = resizeTangentFillet(seeds,arc,relation.Value/(relation.Kind === "Diameter" ? 2 : 1),explicit) ?? seeds;
        }
        const single = changedDimensions.length === 1 ? changedDimensions[0] : null;
        let solved = single ?
            solveDrivingDimension(seeds,explicit,single,explicit.filter(item => item !== single),SketchProjections || []) :
            resolveRelations(seeds,explicit,null,SketchProjections || []);
        for (const { rule,count } of copyUpdates) solved = resizeSketchCopyGroup(solved,rule,count);
        solved = regenerateLinkedDrawings(solved);
        if (copyUpdates.length) return saveSketchCopyGeometry({ ...part,SketchRelations,SketchProjections:SketchProjections || undefined },solved);
        const profiles = sketchProfiles(part).slice(), paths = (part.OpenPaths ?? []).slice();
        const controls = part.SketchControls?.slice() ?? [], sources = part.LoopSources?.slice() ?? [];
        const guides = part.ConstructionGeometry?.slice() ?? [];
        for (const [i,drawing] of solved.entries()) {
            if (drawing === items[i]) continue;
            const { index,loopIndex,guideIndex } = entries[i];
            if (guideIndex !== undefined) {
                guides[guideIndex] = { ...guides[guideIndex],Outline:drawing.outline,Controls:saveSketchControls(drawing) };
                continue;
            }
            if (loopIndex !== undefined) {
                sources[loopIndex] = { ...sources[loopIndex],Outline:drawing.outline,Controls:saveSketchControls(drawing) };
                continue;
            }
            if (drawing.open) paths[index-profiles.length] = drawing.outline;
            else profiles[index] = drawing.outline;
            controls[index] = saveSketchControls(drawing);
        }
        if (part.LoopProfiles?.length) {
            const loops = new Map(closedSketchLoops(solved.filter(drawing => drawing.open && !drawing.construction))
                .map(loop => [JSON.stringify(loop.signature),loop.points]));
            for (const { Profile,Signature } of part.LoopProfiles) {
                const points = loops.get(JSON.stringify(Signature));
                if (!points) throw new Error("A dependent sketch loop no longer closes.");
                profiles[Profile] = points.map(([X,Y]) => ({ X,Y }));
            }
        }
        return { ...part,SketchRelations,SketchProjections:SketchProjections || undefined,
            Profile:profiles[0] ?? null,AdditionalProfiles:profiles.length > 1 ? profiles.slice(1) : undefined,
            OpenPaths:paths.length ? paths : undefined,SketchControls:controls.length ? controls : undefined,
            SketchRegions:part.SketchRegions ? sketchNestedRegions(profiles) : undefined,
            LoopSources:sources.length ? sources : undefined,ConstructionGeometry:guides.length ? guides : undefined };
    }
    byId("edit-sketch").onclick = () => {
        ++loadSequence;
        editing = selected;
        constructionMode = false;
        faceSketch = null;
        pickingFace = false;
        const part = project.Parts[selected];
        nestedSketchHoles = Array.isArray(part.SketchRegions);
        byId("plane-choice").value = part.Plane ?? "XY";
        writeLength(byId("plane-offset"),part.Plane === "XZ" ? -part.Y : part.Plane === "YZ" ? part.X : part.Z);
        byId("plane-choice").disabled = byId("plane-offset").disabled = true;
        topologyUndo.length = topologyRedo.length = 0;
        sketchProjections = part.SketchProjections ?? [];
        const { entries,storedLoops } = restoreSketchEntries(part);
        const existing = entries.map(entry => entry.drawing);
        relations = readSketchRelations(part.SketchRelations,existing);
        const joined = closeSketchPaths(existing);
        if (joined !== existing) topologyUndo.push(snapshot(existing));
        drawings.splice(0,drawings.length,...joined);
        const selectedIndex = Math.max(0,selectedDrawing);
        const selectedLoop = storedLoops.get(selectedIndex);
        const drawingIndex = Math.max(0,entries.findIndex(entry =>
            selectedLoop ? selectedLoop.includes(entry.drawing.key) : entry.index === selectedIndex));
        activateDrawing(joined === existing ? drawingIndex : -1,"Open path");
        showSketch(true);
        status.textContent = storedLoops.size ? "Edit the loop's source paths or constraints, then finish the sketch to rebuild." :
            joined === existing ? "Click a dimension to edit it, then finish the sketch to rebuild." :
            "Closed the connected outline. Finish Sketch to save it.";
    };
    function sketchHint() {
        status.textContent = {
            Polygon: "Tap the outline points in order. Extrude closes the outline.",
            Rectangle: "Tap two opposite corners of the rectangle.",
            Triangle: "Tap opposite corners of the triangle's bounding box.",
            Circle: "Tap the center, then a point on the circle.",
            Ellipse: "Tap opposite corners of the ellipse bounds.",
            Hexagon: "Tap the center, then a hexagon vertex.",
            Line: "Place two endpoints. A line across a closed profile splits it into separate regions.",
            Arc: "Tap the start, end, and a point on the arc.",
            Spline: "Place spline points. Enter ends the curve. Click the first point to close it. Drag points or diamond handles to edit.",
            "Closed spline": "Drag the spline points or diamond handles to edit the closed curve.",
            "Three-point circle": "Tap three points on the circle.",
            "Three-point rectangle": "Tap two corners along one edge, then set the width.",
            Slot: "Tap the two end centers, then set the radius.",
            "Open path": "Place points, then click the first point to close the profile or press Enter to end the path."
        }[shape.value];
    }
    const svgPoints = vertices => vertices.map(([x,y]) => `${x + 110},${110 - y}`).join(" ");
    function withinSketchSnapRange([x,y], pointerType) {
        const matrix = sketchSurface.getScreenCTM();
        const tolerance = pointerType === "touch" ? 16 : 10;
        return Math.hypot(matrix.a*x-matrix.c*y,matrix.b*x-matrix.d*y) <= tolerance;
    }
    function findDrawingSnap(point, pointerType) {
        const matrix = sketchSurface.getScreenCTM();
        const screen = ([x,y]) => [matrix.a*x-matrix.c*y,matrix.b*x-matrix.d*y];
        const pointer = screen(point);
        const tolerance = pointerType === "touch" ? 16 : 10;
        let nearestPoint = null, nearestEdge = null;
        const last = lastSketchAnchor();
        function measure(candidate) {
            const [x,y] = candidate;
            if (last && (Math.hypot(x-last[0],y-last[1]) < 1e-8 ||
                points.length === 1 && requiresBothAxes() &&
                (Math.abs(x-last[0]) < 1e-8 || Math.abs(y-last[1]) < 1e-8))) return Infinity;
            return Math.hypot(...subtract(screen(candidate),pointer));
        }
        function offerPoint(candidate, kind) {
            const distance = measure(candidate);
            if (distance <= tolerance && distance < (nearestPoint?.distance ?? Infinity))
                nearestPoint = { candidate, kind, distance };
        }
        drawings.forEach((drawing,index) => {
            if (index === activeDrawing) return;
            const outline = drawing.outline;
            const smooth = ["Circle","Ellipse","Three-point circle","Arc"].includes(drawing.shape) || splineShape(drawing.shape);
            if (!smooth) {
                for (const { X,Y } of outline) offerPoint([X,Y],"vertex");
            } else if (splineShape(drawing.shape)) {
                drawing.points.forEach((point,i) => { if (i%2 === 0) offerPoint(point,"vertex"); });
            } else if (drawing.open) {
                for (const { X,Y } of [outline[0],outline.at(-1)]) offerPoint([X,Y],"vertex");
            }
            for (let i = 0; i < outline.length-(drawing.open ? 1 : 0); i++) {
                const a = outline[i], b = outline[(i+1)%outline.length];
                const start = screen([a.X,a.Y]), end = screen([b.X,b.Y]);
                const [x,y] = subtract(end,start), [u,v] = subtract(pointer,start);
                const length = x*x+y*y;
                if (!length) continue;
                if (!smooth && length >= (tolerance*2)**2)
                    offerPoint([(a.X+b.X)/2,(a.Y+b.Y)/2],"midpoint");
                const fraction = Math.max(0,Math.min(1,(u*x+v*y)/length));
                const candidate = [a.X+(b.X-a.X)*fraction,a.Y+(b.Y-a.Y)*fraction];
                const distance = measure(candidate);
                if (distance <= tolerance && distance < (nearestEdge?.distance ?? Infinity))
                    nearestEdge = { candidate, kind:"edge", distance };
            }
        });
        return nearestPoint ?? nearestEdge;
    }
    function showDrawingSnap(snap) {
        drawingSnap.toggleAttribute("hidden",!snap);
        if (!snap) return;
        drawingSnap.setAttribute("cx",110+snap.candidate[0]);
        drawingSnap.setAttribute("cy",110-snap.candidate[1]);
        drawingSnap.dataset.kind = snap.kind;
    }
    function sketchPoint(event, snap = false) {
        const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(sketchSurface.getScreenCTM().inverse());
        const local = [point.x-110,110-point.y];
        if (snap) {
            projectionSnap = findProjectionSnap(local,event.pointerType);
            if (projectionSnap) {
                sketchOrigin.classList.remove("snapped");
                showDrawingSnap(projectionSnap);
                return projectionSnap.candidate;
            }
            if ((shape.value === "Open path" && points.length >= 3 || shape.value === "Spline" &&
                activeDrawing < 0 && points.length >= 6) &&
                withinSketchSnapRange(subtract(local,points[0]),event.pointerType)) {
                const atOrigin = points[0].every(value => value === 0);
                sketchOrigin.classList.toggle("snapped",atOrigin);
                showDrawingSnap(atOrigin ? null : { candidate:points[0], kind:"vertex" });
                return points[0];
            }
            const last = lastSketchAnchor();
            const originValid = !last || last.some(Boolean) &&
                !(points.length === 1 && requiresBothAxes() && last.includes(0));
            const snapped = originValid && withinSketchSnapRange(local,event.pointerType);
            sketchOrigin.classList.toggle("snapped",snapped);
            const drawing = snapped ? null : findDrawingSnap(local,event.pointerType);
            showDrawingSnap(drawing);
            if (snapped) return [0,0];
            if (drawing) return drawing.candidate;
        }
        const step = units === "in" ? 1.27 : 1;
        return local.map(value => Math.round(value/step)*step);
    }
    function findProjectionSnap(local,pointerType) {
        const matrix = sketchSurface.getScreenCTM(), tolerance = pointerType === "touch" ? 16 : 10;
        const screen = ([x,y]) => [matrix.a*x-matrix.c*y,matrix.b*x-matrix.d*y];
        const pointer = screen(local), last = lastSketchAnchor();
        let vertex, edge;
        function offer(candidate,Id,T,point) {
            const distance = Math.hypot(...subtract(screen(candidate),pointer));
            if (distance > tolerance || last && (Math.hypot(...subtract(last,candidate)) < 1e-7 ||
                points.length === 1 && requiresBothAxes() && candidate.some((value,i) => Math.abs(value-last[i]) < 1e-7))) return;
            const hit = { candidate,Id,T,distance,kind:point ? "vertex" : "edge" };
            if (point && (!vertex || distance < vertex.distance)) vertex = hit;
            else if (!point && (!edge || distance < edge.distance)) edge = hit;
        }
        for (const { Id,Points:chart,Curve } of sketchProjections) {
            const [a,b,c] = chart;
            if (c) {
                const hit = nearestProjection(chart.map(screen),pointer,tolerance,Curve);
                if (hit) offer(projectionPoint(chart,hit.t,Curve),Id,hit.t,false);
                if (!Curve) {
                    const centerDistance = Math.hypot(...subtract(screen(a),pointer));
                    if (!hit || centerDistance <= hit.distance+.1) offer(a,Id,-1,true);
                } else if (!Curve.Closed) for (const t of [0,1]) {
                    const endpoint = projectionPoint(chart,t,Curve);
                    const distance = Math.hypot(...subtract(screen(endpoint),pointer));
                    if (!hit || distance <= hit.distance+.1) offer(endpoint,Id,t,true);
                }
                continue;
            }
            offer(a,Id,0,true);
            if (!b) continue;
            offer(b,Id,1,true);
            const delta = subtract(screen(b),screen(a)), offset = subtract(pointer,screen(a));
            const length = delta[0]**2+delta[1]**2;
            if (!length) continue;
            const t = Math.max(0,Math.min(1,(offset[0]*delta[0]+offset[1]*delta[1])/length));
            offer(a.map((value,i) => value+(b[i]-value)*t),Id,t,false);
        }
        return vertex ?? edge;
    }
    function canStartGeometryDrag(event) {
        const completing = activeDrawing < 0 && points.length && points.length !== shapePointCount();
        return event.isPrimary && event.button === 0 && !editor.hidden && !completing && !sketchModify &&
            !calibration && !drawingDrag && !panEnabled && !spaceHeld && !pointers.size &&
            event.pointerId !== dropdownDismissalPointer;
    }
    function geometryHandleAt(event) {
        if (constraintStatusFrame) {
            cancelAnimationFrame(constraintStatusFrame);
            updateConstraintStatus();
        }
        const matrix = sketchSurface.getScreenCTM();
        const screen = ([x,y]) => [matrix.a*(x+110)+matrix.c*(110-y)+matrix.e,
            matrix.b*(x+110)+matrix.d*(110-y)+matrix.f];
        const pointer = [event.clientX,event.clientY], touch = event.pointerType === "touch";
        let nearest, best = touch ? 15 : 9;
        for (const { index,vertices,handles } of mobilityGeometry) [...vertices,...(handles ?? [])]
            .forEach(({ position,movable,control,reflected },vertex) => {
            const distance = Math.hypot(...subtract(pointer,screen(position)));
            if (distance < best) {
                best = distance;
                nearest = { index,vertex:control ?? vertex,movable,reflected };
            }
        });
        if (nearest) return nearest;
        best = touch ? 13 : 7;
        for (const { index,open,path,vertices,movable } of mobilityGeometry) {
            for (let edge = 0; edge < path.length-(open ? 1 : 0); edge++) {
                const next = (edge+1)%path.length;
                const free = movable ?? (vertices[edge].movable || vertices[next].movable);
                const a = screen(path[edge]), b = screen(path[next]);
                const delta = subtract(b,a), length = delta[0]**2+delta[1]**2;
                if (!length) continue;
                const offset = subtract(pointer,a);
                const fraction = Math.max(0,Math.min(1,(offset[0]*delta[0]+offset[1]*delta[1])/length));
                const distance = Math.hypot(...offset.map((value,i) => value-delta[i]*fraction));
                if (distance >= best) continue;
                best = distance;
                const contact = path[edge].map((value,i) => value+(path[next][i]-value)*fraction);
                nearest = { index,edge,fraction,contact,movable:free };
            }
        }
        return nearest;
    }
    function geometryPointer(event) {
        const inverse = sketchSurface.getScreenCTM().inverse();
        const point = new DOMPoint(event.clientX,event.clientY).matrixTransform(inverse);
        return [point.x-110,110-point.y];
    }
    function paintDragLimit(limit) {
        dragLimit.toggleAttribute("hidden",!limit);
        if (!limit) return;
        const { reached:[x,y], target:[u,v] } = limit;
        const [leader,mark] = dragLimit.children;
        leader.setAttribute("d",`M${110+x},${110-y} L${110+u},${110-v}`);
        mark.setAttribute("cx",110+u);
        mark.setAttribute("cy",110-v);
    }
    function trackGeometryLimit(drag,target,items) {
        const reached = sketchDragPosition(items[drag.handle.index],drag.handle);
        const [dx,dy] = subtract(target,reached), matrix = sketchSurface.getScreenCTM();
        const distance = Math.hypot(matrix.a*dx-matrix.c*dy,matrix.b*dx-matrix.d*dy);
        if (distance < 7 || !Number.isFinite(distance)) drag.limit = null;
        else drag.limit = { reached,target };
        paintDragLimit(drag.limit);
    }
    function validDraggedGeometry(items) {
        try { for (const item of items) regenerateDrawing(item); return true; }
        catch { return false; }
    }
    function explainGeometryLimit(drag) {
        const { handle,key,latest,limit } = drag;
        const attempted = { Kind:"Drag",A:{ Drawing:key } };
        const delta = subtract(limit.target,limit.reached);
        const length = Math.hypot(...delta), distance = Math.min(12,length);
        const probe = limit.reached.map((value,i) => value+delta[i]*distance/length);
        const diagnosis = findSketchConflict(latest,[...relations,...projectionPinRelations(latest,sketchProjections)],attempted,
            (items,next) => {
                try {
                    const trial = projectSketchDrag(items,next.filter(relation => relation !== attempted),
                        key,handle,probe,validDraggedGeometry);
                    const reached = sketchDragPosition(trial[handle.index],handle);
                    return Math.hypot(...subtract(probe,reached)) <= Math.max(.02,distance*.03);
                } catch { return false; }
            });
        displaySketchConflict({ attempted,sources:latest,drag:limit,...diagnosis });
        const moved = latest !== drag.before;
        status.textContent = diagnosis.items.length ?
            (moved ? "Sketch geometry moved within its constraints." : "Drag limited.")+" Select a highlighted constraint to inspect it." :
            moved ? "Sketch geometry moved as far as it can." : "Drag limited by the sketch’s valid geometry.";
    }
    plane.addEventListener("pointerdown",event => {
        if (sketchSelectionMode) {
            if (sketchSelectionDrag) stopSketchSelectionDrag();
            if (event.isPrimary && event.button === 0 && !panEnabled && !spaceHeld &&
                !pointers.size && event.pointerId !== dropdownDismissalPointer) beginSketchSelectionDrag(event);
            return;
        }
        if (geometryDrag) stopGeometryDrag(false);
        canceledGeometryPointers.delete(event.pointerId);
        if (!canStartGeometryDrag(event)) return;
        const handle = geometryHandleAt(event);
        if (!handle) return;
        try {
            const before = allDrawings(), drawing = before[handle.index];
            if (handle.contact) handle.anchor = sketchDragAnchor(drawing,handle.contact);
            const origin = sketchDragPosition(drawing,handle), pointer = geometryPointer(event);
            if (![...origin,...pointer].every(Number.isFinite)) return;
            geometryDrag = { id:event.pointerId, handle,key:drawing.key, origin,pointer,before,
                start:[event.clientX,event.clientY], latest:before, moving:false, target:null,
                fromCenter:!!event.target.closest("[data-drawing]"),
                editor:{ drawings:drawings.slice(), index:activeDrawing, points:points.slice(), tool:shape.value,
                    rules,locks:drawingLocks,pins:drawingProjectionPins } };
            plane.focus({ preventScroll:true });
        } catch { /* An unfinished profile can still use its normal drawing controls. */ }
    });
    function paintGeometryDrag() {
        geometryDragFrame = 0;
        const drag = geometryDrag;
        if (!drag?.target) return;
        const target = drag.target;
        drag.target = null;
        try {
            let next = drag.handle.movable ? drag.before : drag.latest;
            if (drag.handle.movable && Math.hypot(...subtract(target,drag.origin)) > 1e-7) {
                next = projectSketchDrag(drag.latest,[...relations,...projectionPinRelations(drag.latest,sketchProjections)],
                    drag.key,drag.handle,target,validDraggedGeometry);
                trackGeometryLimit(drag,target,next);
                if (next === drag.latest) return;
                next = next.map((item,i) => item === drag.latest[i] ? item : regenerateDrawing(item));
            } else trackGeometryLimit(drag,target,next);
            if (next === drag.latest) return;
            if (next.some(item => item.instance?.Type === "Offset")) next = regenerateLinkedDrawings(next);
            drag.latest = next;
            drawings.splice(0,drawings.length,...next);
            activeDrawing = drag.handle.index;
            const drawing = next[activeDrawing];
            shape.value = drawing.shape;
            rules = drawing.rules;
            drawingLocks = drawing.locks;
            drawingProjectionPins = drawing.projectionPins ?? [];
            points.splice(0,points.length,...drawing.points);
            drawSketch();
        } catch { trackGeometryLimit(drag,target,drag.latest); }
    }
    function setGeometryDragTarget(event) {
        const drag = geometryDrag;
        const pointer = geometryPointer(event);
        if (pointer.every(Number.isFinite)) drag.target = drag.origin.map((value,i) => value+pointer[i]-drag.pointer[i]);
    }
    function stopGeometryDrag(commit) {
        const drag = geometryDrag;
        if (!drag) return false;
        if (geometryDragFrame) {
            cancelAnimationFrame(geometryDragFrame);
            geometryDragFrame = 0;
        }
        if (commit && drag.moving) paintGeometryDrag();
        if (!commit) canceledGeometryPointers.add(drag.id);
        geometryDrag = null;
        plane.classList.remove("dragging-geometry");
        paintDragLimit(null);
        if (!drag.moving) return false;
        const pointer = pointers.get(drag.id);
        if (pointer) pointer.moved = true;
        if (commit && drag.latest !== drag.before) {
            commitRelationEdit(drag.before,drag.latest,relations);
            status.textContent = "Sketch geometry moved.";
        } else {
            const state = drag.editor;
            drawings.splice(0,drawings.length,...state.drawings);
            activeDrawing = state.index;
            shape.value = state.tool;
            rules = state.rules;
            drawingLocks = state.locks;
            drawingProjectionPins = state.pins;
            points.splice(0,points.length,...state.points);
            drawSketch();
        }
        if (commit && drag.limit) explainGeometryLimit(drag);
        return true;
    }
    function previewSketchModify(event) {
        if (sketchCutPlan) return;
        if (sketchModify === "project") {
            projectionHover = projectionHit(event);
            paintSketchProjections();
            return;
        }
        if (relationButtons[sketchModify] || sketchModify === "dimension") {
            const target = relationAt(event);
            if (JSON.stringify(target) !== JSON.stringify(relationHover)) {
                relationHover = target;
                paintRelationMarkers();
            }
        }
        if (sketchModify === "trim") {
            const hit = sketchSegmentAt(event);
            if (hit?.removed.length) modifyPreview.setAttribute("points",svgPoints(hit.removed));
            else modifyPreview.removeAttribute("points");
        }
        if (sketchModify === "break") {
            const hit = sketchEdgeHit(event);
            if (!hit) editPreview.removeAttribute("points");
            else {
                const curve = sketchEditCurve(drawings[hit.index]);
                paintSketchBreakPoint(curve.at(curve.station(hit.edge,hit.t)));
            }
        }
        if (sketchModify === "offset") {
            const source = drawings[sketchOffsetSourceAt(event)];
            if (!source) editPreview.removeAttribute("points");
            else {
                const outline = source.outline.map(({X,Y}) => [X,Y]);
                editPreview.setAttribute("points",svgPoints(source.open ? outline : [...outline,outline[0]]));
            }
        }
        if (["extend","fillet","chamfer"].includes(sketchModify)) paintEdgeEditPreview(event);
    }
    plane.addEventListener("pointermove", event => {
        if (sketchSelectionMode) {
            if (sketchSelectionDrag?.id === event.pointerId && event.buttons & 1) updateSketchSelectionDrag(event);
            else if (event.isPrimary && !event.buttons && !pointers.size && !panEnabled && !spaceHeld)
                hitSketchSelection(event,sketchScreenDrawings());
            return;
        }
        if (geometryDrag?.id === event.pointerId) {
            if (!(event.buttons & 1)) return;
            const drag = geometryDrag;
            if (!drag.moving && Math.hypot(event.clientX-drag.start[0],event.clientY-drag.start[1]) < 4) return;
            if (!drag.moving && failedConstraint) displaySketchConflict(null);
            drag.moving = true;
            plane.classList.add("dragging-geometry");
            setGeometryDragTarget(event);
            if (!geometryDragFrame) geometryDragFrame = requestAnimationFrame(paintGeometryDrag);
            return;
        }
        if (!event.isPrimary || pointers.get(event.pointerId)?.orbit || rules.length || calibration) return;
        if (sketchModify) {
            previewSketchModify(event);
            return;
        }
        const candidate = sketchPoint(event,true);
        if (!points.length) return;
        placementPointer = candidate;
        renderPlacement();
    });
    function renderPlacement() {
        updatePlacementFields();
        if (!placementPointer || sketchModify || calibration || lockedOutline() || geometryDrag?.moving) return;
        if (shape.value === "Spline" && activeDrawing < 0 && points.length) {
            const knots = splineKnots();
            if (Math.hypot(...subtract(placementPointer,knots.at(-1))) < 1e-7) return;
            const closes = knots.length >= 3 && Math.hypot(...subtract(placementPointer,knots[0])) < 1e-7;
            if (!closes && points.length >= 256) return;
            const curve = shapeProfile(closes ? "Closed spline" : "Spline",
                splineControls(closes ? knots : [...knots,placementPointer],closes));
            preview.setAttribute("points",svgPoints(closes ? [...curve,curve[0]] : curve));
            return;
        }
        const next = lockedEndpoint(placementPointer), fixed = shapePointCount();
        if (!points.length) return;
        if (fixed && points.length >= fixed) return;
        if (next.some((value,axis) => Math.abs(value-placementPointer[axis]) > 1e-7)) {
            sketchOrigin.classList.remove("snapped");
            showDrawingSnap(null);
        }
        let draft;
        if (fixed && points.length+1 === fixed) {
            const matchedAxes = next.filter((value, i) => value === points[0][i]).length;
            if (matchedAxes >= (requiresBothAxes() ? 1 : 2)) {
                preview.removeAttribute("points");
                return;
            }
            try { draft = shape.value === "Line" ? [...points,next] : shapeProfile(shape.value,[...points,next]); }
            catch { draft = [...points,next]; }
            if (shape.value !== "Arc" && !straightPath(shape.value)) draft.push(draft[0]);
        } else {
            draft = shape.value === "Open path" || fixed ? [...points,next] : [points.at(-1),next];
        }
        preview.setAttribute("points", svgPoints(draft));
    }
    plane.addEventListener("pointerleave", () => {
        if (!sketchCutPlan) {
            if (["trim","fillet","chamfer"].includes(sketchModify)) modifyPreview.removeAttribute("points");
            editPreview.removeAttribute("points");
            extendLanding.setAttribute("hidden","");
        }
        relationHover = null;
        projectionHover = null;
        drawSketch();
    });
    plane.addEventListener("pointerup", event => {
        if (sketchSelectionMode) {
            if (sketchSelectionDrag?.id === event.pointerId) {
                updateSketchSelectionDrag(event);
                stopSketchSelectionDrag(true);
            }
            return;
        }
        if (canceledGeometryPointers.delete(event.pointerId)) return;
        if (geometryDrag?.id === event.pointerId) {
            const fromCenter = geometryDrag.fromCenter;
            if (geometryDrag.moving) setGeometryDragTarget(event);
            if (stopGeometryDrag(true) || fromCenter) return;
        }
        if (!event.isPrimary || event.button !== 0 || pointers.get(event.pointerId)?.moved ||
            event.pointerId === dropdownDismissalPointer) return;
        if (sketchModify) {
            if (event.pointerType === "touch") {
                previewSketchModify(event);
                if (sketchOverlap?.scope === sketchModify) return;
            }
            applySketchModify(event);
            clearSketchOverlap();
            return;
        }
        const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(sketchSurface.getScreenCTM().inverse());
        if (calibration) {
            const x = point.x - 110, y = 110 - point.y;
            if (Math.abs(x - reference.X) > reference.Width / 2 || Math.abs(y - reference.Y) > reference.Height / 2) {
                status.textContent = "Pick a point inside the reference image.";
                return;
            }
            if (!calibration.length) {
                calibration.push([x,y]);
                status.textContent = "Tap the second calibration point.";
                return;
            }
            const [[a,b]] = calibration;
            const distance = Math.hypot(x-a, y-b);
            if (distance < 0.01) return;
            calibration = null;
            const answer = promptLengths("Actual distance (mm)",distance);
            if (answer === null) { sketchHint(); return; }
            const scale = Number(answer) / distance;
            if (updateReference(scale, a + (reference.X-a)*scale, b + (reference.Y-b)*scale, reference.Opacity))
                status.textContent = "Reference image calibrated.";
            return;
        }
        if (points.length >= 256 && !splineShape(shape.value) || rules.length) return;
        plane.focus({ preventScroll:true });
        const location = sketchPoint(event,true);
        addSketchPoint(location,projectionSnap);
    });
    for (const type of ["pointercancel","lostpointercapture"]) plane.addEventListener(type,event => {
        if (sketchSelectionDrag?.id === event.pointerId && (type === "pointercancel" ||
            sketchSelectionDrag.moved && !plane.hasPointerCapture(event.pointerId))) stopSketchSelectionDrag();
        if (geometryDrag?.id === event.pointerId && (type === "pointercancel" ||
            geometryDrag.moving && !plane.hasPointerCapture(event.pointerId))) stopGeometryDrag(false);
    });
    window.addEventListener("blur", () => {
        if (geometryDrag) stopGeometryDrag(false);
        if (sketchSelectionDrag) stopSketchSelectionDrag();
    });
    function addSketchPoint(next,projection = null) {
        if (points.length >= 256 && !splineShape(shape.value) || rules.length || lockedOutline() ||
            related(drawings[activeDrawing],true)) return;
        next = lockedEndpoint(next);
        if (next.some(value => Math.abs(value) > 110)) return;
        if (splineShape(shape.value)) {
            if (activeDrawing < 0) addSplineKnot(next,projection);
            return;
        }
        if (shape.value === "Open path" && points.length >= 3 && next.every((value,i) => value === points[0][i])) {
            switchDrawing(-1,"Open path",true);
            return;
        }
        const last = points.at(-1);
        if (last && next.every((value, i) => value === last[i])) return;
        if (requiresBothAxes() && points.length === 1 && next.some((value, i) => value === last[i])) return;
        const limit = shapePointCount();
        if (limit && points.length === limit && !startDrawing()) return;
        if (threePointShape() && points.length === 2) {
            try { shapeProfile(shape.value,[...points,next]); }
            catch (error) { status.textContent = error.message; return; }
        }
        if (drawings.length >= 64 && activeDrawing < 0) {
            status.textContent = "A sketch can contain up to 64 drawings.";
            return;
        }
        redoPoints.length = 0;
        topologyRedo.length = 0;
        drawingMove = null;
        if (last && placementLocks.some(value => value !== null)) {
            const tool = shape.value;
            if (segmentDimensions(tool)) {
                const Values = drawingLocks?.Values.slice() ?? [];
                Values[points.length-1] = placementLocks[0];
                drawingLocks = { Tool:tool, Values };
            } else {
                drawingLocks = { Tool:tool, Values:placementLocks.slice(0,placementNames(tool).length),
                    FromMax:next.map((value,i) => value < last[i]) };
            }
        }
        if (projection && Math.hypot(...subtract(next,projection.candidate)) < 1e-7)
            drawingProjectionPins = [...drawingProjectionPins,{ Vertex:points.length,Id:projection.Id,T:projection.T }];
        points.push(next);
        resetPlacement();
        if (activeDrawing < 0 && shape.value === "Line" && points.length === 2 && startDrawing()) return;
        if (activeDrawing < 0 && (shape.value === "Open path" && points.length >= 2 ||
            limit && points.length === limit) && switchDrawing(-1,shape.value,false,true)) return;
        drawSketch();
    }
    function addSplineKnot(next,projection) {
        const knots = splineKnots();
        if (knots.length && Math.hypot(...subtract(next,knots.at(-1))) < 1e-7) return;
        if (knots.length >= 3 && Math.hypot(...subtract(next,knots[0])) < 1e-7) {
            const before = points.slice();
            points.splice(0,points.length,...splineControls(knots,true));
            shape.value = "Closed spline";
            if (!startDrawing("Spline")) {
                shape.value = "Spline";
                points.splice(0,points.length,...before);
                drawSketch();
            }
            return;
        }
        if (points.length >= 256) {
            status.textContent = "Spline point limit reached. Press Enter or click the first point to finish.";
            return;
        }
        if (drawings.length >= 64) {
            status.textContent = "A sketch can contain up to 64 drawings.";
            return;
        }
        redoPoints.length = 0;
        topologyRedo.length = 0;
        drawingMove = null;
        if (projection && Math.hypot(...subtract(next,projection.candidate)) < 1e-7)
            drawingProjectionPins = [...drawingProjectionPins,{ Vertex:points.length,Id:projection.Id,T:projection.T }];
        points.splice(0,points.length,...splineControls([...knots,next]));
        resetPlacement();
        drawSketch();
    }
    const vertexInput = () => ["vertex-x","vertex-y"].map(id => readLength(byId(id)));
    vertexPicker.onchange = () => {
        const point = points[vertexPicker.selectedIndex];
        if (point) ["vertex-x","vertex-y"].forEach((id,i) => writeLength(byId(id),point[i]));
    };
    byId("add-vertex").onclick = () => {
        const next = vertexInput();
        if (points.length >= 256 || !next.every(Number.isFinite)) return;
        if (sketchSelectionMode) setSketchSelectionMode(null);
        addSketchPoint(next);
    };
    byId("move-vertex").onclick = () => {
        const i = vertexPicker.selectedIndex, next = vertexInput();
        if (i < 0 || !next.every(value => Number.isFinite(value) && Math.abs(value) <= 110)) return;
        if (twoPointShape() && points.length === 2 &&
            next.filter((value, axis) => value === points[1-i][axis]).length >= (requiresBothAxes() ? 1 : 2)) return;
        const original = drawings[activeDrawing], constrained = related(original);
        if (constrained || original && drawings.some(item => item.instance?.Type === "Offset" && item.instance.Source === original.key)) {
            try {
                const before = allDrawings(), updated = [...before];
                const drawing = before[activeDrawing];
                const controls = drawing.shape === "Circle" && i === 0 ?
                    drawing.points.map(point => point.map((value,axis) => value+next[axis]-drawing.points[0][axis])) :
                    drawing.points.map((point,j) => i === j ? next : point);
                updated[activeDrawing] = constrained ? { ...drawing,points:controls } : regenerateDrawing(drawing,controls);
                const solved = constrained ? resolveRelations(updated,relations,{ drawing:drawing.key,point:i }) : updated;
                commitRelationEdit(before,solved,relations,constrained ? activeDrawing : -1);
                status.textContent = constrained ? "Vertex moved and sketch constraints updated." : "Vertex moved and linked offset updated.";
            } catch (error) { status.textContent = error.message; }
            return;
        }
        points[i] = next;
        drawingMove = null;
        redoPoints.length = 0;
        drawSketch();
    };
    byId("remove-vertex").onclick = () => {
        if (vertexPicker.selectedIndex < 0) return;
        points.splice(vertexPicker.selectedIndex, 1);
        drawingMove = null;
        redoPoints.length = 0;
        drawSketch();
    };
    byId("redo-point").onclick = () => {
        resetPlacement();
        if (drawingMove?.undone) {
            applyDrawingPositions(drawingMove.after);
            drawingMove.undone = false;
        } else if (redoPoints.length && !rules.length) {
            const { point,locks,pins,spline } = redoPoints.pop();
            if (spline) points.splice(0,points.length,...spline);
            else points.push(point);
            drawingLocks = locks;
            drawingProjectionPins = pins ?? [];
        } else if (stepSketchTopology(topologyRedo,topologyUndo)) return;
        drawSketch();
    };
    undoPoint.addEventListener("click", () => {
        resetPlacement();
        if (drawingMove && !drawingMove.undone) {
            applyDrawingPositions(drawingMove.before);
            drawingMove.undone = true;
            drawSketch();
            return;
        }
        if (!canUndoSketchPoint()) {
            stepSketchTopology(topologyUndo,topologyRedo);
            return;
        }
        drawingMove = null;
        if (splineShape(shape.value)) {
            redoPoints.push({ spline:points.slice(),locks:drawingLocks,pins:drawingProjectionPins });
            points.splice(0,points.length,...splineControls(splineKnots().slice(0,-1)));
        } else redoPoints.push({ point:points.pop(), locks:drawingLocks,pins:drawingProjectionPins });
        drawingProjectionPins = drawingProjectionPins.filter(pin => pin.Vertex < points.length);
        if (drawingLocks) {
            const Values = segmentDimensions(drawingLocks.Tool) ? drawingLocks.Values.slice(0,Math.max(0,points.length-1)) : [];
            drawingLocks = Values.some(Boolean) ? { ...drawingLocks,Values } : null;
        }
        drawSketch();
    });
    document.addEventListener("keydown", event => {
        if (event.defaultPrevented || event.isComposing) return;
        if (sketchCopyDialog.open || dimensionDialog.open || byId("parameters-dialog").open) return;
        const key = event.key.toLowerCase(), command = event.ctrlKey || event.metaKey;
        if (geometryDrag && (key === "escape" || command && key === "z")) {
            event.preventDefault();
            cancelSketchDrawing();
            return;
        }
        if (sketchSelectionDrag && (key === "escape" || command && key === "z")) {
            event.preventDefault();
            stopSketchSelectionDrag();
            reportSketchSelection();
            return;
        }
        const editable = event.target.closest?.("input, textarea, select, [contenteditable]");
        if (meshMode) {
            if (editable && key !== "escape") return;
            let meshAction;
            if (key === "escape") meshAction = () => {
                if (meshDragArmed || meshDraft || pendingMeshPreview || meshBrush) {
                    cancelMeshPreview();
                } else {
                    meshSelection.clear();
                    changeMeshSelection();
                }
            };
            else if (command && key === "a") meshAction = () => byId("mesh-select-all").click();
            else if (command && (key === "z" || key === "y"))
                meshAction = () => byId(key === "y" || event.shiftKey ? "mesh-redo" : "mesh-undo").click();
            else if (!command && !event.altKey && ["1","2","3"].includes(key))
                meshAction = () => meshSelectButtons[Number(key)-1].click();
            if (meshAction) { event.preventDefault(); meshAction(); }
            return;
        }
        const dimensionField = placementFields.indexOf(event.target);
        const labels = placementLabels();
        if (key === "tab" && labels.length && !command && !event.altKey &&
            (dimensionField >= 0 || event.target === plane || event.target === document.body)) {
            event.preventDefault();
            const step = event.shiftKey ? -1 : 1;
            const index = dimensionField < 0 ? (event.shiftKey ? labels.length-1 : 0) :
                (dimensionField+step+labels.length)%labels.length;
            placementFields[index].focus();
            placementFields[index].select();
            return;
        }
        if (dimensionField >= 0 && key === "enter") {
            event.preventDefault();
            if (labels.length && event.target.validity.valid && (!event.target.value || readLength(event.target) > 0)) {
                const start = points.at(-1);
                addSketchPoint(placementPointer ?? start.map(value => value+1),placementPointer ? projectionSnap : null);
                plane.focus({ preventScroll:true });
            }
            return;
        }
        if (editable && (key !== "escape" || editor.hidden || editable.matches("select"))) return;
        if (!editor.hidden && sketchOverlap && !editable && !command && !event.altKey) {
            if (key === "tab" && !overlapPicker.contains(event.target)) {
                event.preventDefault();
                cycleSketchOverlap(event.shiftKey ? -1 : 1);
                return;
            }
            if (key === "escape") {
                event.preventDefault();
                clearSketchOverlap();
                plane.focus({ preventScroll:true });
                return;
            }
            if (key === "enter" && (event.target === plane || event.target === document.body)) {
                event.preventDefault();
                byId("sketch-overlap-pick").click();
                return;
            }
        }
        let action;
        if (command && (key === "z" || key === "y")) {
            const forward = key === "y" || event.shiftKey;
            action = () => byId(editor.hidden ? (forward ? "redo" : "undo") :
                (forward ? "redo-point" : "undo-point")).click();
        } else if (editor.hidden) {
            if (command && key === "a") action = () => {
                selectedElements.clear();
                selectedParts.clear();
                project.Parts.forEach((part,index) => { if (!part.Hidden) selectedParts.add(index); });
                selected = [...selectedParts].at(-1) ?? -1;
                selectedDrawing = -1;
                selectedDetail = extrudeFace = null;
                showWholeObjectReadout();
                refreshParts();
            };
            if (command && key === "c") action = () => {
                const indices = selectedParts.size ? [...selectedParts] : [selected];
                copiedParts = indices.map(index => project.Parts[index]).filter(Boolean);
                if (copiedParts.length) status.textContent = "Copied " + copiedParts.length + " items.";
            };
            if (command && key === "v" && copiedParts.length) action = () => {
                const links = new Map(copiedParts.filter(part => part.Kind === "Sketch" && part.SketchId)
                    .map(part => [part.SketchId,crypto.randomUUID()]));
                const items = copiedParts.map(part => {
                    const link = links.get(part.SketchId);
                    return { ...part, X:part.X+10, Y:part.Y+10, Name:part.Name + " copy", SketchId:link,
                        SketchProfileIndex:link ? part.SketchProfileIndex : undefined };
                });
                changeParts([...project.Parts,...items],project.Parts.length);
            };
            if (key === "escape" && (holeOpen() || bevelOpen())) action = () => featureDialog.close();
            if (key === "escape" && choosingSketchPlane) action = () => byId("cancel-plane").click();
            if (key === "escape" && !extrudePanel.hidden) action = closeExtrude;
            if (command && key === "e") action = () => byId("extrude-part").click();
            if (command && key === "b") action = () => byId("bevel").click();
            if (!command && key === "i") action = () => byId("measure").click();
            if (key === "escape" && measurement) action = () => byId("measure").click();
            if (key === "escape" && !action && selectionReadout) action = () => setSelectionReadout(null);
            if (key === "escape" && !action && selectedElements.size) action = () => selectPart(-1);
            if (key === "backspace" || key === "delete") action = () => byId("remove-part").click();
        } else if (sketchSelectionMode && command && key === "a") {
            action = () => {
                sketchSelection = new Set(drawings.map(item => item.key));
                drawSketch();
                reportSketchSelection();
            };
        } else if (sketchSelectionMode && command && (key === "c" || key === "v")) {
            action = () => byId((key === "c" ? "copy" : "paste")+"-sketch-selection").click();
        } else if (sketchSelectionMode && (key === "backspace" || key === "delete")) {
            action = () => byId("delete-sketch-selection").click();
        } else if (sketchSelectionMode && key === "escape") {
            action = () => {
                setSketchSelectionMode(null);
                sketchHint();
            };
        } else if (key === "x" && !command && !event.altKey) {
            action = () => constructionButton.click();
        } else if (key === "d" && !command && !event.altKey) {
            action = () => dimensionTool.click();
        } else if (key === "t" && !command) {
            action = () => byId("sketch-trim").click();
        } else if (key === "l" && !command) {
            action = () => document.querySelector('[data-shape="Line"]').click();
        } else if (key === "s" && !command) {
            action = () => document.querySelector('[data-shape="Spline"]').click();
        } else if (key === "enter" && !event.target.closest?.("button")) {
            action = sketchCutPlan ? () => byId("sketch-cut-apply").click() :
                isProfileRepair(sketchModify) ? () => repairApply.click() :
                ["Open path","Spline"].includes(shape.value) && points.length ? () => startDrawing() :
                    () => byId("finish-sketch").click();
        } else if (key === "escape") {
            action = sketchModify ? () => { setSketchModify(null); sketchHint(); } :
                inspectedRelation ? () => selectConstraint(null) : failedConstraint ?
                    () => displaySketchConflict(null) : cancelSketchDrawing;
        }
        if (!action) return;
        event.preventDefault();
        action();
    });
    document.querySelector("#cancel-sketch").addEventListener("click", () => {
        showSketch(false);
        status.textContent = "Sketch canceled.";
    });
    byId("finish-sketch").onclick = () => finishSketch(false);
    byId("extrude").onclick = () => finishSketch(true);
    byId("extrude-regions-from-sketch").onclick = () => finishSketch(false,true);
    function checkSketchProfileDependencies(previous,affected,message =
        "A linked extrusion uses a profile you converted to construction. Keep that profile as regular geometry.") {
        const keys = new Set(affected.map(drawing => drawing.key));
        const converted = new Set(affected.map(drawing => drawing.originalProfile).filter(Number.isInteger));
        for (const loop of previous.LoopProfiles ?? [])
            if (loop.Keys.some(key => keys.has(key))) converted.add(loop.Profile);
        if (!converted.size) return;
        const linkedBody = previous.SketchId && project.Parts.some(part => part.Kind === "Extrusion" &&
            part.SketchId === previous.SketchId && converted.has(part.SketchProfileIndex ?? 0));
        const linkedFeature = project.FeatureHistory?.Steps.some(({ Type,Args }) =>
            ["extrude","batch-extrude"].includes(Type) && Args.Sources.some(source =>
                source.Sketch === previous.WebFeatureId && (source.Profile < 0 || converted.has(source.Profile))));
        if (linkedBody || linkedFeature) throw new Error(message);
    }
    function finishSketch(extrude,pickRegions = false,onFinish = null) {
        if (sketchSelectionDrag) stopSketchSelectionDrag();
        if (geometryDrag) stopGeometryDrag(true);
        function leaveSketch(message) {
            showSketch(false);
            status.textContent = message;
            onFinish?.();
            if (!pickRegions) return;
            const distance = byId("build-extrude-distance");
            distance.value = byId("height").value;
            byId("build-extrude-operation").value = byId("sketch-extrude-operation").value;
            byId("extrude-part").click();
        }
        try {
            const height = readLength(byId("height"));
            const drawingsToSave = preparedSketchDrawings(allDrawings());
            const previous = project.Parts[editing];
            if (!drawingsToSave.length) {
                if (!previous || extrude || pickRegions) throw new Error("Draw at least one closed profile.");
                const id = previous.WebFeatureId;
                if (previous.SketchId && project.Parts.some(part => part !== previous && part.SketchId === previous.SketchId) ||
                    project.FeatureHistory?.Steps.some(({ Type,Args }) =>
                        (Type === "extrude" || Type === "batch-extrude") && Args.Sources.some(source => source.Sketch === id) ||
                        Type === "sweep" && (Args.Profile.Target === id || Args.Rail.Target === id)))
                    throw new Error("Delete the features that use this sketch before removing its last drawing.");
                commitFeature("delete","Delete empty sketch",{ Targets:[id] },-1,11,() => {
                    showSketch(false);
                    status.textContent = "Empty sketch removed.";
                });
                return;
            }
            const keyed = drawingsToSave.map(drawing => drawing.key ? drawing : { ...drawing,key:crypto.randomUUID() });
            const guides = keyed.filter(drawing => drawing.construction);
            const { closed,allPaths,loops } = sketchProfileBoundaries(keyed);
            if (previous && guides.length) checkSketchProfileDependencies(previous,guides);
            const priorLoops = new Map((previous?.LoopProfiles ?? []).map(({Profile,Signature}) => [JSON.stringify(Signature),Profile]));
            const loopProfiles = loops.map(({ keys,signature },i) => ({ Profile:closed.length+i,Keys:keys,Signature:signature }));
            const loopKeys = new Set(loopProfiles.flatMap(loop => loop.Keys));
            const loopSources = allPaths.filter(drawing => loopKeys.has(drawing.key)).map(saveSketchSource);
            const paths = allPaths.filter(drawing => !loopKeys.has(drawing.key));
            const profileOrigins = new Map(allPaths.map(drawing => [drawing.key,drawing.profileOrigin]));
            const loopOrigins = loops.map(({ keys,signature }) => {
                const unchanged = priorLoops.get(JSON.stringify(signature));
                if (unchanged !== undefined) return unchanged;
                const origins = new Set(keys.map(key => profileOrigins.get(key)).filter(Number.isInteger));
                return origins.size === 1 ? [...origins][0] : undefined;
            });
            for (const [i,{ points }] of loops.entries()) closed.push({
                outline:points.map(([X,Y]) => ({X,Y})), rules:[],
                originalProfile:loopOrigins.indexOf(loopOrigins[i]) === loopOrigins.lastIndexOf(loopOrigins[i]) ? loopOrigins[i] : undefined
            });
            if (closed.length+paths.length > 64) throw new Error("A sketch can contain up to 64 profiles and open paths.");
            if ((extrude || pickRegions) && !closed.length) throw new Error(guides.length ?
                "Extrude requires a closed profile drawn as regular geometry." : "Extrude requires a closed profile.");
            const profiles = closed.map(drawing => drawing.outline);
            const constraints = [...closed,...paths].map(drawing => drawing.rules.length ? drawing.rules : null);
            const dimensions = closed.map(drawing => drawing.dimensions ?? null);
            const locks = [...closed,...paths].map(drawing => drawing.locks ?? null);
            const controls = [...closed,...paths].map(drawing => drawing.shape ? saveSketchControls(drawing) : null);
            const SketchProfileIds = closed.map(item => previous && item.originalProfile !== undefined ?
                sketchProfileIdentity(previous,item.originalProfile) ?? null : null);
            const plane = byId("plane-choice").value;
            const offset = readLength(byId("plane-offset"));
            if (editing < 0 && (!Number.isFinite(offset) || Math.abs(offset) > 10000))
                throw new Error("Enter a plane offset between −10,000 and 10,000 mm.");
            const [X,Y,Z] = editing < 0 ? modelPoint({ Plane: plane, X: 0, Y: 0, Z: 0 }, [0,0,offset]) : [0,0,0];
            const position = { X, Y, Z, Plane: plane, Width: 0, Depth: 0 };
            if (faceSketch) Object.assign(position, faceSketch.Center, { FaceFrame: faceSketch.Frame });
            const list = [...project.Parts];
            const link = previous?.SketchId ?? crypto.randomUUID();
            const index = editing < 0 ? list.length : editing;
            list[index] = { ...position, Kind: "Sketch", Name: `Sketch ${index + 1}`, Height: 0,
                ...previous, Profile: profiles[0] ?? null, AdditionalProfiles: profiles.length > 1 ? profiles.slice(1) : undefined,
                OpenPaths: paths.length ? paths.map(drawing => drawing.outline) : undefined,
                SketchId: link, Hidden: previous?.Hidden || false, ReferenceImage: reference ?? undefined,
                Constraints: constraints.some(Boolean) ? constraints : undefined,
                Dimensions:dimensions.some(Boolean) ? dimensions : undefined,
                LockedDimensions:locks.some(Boolean) ? locks : undefined,
                SketchControls:controls.some(Boolean) ? controls : undefined,
                SketchProfileIds:SketchProfileIds.some(Boolean) ? SketchProfileIds : undefined,
                SketchRegions:nestedSketchHoles ? sketchNestedRegions(profiles) : undefined,
                SketchRelations:relations.length ? relations : undefined,
                SketchProjections:sketchProjections.length ? sketchProjections : undefined,
                LoopProfiles:loopProfiles.length ? loopProfiles : undefined,
                LoopSources:loopSources.length ? loopSources : undefined,
                ConstructionGeometry:guides.length ? guides.map(drawing => ({
                    ...saveSketchSource(drawing),Open:drawing.open,Dimensions:drawing.dimensions
                })) : undefined };
            if (previous?.SketchId) {
                for (let i = 0; i < list.length; i++) {
                    const item = list[i];
                    if (item.Kind !== "Extrusion" || item.SketchId !== link) continue;
                    const profile = closed.findIndex(drawing => drawing.originalProfile === (item.SketchProfileIndex ?? 0));
                    list[i] = profile < 0 ? { ...item, SketchId:undefined, SketchProfileIndex:undefined } :
                        { ...item, Profile:profiles[profile], SketchProfileIndex:profile };
                }
            }
            const operation = byId("sketch-extrude-operation").value.toLowerCase();
            const version = reference ? 22 : constraints.some(Boolean) ? 21 : dimensions.some(Boolean) ? 20 :
                paths.length ? 17 : profiles.length > 1 ? 14 : 11;
            const bodyIndex = faceSketch?.Owner && operation === "add" ? list.indexOf(faceSketch.Owner) : -1;
            let history = project.FeatureHistory;
            if (editing < 0) {
                const id = crypto.randomUUID();
                const part = { ...list[index],WebFeatureId:id };
                const anchor = faceSketch ? { Target:faceSketch.Owner.WebFeatureId,Point:faceSketch.Point,Frame:faceSketch.Frame } : null;
                const sketchStep = { Id:id,Type:"sketch",Label:part.Name,Args:{ Part:part,Anchor:anchor } };
                history = appendFeature(sketchStep);
                let parts = applyHistoryFeature(project.Parts,sketchStep);
                if (extrude) {
                    const step = { Id:crypto.randomUUID(),Type:"extrude",
                        Label:"Extrude · " + { add:"Add",cut:"Cut",merge:"Merge" }[operation],
                        Args:{ Sources:[{ Sketch:id,Profile:loops.length && profiles.length === 1 ? 0 : -1,Link:link }],
                            Distance:height,Operation:operation,
                            Body:bodyIndex >= 0 ? list[bodyIndex].WebFeatureId : undefined,StableRegions:true } };
                    parts = applyHistoryFeature(parts,step);
                    history.Steps.push(step);
                }
                const nextSelection = extrude && bodyIndex >= 0 ? bodyIndex :
                    extrude && operation !== "cut" ? parts.length-1 : index;
                if (!changeParts(parts,nextSelection,version,project.Bed,history)) return;
                leaveSketch(extrude ? "Extrusion added to feature history." : loops.length ?
                    `Sketch saved. Joined paths formed ${loops.length} closed ${loops.length === 1 ? "profile" : "profiles"}.` :
                    "Sketch saved.");
                return;
            }
            const recorded = history?.Steps.findIndex(step => step.Type === "sketch" &&
                step.Args.Part.WebFeatureId === previous?.WebFeatureId) ?? -1;
            if (recorded >= 0 && !extrude) {
                const steps = history.Steps.map((step,i) => {
                    if (i === recorded) {
                        const part = { ...list[index],Hidden:step.Args.Part.Hidden };
                        // Editing the drawing keeps the original attachment coordinates.
                        const { X,Y,Z } = step.Args.Part;
                        return { ...step,Args:{ ...step.Args,Part:{ ...part,X,Y,Z } } };
                    }
                    if (i <= recorded || !["extrude","batch-extrude"].includes(step.Type)) return step;
                    return { ...step,Args:{ ...step.Args,Sources:step.Args.Sources.map(source => {
                        if (source.Sketch !== previous.WebFeatureId) return source;
                        if (source.Profile < 0) {
                            if ([...priorLoops.values()].some(index => !closed.some(drawing => drawing.originalProfile === index)))
                                throw new Error(`A loop used by ${step.Label} no longer closes.`);
                            return source;
                        }
                        const profile = closed.findIndex(drawing => drawing.originalProfile === source.Profile);
                        if (profile < 0) {
                            return { ...source,ProfileKey:source.ProfileKey ?? sketchProfileIdentity(previous,source.Profile) ??
                                "removed:"+source.Profile };
                        }
                        return { ...source,Profile:profile,ProfileKey:sketchProfileIdentity(list[index],profile) };
                    }) } };
                });
                history = { ...history,Steps:steps };
                rebuildWithReferenceRepair(history,draft => replayFeatureHistory(draft),(rebuilt,draft) => {
                    if (!changeParts(rebuilt,rebuilt.findIndex(part => part.WebFeatureId === previous.WebFeatureId),
                        version,project.Bed,draft)) return;
                    leaveSketch("Sketch saved and later features rebuilt.");
                });
                return;
            }
            const parts = extrude ? extrudeSketch(list, index, height, operation, bodyIndex) : list;
            if (!changeParts(parts, extrude && bodyIndex >= 0 ? bodyIndex :
                !extrude || operation === "cut" ? parts.indexOf(list[index]) : parts.length - 1,
                version)) return;
            leaveSketch(extrude ? `Extruded ${shownLength(height)} ${units} · Drag to orbit · Pinch or scroll to zoom` : "Sketch saved.");
        } catch (error) {
            status.textContent = error.message;
        }
    }
    document.querySelector("#export").addEventListener("click", () => {
        if (!model.length) return;
        download(new Blob([binaryStl(model)], { type: "model/stl" }), "LayerCAD-model.stl");
    });
    byId("export-selected").onclick = () => {
        const part = project.Parts[selected];
        if (!part || part.Hidden || part.Kind === "Sketch") return;
        const [start,end] = partRanges[selected];
        if (end <= start) return;
        const bounds = partBounds[selected];
        const origin = [(bounds.min[0]+bounds.max[0])/2,(bounds.min[1]+bounds.max[1])/2,bounds.min[2]];
        download(new Blob([binaryStl(sceneTriangles,origin,start,end)],
            { type:"model/stl" }), (part.Name || "LayerCAD-part").replace(/[<>:"/\\|?*]/g,"_") + ".stl");
    };
    byId("drop-to-bed").onclick = () => {
        const part = project.Parts[selected];
        if (!part || part.Hidden || part.Kind === "Sketch") return;
        const base = meshBounds(solidMesh(part)).min[2];
        if (Math.abs(base) < 1e-8) return;
        commitFeature("move","Drop to Bed",{ Targets:[part.WebFeatureId],Offset:[0,0,-base] },selected);
    };
    save.addEventListener("click", () => {
        if (project) download(new Blob([JSON.stringify(project)], { type: "application/json" }), "LayerCAD-model.layercad");
    });
    function download(blob, filename) {
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = filename;
        document.body.append(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 60000);
    }
    byId("fit").onclick = fit;
    const cube = byId("view-cube");
    const svgNamespace = "http://www.w3.org/2000/svg";
    const cubeFaces = [
        ["Front", 1, -1, 0, 0, "#3b495e"], ["Back", 1, 1, Math.PI, 0, "#3b495e"],
        ["Right", 0, 1, -Math.PI/2, 0, "#2d394b"], ["Left", 0, -1, Math.PI/2, 0, "#2d394b"],
        ["Top", 2, 1, 0, Math.PI/2, "#4e5e76"], ["Bottom", 2, -1, 0, -Math.PI/2, "#3e4d63"]
    ].map(([name, axis, sign, horizontal, vertical, color]) => {
        const group = document.createElementNS(svgNamespace, "g");
        group.setAttribute("role", "button");
        group.setAttribute("aria-label", name + " view");
        const polygon = document.createElementNS(svgNamespace, "polygon");
        polygon.setAttribute("fill", color);
        const label = document.createElementNS(svgNamespace, "text");
        label.textContent = name.toUpperCase();
        group.append(polygon, label);
        cube.append(group);
        const select = () => {
            yaw = horizontal;
            pitch = !editor.hidden && vertical === 0 ? 0.035 : vertical;
            roll = 0;
            redraw();
        };
        group.addEventListener("keydown", event => {
            if (!["Enter", " "].includes(event.key)) return;
            event.preventDefault();
            select();
        });
        return { group, polygon, label, axis, sign, select };
    });
    function drawViewCube() {
        const [right,up,depth] = cameraRows();
        const project = point => [44 + 21*dot(right,point), 44 - 21*dot(up,point)];
        for (const { group, polygon, label, axis, sign } of cubeFaces) {
            const facing = -depth[axis] * sign;
            group.style.display = facing > 0.001 ? "" : "none";
            group.setAttribute("tabindex", facing > 0.001 ? "0" : "-1");
            if (facing <= 0.001) continue;
            const vertex = (a, b) => {
                const point = [a,b];
                point.splice(axis, 0, sign);
                return project(point);
            };
            polygon.setAttribute("points", [[-1,-1],[1,-1],[1,1],[-1,1]].map(pair => vertex(...pair).join(",")).join(" "));
            const [x,y] = vertex(0,0);
            label.setAttribute("x", x);
            label.setAttribute("y", y);
            label.style.display = facing >= 0.36 ? "" : "none";
        }
    }
    let cubeDrag = null;
    cube.addEventListener("pointerdown", event => {
        if (!event.isPrimary || event.button !== 0) return;
        const face = cubeFaces.find(item => item.group.contains(event.target));
        cubeDrag = { id: event.pointerId, x: event.clientX, y: event.clientY, face, moved: false };
        cube.setPointerCapture(event.pointerId);
        event.preventDefault();
    });
    cube.addEventListener("pointermove", event => {
        if (cubeDrag?.id !== event.pointerId) return;
        const dx = event.clientX - cubeDrag.x, dy = event.clientY - cubeDrag.y;
        if (!cubeDrag.moved && Math.hypot(dx,dy) < 4) return;
        Object.assign(cubeDrag, { x: event.clientX, y: event.clientY, moved: true });
        orbit(dx, dy);
    });
    cube.addEventListener("pointerup", event => {
        if (cubeDrag?.id === event.pointerId && !cubeDrag.moved) cubeDrag.face?.select();
    });
    cube.addEventListener("lostpointercapture", () => { cubeDrag = null; });
    byId("toggle-parts").onclick = event => {
        const collapsed = byId("parts-panel").classList.toggle("collapsed");
        event.currentTarget.setAttribute("aria-expanded", !collapsed);
        event.currentTarget.setAttribute("aria-label", collapsed ? "Expand Parts" : "Collapse Parts");
    };
    byId("new-project").onclick = event => {
        if (project.Parts.length && !confirm("Start a new project? Save any changes you want to keep first.")) return;
        ++loadSequence;
        loadScene(emptyProject());
        selected = editing = -1;
        undo.length = redo.length = 0;
        pickingFace = false;
        showSketch(false);
        fit();
        event.currentTarget.closest("details").open = false;
        status.textContent = "New project.";
    };
    byId("build-volume").onclick = event => {
        const { X, Y, Z } = project.Bed ?? emptyProject().Bed;
        const answer = promptLengths("Build volume X, Y, Z (mm)",`${X}, ${Y}, ${Z}`);
        if (answer === null) return;
        const dimensions = answer.split(",").map(Number);
        if (dimensions.length !== 3 || !dimensions.every(value => value >= 1 && value <= 10000)) {
            status.textContent = "Enter three dimensions between 1 and 10,000 mm.";
            return;
        }
        const [x,y,z] = dimensions;
        changeParts(project.Parts, selected, 11, { X: x, Y: y, Z: z });
        event.currentTarget.closest("details").open = false;
    };
    document.querySelector("#file").addEventListener("change", async event => {
        const file = event.target.files[0];
        if (!file) return;
        event.target.value = "";
        const sequence = ++loadSequence;
        try {
            const name = file.name.toLowerCase(), projectFile = name.endsWith(".layercad");
            const sizeLimit = projectFile ? 512 : 256;
            if (file.size > sizeLimit * 1024 * 1024) throw new Error(`Choose a file up to ${sizeLimit} MB.`);
            let opened, result;
            if (projectFile) {
                opened = JSON.parse(await file.text());
                await Promise.all([engineReady,booleanReady]);
                result = parseProject(opened);
            } else {
                const bytes = await file.arrayBuffer();
                const glb = name.endsWith(".glb") ? parseGlb(bytes,sceneTriangleLimit) : null;
                const meshes = glb?.meshes ?? [{ triangles:parseStl(bytes).triangles }];
                const triangles = [], ranges = [];
                const Parts = meshes.map((mesh,i) => {
                    const start = triangles.length;
                    for (const face of mesh.triangles) triangles.push(face);
                    ranges.push([start,triangles.length]);
                    const label = mesh.name || (meshes.length === 1 ? file.name : `${file.name} · ${i+1}`);
                    return meshBody(label,transformMesh(mesh.triangles,point => point,false,!!glb));
                });
                if (!triangles.length) throw new Error("This file has no triangles.");
                opened = { ...emptyProject(),Parts };
                result = { triangles,ranges,skipped:glb?.skipped,posed:glb?.posed };
            }
            if (sequence !== loadSequence) return;
            upload(result.triangles, result.sketchTriangles, result.ranges, result.drawings);
            project = opened;
            project = { ...project,Parts:assignFeatureIds(project.Parts,crypto.randomUUID()) };
            const history = project.FeatureHistory;
            if (history && (history.Schema !== 1 || !Array.isArray(history.Base) || !Array.isArray(history.Steps)))
                project.FeatureHistory = undefined;
            selected = -1;
            selectedParts.clear();
            undo.length = redo.length = 0;
            uploadPlate();
            pickingFace = false;
            showSketch(false);
            status.textContent = `${file.name} · ${result.triangles.length.toLocaleString()} triangles · Drag to orbit · Pinch or scroll to zoom` +
                (result.skipped ? ` · ${result.skipped} non-triangle items omitted` : "") +
                (result.posed ? " · Imported base mesh geometry" : "");
            fit();
        } catch (error) {
            if (sequence === loadSequence) status.textContent = error.message;
        }
    });
    byId("face-sketch").onclick = () => {
        closeExtrude();
        chooseSketchPlane(false);
        pickingFace = !pickingFace;
        refreshParts();
        status.textContent = pickingFace ? "Click or tap a planar face to start a sketch." : "Face selection canceled.";
    };
    function pickScenePoint(x,y,frame,kind = "all",frontOf = Infinity,meshPreview = null) {
        const [right,up,direction] = frame.rows;
        const origin = frame.target.map((value,axis) => value+modelRadius*(x*right[axis]+y*up[axis]));
        const ray = direction.map(value => value*modelRadius);
        function inBounds(bounds,depth) {
            if (!bounds) return false;
            let near = -Infinity, far = depth;
            for (let axis = 0; axis < 3; axis++) {
                const low = bounds.min[axis]-origin[axis]-1e-8, high = bounds.max[axis]-origin[axis]+1e-8;
                if (Math.abs(ray[axis]) < 1e-10) {
                    if (low > 0 || high < 0) return false;
                    continue;
                }
                const a = low/ray[axis], b = high/ray[axis];
                near = Math.max(near,Math.min(a,b));
                far = Math.min(far,Math.max(a,b));
                if (near > far) return false;
            }
            return true;
        }
        const projectPoint = point => {
            const relative = subtract(point,frame.target);
            return frame.rows.map(row => dot(row,relative) / modelRadius);
        };
        let hit = null;
        for (const [index,[start,end]] of partRanges.entries()) {
            const part = project.Parts[index];
            const preview = index === selected && meshPreview?.triangles ? meshPreview : null;
            if (kind === "regions" && !canExtrude(part) || kind === "solids" && part?.Kind === "Sketch" ||
                !inBounds(preview?.bounds ?? partBounds[index],hit?.depth ?? frontOf)) continue;
            const ranges = kind === "regions" ? sketchRegionIndices(part).map(profileIndex =>
                [drawingRanges[index][profileIndex],profileIndex]) : [[[start,end],-1]];
            for (const [[first,last],profileIndex] of ranges) for (let i = first; i < last; i++) {
                const triangle = preview ? preview.triangles[i-start] : sceneTriangles[i];
                const [a,b,c] = triangle.map(projectPoint);
                const ux = b[0]-a[0], uy = b[1]-a[1], vx = c[0]-a[0], vy = c[1]-a[1];
                const denominator = ux*vy-uy*vx;
                if (Math.abs(denominator) < 1e-12) continue;
                const u = ((x-a[0])*vy-(y-a[1])*vx)/denominator;
                const v = (ux*(y-a[1])-uy*(x-a[0]))/denominator;
                if (u < 0 || v < 0 || u+v > 1) continue;
                const depth = a[2]+u*(b[2]-a[2])+v*(c[2]-a[2]);
                if (depth < (hit?.depth ?? frontOf))
                    hit = { index,i,depth,profileIndex,point:triangle[0].map((value,axis) =>
                        value+u*(triangle[1][axis]-value)+v*(triangle[2][axis]-value)) };
            }
        }
        return hit;
    }
    function extrudeRegionAt(x,y,frame) {
        const region = pickScenePoint(x,y,frame,"regions");
        return region && !pickScenePoint(x,y,frame,"solids",region.depth-1e-9) ? region : null;
    }
    function pickExtrudeRegion([x,y],bounds,frame) {
        const fit = viewportScale(bounds.width,bounds.height);
        return extrudeRegionAt((2*(x-bounds.left)-bounds.width)/fit,(bounds.height-2*(y-bounds.top))/fit,frame);
    }
    function buildMeasurementGeometry(mesh = null) {
        const vertices = new Map(), edges = new Map();
        function vertex(point) {
            const key = point.map(value => Math.round(value*1e7)).join(",");
            if (!vertices.has(key)) vertices.set(key,{ id:vertices.size, point, neighbors:[] });
            return vertices.get(key);
        }
        function addEdge(a,b,normal = null) {
            if (a === b) return;
            const key = a.id < b.id ? a.id + ":" + b.id : b.id + ":" + a.id;
            if (!edges.has(key)) edges.set(key,{ a,b,normals:[] });
            edges.get(key).normals.push(normal);
        }
        const source = mesh ?? sceneTriangles;
        const count = mesh ? mesh.length : solidVertexCount/3;
        for (let i = 0; i < count; i++) {
            const [a,b,c] = source[i].map(vertex);
            const [x,y,z] = subtract(b.point,a.point), [u,v,w] = subtract(c.point,a.point);
            const normal = [y*w-z*v,z*u-x*w,x*v-y*u];
            const length = Math.hypot(...normal);
            if (!length) continue;
            const unit = normal.map(value => value/length);
            addEdge(a,b,unit); addEdge(b,c,unit); addEdge(c,a,unit);
        }
        for (const part of mesh ? [] : project.Parts) {
            if (part.Hidden || part.Kind !== "Sketch") continue;
            const closed = sketchProfiles(part);
            for (const [index,path] of [...closed,...(part.OpenPaths ?? [])].entries()) {
                const points = path.map(({X,Y}) => vertex(modelPoint(part,[X,Y,.008])));
                const count = index < closed.length ? points.length : points.length-1;
                for (let i = 0; i < count; i++) addEdge(points[i],points[(i+1)%points.length]);
            }
        }
        const cosine = mesh ? .85 : .995;
        const creases = [...edges.values()].filter(({ normals }) => normals.length === 1 ||
            normals.some(normal => !normal || dot(normal,normals[0]) < cosine));
        for (const { a,b } of creases) {
            a.neighbors.push(b); b.neighbors.push(a);
        }
        const corners = [...vertices.values()].filter(({ point,neighbors }) => {
            if (!neighbors.length) return false;
            if (neighbors.length !== 2) return true;
            const a = subtract(neighbors[0].point,point), b = subtract(neighbors[1].point,point);
            return dot(a,b) > -.94*Math.hypot(...a)*Math.hypot(...b);
        });
        const centers = [], visited = new Set();
        for (const { a,b } of creases) {
            if (a.neighbors.length !== 2 || b.neighbors.length !== 2 || visited.has(a) || visited.has(b)) continue;
            const { vertices,closed } = traceMeasurementEdge(a,b,mesh ? .85 : .94);
            for (const vertex of vertices) visited.add(vertex);
            if (!closed) continue;
            const circle = fitMeasurementCircle(vertices.map(vertex => vertex.point));
            if (circle) centers.push(mesh ? { ...circle,vertices:vertices.map(vertex => vertex.point) } : circle);
        }
        return { creases,corners,centers };
    }
    function meshThreadSurfaces(mesh) {
        const { centers } = buildMeasurementGeometry(mesh);
        const cross = ([x,y,z],[a,b,c]) => [y*c-z*b,z*a-x*c,x*b-y*a];
        const reference = mesh[0][0];
        let volume = 0;
        const faces = mesh.map(points => {
            const [a,b,c] = points;
            volume += dot(subtract(a,reference),cross(subtract(b,reference),subtract(c,reference)));
            const normal = cross(subtract(b,a),subtract(c,a)), length = Math.hypot(...normal);
            return { points,normal:normal.map(value => value/length) };
        });
        const surfaces = [];
        for (const { center,radius,normal:axis,vertices } of centers) {
            const tolerance = Math.max(.00001,radius*.002), intervals = [];
            for (const {points,normal} of faces) {
                if (Math.abs(dot(normal,axis)) > .08) continue;
                const offsets = points.map(point => subtract(point,center));
                const levels = offsets.map(offset => dot(offset,axis));
                const radial = offsets.map((offset,i) => offset.map((value,j) => value-levels[i]*axis[j]));
                if (radial.some(point => Math.abs(Math.hypot(...point)-radius) > tolerance)) continue;
                const facing = dot(normal,radial[0])*Math.sign(volume);
                if (!(Math.abs(facing) > radius*.8)) continue;
                intervals.push({ low:Math.min(...levels),high:Math.max(...levels),external:facing>0 });
            }
            const chord = Math.max(...vertices.map((point,i) =>
                Math.hypot(...subtract(point,vertices[(i+1)%vertices.length]))));
            const sagitta = radius-Math.sqrt(Math.max(0,radius*radius-chord*chord/4));
            for (const external of [true,false]) {
                const ranges = intervals.filter(interval => interval.external === external).sort((a,b) => a.low-b.low);
                const merged = [];
                for (const interval of ranges) {
                    const tail = merged.at(-1);
                    if (tail && interval.low <= tail.high+tolerance) tail.high = Math.max(tail.high,interval.high);
                    else merged.push({ ...interval });
                }
                for (const { low,high } of merged) {
                    const fromLow = Math.abs(low) <= tolerance, fromHigh = Math.abs(high) <= tolerance;
                    if (!(high-low >= .01) || fromLow === fromHigh) continue;
                    surfaces.push({ center,radius,length:high-low,external,sagitta,
                        axis:fromLow ? axis : axis.map(value => -value) });
                }
            }
        }
        return booleanEngine.meshThreadOpenings(mesh,surfaces);
    }
    function pickMeasurementPoint(pointer,frame,width,height,touch,edgeOnly = false) {
        measurementGeometry ??= buildMeasurementGeometry();
        const { creases,corners,centers } = measurementGeometry;
        const tolerance = touch ? 16 : 10;
        const scale = viewportScale(width,height);
        const projectPoint = screenProjector(frame,width,height);
        const projected = new Map();
        const projectVertex = vertex => {
            if (!projected.has(vertex)) projected.set(vertex,projectPoint(vertex.point));
            return projected.get(vertex);
        };
        const candidates = { center:[], corner:[], edge:[] };
        function offer(kind,screen,point,edge,limit = tolerance) {
            const distance = Math.hypot(screen[0]-pointer[0],screen[1]-pointer[1]);
            const nearest = candidates[kind];
            if (distance > limit || nearest.length === 4 && distance > nearest[3].distance + .01) return;
            const depth = dot(frame.rows[2],subtract(point,frame.target))/modelRadius;
            nearest.push({ kind,screen,point,edge,distance,depth });
            nearest.sort((a,b) => Math.abs(a.distance-b.distance) > .01 ? a.distance-b.distance : a.depth-b.depth);
            if (nearest.length > 4) nearest.pop();
        }
        const at = ([x,y]) => pickScenePoint((2*x-width)/scale,(height-2*y)/scale,frame);
        function visibleCandidate(nearby) {
            return nearby.find(candidate => {
                const hit = at(candidate.screen);
                return !hit || candidate.depth <= hit.depth + 1e-6;
            });
        }
        if (!edgeOnly) {
            for (const { center,radius,normal } of centers) {
                const minorRadius = radius*scale/(2*modelRadius)*Math.abs(dot(normal,frame.rows[2]));
                if (minorRadius >= 1)
                    offer("center",projectPoint(center),center,null,Math.min(touch ? 12 : 8,minorRadius*.7));
            }
            const center = visibleCandidate(candidates.center);
            if (center) return center;
            for (const corner of corners) offer("corner",projectVertex(corner),corner.point);
        }
        for (const edge of creases) {
            const { a,b } = edge;
            const [x,y] = projectVertex(a), [u,v] = projectVertex(b);
            const dx = u-x, dy = v-y, length = dx*dx+dy*dy;
            if (!length || pointer[0] < Math.min(x,u)-tolerance || pointer[0] > Math.max(x,u)+tolerance ||
                pointer[1] < Math.min(y,v)-tolerance || pointer[1] > Math.max(y,v)+tolerance) continue;
            const t = Math.max(0,Math.min(1,((pointer[0]-x)*dx+(pointer[1]-y)*dy)/length));
            offer("edge",[x+t*dx,y+t*dy],a.point.map((value,i) => value+t*(b.point[i]-value)),edge);
        }
        const snap = visibleCandidate([...candidates.corner,...candidates.edge]);
        if (snap || edgeOnly) return snap;
        const hit = at(pointer);
        return hit ? { kind:"face",point:hit.point,index:hit.index } : null;
    }
    function fitMeasurementCircle(points) {
        if (points.length < 8) return null;
        const first = points[0];
        const u = subtract(points[Math.floor(points.length/3)],first);
        const v = subtract(points[Math.floor(2*points.length/3)],first);
        const cross = ([x,y,z],[a,b,c]) => [y*c-z*b,z*a-x*c,x*b-y*a];
        const normal = cross(u,v), normalSquared = dot(normal,normal);
        if (normalSquared <= 1e-20) return null;
        const n = Math.sqrt(normalSquared), a = cross(v,normal), b = cross(normal,u);
        const center = first.map((value,i) => value+(dot(u,u)*a[i]+dot(v,v)*b[i])/(2*normalSquared));
        const radius = Math.hypot(...subtract(first,center)), tolerance = Math.max(1e-6,radius*1e-4);
        if (!points.every(point => {
            const offset = subtract(point,center);
            return Math.abs(dot(offset,normal))/n <= tolerance && Math.abs(Math.hypot(...offset)-radius) <= tolerance;
        })) return null;
        return { center,radius,normal:normal.map(value => value/n) };
    }
    function traceMeasurementEdge(a,b,cosine = .94) {
        const seen = new Set([a,b]);
        function follow(previous,current) {
            const trail = [];
            while (current.neighbors.length === 2) {
                const next = current.neighbors.find(vertex => vertex !== previous);
                const incoming = subtract(current.point,previous.point), outgoing = subtract(next.point,current.point);
                if (dot(incoming,outgoing) < cosine*Math.hypot(...incoming)*Math.hypot(...outgoing)) break;
                if (seen.has(next)) return { trail,closed:true };
                trail.push(next);
                seen.add(next);
                [previous,current] = [current,next];
            }
            return { trail,closed:false };
        }
        const { trail,closed } = follow(a,b);
        const backward = closed ? [] : follow(b,a).trail.reverse();
        return { vertices:[...backward,a,b,...trail],closed };
    }
    function edgeMeasurement({ edge:{a,b},point }) {
        const { vertices,closed } = traceMeasurementEdge(a,b);
        const points = vertices.map(vertex => vertex.point);
        if (closed) {
            const circle = fitMeasurementCircle(points);
            if (circle) {
                const { center,radius } = circle;
                const radial = subtract(point,center);
                const direction = radial.map(value => value*radius/Math.hypot(...radial));
                return { start:center.map((value,i) => value-direction[i]), end:center.map((value,i) => value+direction[i]),
                    distance:2*radius, diameter:true };
            }
            points.push(points[0]);
        }
        const start = points[0], end = points.at(-1);
        const distance = points.slice(1).reduce((sum,next,i) => sum+Math.hypot(...subtract(next,points[i])),0);
        const straight = !closed && Math.abs(distance-Math.hypot(...subtract(end,start))) <= 1e-8*Math.max(1,distance);
        return { start,end,distance,path:straight ? null : points,labelPoint:closed ? point : null };
    }
    function planarFaceArea(face) {
        // The face boundary is oriented: inner rims subtract from the outer loop.
        return Math.abs(face.Guide.reduce((sum,[a,b]) => sum+a.X*b.Y-a.Y*b.X,0))/2;
    }
    function showWholeObjectReadout() {
        const part = project.Parts[selected];
        const whole = editor.hidden && !meshMode && selectedParts.size <= 1 && selectedDrawing < 0 &&
            part && !part.Hidden && part.Kind !== "Sketch";
        setSelectionReadout(whole ? { objectIndex:selected } : null);
    }
    function setSelectionReadout(value = selectionReadout) {
        selectionReadout = value;
        const output = byId("selection-readout");
        output.hidden = !value;
        if (!value) return;
        const length = distance => (distance/unitScale()).toFixed(2) + " " + units;
        if (value.objectIndex !== undefined) {
            const index = value.objectIndex;
            if (booleanEngine && !objectVolumes.has(index)) {
                let volume = null;
                const [start,end] = partRanges[index] ?? [0,0];
                if (end > start && end*3 <= solidVertexCount) {
                    try { volume = booleanEngine.solidVolume(sceneTriangles.slice(start,end)); }
                    catch { /* Invalid mesh; keep the volume unavailable. */ }
                }
                objectVolumes.set(index,volume);
            }
            const volume = objectVolumes.get(index);
            const readout = [volume != null ? `Volume ${(volume/unitScale()**3).toFixed(2)} ${units}³` :
                booleanEngine === undefined ? "Calculating volume…" : "Volume unavailable"];
            const bounds = partBounds[index];
            if (bounds) {
                const [width,depth,height] = subtract(bounds.max,bounds.min);
                readout.push("Width " + length(width),"Depth " + length(depth),"Height " + length(height));
            }
            output.textContent = readout.join(" · ");
            return;
        }
        if (value.area !== undefined) {
            output.textContent = `Face area ${(value.area/unitScale()**2).toFixed(2)} ${units}²`;
            return;
        }
        output.textContent = value.diameter ? `Circumference ${length(Math.PI*value.distance)} · Ø ${length(value.distance)}` :
            "Edge length " + length(value.distance);
    }
    const measurementResult = byId("measure-result"), measurementSnap = byId("measure-snap");
    function drawMeasurement(frame,width,height) {
        if (!measurement) {
            measurementResult.setAttribute("hidden","");
            measurementSnap.setAttribute("hidden","");
            return;
        }
        const projectPoint = screenProjector(frame,width,height);
        if (measurement?.pointer && !measurement.pointer.pick) {
            const { position,touch } = measurement.pointer;
            measurement.pointer.pick = pickMeasurementPoint(position,frame,width,height,touch) ?? { kind:"none" };
        }
        const hover = measurement?.pointer?.pick;
        const edge = measurement.edge;
        const from = measurement?.start;
        const to = measurement?.end ?? hover?.point;
        measurementResult.toggleAttribute("hidden",!from);
        const snapped = hover && ["corner","edge","center"].includes(hover.kind);
        measurementSnap.toggleAttribute("hidden",!snapped);
        if (snapped) {
            const [x,y] = projectPoint(hover.point);
            const d = hover.kind === "corner" ? `M${x-5} ${y-5}h10v10h-10Z` :
                hover.kind === "edge" ? `M${x} ${y-5}l5 5 -5 5 -5 -5Z` :
                    `M${x-4} ${y}a4 4 0 1 0 8 0 4 4 0 1 0 -8 0 M${x-7} ${y}h14 M${x} ${y-7}v14`;
            measurementSnap.dataset.kind = hover.kind;
            measurementSnap.setAttribute("d",d);
        }
        if (!from) return;
        const [line,start,end,label,path] = measurementResult.children;
        const [x,y] = projectPoint(from);
        start.setAttribute("cx",x); start.setAttribute("cy",y);
        for (const item of [line,end,label]) item.toggleAttribute("hidden",!to);
        path.toggleAttribute("hidden",!edge?.path);
        if (!to) return;
        const [u,v] = projectPoint(to);
        line.setAttribute("x1",x); line.setAttribute("y1",y);
        line.setAttribute("x2",u); line.setAttribute("y2",v);
        end.setAttribute("cx",u); end.setAttribute("cy",v);
        const [labelX,labelY] = edge?.labelPoint ? projectPoint(edge.labelPoint) : [(x+u)/2,(y+v)/2];
        label.setAttribute("x",labelX); label.setAttribute("y",labelY-10);
        label.textContent = (edge?.diameter ? "Ø " : "") +
            ((edge?.distance ?? Math.hypot(...subtract(to,from)))/unitScale()).toFixed(2) + " " + units;
        if (edge?.path) {
            line.setAttribute("hidden","");
            path.setAttribute("d","M"+edge.path.map(projectPoint).map(point => point.join(" ")).join("L"));
        }
        measurementResult.classList.toggle("preview",!measurement.end);
    }
    const partMenu = byId("part-menu");
    function openPartMenu(event) {
        event.preventDefault();
        for (const button of partMenu.querySelectorAll("[data-part-command]"))
            button.disabled = byId(button.dataset.partCommand).disabled;
        partMenu.hidden = false;
        partMenu.style.left = Math.max(0,Math.min(event.clientX,innerWidth-partMenu.offsetWidth)) + "px";
        partMenu.style.top = Math.max(0,Math.min(event.clientY,innerHeight-partMenu.offsetHeight)) + "px";
        partMenu.querySelector("button:not(:disabled)")?.focus();
    }
    partMenu.onclick = event => {
        const command = event.target.closest("[data-part-command]")?.dataset.partCommand;
        if (!command) return;
        partMenu.hidden = true;
        byId(command).click();
    };
    canvas.oncontextmenu = event => {
        if (meshMode) { event.preventDefault(); return; }
        if (event.pointerType === "touch" || !editor.hidden) return;
        const bounds = canvas.getBoundingClientRect(), scale = viewportScale(bounds.width,bounds.height);
        const hit = pickScenePoint((2*(event.clientX-bounds.left)-bounds.width)/scale,
            (bounds.height-2*(event.clientY-bounds.top))/scale,cameraFrame());
        if (!hit) return;
        if (!selectedParts.has(hit.index)) selectPart(hit.index);
        openPartMenu(event);
    };
    const measurePoints = byId("measure-points");
    const measureHint = "Click an edge for its size, or pick points such as hole centers.";
    byId("measure").onclick = event => {
        measurement = measurement ? null : {};
        setSelectionReadout(null);
        event.currentTarget.setAttribute("aria-pressed",!!measurement);
        measurePoints.hidden = !measurement;
        measurePoints.setAttribute("aria-pressed",false);
        status.textContent = measurement ? measureHint : "Measure closed.";
        redraw();
    };
    measurePoints.onclick = () => {
        const active = measurePoints.getAttribute("aria-pressed") !== "true";
        measurement = {};
        setSelectionReadout(null);
        measurePoints.setAttribute("aria-pressed",active);
        status.textContent = active ? "Pick two points on the model." : measureHint;
        redraw();
    };
    function ensureDrawingKeys() {
        drawings.forEach((drawing,i) => {
            if (!drawing.key) drawings[i] = { ...drawing,key:crypto.randomUUID() };
        });
    }
    function updateSelectionTools() {
        const mode = editor.hidden ? selectionMode : sketchSelectionMode;
        byId("window-select").setAttribute("aria-pressed",mode === "window");
        byId("lasso-select").setAttribute("aria-pressed",mode === "lasso");
        byId("multi-select").hidden = !editor.hidden;
        byId("sketch-selection-actions").hidden = !sketchSelectionMode;
        for (const action of ["move","copy","delete"])
            byId(action+"-sketch-selection").disabled = !sketchSelection.size;
        byId("paste-sketch-selection").disabled = !sketchClipboard;
    }
    function setSketchSelectionMode(mode,paint = true) {
        clearSketchOverlap();
        if (sketchSelectionDrag) stopSketchSelectionDrag();
        sketchSelectionMode = mode;
        if (!mode) sketchSelection.clear();
        viewport.classList.toggle("sketch-select-mode",!!mode);
        if (paint) drawSketch();
        else updateSelectionTools();
    }
    function reportSketchSelection() {
        const count = sketchSelection.size;
        status.textContent = count ? `${count} drawing${count === 1 ? "" : "s"} selected. Drag a selected drawing to move the selection.` :
            sketchSelectionMode === "window" ? "Drag right to enclose drawings or left to select drawings the box crosses." :
                "Drag a loop around or across the drawings you want to select.";
    }
    for (const mode of ["window","lasso"]) byId(mode+"-select").onclick = () => {
        if (editor.hidden) {
            selectionMode = mode;
            updateSelectionTools();
            return;
        }
        if (!sketchSelectionMode && !startDrawing()) return;
        calibration = null;
        setSketchModify(null);
        ensureDrawingKeys();
        setSketchSelectionMode(mode);
        reportSketchSelection();
    };
    byId("multi-select").onclick = event => {
        multiSelectEnabled = !multiSelectEnabled;
        event.currentTarget.setAttribute("aria-pressed",multiSelectEnabled);
    };
    function selectionPolygon(start,end) {
        return [start,[end[0],start[1]],end,[start[0],end[1]]];
    }
    function sketchScreenDrawings() {
        const { a,b,c,d,e,f } = sketchSurface.getScreenCTM();
        const matrix = [a,b,c,d,e,f];
        if (projectedSketchSelection?.matrix.every((value,i) => value === matrix[i]))
            return projectedSketchSelection.items;
        const items = drawings.map(source => {
            const local = source.outline.map(({X,Y}) => [X,Y]);
            const bounds = [Infinity,Infinity,-Infinity,-Infinity];
            const points = local.map(([X,Y]) => {
                const x = X+110, y = 110-Y;
                const position = [a*x+c*y+e,b*x+d*y+f];
                for (let i = 0; i < 2; i++) {
                    bounds[i] = Math.min(bounds[i],position[i]);
                    bounds[i+2] = Math.max(bounds[i+2],position[i]);
                }
                return position;
            });
            return { source,key:source.key,open:source.open,points,local,bounds,edges:pathEdges(points,source.open) };
        });
        projectedSketchSelection = { matrix,items };
        return items;
    }
    function pathEdges(points,open) {
        return points.slice(0,points.length-(open ? 1 : 0)).map((point,i) => [point,points[(i+1)%points.length]]);
    }
    function distanceFromSegment([x,y],[ax,ay],[bx,by]) {
        const dx = bx-ax, dy = by-ay;
        const length = dx*dx+dy*dy;
        const t = length ? Math.max(0,Math.min(1,((x-ax)*dx+(y-ay)*dy)/length)) : 0;
        return Math.hypot(x-ax-t*dx,y-ay-t*dy);
    }
    function selectionContains(point,edges) {
        const [x,y] = point;
        let inside = false;
        for (const [a,b] of edges) {
            if (distanceFromSegment(point,a,b) < 1e-6) return true;
            if ((a[1]>y) !== (b[1]>y) && x < a[0]+(y-a[1])*(b[0]-a[0])/(b[1]-a[1])) inside = !inside;
        }
        return inside;
    }
    function selectionEdgesCross([a,b],[c,d]) {
        const orientation = ([x,y],[u,v],[p,q]) => (u-x)*(q-y)-(v-y)*(p-x);
        if ([0,1].some(i => Math.max(a[i],b[i]) < Math.min(c[i],d[i]) ||
            Math.max(c[i],d[i]) < Math.min(a[i],b[i]))) return false;
        return orientation(a,b,c)*orientation(a,b,d) <= 0 && orientation(c,d,a)*orientation(c,d,b) <= 0;
    }
    function hitSketchSelection(event,items) {
        const point = [event.clientX,event.clientY], tolerance = event.pointerType === "touch" ? 14 : 7;
        const candidates = [];
        let interior = null;
        for (const item of items) {
            const { source,key,local,bounds,edges } = item;
            if (point.some((value,i) => value < bounds[i]-tolerance || value > bounds[i+2]+tolerance)) continue;
            const curve = isSketchCurve(source) || source.shape === "Ellipse" || source.shape === "Slot" || splineShape(source.shape);
            const nearPoints = new Set();
            item.points.forEach((position,i) => {
                const distance = Math.hypot(...subtract(position,point));
                if (distance > tolerance) return;
                const node = sketchTopologyNode(source,i);
                if (node === null) return;
                nearPoints.add(i);
                const number = splineShape(source.shape) ? node/2+1 : node+1;
                candidates.push({ key:`point:${i}`,source,value:key,distance,samples:[local[i]],label:`Point ${number}` });
            });
            let closestCurve = Infinity;
            for (const [i,[a,b]] of edges.entries()) {
                const j = (i+1)%local.length;
                if (nearPoints.has(i) || nearPoints.has(j)) continue;
                const distance = distanceFromSegment(point,a,b);
                if (distance > tolerance) continue;
                if (curve) closestCurve = Math.min(closestCurve,distance);
                else candidates.push({ key:`edge:${i}`,source,value:key,distance,samples:[local[i],local[j]],label:`Edge ${i+1}` });
            }
            if (Number.isFinite(closestCurve) && !nearPoints.size)
                candidates.push({ key:"curve",source,value:key,distance:closestCurve,label:"Curve",
                    samples:source.open ? local : [...local,local[0]] });
            if (!item.open && selectionContains(point,edges)) interior = item.key;
        }
        return sketchOverlapChoice(event,"selection",candidates) ?? interior;
    }
    function beginSketchSelectionDrag(event) {
        plane.focus({ preventScroll:true });
        const start = [event.clientX,event.clientY];
        const items = sketchScreenDrawings();
        const hit = hitSketchSelection(event,items);
        const extend = event.ctrlKey || event.metaKey || event.shiftKey;
        const move = !extend && sketchSelection.has(hit);
        sketchSelectionDrag = { id:event.pointerId,start,path:[start],items,hit,extend,move,
            choosing:event.pointerType === "touch" && sketchOverlap?.scope === "selection",
            origin:move ? geometryPointer(event) : null,moved:false,next:null,error:null };
    }
    function updateSketchSelectionDrag(event) {
        const drag = sketchSelectionDrag;
        const point = [event.clientX,event.clientY];
        if (!drag.moved && Math.hypot(...subtract(point,drag.start)) < 5) return;
        drag.moved = true;
        clearSketchOverlap();
        if (drag.move) {
            if (drag.error) return;
            try { drag.keys ??= movableSketchSelection(); }
            catch (error) { drag.error = error.message; return; }
            try {
                const delta = subtract(geometryPointer(event),drag.origin);
                drag.next = Math.hypot(...delta) < 1e-6 ? drawings : moveSketchSelection(drawings,drag.keys,delta);
                const outlines = byId("sketch-drawings").children;
                drag.next.forEach((drawing,i) => {
                    if (drawing !== drawings[i] || drag.preview?.[i] !== drawings[i])
                        outlines[i].setAttribute("points",svgPoints(drawing.outline.map(({X,Y}) => [X,Y])));
                });
                drag.preview = drag.next;
                plane.classList.add("dragging-selection");
            } catch (error) {
                drag.next = null;
                status.textContent = error.message;
            }
            return;
        }
        if (sketchSelectionMode === "window") drag.path[1] = point;
        else if (Math.hypot(...subtract(point,drag.path.at(-1))) >= 2) drag.path.push(point);
        const polygon = sketchSelectionMode === "window" ? selectionPolygon(drag.start,point) : drag.path;
        const { left,top } = selectionOutline.ownerSVGElement.getBoundingClientRect();
        selectionOutline.setAttribute("points",polygon.map(([x,y]) => `${x-left},${y-top}`).join(" "));
    }
    function selectSketchDrawing(hit,extend) {
        if (extend && hit) {
            if (sketchSelection.has(hit)) sketchSelection.delete(hit);
            else sketchSelection.add(hit);
        } else if (!extend && !sketchSelection.has(hit))
            sketchSelection = new Set(hit ? [hit] : []);
        drawSketch();
        reportSketchSelection();
    }
    function stopSketchSelectionDrag(commit = false) {
        const drag = sketchSelectionDrag;
        sketchSelectionDrag = null;
        selectionOutline.removeAttribute("points");
        plane.classList.remove("dragging-selection");
        if (!commit || drag.moved && drag.move) {
            if (commit && drag.next && drag.next !== drawings) {
                commitRelationEdit(drawings,drag.next,relations);
                reportSketchSelection();
            } else if (drag.preview) drawSketch();
            if (commit && drag.error) status.textContent = drag.error;
            return;
        }
        if (!drag.moved) {
            if (drag.choosing) return;
            clearSketchOverlap();
            selectSketchDrawing(drag.hit,drag.extend);
            return;
        } else {
            const box = sketchSelectionMode === "window";
            const end = drag.path.at(-1);
            const edges = pathEdges(box ? selectionPolygon(drag.start,end) : drag.path,false);
            const enclosure = box && end[0] >= drag.start[0];
            if (!drag.extend) sketchSelection.clear();
            for (const item of drag.items) {
                const inside = point => selectionContains(point,edges);
                const drawingEdges = pathEdges(item.points,item.open);
                const matches = enclosure ? item.points.every(inside) : item.points.some(inside) ||
                    (!item.open && edges.some(([point]) => selectionContains(point,drawingEdges))) ||
                    drawingEdges.some(edge => edges.some(other => selectionEdgesCross(edge,other)));
                if (matches) sketchSelection.add(item.key);
            }
        }
        drawSketch();
        reportSketchSelection();
    }
    function translatedSketchDrawing(drawing,[dx,dy]) {
        const points = drawing.points.map(([x,y]) => [x+dx,y+dy]);
        const outline = drawing.outline.map(({X,Y}) => ({ X:X+dx,Y:Y+dy }));
        if (points.some(point => point.some(value => !Number.isFinite(value) || Math.abs(value) > 5000)) ||
            outline.some(({X,Y}) => Math.abs(X) > 5000 || Math.abs(Y) > 5000))
            throw new Error("Drawings must stay within 5,000 mm of the sketch origin.");
        return { ...drawing,points,outline };
    }
    function movableSketchSelection() {
        const keys = connectedDrawingKeys(new Set(drawings.filter(item => !item.instance && sketchSelection.has(item.key))
            .map(item => item.key)));
        if (drawings.some(item => item.instance && sketchSelection.has(item.key) && !keys.has(item.instance.Source)))
            throw new Error("Select the original drawing along with its linked copies to move them.");
        if (drawings.some(item => keys.has(item.key) && (item.projectionPins?.length ||
            item.rules.some(rule => Number(rule.Kind) === 2))) ||
            relations.some(relation => relation.Kind === "Fix" && sketchRelationActive(relation) && keys.has(relation.A.Drawing)))
            throw new Error("Clear the fixed point, origin constraint, or projection link before moving this selection.");
        return keys;
    }
    function moveSketchSelection(items,keys,delta) {
        return regenerateLinkedDrawings(items.map(item => keys.has(item.key) ? translatedSketchDrawing(item,delta) : item));
    }
    byId("move-sketch-selection").onclick = () => {
        if (!sketchSelection.size || sketchSelectionDrag) return;
        try {
            const keys = movableSketchSelection();
            const answer = promptLengths("Move selected drawings by X, Y (mm)","0, 0");
            if (answer === null) return;
            const delta = answer.split(",").map(value => value ? Number(value) : NaN);
            if (delta.length !== 2 || !delta.every(Number.isFinite)) throw new Error("Enter an X and Y distance.");
            if (delta.some(Boolean)) commitRelationEdit(drawings,moveSketchSelection(drawings,keys,delta),relations);
            reportSketchSelection();
        } catch (error) { status.textContent = error.message; }
    };
    byId("copy-sketch-selection").onclick = () => {
        if (!sketchSelection.size || sketchSelectionDrag) return;
        const items = drawings.filter(item => sketchSelection.has(item.key));
        sketchClipboard = structuredClone({
            items, relations:relations.filter(relation => sketchRelationReferences(relation)
                .every(ref => sketchSelection.has(ref.Drawing))), offset:10
        });
        updateSelectionTools();
        status.textContent = `Copied ${items.length} drawing${items.length === 1 ? "" : "s"}.`;
    };
    byId("paste-sketch-selection").onclick = () => {
        if (!sketchClipboard || sketchSelectionDrag) return;
        const { items,relations:copied,offset } = sketchClipboard;
        try {
            if (drawings.length+items.length > 64 || relations.length+copied.length > 128)
                throw new Error("Pasting would exceed the sketch's drawing or constraint limit.");
            const keys = new Map(items.map(item => [item.key,crypto.randomUUID()]));
            const copies = items.map(item => ({
                ...translatedSketchDrawing(item,[offset,offset]), key:keys.get(item.key), instance:undefined,
                originalProfile:undefined, loopSource:undefined, projectionPins:[],
                rules:item.rules.filter(rule => Number(rule.Kind) !== 2)
            }));
            const newRelations = copied.map(relation => {
                const copy = { ...relation,Id:crypto.randomUUID() };
                for (const field of ["A","B","Axis"]) if (copy[field])
                    copy[field] = { ...copy[field],Drawing:keys.get(copy[field].Drawing) };
                if (copy.Kind === "Fix") copy.Position = copy.Position.map(value => value+offset);
                return copy;
            });
            commitRelationEdit(drawings,[...drawings,...copies],[...relations,...newRelations]);
            sketchClipboard.offset += 10;
            sketchSelection = new Set(keys.values());
            drawSketch();
            reportSketchSelection();
        } catch (error) { status.textContent = error.message; }
    };
    byId("delete-sketch-selection").onclick = () => {
        if (!sketchSelection.size || sketchSelectionDrag) return;
        const removed = new Set(sketchSelection);
        for (let count = 0; count !== removed.size;) {
            count = removed.size;
            for (const item of drawings) if (item.instance &&
                (removed.has(item.instance.Source) || removed.has(item.instance.Axis?.Drawing))) removed.add(item.key);
        }
        const nextRelations = relations.filter(relation => !sketchRelationReferences(relation)
            .some(ref => removed.has(ref.Drawing)));
        commitRelationEdit(drawings,drawings.filter(item => !removed.has(item.key)),nextRelations);
        status.textContent = `Deleted ${removed.size} drawing${removed.size === 1 ? "" : "s"}.`;
    };
    function completeAreaSelection(drag) {
        selectedElements.clear();
        const view = canvas.getBoundingClientRect();
        const projectPoint = screenProjector(cameraFrame(),view.width,view.height);
        const path = drag.path;
        const start = path[0], end = path.at(-1);
        const lasso = drag.mode === "lasso";
        const lower = start.map((value,i) => Math.min(value,end[i]));
        const upper = start.map((value,i) => Math.max(value,end[i]));
        if (!drag.extend) selectedParts.clear();
        else if (!selectedParts.size && selected >= 0) selectedParts.add(selected);
        function encloses([x,y]) {
            let inside = false;
            path.forEach(([a,b],i) => {
                const [c,d] = path[(i+1)%path.length];
                if ((b > y) !== (d > y) && x < a+(c-a)*(y-b)/(d-b)) inside = !inside;
            });
            return inside;
        }
        partBounds.forEach((bounds,index) => {
            if (!bounds || project.Parts[index].Hidden) return;
            const { min,max } = bounds;
            const corners = [min[0],max[0]].flatMap(x => [min[1],max[1]].flatMap(y =>
                [min[2],max[2]].map(z => projectPoint([x,y,z]))));
            const lo = [0,1].map(axis => Math.min(...corners.map(point => point[axis])));
            const hi = [0,1].map(axis => Math.max(...corners.map(point => point[axis])));
            const match = lasso ? selectionPolygon(lo,hi).some(encloses) ||
                path.some(point => point.every((value,i) => value >= lo[i] && value <= hi[i])) :
                end[0] >= start[0] ? lo.every((value,i) => value >= lower[i] && hi[i] <= upper[i]) :
                    lo.every((value,i) => value <= upper[i] && hi[i] >= lower[i]);
            if (match) selectedParts.add(index);
        });
        selected = [...selectedParts].at(-1) ?? -1;
        selectedDrawing = -1;
        selectedDetail = extrudeFace = null;
        showWholeObjectReadout();
        status.textContent = `${selectedParts.size} items selected.`;
        refreshParts();
    }
    canvas.addEventListener("click", event => {
        if (!tapStart || Math.hypot(event.clientX-tapStart[0], event.clientY-tapStart[1]) > 5) return;
        tapStart = null;
        try {
            const bounds = canvas.getBoundingClientRect();
            const fit = viewportScale(bounds.width, bounds.height);
            const x = (2 * (event.clientX - bounds.left) - bounds.width) / fit;
            const y = (bounds.height - 2 * (event.clientY - bounds.top)) / fit;
            const pointer = [event.clientX-bounds.left,event.clientY-bounds.top];
            const touch = event.pointerType === "touch";
            const frame = cameraFrame();
            if (meshMode) {
                selectMeshElement(x,y,pointer,bounds,frame,event);
                return;
            }
            const [right,up,direction] = frame.rows;
            const origin = frame.target.map((value,i) => value+modelRadius *
                (right[i]*x+up[i]*y-(frame.depth+1)*direction[i]));
            const vector = ([X,Y,Z]) => ({ X,Y,Z });
            function pickFace(part) {
                if (!geometryEngine || !part || part.Hidden || part.Kind === "Sketch") return null;
                return JSON.parse(geometryEngine.pickFace(JSON.stringify({
                    Part:part, Origin:vector(origin), Direction:vector(direction)
                })));
            }
            if (measurement) {
                const hit = pickMeasurementPoint(pointer,frame,bounds.width,bounds.height,touch);
                const edge = hit?.edge ? edgeMeasurement(hit) : null;
                const face = hit?.kind === "face" ? pickFace(project.Parts[hit.index]) : null;
                setSelectionReadout(edge ?? (face ? { area:planarFaceArea(face) } : null));
                if (!hit) return;
                if (!measurement.start || measurement.end) {
                    if (edge && !event.shiftKey && measurePoints.getAttribute("aria-pressed") !== "true") {
                        measurement = { start:edge.start,end:edge.end,edge };
                        const size = (edge.distance/unitScale()).toFixed(2) + " " + units;
                        status.textContent = edge.diameter ? "Diameter " + size : "Edge length " + size;
                    } else {
                        measurement = { start:hit.point };
                        status.textContent = "Pick the second point.";
                    }
                }
                else {
                    measurement.end = hit.point;
                    const offsets = subtract(measurement.end,measurement.start);
                    status.textContent = `${(Math.hypot(...offsets)/unitScale()).toFixed(2)} ${units} · ΔX ${shownLength(offsets[0],2)} · ΔY ${shownLength(offsets[1],2)} · ΔZ ${shownLength(offsets[2],2)}`;
                }
                redraw();
                return;
            }
            const hitEdge = !pickingFace && extrudePanel.hidden && !featureDialog.open ?
                pickMeasurementPoint(pointer,frame,bounds.width,bounds.height,touch,true) : null;
            setSelectionReadout(hitEdge ? edgeMeasurement(hitEdge) : null);
            if (!pickingFace) {
                if (!extrudePanel.hidden) {
                    const region = extrudeRegionAt(x,y,frame);
                    if (region) {
                        toggleExtrudeRegion(region.index,region.profileIndex);
                        return;
                    }
                }
                const hit = pickScenePoint(x,y,frame);
                const index = hit?.index ?? -1;
                if (!extrudePanel.hidden && (index < 0 || project.Parts[index]?.Kind === "Sketch")) return;
                const drawing = index < 0 ? -1 : drawingRanges[index]?.findIndex(([start,end]) =>
                    hit.i >= start && hit.i < end) ?? -1;
                if (event.ctrlKey || event.metaKey || multiSelectEnabled) {
                    if (drawing >= 0) toggleElement(index,drawing,null);
                    else {
                        const part = project.Parts[index], face = pickFace(part);
                        if (face) toggleElement(index,-1,extrudePanel.hidden ?
                            pickDetail({ ...face,Owner:part },pointer[0],pointer[1],bounds) :
                            { kind:"Face",face,edges:worldFaceEdges(face) });
                        else if (index >= 0) selectPart(index,-1,true);
                    }
                    return;
                }
                selectedElements.clear();
                extrudeFace = selectedDetail = null;
                byId("extrude-error").textContent = "";
                selected = index;
                selectedDrawing = drawing;
                if (event.detail === 2 && selected >= 0 && extrudePanel.hidden && !featureDialog.open) {
                    selectPart(selected,selectedDrawing);
                    return;
                }
                selectedParts.clear();
                refreshParts();
                if (selected < 0 || project.Parts[selected].Kind === "Sketch") return;
            }
            if (!geometryEngine) {
                if (!extrudePanel.hidden || pickingFace) throw new Error("Face picking requires the advanced geometry engine.");
                if (!hitEdge) showWholeObjectReadout();
                return;
            }
            let face = null;
            const targets = pickingFace ? project.Parts : [project.Parts[selected]];
            for (const part of targets) {
                const hit = pickFace(part);
                if (hit && (!face || hit.Distance < face.Distance)) face = { ...hit, Owner: part };
            }
            if (!pickingFace) {
                if (extrudePanel.hidden) {
                    if (face) {
                        selectedDetail = pickDetail(face,event.clientX-bounds.left,event.clientY-bounds.top,bounds);
                        if (!hitEdge && selectedDetail.kind === "Face") setSelectionReadout({ area:planarFaceArea(face) });
                        status.textContent = `${selectedDetail.kind} selected · ${project.Parts[selected].Name}`;
                        redraw();
                    } else if (!hitEdge) showWholeObjectReadout();
                    return;
                }
                if (!face) throw new Error("Select a planar face or a closed sketch.");
                extrudeFace = faceExtrusionSource(face, project.Parts[selected]);
                selectedDetail = { kind:"Face",face,edges:worldFaceEdges(face) };
                updateExtrudeTarget();
                return;
            }
            if (!face) { status.textContent = "Choose a visible planar face."; return; }
            beginSketch("XY",face);
        } catch (error) {
            (extrudePanel.hidden ? status : byId("extrude-error")).textContent = error.message;
        }
    });
    canvas.addEventListener("pointermove",event => {
        if (!event.isPrimary || event.buttons) return;
        if (!extrudePanel.hidden) {
            extrudePointer = panEnabled || spaceHeld ? null : [event.clientX,event.clientY];
            redraw();
        }
        if (!measurement) return;
        const bounds = canvas.getBoundingClientRect();
        measurement.pointer = { position:[event.clientX-bounds.left,event.clientY-bounds.top], touch:event.pointerType === "touch" };
        redraw();
    });
    canvas.addEventListener("pointerleave",() => {
        if (extrudePointer) { extrudePointer = null; redraw(); }
        if (!measurement?.pointer) return;
        measurement.pointer = null;
        redraw();
    });
    canvas.addEventListener("pointerdown",() => {
        if (extrudePointer) { extrudePointer = null; redraw(); }
        if (!measurement?.pointer) return;
        measurement.pointer = null;
        redraw();
    });
    function orbit(dx, dy) {
        yaw += dx * 0.012;
        pitch = Math.max(-Math.PI / 2, Math.min(Math.PI / 2, pitch + dy * 0.012));
        if (!editor.hidden && Math.abs(pitch) < 0.035) pitch = (Math.sign(pitch) || 1) * 0.035;
        redraw();
    }
    function pan(dx,dy,from = cameraPan) {
        const scale = viewportScale(canvas.clientWidth,canvas.clientHeight) / (2 * modelRadius);
        if (!scale) return;
        const [right,up] = cameraFrame().rows;
        cameraPan = from.map((value,i) => value + (-dx*right[i] + dy*up[i]) / scale);
        redraw();
    }
    function touchPair() {
        const touches = [...pointers.values()].filter(pointer => pointer.touch);
        if (touches.length !== 2) return null;
        const [a,b] = touches.map(pointer => pointer.last);
        const [dx,dy] = subtract(b,a);
        return { center: a.map((value,i) => (value+b[i])/2), span: Math.hypot(dx,dy), angle: Math.atan2(dy,dx) };
    }
    const scrollPreference = byId("viewport-scroll");
    try {
        const preference = localStorage.getItem("layercad.viewportScroll");
        if (["pan","zoom"].includes(preference)) scrollPreference.value = preference;
    } catch { /* Browser storage is optional. */ }
    scrollPreference.onchange = () => {
        try { localStorage.setItem("layercad.viewportScroll",scrollPreference.value); }
        catch { /* The current session can still use the setting. */ }
    };
    function handleViewportScroll(event) {
        event.preventDefault();
        const mode = event.deltaMode;
        const unit = mode === 1 ? 16 : mode === 2 ? canvas.clientHeight : 1;
        const x = event.deltaX * unit, y = event.deltaY * unit;
        // Browsers report trackpad scrolling and mouse wheel ticks through the same event.
        const fineScroll = mode === 0 && (x !== 0 || Math.abs(y) < 40 || !Number.isInteger(y));
        if (!event.ctrlKey && (scrollPreference.value === "pan" || scrollPreference.value === "auto" && fineScroll)) {
            pan(-x,-y);
        } else if (y) {
            scaleBy(Math.exp(-y * 0.001));
        }
    }
    const viewport = byId("viewport");
    const panButton = byId("pan-view");
    function updatePanControls() {
        viewport.classList.toggle("pan-ready", panEnabled || spaceHeld);
        panButton.setAttribute("aria-pressed", panEnabled);
    }
    panButton.onclick = () => { panEnabled = !panEnabled; updatePanControls(); };
    document.addEventListener("keydown", event => {
        if (event.code !== "Space" || event.defaultPrevented ||
            event.target.closest("input, textarea, select, [contenteditable], dialog")) return;
        if (event.target.closest("button, summary, [role=button]") && !viewport.matches(":hover")) return;
        event.preventDefault();
        if (spaceHeld) return;
        spaceHeld = true;
        updatePanControls();
    });
    function releaseSpace() {
        if (!spaceHeld) return;
        spaceHeld = false;
        updatePanControls();
    }
    document.addEventListener("keyup", event => { if (event.code === "Space") releaseSpace(); });
    window.addEventListener("blur", releaseSpace);
    for (const surface of [canvas, plane]) {
        surface.addEventListener("pointerdown", event => {
            if (![0,1].includes(event.button)) return;
            surface.setPointerCapture(event.pointerId);
            const primaryPan = event.button === 0 && (panEnabled || spaceHeld);
            const selectByDrag = surface === canvas && editor.hidden && !meshMode && !primaryPan && !measurement &&
                !pickingFace && extrudePanel.hidden && !featureDialog.open && event.button === 0 &&
                (event.pointerType !== "touch" || selectionMode === "lasso");
            const navigate = primaryPan || event.button === 1 || event.pointerType === "touch" && !selectByDrag &&
                geometryDrag?.id !== event.pointerId && sketchSelectionDrag?.id !== event.pointerId;
            if (primaryPan || event.button === 1) event.preventDefault();
            const start = [event.clientX,event.clientY];
            pointers.set(event.pointerId, { start, last: start, orbit: navigate, moved: primaryPan, primaryPan,
                touch: event.pointerType === "touch", middle: event.button === 1, selectByDrag });
            tapStart = pointers.size === 1 && event.button === 0 && !primaryPan ? start : null;
            if (surface === canvas && meshBrush) {
                if (pointers.size > 1) {
                    endMeshStroke(true);
                    showMeshBrushCursor(null);
                } else if (tapStart && !event.altKey) {
                    tapStart = null;
                    beginMeshStroke(event);
                }
            }
            if (pointers.size > 1) for (const pointer of pointers.values()) pointer.moved = pointer.multi = true;
            const pair = touchPair();
            touchGesture = pair ? { ...pair, roll, zoom, pan: cameraPan } : null;
        });
        surface.addEventListener("pointermove", event => {
            const pointer = pointers.get(event.pointerId);
            if (!pointer) return;
            if (meshStroke?.id === event.pointerId) return;
            const next = [event.clientX,event.clientY];
            const delta = next.map((coordinate,i) => coordinate - pointer.last[i]);
            pointer.last = next;
            if (pointer.selectByDrag && !pointer.multi && event.buttons & 1 &&
                Math.hypot(...subtract(next,pointer.start)) > 5) {
                const bounds = canvas.getBoundingClientRect();
                const offset = [bounds.left,bounds.top];
                if (areaSelection?.id !== event.pointerId) {
                    const start = subtract(pointer.start,offset);
                    const fit = viewportScale(bounds.width,bounds.height);
                    if (pickScenePoint((2*start[0]-bounds.width)/fit,(bounds.height-2*start[1])/fit,cameraFrame())) {
                        pointer.selectByDrag = false;
                        tapStart = null;
                        return;
                    }
                    areaSelection = { id:event.pointerId,path:[start], mode:selectionMode,
                        extend:event.ctrlKey || event.metaKey || event.shiftKey };
                }
                const path = areaSelection.path, local = subtract(next,offset);
                if (areaSelection.mode === "window") path[1] = local;
                else if (Math.hypot(...subtract(local,path.at(-1))) >= 2) path.push(local);
                const polygon = areaSelection.mode === "window" ? selectionPolygon(path[0],path[1]) : path;
                byId("selection-overlay").firstElementChild.setAttribute("points",polygon.map(point => point.join(",")).join(" "));
                tapStart = null;
                return;
            }
            if (Math.hypot(...next.map((coordinate,i) => coordinate - pointer.start[i])) > 5 && pointer.orbit) {
                pointer.moved = true;
                tapStart = null;
            }
            if (pointers.size === 1 && pointer.orbit && !pointer.multi && (pointer.moved || !pointer.touch)) {
                if (pointer.primaryPan || pointer.middle && event.ctrlKey) pan(...delta);
                else orbit(...delta);
            } else if (pointer.touch && touchGesture) {
                const pair = touchPair();
                if (!pair) return;
                zoom = Math.max(0.15,Math.min(20,touchGesture.zoom * (touchGesture.span ? pair.span/touchGesture.span : 1)));
                const twist = touchGesture.span >= 8 && pair.span >= 8 ? pair.angle-touchGesture.angle : 0;
                const c = Math.cos(twist), s = Math.sin(twist);
                roll = (touchGesture.roll + twist) % (2*Math.PI);
                const bounds = canvas.getBoundingClientRect();
                const center = [bounds.left+bounds.width/2,bounds.top+bounds.height/2];
                const ratio = zoom / touchGesture.zoom;
                const [x,y] = subtract(touchGesture.center,center);
                const rotated = [c*x-s*y,s*x+c*y];
                const shift = pair.center.map((value,i) => value-center[i]-ratio*rotated[i]);
                pan(...shift,touchGesture.pan);
            }
        });
        for (const type of ["pointerup", "pointercancel", "lostpointercapture"])
            surface.addEventListener(type, event => {
                if (meshStroke?.id === event.pointerId) {
                    if (type === "pointerup" && (!meshStroke.painted || meshStroke.last !== meshStroke.pointer))
                        paintMeshStroke();
                    endMeshStroke(type !== "pointerup");
                    if (event.pointerType === "touch") showMeshBrushCursor(null);
                }
                if (areaSelection?.id === event.pointerId) {
                    if (type === "pointerup") completeAreaSelection(areaSelection);
                    areaSelection = null;
                    byId("selection-overlay").firstElementChild.removeAttribute("points");
                }
                if (pointers.delete(event.pointerId)) touchGesture = null;
            });
    }
    viewport.addEventListener("wheel", event => {
        if (event.target.closest("#view, #sketch-plane, #plane-targets")) handleViewportScroll(event);
    }, { passive: false });
    document.addEventListener("pointerdown", event => {
        if (!partMenu.contains(event.target)) partMenu.hidden = true;
        if (event.isPrimary) dropdownDismissalPointer = null;
        for (const popover of document.querySelectorAll("details[open] > .tool-popover")) {
            const dropdown = popover.parentElement;
            if (dropdown.contains(event.target)) continue;
            dropdown.open = false;
            if (event.isPrimary && event.button === 0 && plane.contains(event.target))
                dropdownDismissalPointer = event.pointerId;
        }
    }, { capture: true });
    document.addEventListener("contextmenu", event => {
        if (event.target.closest("#drawing-centers, #hole-handle, .popup-title") ||
            event.pointerType === "touch" && event.target.closest("#view, #sketch-plane"))
            event.preventDefault();
    });
    const unitsChoice = byId("display-units");
    function changeDisplayUnits(next) {
        if (next === units) return;
        const inputs = ["height","build-extrude-distance","plane-offset","vertex-x","vertex-y",
            "feature-amount","feature-chamfer","feature-pitch","feature-depth","inline-dimension","hole-depth","hole-seat-diameter",
            "sketch-corner-size"];
        if (byId("hole-type").value !== "Countersink") inputs.push("hole-seat-size");
        const previous = units, factor = unitScale();
        units = next;
        if (meshOperation.value === "Move") {
            for (const input of meshFields) {
                if (Number.isFinite(input.valueAsNumber)) writeLength(input,input.valueAsNumber*factor);
            }
            byId("mesh-unit").textContent = units;
            if (meshMode && !meshBrush) updateMeshDraft();
        }
        for (const id of inputs) {
            const input = byId(id);
            const value = input.valueAsNumber;
            if (Number.isFinite(value)) writeLength(input,value*factor);
            for (const range of ["min","max"]) if (input[range]) input[range] = input[range]*factor/unitScale();
        }
        for (const label of document.querySelectorAll("label")) {
            for (const node of label.childNodes) if (node.nodeType === Node.TEXT_NODE)
                node.textContent = node.textContent.replace("(" + previous + ")", "(" + units + ")");
        }
        const featureLabel = byId("feature-amount-label").firstElementChild;
        featureLabel.textContent = featureLabel.textContent.replace(previous,units);
        const cornerLabel = byId("sketch-corner-label");
        cornerLabel.textContent = cornerLabel.textContent.replace(`(${previous})`,`(${units})`);
        inlineDimension.setAttribute("aria-label","Sketch dimension in " + (units === "in" ? "inches" : "millimeters"));
        setSelectionReadout();
        uploadPlate();
        if (!editor.hidden) drawSketch();
        if (featureDialog.open) updateFeaturePreview();
        else updateExtrudePreview();
        redraw();
    }
    unitsChoice.onchange = () => {
        changeDisplayUnits(unitsChoice.value);
        try { localStorage.setItem("layercad.displayUnits",units); } catch {}
    };
    try {
        if (localStorage.getItem("layercad.displayUnits") === "in") {
            unitsChoice.value = "in";
            changeDisplayUnits("in");
        }
    } catch {}
    new ResizeObserver(redraw).observe(canvas);
    uploadPlate();
    fit();
    refreshParts();
}
