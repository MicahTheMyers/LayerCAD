"use strict";

const sketchExpressionUnits = new Map([
    ["mm",[1,"length"]],["cm",[10,"length"]],["m",[1000,"length"]],["in",[25.4,"length"]],
    ["deg",[1,"angle"]],["°",[1,"angle"]],["rad",[180/Math.PI,"angle"]]
]);
const sketchNumberToken = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/;
const sketchIdentifier = /^[A-Za-z_][A-Za-z0-9_]{0,47}$/;

function editSketchFormulaNames(source,replace) {
    const tokens = new RegExp(sketchNumberToken.source.slice(1)+"|[A-Za-z_][A-Za-z0-9_]*","g");
    return source.replace(tokens,token => sketchIdentifier.test(token) && !sketchExpressionUnits.has(token) ?
        replace(token) ?? token : token);
}

function evaluateSketchExpression(source,lookup) {
    if (typeof source !== "string" || !source.trim() || source.length > 256)
        throw new Error("Enter a formula of 1–256 characters.");
    const tokens = [];
    let rest = source.trim().replace(/^=\s*/,"");
    while (rest) {
        const token = rest.match(sketchNumberToken)?.[0] ??
            rest.match(/^[A-Za-z_][A-Za-z0-9_]*|^[()+*/°-]/)?.[0];
        if (!token) throw new Error(`Unexpected character “${rest[0]}”.`);
        tokens.push(token);
        rest = rest.slice(token.length).trimStart();
    }
    let index = 0;
    function operand() {
        const token = tokens[index++];
        if (token === "+" || token === "-") {
            const item = operand();
            return { ...item,value:token === "-" ? -item.value : item.value };
        }
        if (token === "(") {
            const item = expression(0);
            if (tokens[index++] !== ")") throw new Error("Close the parentheses in this formula.");
            return item;
        }
        if (token && sketchNumberToken.test(token)) {
            const unit = sketchExpressionUnits.get(tokens[index]);
            if (unit) index++;
            return { value:Number(token)*(unit?.[0] ?? 1),kind:unit?.[1] ?? "scalar" };
        }
        if (token && sketchIdentifier.test(token) && !sketchExpressionUnits.has(token)) return lookup(token);
        throw new Error("Enter a number, parameter name, or parenthesized formula.");
    }
    const precedence = { "+":1,"-":1,"*":2,"/":2 };
    function expression(minimum) {
        let left = operand();
        while ((precedence[tokens[index]] ?? -1) >= minimum) {
            const operator = tokens[index++], right = expression(precedence[operator]+1);
            if (operator === "+" || operator === "-") {
                if (left.kind !== right.kind) throw new Error("Addition and subtraction require matching units.");
                left = { kind:left.kind,value:left.value+(operator === "+" ? right.value : -right.value) };
            } else if (operator === "*") {
                if (left.kind !== "scalar" && right.kind !== "scalar")
                    throw new Error("Multiply a dimension by a unitless value.");
                left = { kind:left.kind === "scalar" ? right.kind : left.kind,value:left.value*right.value };
            } else {
                if (right.value === 0) throw new Error("Division by zero.");
                if (right.kind !== "scalar" && left.kind !== right.kind)
                    throw new Error("Divide by a unitless value or by a value with matching units.");
                left = { kind:right.kind === "scalar" ? left.kind : "scalar",value:left.value/right.value };
            }
            if (!Number.isFinite(left.value)) throw new Error("This formula gives a non-finite value.");
        }
        return left;
    }
    const result = expression(0);
    if (index !== tokens.length) throw new Error("Use an operator between values.");
    if (!Number.isFinite(result.value)) throw new Error("This formula gives a non-finite value.");
    return result;
}

function evaluateSketchParameters(parameters = []) {
    if (!Array.isArray(parameters) || parameters.length > 64) throw new Error("A project can contain up to 64 named parameters.");
    const definitions = new Map(), values = new Map(), visiting = new Set();
    for (const parameter of parameters) {
        const { Name,Formula } = parameter ?? {};
        if (sketchExpressionUnits.has(Name)) throw new Error(`“${Name}” is reserved for a unit.`);
        if (!sketchIdentifier.test(Name ?? ""))
            throw new Error("Use a parameter name with letters, numbers, and underscores, starting with a letter or underscore.");
        if (definitions.has(Name)) throw new Error(`Parameter “${Name}” is defined twice.`);
        definitions.set(Name,Formula);
    }
    function resolve(name) {
        if (values.has(name)) return values.get(name);
        if (!definitions.has(name)) throw new Error(`Unknown parameter “${name}”.`);
        if (visiting.has(name)) throw new Error(`Circular formula involving “${name}”.`);
        visiting.add(name);
        try {
            const value = evaluateSketchExpression(definitions.get(name),resolve);
            values.set(name,value);
            return value;
        } catch (error) { throw new Error(`${name}: ${error.message}`); }
        finally { visiting.delete(name); }
    }
    for (const name of definitions.keys()) resolve(name);
    return values;
}

function sketchFormulaDimension(formula,kind,units,parameters) {
    const value = evaluateSketchExpression(formula,name => {
        if (!parameters.has(name)) throw new Error(`Unknown parameter “${name}”.`);
        return parameters.get(name);
    });
    const expected = kind === "Angle" ? "angle" : "length";
    if (value.kind !== "scalar" && value.kind !== expected)
        throw new Error(expected === "angle" ? "This dimension needs an angle." : "This dimension needs a length.");
    const resolved = value.value*(value.kind === "scalar" && expected === "length" && units === "in" ? 25.4 : 1);
    const allowsZero = sketchDimensionAxis(kind) >= 0;
    if (expected === "angle" ? resolved < 0 || resolved > 180 : resolved < 0 || resolved > 10000 || !allowsZero && resolved === 0)
        throw new Error(expected === "angle" ? "Enter an angle from 0° to 180°." : allowsZero ?
            "Enter a distance from 0 to 10,000 mm." : "Enter a length greater than zero and at most 10,000 mm.");
    return resolved;
}

function extrudeProfile(profile, height) {
    if (profile.length < 3 || !Number.isFinite(height) || height <= 0 || height > 10000)
        throw new Error("Place at least three points and enter a height between 0 and 10,000 mm.");
    const cross = (a,b,c) => (b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0]);
    const area = profile.reduce((sum, a, i) => {
        const b = profile[(i+1)%profile.length];
        return sum + a[0]*b[1]-b[0]*a[1];
    }, 0);
    const invalid = () => new Error("Draw a simple outline with no crossing edges or overlapping points.");
    if (!area || new Set(profile.map(p => p.join(","))).size !== profile.length) throw invalid();
    const loop = area > 0 ? profile : [...profile].reverse();
    for (let i=0; i<loop.length; i++) {
        const a=loop[i], b=loop[(i+1)%loop.length];
        for (let j=i+2; j<loop.length; j++) {
            if (i===0 && j===loop.length-1) continue;
            const c=loop[j], d=loop[(j+1)%loop.length];
            const overlaps = [0,1].every(k => Math.max(Math.min(a[k],b[k]),Math.min(c[k],d[k])) <=
                Math.min(Math.max(a[k],b[k]),Math.max(c[k],d[k])));
            if (overlaps && cross(a,b,c)*cross(a,b,d)<=0 && cross(c,d,a)*cross(c,d,b)<=0) throw invalid();
        }
    }
    const base=loop.map(([x,y])=>[x,y,0]), top=loop.map(([x,y])=>[x,y,height]);
    const remaining=loop.map((_,i)=>i), triangles=[];
    function cap(a,b,c) {
        triangles.push([base[c],base[b],base[a]],[top[a],top[b],top[c]]);
    }
    while (remaining.length>3) {
        const ear=remaining.findIndex((b,i)=>{
            const a=remaining.at(i-1), c=remaining[(i+1)%remaining.length];
            return cross(loop[a],loop[b],loop[c])>0 && !remaining.some(p=>p!==a && p!==b && p!==c &&
                cross(loop[a],loop[b],loop[p])>=0 && cross(loop[b],loop[c],loop[p])>=0 &&
                cross(loop[c],loop[a],loop[p])>=0);
        });
        if (ear<0) throw invalid();
        cap(remaining.at(ear-1),remaining[ear],remaining[(ear+1)%remaining.length]);
        remaining.splice(ear,1);
    }
    if (cross(...remaining.map(i=>loop[i]))<=0) throw invalid();
    cap(...remaining);
    for (let a=0;a<loop.length;a++) {
        const b=(a+1)%loop.length;
        triangles.push([base[a],base[b],top[b]],[base[a],top[b],top[a]]);
    }
    return triangles;
}

function binaryStl(triangles,origin = [0,0,0],start = 0,end = triangles.length) {
    const bytes = new ArrayBuffer(84+50*(end-start)), view = new DataView(bytes);
    view.setUint32(80,end-start,true);
    for (let i = start, offset = 84; i < end; i++, offset += 50) {
        const [a,b,c] = triangles[i];
        const x = b[0]-a[0], y = b[1]-a[1], z = b[2]-a[2];
        const u = c[0]-a[0], v = c[1]-a[1], w = c[2]-a[2];
        const normal = [y*w-z*v,z*u-x*w,x*v-y*u];
        const length = Math.hypot(...normal) || 1;
        for (let axis = 0; axis < 3; axis++) {
            view.setFloat32(offset+axis*4,normal[axis]/length,true);
            view.setFloat32(offset+12+axis*4,a[axis]-origin[axis],true);
            view.setFloat32(offset+24+axis*4,b[axis]-origin[axis],true);
            view.setFloat32(offset+36+axis*4,c[axis]-origin[axis],true);
        }
    }
    return bytes;
}

function sketchCurveCenter([a,b,c]) {
    if (!c) return a;
    const x = b[0]-a[0], y = b[1]-a[1], u = c[0]-a[0], v = c[1]-a[1];
    const divisor = 2*(x*v-y*u), first = x*x+y*y, second = u*u+v*v;
    return [a[0]+(first*v-second*y)/divisor,a[1]+(second*x-first*u)/divisor];
}

const sketchRelationReferences = ({ A,B,Axis }) => [A,B,Axis].filter(Boolean);
const sketchRelationActive = relation => !relation.Reference && !relation.Suppressed;

const sketchDimensionKinds = ["Distance","Horizontal Distance","Vertical Distance","Length","Angle","Radius","Diameter","Chamfer Setback"];
const sketchDimensionAxis = kind => kind === "Horizontal Distance" ? 0 : kind === "Vertical Distance" ? 1 : -1;
const isSketchDimension = ({ Kind }) => sketchDimensionKinds.includes(Kind);
const hasGeneratedDimensionEdges = ({ shape }) => ["Hexagon","Three-point rectangle"].includes(shape);
const sketchDimensionVertices = drawing => hasGeneratedDimensionEdges(drawing) ?
    shapeProfile(drawing.shape,drawing.points) : drawing.points;
const sketchScalarAngle = (u,v) => Math.atan2(u[0]*v[1]-u[1]*v[0],u[0]*v[0]+u[1]*v[1]);
const sketchDelta = (a,b) => [b[0]-a[0],b[1]-a[1]];
const sketchReferencePoint = (ref,drawing) => ref.Center ? sketchCurveCenter(drawing.points) :
    ref.ProfilePoint !== undefined ? sketchDimensionVertices(drawing)[ref.ProfilePoint] : drawing.points[ref.Point];
const sketchReferenceControls = (ref,drawing) => ref.Center || ref.ProfilePoint !== undefined ?
    drawing.points : [sketchReferencePoint(ref,drawing)];
function sketchReferenceSegment(drawing,{ Edge }) {
    const points = sketchDimensionVertices(drawing);
    return [points[Edge],points[(Edge+1)%points.length]];
}
function sketchChamferLegs(drawings,A,B) {
    return [A,B].map(ref => {
        const drawing = drawings.get(ref.Drawing);
        if (drawing.shape === "Arc")
            return { ref,drawing,contact:drawing.points[ref.Point],far:drawing.points[1-ref.Point],segment:drawing.points };
        const segment = sketchReferenceSegment(drawing,ref);
        const atStart = ref.Point === ref.Edge;
        return { ref,segment,contact:segment[atStart ? 0 : 1],far:segment[atStart ? 1 : 0] };
    });
}
function sketchChamferCorner(legs,sense) {
    const [a,b] = legs;
    if (a.drawing && b.drawing) {
        const supports = legs.flatMap(({ drawing,contact }) => {
            const center = sketchCurveCenter(drawing.points);
            return [center,Math.hypot(...sketchDelta(center,contact))];
        });
        const intersections = sketchCircleIntersections(...supports);
        return intersections.length === 2 ? intersections[sense === 1 ? 0 : 1] : null;
    }
    if (b.drawing) {
        const center = sketchCurveCenter(b.drawing.points);
        const radius = Math.hypot(...sketchDelta(center,b.contact));
        const direction = sketchDelta(a.contact,a.far), length = Math.hypot(...direction);
        if (!(length > 1e-8)) return null;
        const unit = direction.map(value => value/length), offset = sketchDelta(a.contact,center);
        const height2 = radius**2-sketchCross2(unit,offset)**2;
        if (!(height2 > 0)) return null;
        const along = offset[0]*unit[0]+offset[1]*unit[1]+sense*Math.sqrt(height2);
        return a.contact.map((value,i) => value+along*unit[i]);
    }
    const hit = sketchLineIntersection(a.contact,a.far,b.contact,b.far);
    return hit && sketchMix(a.contact,a.far,hit[0]);
}

function sketchDimensionGeometry(drawings,{ Kind,A,B,Sense }) {
    const first = drawings.get(A.Drawing), second = B && drawings.get(B.Drawing);
    const edge = sketchReferenceSegment;
    const edgeControls = (drawing,ref) => hasGeneratedDimensionEdges(drawing) ? drawing.points : edge(drawing,ref);
    if (Kind === "Chamfer Setback") {
        const legs = sketchChamferLegs(drawings,A,B);
        const guides = () => {
            const vertex = sketchChamferCorner(legs,Sense);
            return vertex ? legs.map(({ contact }) => [vertex,contact]) : [];
        };
        const measures = () => guides().map((pair,i) => {
            const { drawing,ref } = legs[i];
            return drawing ? sketchArcRun(drawing.points,ref.Point,...pair).length : Math.hypot(...sketchDelta(...pair));
        });
        const controls = legs.flatMap(({ drawing,ref }) => drawing?.points ?? edgeControls(drawings.get(ref.Drawing),ref));
        return { controls,guides,measures,
            measure:() => measures()[0] ?? NaN };
    }
    if (Kind === "Angle") {
        const guides = () => [edge(first,A),edge(second,B)];
        return { controls:[...edgeControls(first,A),...edgeControls(second,B)], guides, measure:() =>
            sketchScalarAngle(...guides().map(pair => sketchDelta(...pair)))*180/Math.PI };
    }
    const radial = Kind === "Radius" || Kind === "Diameter";
    const axis = sketchDimensionAxis(Kind);
    const guides = radial ? () => {
        const points = first.points, center = sketchCurveCenter(points), rim = points[points.length === 2 ? 1 : 0];
        return [[Kind === "Radius" ? center : [2*center[0]-rim[0],2*center[1]-rim[1]],rim]];
    } : Kind === "Length" ? () => [edge(first,A)] :
        () => [[sketchReferencePoint(A,first),sketchReferencePoint(B,second)]];
    const controls = radial ? first.points : Kind === "Length" ? edgeControls(first,A) :
        [...sketchReferenceControls(A,first),...sketchReferenceControls(B,second)];
    return { controls, guides, measure:() => {
        const delta = sketchDelta(...guides()[0]);
        return axis < 0 ? Math.hypot(...delta) : delta[axis];
    } };
}

function sketchConstraintRows(drawings,relations,pinned = new Set()) {
    const byKey = new Map(drawings.map(drawing => [drawing.key,drawing]));
    const find = ({ Drawing }) => byKey.get(Drawing);
    const point = ref => find(ref).points[ref.Point];
    const edge = ref => {
        const drawing = find(ref);
        return [drawing.points[ref.Edge],drawing.points[(ref.Edge+1)%drawing.points.length]];
    };
    const length = ([a,b]) => Math.hypot(b[0]-a[0],b[1]-a[1]);
    const radius = points => length([sketchCurveCenter(points),points[points.length === 2 ? 1 : 0]]);
    const vector = ([a,b]) => [b[0]-a[0],b[1]-a[1]];
    const dot = ([x,y],[u,v]) => x*u+y*v;
    const cross = ([x,y],[u,v]) => x*v-y*u;
    const rows = [];
    function row(points,value,movable = points,boundary = false) {
        rows.push({ value,boundary,points:[...new Set(points)],movable:[...new Set(movable)].filter(point => !pinned.has(point)) });
    }
    function join(a,b) {
        for (const axis of [0,1]) row([a,b],() => a[axis]-b[axis]);
    }
    function vertexRule(points,{ Vertex,Kind }) {
        const a = points[Vertex], b = points[(Vertex+1)%points.length];
        if (Number(Kind) === 2) {
            for (const axis of [0,1]) row([a],() => a[axis]);
        } else {
            const axis = Number(Kind) === 0 ? 1 : 0;
            row([a,b],() => a[axis]-b[axis]);
        }
    }
    for (const relation of relations) {
        if (!sketchRelationActive(relation)) continue;
        const { Kind,A,B,Axis,Position,Rule,Value,Sense } = relation;
        if (isSketchDimension(relation)) {
            const { controls,measure,measures } = sketchDimensionGeometry(byKey,relation);
            if (Kind === "Chamfer Setback") {
                for (const side of [0,1]) row(controls,() => (measures()[side] ?? NaN)-Value);
                continue;
            }
            const radial = Kind === "Radius" || Kind === "Diameter";
            const movable = radial && find(A).shape === "Circle" && !pinned.has(controls[1]) ?
                controls.slice(1) : controls;
            row(controls,() => {
                if (sketchDimensionAxis(Kind) >= 0) return measure()-Sense*Value;
                if (Kind !== "Angle") return measure()-Value;
                const delta = (measure()-Sense*Value)*Math.PI/180;
                return Math.atan2(Math.sin(delta),Math.cos(delta));
            },movable);
        }
        if (Kind === "VertexRule") vertexRule(find(A).points,Rule);
        if (Kind === "Coincident") join(point(A),point(B));
        if (Kind === "Midpoint" || Kind === "PointOnCurve") {
            const source = find(A), target = find(B);
            const controls = B.Edge === undefined || hasGeneratedDimensionEdges(target) ? target.points : edge(B);
            const involved = [...sketchReferenceControls(A,source),...controls];
            const contact = () => {
                const p = sketchReferencePoint(A,source);
                const hit = Kind === "Midpoint" ? { foot:sketchMix(...sketchReferenceSegment(target,B),.5) } :
                    sketchCurveContact(target,B,p);
                return { p,...hit };
            };
            for (const axis of [0,1]) row(involved,() => {
                const { p,foot } = contact();
                return p[axis]-foot[axis];
            });
            if (Kind === "PointOnCurve" && (B.Edge !== undefined || target.open))
                row(involved,() => contact().outside,involved,true);
        }
        if (Kind === "Fix") {
            const a = point(A);
            for (const axis of [0,1]) row([a],() => a[axis]-Position[axis]);
        }
        if (Kind === "Equal") {
            const first = A.Edge === undefined ? find(A).points : edge(A);
            const second = B.Edge === undefined ? find(B).points : edge(B);
            const measure = A.Edge === undefined ? radius : length;
            const controls = points => measure === radius && points.length === 2 && !pinned.has(points[1]) ?
                points.slice(1) : points;
            row([...first,...second],() => measure(first)-measure(second),[...controls(first),...controls(second)]);
        }
        if (Kind === "Parallel" || Kind === "Perpendicular") {
            const first = edge(A), second = edge(B);
            const alignment = () => {
                const u = vector(first), v = vector(second);
                return Kind === "Parallel" ? [dot(u,v),cross(u,v)] : [cross(u,v),-dot(u,v)];
            };
            const [x,y] = alignment();
            const sign = x < 0 || x === 0 && y < 0 ? -1 : 1;
            row([...first,...second],() => {
                const [x,y] = alignment();
                if (!(length(first) > 1e-8 && length(second) > 1e-8)) return NaN;
                return Math.atan2(sign*y,sign*x);
            });
        }
        if (Kind === "Concentric") {
            const first = find(A).points, second = find(B).points;
            for (const axis of [0,1]) row([...first,...second],() =>
                sketchCurveCenter(first)[axis]-sketchCurveCenter(second)[axis]);
        }
        if (Kind === "Symmetry") {
            const a = point(A), b = point(B), axis = edge(Axis);
            for (const i of [0,1]) row([a,b,...axis],() => {
                const u = vector(axis), relative = vector([axis[0],a]);
                return a[i]+b[i]-2*(axis[0][i]+u[i]*dot(relative,u)/dot(u,u));
            });
        }
        if (Kind === "Tangent") {
            const tangent = ref => {
                const drawing = find(ref), anchor = point(ref);
                if (ref.Edge !== undefined) return { points:edge(ref),vector:() => vector(edge(ref)) };
                if (drawing.shape === "Spline") {
                    const handle = drawing.points[ref.Point+1];
                    return { points:[anchor,handle],vector:() => vector([anchor,handle]) };
                }
                return { points:drawing.points,vector:() => {
                    const [x,y] = vector([sketchCurveCenter(drawing.points),anchor]);
                    return [-y,x];
                } };
            };
            const a = tangent(A), b = tangent(B);
            const direction = dot(a.vector(),b.vector()) < 0 ? -1 : 1;
            const arcToLine = A.Edge !== undefined && find(B).shape === "Arc" ? a :
                B.Edge !== undefined && find(A).shape === "Arc" ? b : null;
            join(point(A),point(B));
            row([...a.points,...b.points],() => {
                const first = a.vector(), second = b.vector();
                if (Math.hypot(...first) < 1e-7 || Math.hypot(...second) < 1e-7) return NaN;
                if (arcToLine) return cross(first,second)/Math.hypot(...arcToLine.vector());
                return Math.atan2(direction*cross(first,second),direction*dot(first,second));
            });
        }
    }
    for (const drawing of drawings) {
        const { points,locks,rules } = drawing;
        if (drawing.axisAligned && points.length === 4) for (let i = 0; i < 4; i++) {
            const a = points[i], b = points[(i+1)%4], axis = i%2 === 0 ? 1 : 0;
            row([a,b],() => a[axis]-b[axis]);
        }
        for (const rule of rules) vertexRule(points,rule);
        locks?.Values.forEach((value,axis) => {
            if (!value) return;
            if (["Line","Open path","Polygon"].includes(locks.Tool)) {
                const pair = points.slice(axis,axis+2);
                row(pair,() => length(pair)-value);
            } else if (["Circle","Hexagon"].includes(locks.Tool) && drawing.shape === locks.Tool) {
                row(points,() => (locks.Tool === "Circle" ? 2 : 1)*length(points)-value);
            } else {
                row(points,() => {
                    const values = points.map(point => point[axis]);
                    return Math.max(...values)-Math.min(...values)-value;
                });
            }
        });
    }
    return rows;
}

function constraintDerivative(point,axis,value) {
    const original = point[axis], step = 1e-5;
    point[axis] = original+step;
    const plus = value();
    point[axis] = original-step;
    const minus = value();
    point[axis] = original;
    return (plus-minus)/(2*step);
}

function solveSketchRelations(drawings,relations,pin = null) {
    relations = relations.filter(sketchRelationActive);
    const involved = new Set(relations.flatMap(relation => sketchRelationReferences(relation).map(ref => ref.Drawing)));
    const next = drawings.map(drawing => involved.has(drawing.key) ?
        { ...drawing, points:drawing.points.map(point => point.slice()) } : drawing);
    const driven = Array.isArray(pin) ? pin : pin ? [pin] : [];
    const pinned = new Set(driven.flatMap(({drawing,point}) => {
        const points = next.find(item => item.key === drawing)?.points ?? [];
        return point === undefined ? points : points.slice(point,point+1);
    }));
    for (const { Kind,A,Position } of relations) {
        if (Kind !== "Fix") continue;
        const point = next.find(drawing => drawing.key === A.Drawing).points[A.Point];
        if (pinned.has(point)) continue;
        [point[0],point[1]] = Position;
        pinned.add(point);
    }
    const rows = sketchConstraintRows(next.filter(drawing => involved.has(drawing.key)),relations,pinned);
    const tolerance = 1e-8;
    const satisfies = () => rows.every(row => Math.abs(row.value()) <= tolerance);
    let lastError = Infinity;
    for (let pass = 0; pass < 720 && !satisfies(); pass++) {
        if (pass > 0 && pass%60 === 0) {
            const error = rows.reduce((largest,row) => Math.max(largest,Math.abs(row.value())),0);
            // Split spans add joins to the solve. Give a converging sketch time to settle.
            if (pass >= 240 && !(error < lastError*.9)) break;
            lastError = error;
        }
        for (const { value,movable } of rows) {
            const residual = value();
            if (!Number.isFinite(residual)) throw new Error("The constraint would collapse a line or flatten an arc.");
            if (Math.abs(residual) <= tolerance || !movable.length) continue;
            const variables = movable.flatMap(point => [[point,0],[point,1]]);
            const gradient = variables.map(([point,axis]) => constraintDerivative(point,axis,value));
            const norm = gradient.reduce((sum,derivative) => sum+derivative*derivative,0);
            if (!(norm > 1e-14 && Number.isFinite(norm))) continue;
            const step = Math.max(-10,Math.min(10,residual/norm));
            variables.forEach(([point,axis],index) => { point[axis] -= step*gradient[index]; });
        }
    }
    if (!satisfies()) throw new Error("These constraints or locked dimensions conflict with the requested change.");
    const controlledRims = new Set(relations.flatMap(relation => sketchRelationReferences(relation)
        .filter(ref => ["Equal","Radius","Diameter"].includes(relation.Kind) || ref.Point === 1 ||
            relation.Kind === "PointOnCurve" && ref === relation.B)
        .map(ref => ref.Drawing)));
    next.forEach((drawing,i) => {
        if (drawing === drawings[i] || drawing.shape !== "Circle" || drawing.locks || drawing.rules.length ||
            controlledRims.has(drawing.key) || pinned.has(drawing.points[1])) return;
        // Moving a free center should translate the rim with it instead of changing the radius.
        const [oldCenter,oldRim] = drawings[i].points;
        const [center,rim] = drawing.points;
        for (const axis of [0,1]) rim[axis] = center[axis]+oldRim[axis]-oldCenter[axis];
    });
    return next;
}

function analyzeSketchFreedom(drawings,relations,includeGeometry = false) {
    drawings = drawings.map(drawing => ({ ...drawing,points:drawing.points.map(point => point.slice()) }));
    const columns = new Map();
    let degrees = 0;
    // Some controls position construction points without changing the resulting curve.
    const extraControls = { Circle:1,Arc:1,Slot:1,"Three-point rectangle":1,"Three-point circle":3 };
    for (const { points,shape } of drawings) {
        for (const point of points) columns.set(point,2*columns.size);
        degrees += 2*points.length-(extraControls[shape] ?? 0);
    }
    const pivots = new Map();
    const threshold = 1e-6;
    function reduce(row) {
        for (;;) {
            let first, pivot;
            for (const [index,value] of row) {
                const entry = pivots.get(index);
                if (Math.abs(value) >= threshold && entry && (!pivot || entry.order < pivot.order)) {
                    first = index;
                    pivot = entry;
                }
            }
            if (!pivot) return row;
            const factor = row.get(first);
            for (const [column,value] of pivot.row) row.set(column,(row.get(column) ?? 0)-factor*value);
            row.delete(first);
        }
    }
    for (const { value,points,boundary } of sketchConstraintRows(drawings,relations)) {
        if (boundary && value() <= 1e-8) continue;
        const row = new Map();
        let magnitude = 0;
        for (const point of points) for (const axis of [0,1]) {
            const derivative = constraintDerivative(point,axis,value);
            if (!Number.isFinite(derivative)) return null;
            row.set(columns.get(point)+axis,derivative);
            magnitude = Math.max(magnitude,Math.abs(derivative));
        }
        if (!magnitude) continue;
        for (const [index,coefficient] of row) row.set(index,coefficient/magnitude);
        reduce(row);
        let pivot, coefficient = threshold;
        for (const [index,value] of row) if (Math.abs(value) > Math.abs(coefficient)) {
            pivot = index;
            coefficient = value;
        }
        if (pivot !== undefined) pivots.set(pivot,{ order:pivots.size,row:new Map([...row]
            .filter(([,value]) => Math.abs(value) >= threshold)
            .map(([index,value]) => [index,value/coefficient])) });
    }
    degrees = Math.max(0,degrees-pivots.size);
    if (!includeGeometry) return degrees;
    const free = row => degrees > 0 && [...reduce(row).values()].some(value => Math.abs(value) > threshold);
    const pointFree = point => [0,1].some(axis => free(new Map([[columns.get(point)+axis,1]])));
    function measure(controls,positions) {
        const values = positions().flat();
        const changes = values.map(() => new Map());
        if (degrees > 0) for (const point of controls) for (const axis of [0,1]) {
            const value = point[axis], step = 1e-5;
            point[axis] = value+step;
            const plus = positions().flat();
            point[axis] = value-step;
            const minus = positions().flat();
            point[axis] = value;
            for (let i = 0; i < values.length; i++) changes[i].set(columns.get(point)+axis,(plus[i]-minus[i])/(2*step));
        }
        const movable = changes.map(free);
        return values.map((_,i) => i).filter(i => i%2 === 0).map(i => ({
            position:values.slice(i,i+2),movable:movable[i] || movable[i+1]
        }));
    }
    const geometry = drawings.map(({ shape,points,open }) => {
        const straight = ["Polygon","Line","Open path"].includes(shape);
        const polygon = ["Rectangle","Triangle","Hexagon","Three-point rectangle"].includes(shape);
        if (straight || polygon) {
            const vertices = straight ? points.map(position => ({ position,movable:pointFree(position) })) :
                measure(points,() => shapeProfile(shape,points));
            return { open,vertices,path:vertices.map(vertex => vertex.position) };
        }
        const path = shapeProfile(shape,points);
        if (splineShape(shape)) {
            const vertices = [], handles = [];
            for (let i = 0; i < points.length; i += 2) {
                const anchor = points[i], handle = points[i+1];
                vertices.push({ position:anchor,movable:pointFree(anchor),control:i });
                if (!open || i+2 < points.length)
                    handles.push({ position:handle,movable:pointFree(handle),control:i+1,anchor });
                if (!open || i > 0) {
                    const [reflect] = measure([anchor,handle],() => [anchor.map((value,k) => 2*value-handle[k])]);
                    handles.push({ ...reflect,control:i+1,reflected:true,anchor });
                }
            }
            return { open,vertices,handles,path,movable:vertices.some(point => point.movable) ||
                points.some((point,i) => i%2 && pointFree(point)) };
        }
        if (["Circle","Three-point circle","Arc"].includes(shape)) {
            const arc = shape === "Arc";
            const circle = measure(points,() => {
                const center = sketchCurveCenter(points);
                const rim = points[shape === "Circle" ? 1 : 0];
                return [center,[Math.hypot(rim[0]-center[0],rim[1]-center[1]),0]];
            });
            const vertices = arc ? points.slice(0,2).map(position => ({ position,movable:pointFree(position) })) : circle.slice(0,1);
            return { open,vertices,path,movable:[...vertices,...circle].some(value => value.movable) };
        }
        return { open,vertices:points.filter((_,i) => shape !== "Slot" || i < 2)
            .map(position => ({ position,movable:pointFree(position) })),path,
            movable:measure(points,() => shapeProfile(shape,points)).some(vertex => vertex.movable) };
    });
    return { degrees,geometry };
}

function sketchDegreesOfFreedom(drawings,relations) {
    return analyzeSketchFreedom(drawings,relations);
}

function sketchDragPosition(drawing,handle) {
    const { shape,points } = drawing;
    if (splineShape(shape)) {
        if (handle.vertex !== undefined) {
            const control = points[handle.vertex];
            return handle.reflected ? control.map((value,i) => 2*points[handle.vertex-1][i]-value) : control;
        }
        const steps = splineSteps(shape,points);
        return splineAt(points,Math.floor(handle.edge/steps),(handle.edge%steps+handle.fraction)/steps);
    }
    const curve = ["Circle","Three-point circle","Arc"].includes(shape);
    if (curve && handle.vertex === 0 && shape !== "Arc") return sketchCurveCenter(points);
    if (handle.anchor) {
        const center = sketchCurveCenter(points);
        const radiusPoint = points[shape === "Circle" ? 1 : 0];
        const radius = Math.hypot(radiusPoint[0]-center[0],radiusPoint[1]-center[1]);
        let angle = handle.anchor.angle;
        if (shape === "Arc") {
            const [start,sweep] = sketchArcAngles(points,center);
            angle = start+sweep*handle.anchor.fraction;
        }
        return [center[0]+radius*Math.cos(angle),center[1]+radius*Math.sin(angle)];
    }
    const useControls = handle.vertex !== undefined && ["Arc","Ellipse","Slot"].includes(shape);
    const outline = ["Polygon","Line","Open path"].includes(shape) || useControls ?
        points : shapeProfile(shape,points);
    if (handle.vertex !== undefined) return outline[handle.vertex];
    const a = outline[handle.edge], b = outline[(handle.edge+1)%outline.length];
    return a.map((value,i) => value+(b[i]-value)*handle.fraction);
}

function sketchArcAngles(points,center) {
    const angular = ([x,y]) => Math.atan2(y-center[1],x-center[0]);
    const start = angular(points[0]), turn = Math.PI*2;
    const end = (angular(points[1])-start+turn)%turn;
    const via = (angular(points[2])-start+turn)%turn;
    return [start,via <= end ? end : end-turn];
}

function sketchArcRun(points,endpoint,from,to) {
    const center = sketchCurveCenter(points), radius = Math.hypot(...sketchDelta(center,points[0]));
    const direction = Math.sign(sketchArcAngles(points,center)[1])*(endpoint === 0 ? 1 : -1);
    const angle = point => Math.atan2(point[1]-center[1],point[0]-center[0]);
    const initial = angle(from), turn = 2*Math.PI;
    const delta = direction*(angle(to)-initial);
    const length = radius*((delta%turn+turn)%turn);
    return { length,at:distance => {
        const t = initial+direction*distance/radius;
        return [center[0]+radius*Math.cos(t),center[1]+radius*Math.sin(t)];
    } };
}

function moveSketchArcEndpoint(points,endpoint,contact) {
    const run = sketchArcRun(points,endpoint,contact,points[1-endpoint]);
    const via = sketchArcRun(points,endpoint,contact,points[2]).length;
    const result = points.slice();
    result[endpoint] = contact;
    if (via <= 1e-7 || via >= run.length-1e-7) result[2] = run.at(run.length/2);
    return result;
}

function sketchDragAnchor(drawing,contact) {
    if (!["Circle","Three-point circle","Arc"].includes(drawing.shape)) return null;
    const center = sketchCurveCenter(drawing.points);
    const angle = Math.atan2(contact[1]-center[1],contact[0]-center[0]);
    if (drawing.shape !== "Arc") return { angle };
    const [start,sweep] = sketchArcAngles(drawing.points,center);
    const direction = Math.sign(sweep), turn = Math.PI*2;
    const fraction = ((direction*(angle-start)+turn)%turn)/Math.abs(sweep);
    return { fraction:Math.max(0,Math.min(1,fraction)) };
}

function projectSketchDrag(drawings,relations,key,handle,target,valid) {
    relations = relations.filter(sketchRelationActive);
    const involved = new Set([key]);
    for (let size = 0; size !== involved.size;) {
        size = involved.size;
        for (const relation of relations) {
            const refs = sketchRelationReferences(relation);
            if (refs.some(ref => involved.has(ref.Drawing))) for (const ref of refs) involved.add(ref.Drawing);
        }
    }
    const scope = drawings.filter(drawing => involved.has(drawing.key)).map(drawing => ({
        ...drawing,points:drawing.points.map(point => point.slice())
    }));
    const relevant = relations.filter(relation => involved.has(relation.A.Drawing));
    const driver = scope.find(drawing => drawing.key === key);
    const start = sketchDragPosition(driver,handle);
    const move = target.map((value,i) => value-start[i]);
    const controls = scope.flatMap(drawing => drawing.points);
    const columns = new Map(controls.map((point,i) => [point,2*i]));
    const rows = sketchConstraintRows(scope,relevant);
    if (splineShape(driver.shape) && handle.vertex%2 === 1) {
        const anchor = driver.points[handle.vertex-1], position = anchor.slice();
        for (const axis of [0,1]) rows.push({ points:[anchor],value:() => anchor[axis]-position[axis] });
    }
    const tolerance = 1e-8;
    const snapshot = () => controls.map(point => point.slice());
    const restore = state => controls.forEach((point,i) => { [point[0],point[1]] = state[i]; });
    const multiply = (a,b) => {
        let sum = 0;
        for (const [index,value] of a) sum += value*(b.get(index) ?? 0);
        return sum;
    };
    function addScaled(a,b,scale) {
        for (const [index,value] of b) {
            const combined = (a.get(index) ?? 0)+value*scale;
            if (Math.abs(combined) > 1e-10) a.set(index,combined);
            else a.delete(index);
        }
    }
    function gradient(points,value) {
        const result = new Map();
        for (const point of points) for (const axis of [0,1]) {
            const derivative = constraintDerivative(point,axis,value);
            if (!Number.isFinite(derivative)) throw new Error("Sketch drag is singular.");
            if (Math.abs(derivative) > 1e-10) result.set(columns.get(point)+axis,derivative);
        }
        return result;
    }
    function linearize() {
        const basis = [];
        for (const { points,value,boundary } of rows) {
            if (boundary && value() <= tolerance) continue;
            const vector = gradient(points,value);
            let rhs = -value();
            if (!Number.isFinite(rhs)) throw new Error("Sketch drag is singular.");
            for (const normal of basis) {
                const factor = multiply(vector,normal.vector);
                if (!factor) continue;
                addScaled(vector,normal.vector,-factor);
                rhs -= factor*normal.rhs;
            }
            const norm = Math.sqrt(multiply(vector,vector));
            if (norm < 1e-7) continue;
            for (const [index,value] of vector) vector.set(index,value/norm);
            basis.push({ vector,rhs:rhs/norm });
        }
        return basis;
    }
    function apply(vector,scale = 1) {
        for (const [index,value] of vector) controls[Math.floor(index/2)][index%2] += value*scale;
    }
    function compatible() {
        return rows.every(row => Math.abs(row.value()) <= tolerance);
    }
    function restoreConstraints() {
        for (let pass = 0; pass < 8 && !compatible(); pass++) {
            const step = new Map();
            for (const { vector,rhs } of linearize()) addScaled(step,vector,rhs);
            apply(step);
        }
        return compatible();
    }
    const originals = snapshot();
    let accepted = originals, best = Math.hypot(...move);
    const deadline = performance.now()+24;
    // A free edge of a standalone straight segment translates as a unit.
    if (!rows.length && splineShape(driver.shape) && handle.vertex !== undefined && handle.vertex%2 === 0) {
        for (const point of driver.points.slice(handle.vertex,handle.vertex+2))
            move.forEach((value,i) => { point[i] += value; });
        if (valid(scope)) accepted = snapshot();
    } else if (!rows.length && handle.edge !== undefined && ["Line","Open path"].includes(driver.shape) && driver.points.length === 2) {
        driver.points.forEach(point => move.forEach((value,i) => { point[i] += value; }));
        if (valid(scope)) accepted = snapshot();
    } else for (let iteration = 0; iteration < 12 && best > 1e-5; iteration++) {
        if (iteration && performance.now() >= deadline) break;
        const position = sketchDragPosition(driver,handle);
        const normals = linearize();
        const tangent = [0,1].map(axis => {
            const vector = gradient(driver.points,() => sketchDragPosition(driver,handle)[axis]);
            for (const normal of normals) addScaled(vector,normal.vector,-multiply(vector,normal.vector));
            return vector;
        });
        const [x,y] = tangent;
        const xx = multiply(x,x), yy = multiply(y,y), xy = multiply(x,y), trace = xx+yy;
        if (trace < 1e-12) break;
        const det = xx*yy-xy*xy, [dx,dy] = target.map((value,i) => value-position[i]);
        const weights = det > trace*trace*1e-8 ? [(yy*dx-xy*dy)/det,(xx*dy-xy*dx)/det] :
            [(xx*dx+xy*dy)/(trace*trace),(xy*dx+yy*dy)/(trace*trace)];
        const step = new Map();
        addScaled(step,x,weights[0]);
        addScaled(step,y,weights[1]);
        const magnitude = Math.sqrt(multiply(step,step));
        if (magnitude < 1e-8) break;
        let improved = false;
        for (let scale = Math.min(1,12/magnitude), trial = 0; trial < 5; trial++, scale /= 2) {
            restore(accepted);
            apply(step,scale);
            let next;
            try {
                if (!restoreConstraints()) continue;
                next = sketchDragPosition(driver,handle);
            } catch { continue; }
            const distance = Math.hypot(next[0]-target[0],next[1]-target[1]);
            if (!(distance < best-1e-7) || !valid(scope)) continue;
            best = distance;
            accepted = snapshot();
            improved = true;
            break;
        }
        restore(accepted);
        if (!improved) break;
    }
    restore(accepted);
    if (accepted === originals) return drawings;
    const updates = new Map(scope.map(drawing => [drawing.key,drawing]));
    return drawings.map(drawing => updates.get(drawing.key) ?? drawing);
}

function findSketchConflict(drawings,relations,attempted,accepts) {
    relations = relations.filter(sketchRelationActive);
    const connected = new Set(sketchRelationReferences(attempted).map(ref => ref.Drawing));
    for (let size = 0; size !== connected.size;) {
        size = connected.size;
        for (const relation of relations) {
            const refs = sketchRelationReferences(relation);
            if (refs.some(ref => connected.has(ref.Drawing))) for (const ref of refs) connected.add(ref.Drawing);
        }
    }
    const candidates = relations.filter(relation =>
        sketchRelationReferences(relation).some(ref => connected.has(ref.Drawing))).map(relation => ({ relation }));
    for (const drawing of drawings) if (connected.has(drawing.key)) {
        drawing.rules.forEach(rule => candidates.push({ drawing:drawing.key,rule }));
        drawing.locks?.Values.forEach((value,axis) => {
            if (value && !(attempted.A.Drawing === drawing.key && attempted.ProtectedLock === axis))
                candidates.push({ drawing:drawing.key,axis,tool:drawing.locks.Tool });
        });
    }
    const retained = new Set(candidates);
    let trials = 0, complete = true;
    const deadline = performance.now()+75;
    function fails(active) {
        trials++;
        const disabled = new Set(candidates.filter(candidate => !active.has(candidate)));
        const excluded = new Set([...disabled].map(candidate => candidate.relation));
        const items = drawings.map(drawing => {
            const removed = [...disabled].filter(candidate => candidate.drawing === drawing.key);
            if (!removed.length) return drawing;
            const rules = drawing.rules.filter(rule => !removed.some(candidate => candidate.rule === rule));
            const locks = drawing.locks && { ...drawing.locks,Values:drawing.locks.Values.map((value,axis) =>
                removed.some(candidate => candidate.axis === axis) ? null : value) };
            return { ...drawing,rules,locks };
        });
        return !accepts(items,[...relations.filter(relation => !excluded.has(relation)),attempted]);
    }
    if (!candidates.length || fails(new Set())) return { items:[],complete:true };
    function reduce(group) {
        if (trials >= 24 || performance.now() >= deadline) { complete = false; return; }
        const trial = new Set(retained);
        for (const candidate of group) trial.delete(candidate);
        if (fails(trial)) {
            for (const candidate of group) retained.delete(candidate);
        } else if (group.length > 1) {
            const half = Math.ceil(group.length/2);
            reduce(group.slice(0,half));
            reduce(group.slice(half));
        }
    }
    reduce(candidates);
    return { items:[...retained],complete };
}

const splineShape = shape => shape === "Spline" || shape === "Closed spline";

// Store each knot with its outgoing handle. Its incoming handle is the reflection across the knot.
function splineControls(knots,closed = false) {
    return knots.flatMap((point,i) => {
        const previous = knots[i-1] ?? (closed ? knots.at(-1) : point);
        const next = knots[i+1] ?? (closed ? knots[0] : point);
        const end = !closed && (i === 0 || i === knots.length-1);
        return [point,point.map((value,axis) => value+(next[axis]-previous[axis])/(end ? 3 : 6))];
    });
}

function splineSteps(shape,points) {
    const closed = shape === "Closed spline", spans = points.length/2-(closed ? 0 : 1);
    return Math.min(24,Math.floor((closed ? 256 : 255)/spans));
}

function splineAt(points,span,t) {
    const first = span*2, next = (first+2)%points.length;
    const a = points[first], b = points[first+1], d = points[next], h = points[next+1];
    const s = 1-t;
    return a.map((value,i) => s**3*value+3*s*s*t*b[i]+3*s*t*t*(2*d[i]-h[i])+t**3*d[i]);
}

function sketchCurveContact(drawing,ref,point) {
    const along = (origin,direction) => {
        const length = Math.hypot(...direction);
        const unit = direction.map(value => value/length);
        const offset = sketchDelta(origin,point);
        const position = offset[0]*unit[0]+offset[1]*unit[1];
        return { foot:origin.map((value,i) => value+position*unit[i]),position,length };
    };
    if (ref.Edge !== undefined) {
        const [a,b] = sketchReferenceSegment(drawing,ref);
        const { foot,position,length } = along(a,sketchDelta(a,b));
        return { foot,outside:Math.max(0,-position,position-length) };
    }
    const foot = closestSketchCurvePoint(drawing,point);
    if (!drawing.open) return { foot,outside:0 };
    const { points,shape } = drawing;
    const end = shape === "Arc" ? 1 : points.length-2;
    if (foot !== points[0] && foot !== points[end]) return { foot,outside:0 };
    // Use the endpoint tangent for the normal equation and enforce the end separately.
    // This leaves the inward direction available when dragging a point already at the end.
    let tangent;
    if (shape === "Arc") {
        const [x,y] = sketchDelta(sketchCurveCenter(points),foot);
        tangent = [-y,x];
    } else {
        const index = foot === points[0] ? 0 : end;
        tangent = sketchDelta(foot,points[index+1]);
        if (Math.hypot(...tangent) < 1e-8) tangent = sketchDelta(foot,points[index === 0 ? 2 : end-2]);
    }
    const projected = along(foot,tangent);
    return { foot:projected.foot,outside:Math.abs(projected.position) };
}

function closestSketchCurvePoint(drawing,point) {
    const { points,shape } = drawing;
    const distance = ([x,y]) => (x-point[0])**2+(y-point[1])**2;
    if (!splineShape(shape)) {
        const center = sketchCurveCenter(points);
        const rim = shape === "Circle" ? points[1] : points[0];
        const radius = Math.hypot(...sketchDelta(center,rim)), delta = sketchDelta(center,point);
        const length = Math.hypot(...delta);
        if (!length) return rim;
        const hit = center.map((value,i) => value+delta[i]*radius/length);
        if (shape !== "Arc") return hit;
        const [start,sweep] = sketchArcAngles(points,center), turn = 2*Math.PI;
        const angle = ((Math.sign(sweep)*(Math.atan2(delta[1],delta[0])-start))%turn+turn)%turn;
        return angle <= Math.abs(sweep) ? hit : distance(points[0]) <= distance(points[1]) ? points[0] : points[1];
    }
    let nearest = points[0], best = distance(nearest);
    const consider = sample => {
        const score = distance(sample);
        if (score < best) { best = score; nearest = sample; }
    };
    const spans = points.length/2-Number(drawing.open);
    for (let i = 0; i < spans; i++) {
        const next = (i*2+2)%points.length;
        const [a,b] = points.slice(i*2,i*2+2), d = points[next];
        const c = d.map((value,j) => 2*value-points[next+1][j]);
        const derivative = t => {
            const s = 1-t, position = splineAt(points,i,t);
            return position.reduce((sum,value,j) => sum+(value-point[j])*
                (s*s*(b[j]-a[j])+2*s*t*(c[j]-b[j])+t*t*(d[j]-c[j])),0);
        };
        consider(d);
        let previous = derivative(0);
        // Bracket local distance minima, then refine on the original cubic rather than its display segments.
        const samples = 16;
        for (let j = 1; j <= samples; j++) {
            const at = j/samples, value = derivative(at);
            if (previous <= 0 && value >= 0) {
                let left = (j-1)/samples, right = at;
                for (let k = 0; k < 34; k++) {
                    const middle = (left+right)/2;
                    if (derivative(middle) < 0) left = middle;
                    else right = middle;
                }
                consider(splineAt(points,i,(left+right)/2));
            }
            previous = value;
        }
    }
    return nearest;
}

function shapeProfile(shape, points) {
    if (shape === "Polygon") return points;
    if (splineShape(shape)) {
        const closed = shape === "Closed spline";
        if (points.length%2 || points.length < (closed ? 6 : 4))
            throw new Error(closed ? "Place at least three points to close the spline." : "Place at least two spline points.");
        const spans = points.length/2-(closed ? 0 : 1), steps = splineSteps(shape,points);
        return Array.from({ length:spans*steps+Number(!closed) },(_,i) =>
            i === spans*steps ? points.at(-2) : splineAt(points,Math.floor(i/steps),(i%steps)/steps));
    }
    if (["Arc","Three-point circle","Three-point rectangle","Slot"].includes(shape)) {
        if (points.length !== 3) throw new Error("Place three points to define the shape.");
        const [a,b,c] = points;
        const [x,y] = b.map((value,i) => value-a[i]), [u,v] = c.map((value,i) => value-a[i]);
        const length = Math.hypot(x,y), turn = x*v-y*u;
        if (length < .01 || Math.abs(turn)/length < .01)
            throw new Error("Choose three points that do not lie on a straight line.");
        const heading = Math.atan2(y,x), height = turn/length;
        const at = (center,radius,angle) => [center[0]+radius*Math.cos(angle),center[1]+radius*Math.sin(angle)];
        if (shape === "Three-point rectangle") {
            const offset = [-y*height/length,x*height/length];
            return [a,b,b.map((value,i) => value+offset[i]),a.map((value,i) => value+offset[i])];
        }
        if (shape === "Slot") {
            const half = (center,offset) => Array.from({length:49},(_,i) =>
                at(center,Math.abs(height),heading+offset+i*Math.PI/48));
            return [...half(b,-Math.PI/2),...half(a,Math.PI/2)];
        }
        const center = sketchCurveCenter(points);
        const radius = Math.hypot(a[0]-center[0],a[1]-center[1]);
        const angle = ([px,py]) => Math.atan2(py-center[1],px-center[0]);
        const full = Math.PI*2, start = angle(a);
        if (shape === "Three-point circle") return Array.from({length:96},(_,i) => at(center,radius,start+full*i/96));
        const end = (angle(b)-start+full)%full, via = (angle(c)-start+full)%full;
        const middle = via <= end ? via : via-full, sweep = via <= end ? end : end-full;
        const sample = (first,last,from,to) => {
            const steps = Math.max(1,Math.ceil(Math.abs(to-from)*96/full));
            return [first,...Array.from({length:steps-1},(_,i) =>
                at(center,radius,start+from+(to-from)*(i+1)/steps)),last];
        };
        return [...sample(a,c,0,middle).slice(0,-1),...sample(c,b,middle,sweep)];
    }
    if (points.length !== 2) throw new Error("Place two points to define the shape.");
    const [[x,y],[u,v]] = points;
    if (shape === "Rectangle") return [[x,y],[u,y],[u,v],[x,v]];
    if (shape === "Triangle") return [[x,y],[u,y],[(x+u)/2,v]];
    if (shape === "Ellipse") return Array.from({ length:96 },(_,i) => {
        const angle = i*Math.PI/48;
        return [(x+u)/2+Math.abs(u-x)/2*Math.cos(angle),(y+v)/2+Math.abs(v-y)/2*Math.sin(angle)];
    });
    const radius = Math.hypot(u-x,v-y);
    const count = shape === "Hexagon" ? 6 : 96;
    const rotation = shape === "Hexagon" ? Math.atan2(v-y,u-x) : 0;
    return Array.from({ length: count }, (_, i) => {
        const angle = rotation + i * 2*Math.PI/count;
        return [x + radius * Math.cos(angle), y + radius * Math.sin(angle)];
    });
}

const sketchMix = (a,b,t) => a.map((value,i) => value+(b[i]-value)*t);
const sketchCross2 = ([x,y],[u,v]) => x*v-y*u;

// A sampled edge locates the intersection. Refinement uses the original curve on each side.
function sketchEditCurve(drawing) {
    const outline = drawing.outline.map(({X,Y}) => [X,Y]);
    const count = outline.length-Number(drawing.open);
    if (splineShape(drawing.shape)) {
        const spans = drawing.points.length/2-Number(drawing.open);
        const steps = splineSteps(drawing.shape,drawing.points);
        return { outline,count,end:spans,station:(i,t) => (i+t)/steps, at:t => {
            const span = Math.max(0,Math.min(spans-1,Math.floor(t)));
            return splineAt(drawing.points,span,t-span);
        } };
    }
    if (["Arc","Circle","Three-point circle"].includes(drawing.shape)) {
        const center = sketchCurveCenter(drawing.points), radius = Math.hypot(...sketchDelta(center,outline[0]));
        const angle = point => Math.atan2(point[1]-center[1],point[0]-center[0]);
        const start = angle(outline[0]), stations = [0];
        for (let i = 0; i < count; i++) {
            const delta = angle(outline[(i+1)%outline.length])-angle(outline[i]);
            stations.push(stations[i]+Math.atan2(Math.sin(delta),Math.cos(delta)));
        }
        const sweep = stations.at(-1);
        return { outline,count,end:1,station:(i,t) => ((1-t)*stations[i]+t*stations[i+1])/sweep,
            at:t => [center[0]+radius*Math.cos(start+t*sweep),center[1]+radius*Math.sin(start+t*sweep)] };
    }
    return { outline,count,end:count,station:(i,t) => i+t,at:t => {
        const i = Math.max(0,Math.min(count-1,Math.floor(t)));
        return sketchMix(outline[i],outline[(i+1)%outline.length],t-i);
    } };
}

function sketchLineIntersection(a,b,c,d) {
    const u = sketchDelta(a,b), v = sketchDelta(c,d), offset = sketchDelta(a,c);
    const determinant = sketchCross2(u,v);
    if (Math.abs(determinant) <= 1e-12*Math.hypot(...u)*Math.hypot(...v)) return null;
    return [sketchCross2(offset,v)/determinant,sketchCross2(offset,u)/determinant];
}

function offsetOpenSketchPath(points,distance) {
    const directions = points.slice(1).map((point,i) => {
        const delta = sketchDelta(points[i],point), length = Math.hypot(...delta);
        if (length < 1e-7) throw new Error("The source path has a collapsed segment.");
        return delta.map(value => value/length);
    });
    const normals = directions.map(([x,y]) => [-y,x]);
    const dot = ([a,b],[c,d]) => a*c+b*d;
    const result = points.map((point,i) => {
        const a = normals[i-1] ?? normals[0], b = normals[i] ?? normals.at(-1);
        const joint = 1+dot(a,b);
        if (joint < 1e-5) throw new Error("The offset cannot follow a path that doubles back at a corner.");
        return point.map((value,axis) => value+(a[axis]+b[axis])*distance/joint);
    });
    for (const [i,direction] of directions.entries()) {
        const a = result[i], b = result[i+1];
        if (dot(sketchDelta(a,b),direction) <= 1e-7)
            throw new Error("The offset collapses a path segment. Use a smaller distance.");
        for (let j = i+2; j < directions.length; j++) {
            const c = result[j], d = result[j+1];
            const hit = sketchLineIntersection(a,b,c,d);
            const crossing = hit?.every(t => t >= -1e-9 && t <= 1+1e-9);
            const collinear = !hit && Math.abs(sketchCross2(sketchDelta(a,c),direction)) < 1e-7;
            const [lo,hi] = collinear ? [c,d].map(point => dot(sketchDelta(a,point),direction)).sort((x,y) => x-y) : [];
            if (crossing || collinear && hi >= -1e-7 && lo <= dot(sketchDelta(a,b),direction)+1e-7)
                throw new Error("The offset crosses itself. Try another distance.");
        }
    }
    return result;
}

function refineSketchIntersection(first,second,t,u) {
    const derivative = (curve,x) => sketchDelta(curve.at(x-1e-5),curve.at(x+1e-5)).map(v => v/2e-5);
    for (let i = 0; i < 12; i++) {
        const a = first.at(t), b = second.at(u);
        if (Math.hypot(...sketchDelta(a,b)) < 1e-9) return [t,u];
        const da = derivative(first,t), db = derivative(second,u);
        const hit = sketchLineIntersection(a,a.map((v,i) => v+da[i]),b,b.map((v,i) => v+db[i]));
        if (!hit || hit.some(value => !Number.isFinite(value) || Math.abs(value) > 1)) return null;
        t += hit[0];
        u += hit[1];
    }
    return null;
}

function sketchCurveCuts(drawing,others) {
    const first = sketchEditCurve(drawing), cuts = drawing.open ? [0,first.end] : [];
    const pad = 1e-7;
    for (const other of others) {
        const second = sketchEditCurve(other);
        for (let j = 0; j < second.count; j++) {
            const c = second.outline[j], d = second.outline[(j+1)%second.outline.length];
            for (let i = 0; i < first.count; i++) {
                const a = first.outline[i], b = first.outline[(i+1)%first.outline.length];
                if ([0,1].some(k => Math.max(a[k],b[k])+pad < Math.min(c[k],d[k]) ||
                    Math.max(c[k],d[k])+pad < Math.min(a[k],b[k]))) continue;
                const hit = sketchLineIntersection(a,b,c,d);
                if (!hit || hit.some(value => value < -pad || value > 1+pad)) continue;
                const exact = refineSketchIntersection(first,second,first.station(i,hit[0]),second.station(j,hit[1]));
                if (!exact) continue;
                const [t,u] = exact;
                const station = !drawing.open && (Math.abs(t) < pad || Math.abs(t-first.end) < pad) ? 0 : t;
                if (station >= 0 && station < first.end && u >= -pad && u <= second.end+pad &&
                    !cuts.some(cut => Math.abs(cut-station) < pad)) cuts.push(station);
            }
        }
    }
    return { curve:first,cuts:cuts.sort((a,b) => a-b) };
}

function extendSketchEnd(drawing,endpoint,targets) {
    const a = drawing.points[endpoint], neighbor = drawing.points[endpoint === 0 ? 1 : endpoint-1];
    return extendSketchRay(a,sketchDelta(neighbor,a),targets);
}

function bezierStationCuts([p0,p1,p2,p3]) {
    const u = p1-p0, v = p2-p1, w = p3-p2;
    const a = u-2*v+w, b = 2*(v-u), c = u;
    const tolerance = 1e-12*Math.max(Math.abs(a),Math.abs(b),Math.abs(c));
    const d = b*b-4*a*c;
    const candidates = Math.abs(a) <= tolerance ? (Math.abs(b) > tolerance ? [-c/b] : []) :
        d >= 0 ? [(-b-Math.sqrt(d))/(2*a),(-b+Math.sqrt(d))/(2*a)] : [];
    return [0,...candidates.filter(t => t > 0 && t < 1).sort((x,y) => x-y),1];
}

function splineRayDistances(target,origin,unit,joinCollinear) {
    const distance = point => sketchCross2(unit,sketchDelta(origin,point));
    const along = point => {
        const [x,y] = sketchDelta(origin,point);
        return x*unit[0]+y*unit[1];
    };
    const tolerance = 1e-9, hits = [], intervals = [], { points } = target;
    for (let i = 0; i < points.length/2-Number(target.open); i++) {
        const next = (2*i+2)%points.length;
        const a = points[2*i], b = points[2*i+1], d = points[next];
        const c = d.map((value,axis) => 2*value-points[next+1][axis]);
        const polygon = [a,b,c,d], signed = polygon.map(distance);
        const at = t => splineAt(points,i,t);
        if (signed.every(value => Math.abs(value) <= tolerance)) {
            if (joinCollinear) {
                const extent = bezierStationCuts(polygon.map(along)).map(t => along(at(t)));
                intervals.push([Math.min(...extent),Math.max(...extent)]);
            }
            continue;
        }
        // Each interval is monotone in signed distance. Its ends also catch tangential contact.
        const cuts = bezierStationCuts(signed);
        const values = cuts.map(t => distance(at(t)));
        cuts.forEach((t,j) => {
            if (Math.abs(values[j]) <= tolerance) hits.push(along(at(t)));
            if (j === 0 || values[j]*values[j-1] >= 0) return;
            let lo = cuts[j-1], hi = t;
            const sign = Math.sign(values[j-1]);
            for (let step = 0; step < 46; step++) {
                const mid = (lo+hi)/2;
                if (sign*distance(at(mid)) > 0) lo = mid;
                else hi = mid;
            }
            hits.push(along(at((lo+hi)/2)));
        });
    }
    return { hits,intervals };
}

function extendSketchRay(a,direction,targets,joinCollinear = false) {
    const length = Math.hypot(...direction);
    if (length < 1e-8) return null;
    const unit = direction.map(value => value/length);
    const ray = { at:t => a.map((value,i) => value+unit[i]*t) };
    const ahead = ray.at(1);
    const along = ([x,y]) => x*unit[0]+y*unit[1];
    const tolerance = 1e-7;
    let best = Infinity;
    function consider(distance) {
        if (distance > tolerance) best = Math.min(best,distance);
    }
    function join(intervals) {
        if (!intervals.some(([start,end]) => start <= tolerance && end > tolerance))
            for (const [start] of intervals) consider(start);
    }
    for (const target of targets) {
        if (splineShape(target.shape)) {
            const { hits,intervals } = splineRayDistances(target,a,unit,joinCollinear);
            hits.forEach(consider);
            join(intervals);
            continue;
        }
        if (["Arc","Circle","Three-point circle"].includes(target.shape)) {
            const center = sketchCurveCenter(target.points);
            const rim = target.points[target.shape === "Circle" ? 1 : 0];
            const radius = Math.hypot(...sketchDelta(center,rim));
            const offset = sketchDelta(a,center);
            const foot = along(offset);
            const height2 = radius**2-sketchCross2(unit,offset)**2;
            if (height2 < -1e-12*radius**2) continue;
            const height = Math.sqrt(Math.max(0,height2));
            for (const t of height ? [foot-height,foot+height] : [foot]) {
                if (t <= tolerance || t >= best) continue;
                if (target.shape === "Arc") {
                    const [start,sweep] = sketchArcAngles(target.points,center), turn = 2*Math.PI;
                    const [x,y] = sketchDelta(center,ray.at(t));
                    const angle = ((Math.sign(sweep)*(Math.atan2(y,x)-start))%turn+turn)%turn;
                    if (angle > Math.abs(sweep)+tolerance && turn-angle > tolerance) continue;
                }
                best = t;
            }
            continue;
        }
        const outline = target.outline.map(({X,Y}) => [X,Y]);
        const collinear = [];
        for (let i = 0; i < outline.length-Number(target.open); i++) {
            const c = outline[i], d = outline[(i+1)%outline.length];
            const hit = sketchLineIntersection(a,ahead,c,d);
            if (!hit) {
                if (joinCollinear) {
                    const offsets = [c,d].map(point => sketchDelta(a,point));
                    if (offsets.every(offset => Math.abs(sketchCross2(unit,offset)) <= tolerance))
                        collinear.push(offsets.map(along).sort((x,y) => x-y));
                }
                continue;
            }
            const edgeTolerance = tolerance/Math.max(tolerance,Math.hypot(...sketchDelta(c,d)));
            if (hit[1] >= -edgeTolerance && hit[1] <= 1+edgeTolerance) consider(hit[0]);
        }
        join(collinear);
    }
    return Number.isFinite(best) ? ray.at(best) : null;
}

function extendSketchSpline(drawing,endpoint,targets) {
    const original = drawing.points, first = endpoint === 0, origin = original[endpoint];
    if (original.length >= 256) throw new Error("This spline has reached its 128-knot limit.");
    const handle = sketchDelta(origin,original[endpoint+1]);
    const handleLength = Math.hypot(...handle);
    const neighbor = original[first ? 2 : endpoint-2];
    // If the endpoint handle is collapsed, use the first distinct control of that span.
    const tangent = handleLength > 1e-8 ? handle.map(value => first ? -value : value) :
        first ? sketchDelta(original[2].map((value,i) => 2*value-original[3][i]),origin) :
            sketchDelta(original[endpoint-1],origin);
    const direction = Math.hypot(...tangent) > 1e-8 ? tangent : sketchDelta(neighbor,origin);
    const end = extendSketchRay(origin,direction,targets,true);
    if (!end) return null;
    const delta = sketchDelta(origin,end), length = Math.hypot(...delta);
    if (length < 1e-4) throw new Error("The intersection is too close to add a spline span.");
    // The knot shares its handle with the original span. Shorten it only when the new span is too short.
    const nextLength = Math.min(handleLength,length*.95);
    const shortenedHandle = nextLength < handleLength-1e-8;
    const controls = original.slice();
    if (shortenedHandle) controls[endpoint+1] = sketchMix(origin,original[endpoint+1],nextLength/handleLength);
    const handleRatio = (nextLength > 1e-8 ? nextLength : length/3)/length*(first ? -1 : 1);
    const newHandle = end.map((value,i) => value+delta[i]*handleRatio);
    const points = first ? [end,newHandle,...controls] : [...controls,end,newHandle];
    const pointMap = new Map(original.map((_,i) => [i,first ? (i < 2 ? i : i+2) : i < endpoint ? i : i+2]));
    let preview = [origin,end];
    if (shortenedHandle) {
        const span = first ? 1 : endpoint/2-1, steps = splineSteps("Spline",points);
        const revised = Array.from({ length:steps+1 },(_,i) => splineAt(points,span,i/steps));
        preview = first ? [end,...revised] : [...revised,end];
    }
    return { end,preview,points,pointMap,shortenedHandle };
}

function extendSketchArc(drawing,endpoint,targets) {
    const center = sketchCurveCenter(drawing.points), [start,sweep] = sketchArcAngles(drawing.points,center);
    const radius = Math.hypot(...sketchDelta(center,drawing.points[0]));
    const turn = 2*Math.PI, from = endpoint === 0 ? start : start+sweep;
    const direction = Math.sign(sweep)*(endpoint === 0 ? -1 : 1);
    const remaining = turn-Math.abs(sweep), tolerance = 1e-8;
    const wrap = angle => ((angle%turn)+turn)%turn;
    const angleOf = point => {
        const [x,y] = sketchDelta(center,point);
        return wrap(direction*(Math.atan2(y,x)-from));
    };
    const arc = { at:t => [center[0]+radius*Math.cos(from+direction*t),center[1]+radius*Math.sin(from+direction*t)] };
    let best = remaining, end = null;
    function consider(point) {
        const angle = angleOf(point);
        // A full revolution would overlap the original arc and collapse its endpoint controls.
        if (angle <= tolerance || angle >= best || angle >= remaining-tolerance) return;
        best = angle;
        end = point;
    }
    function segmentRoots(a,b) {
        const [dx,dy] = sketchDelta(a,b), [x,y] = sketchDelta(a,center);
        const length = Math.hypot(dx,dy);
        if (length < tolerance) return [];
        const foot = (x*dx+y*dy)/length;
        const perpendicular = (x*dy-y*dx)/length;
        const height2 = radius**2-perpendicular**2;
        if (height2 < -1e-12*radius**2) return [];
        const height = Math.sqrt(Math.max(0,height2));
        const roots = height ? [foot-height,foot+height] : [foot];
        return roots.filter(distance => distance >= -tolerance && distance <= length+tolerance)
            .map(distance => distance/length);
    }
    for (const target of targets) {
        if (["Arc","Circle","Three-point circle"].includes(target.shape)) {
            const other = sketchCurveCenter(target.points);
            const rim = target.points[target.shape === "Circle" ? 1 : 0];
            const r = Math.hypot(...sketchDelta(other,rim));
            const [dx,dy] = sketchDelta(center,other), distance = Math.hypot(dx,dy);
            const isArc = target.shape === "Arc";
            let onTarget = () => true;
            if (isArc) {
                const [a,span] = sketchArcAngles(target.points,other);
                onTarget = point => {
                    const [x,y] = sketchDelta(other,point);
                    const angle = wrap(Math.sign(span)*(Math.atan2(y,x)-a));
                    return angle <= Math.abs(span)+tolerance || turn-angle <= tolerance;
                };
            }
            if (distance <= tolerance && Math.abs(radius-r) <= tolerance) {
                if (isArc && !onTarget(arc.at(10*tolerance))) {
                    consider(target.points[0]);
                    consider(target.points[1]);
                }
                continue;
            }
            if (distance <= tolerance || distance > radius+r+tolerance || distance < Math.abs(radius-r)-tolerance)
                continue;
            const along = (radius**2-r**2+distance**2)/(2*distance);
            const height = Math.sqrt(Math.max(0,radius**2-along**2));
            for (const side of height ? [height,-height] : [0]) {
                const point = [center[0]+(along*dx-side*dy)/distance,center[1]+(along*dy+side*dx)/distance];
                if (onTarget(point)) consider(point);
            }
            continue;
        }
        const curve = sketchEditCurve(target);
        for (let i = 0; i < curve.count; i++) {
            const a = curve.outline[i], b = curve.outline[(i+1)%curve.outline.length];
            for (const t of segmentRoots(a,b)) {
                const point = sketchMix(a,b,Math.max(0,Math.min(1,t)));
                if (!splineShape(target.shape)) { consider(point); continue; }
                const exact = refineSketchIntersection(arc,curve,angleOf(point),curve.station(i,t));
                if (exact && exact[1] >= -tolerance && exact[1] <= curve.end+tolerance) consider(arc.at(exact[0]));
            }
        }
    }
    if (!end) return null;
    const steps = Math.ceil(best/(turn/96));
    const preview = [drawing.points[endpoint],...Array.from({ length:steps-1 },(_,i) => arc.at(best*(i+1)/steps)),end];
    return { end,preview };
}

function trimmedSketchCurve(drawing,{ curve,cuts },edge,fraction) {
    const hit = curve.station(edge,fraction);
    const closed = !drawing.open;
    const breaks = cuts;
    if (breaks.length < 2) {
        if (closed && breaks.length) return null;
        return { removed:drawing.open ? curve.outline : [...curve.outline,curve.outline[0]],pieces:[] };
    }
    const index = breaks.findIndex(cut => cut > hit+1e-9);
    const start = index === 0 ? breaks.at(-1)-curve.end : index < 0 ? breaks.at(-2+Number(closed)) : breaks[index-1];
    const end = index === 0 ? breaks[0] : index < 0 ? (closed ? breaks[0]+curve.end : breaks.at(-1)) : breaks[index];
    const wrap = t => closed ? ((t%curve.end)+curve.end)%curve.end : t;
    const steps = Math.max(1,Math.ceil((end-start)/curve.end*curve.count));
    const removed = Array.from({length:steps+1},(_,i) => curve.at(wrap(start+(end-start)*i/steps)));
    const retain = closed ? [[end,start+curve.end]] : [[0,start],[end,curve.end]];
    return { removed,pieces:sketchCurvePieces(drawing,curve,retain) };
}

function sketchCurvePieces(drawing,curve,retain) {
    const pieces = [];
    for (const [from,to] of retain) {
        if (to-from <= 1e-8) continue;
        if (["Arc","Circle","Three-point circle"].includes(drawing.shape)) {
            const pointMap = new Map();
            const start = curve.at(from), end = curve.at(to);
            let via = curve.at((from+to)/2);
            if (drawing.shape === "Arc") {
                if (from < 1e-8) pointMap.set(0,0);
                if (to > 1-1e-8) pointMap.set(1,1);
                const station = curve.station(curve.outline.findIndex(point =>
                    Math.hypot(...sketchDelta(point,drawing.points[2])) < 1e-8),0);
                const chord = sketchDelta(start,end);
                if (station > from+1e-8 && station < to-1e-8 &&
                    Math.abs(sketchCross2(chord,sketchDelta(start,drawing.points[2]))) >= .01*Math.hypot(...chord)) {
                    pointMap.set(2,2);
                    via = drawing.points[2];
                }
            }
            pieces.push({ shape:"Arc",points:[start,end,via],pointMap });
            continue;
        }
        // Whole spans can share their original knot handles. A cut changes the handle scale on one side only.
        let fullRun = null;
        for (let span = Math.floor(from+1e-9); span < to-1e-9; span++) {
            const index = (span%curve.end)*2, next = (index+2)%drawing.points.length;
            const [a,b] = drawing.points.slice(index,index+2), [d,h] = drawing.points.slice(next,next+2);
            const c = d.map((value,i) => 2*value-h[i]);
            const split = ([a,b,c,d],t) => {
                const e = sketchMix(a,b,t), f = sketchMix(b,c,t), g = sketchMix(c,d,t);
                const j = sketchMix(e,f,t), k = sketchMix(f,g,t), m = sketchMix(j,k,t);
                return [[a,e,j,m],[m,k,g,d]];
            };
            const lo = Math.max(0,from-span), hi = Math.min(1,to-span);
            if (lo < 1e-8 && hi > 1-1e-8) {
                if (!fullRun || fullRun.points.length >= 256) {
                    fullRun = { shape:"Spline",points:[a,b],pointMap:new Map([[index,0],[index+1,1]]) };
                    pieces.push(fullRun);
                }
                fullRun.pointMap.set(next,fullRun.points.length);
                fullRun.pointMap.set(next+1,fullRun.points.length+1);
                fullRun.points.push(d,h);
                continue;
            }
            fullRun = null;
            const [p,q,r,s] = split(split([a,b,c,d],hi)[0],lo/hi)[1];
            const pointMap = new Map();
            if (lo < 1e-8) { pointMap.set(index,0); pointMap.set(index+1,1); }
            if (hi > 1-1e-8) { pointMap.set(next,2); pointMap.set(next+1,3); }
            pieces.push({ shape:"Spline",points:[p,q,s,s.map((value,i) => 2*value-r[i])],pointMap });
        }
    }
    return pieces;
}

function sketchCornerPoints(vertex,previous,next,size,rounded) {
    const unit = point => {
        const delta = sketchDelta(vertex,point), length = Math.hypot(...delta);
        return [delta.map(value => value/length),length];
    };
    const [u,l1] = unit(previous), [v,l2] = unit(next);
    const angle = Math.abs(sketchScalarAngle(u,v));
    if (!(angle > 1e-5 && Math.PI-angle > 1e-5)) throw new Error("Pick a corner between two non-collinear edges.");
    const setback = rounded ? size/Math.tan(angle/2) : size;
    if (!(size >= .01 && setback < Math.min(l1,l2)-1e-6))
        throw new Error("The corner size must fit on both adjacent edges.");
    const a = vertex.map((value,i) => value+u[i]*setback), b = vertex.map((value,i) => value+v[i]*setback);
    if (!rounded) return [a,b];
    const direction = u.map((value,i) => value+v[i]);
    const offset = size*(1/Math.sin(angle/2)-1)/Math.hypot(...direction);
    return [a,b,vertex.map((value,i) => value+direction[i]*offset)];
}

function chamferSketchLineArc(corner,lineEnd,arc,endpoint,size) {
    const line = sketchDelta(corner,lineEnd), length = Math.hypot(...line);
    const run = sketchArcRun(arc.points,endpoint,corner,arc.points[1-endpoint]);
    if (!(size >= .01 && size < Math.min(length,run.length)-1e-6))
        throw new Error("The setback must fit along both the line and the arc.");
    const center = sketchCurveCenter(arc.points), radial = sketchDelta(center,corner);
    const side = (line[0]*radial[0]+line[1]*radial[1])/length;
    if (Math.abs(side) < 1e-7) throw new Error("Pick a line and arc that meet at a non-tangent corner.");
    const fraction = size/run.length;
    return { controls:[sketchMix(corner,lineEnd,size/length),run.at(size)],
        station:endpoint === 0 ? fraction : 1-fraction,sense:Math.sign(side) };
}

function chamferSketchArcs(first,second,corner,size) {
    const legs = [first,second];
    const runs = legs.map(({ points,vertex }) => sketchArcRun(points,vertex,corner,points[1-vertex]));
    if (!(size >= .01 && runs.every(run => size < run.length-1e-6)))
        throw new Error("The setback must fit along both arcs.");
    const [a,b] = legs.map(({ points }) => sketchCurveCenter(points));
    const axis = sketchDelta(a,b), radial = sketchDelta(a,corner);
    const side = sketchCross2(axis,radial);
    if (Math.abs(side) <= 1e-7*Math.hypot(...axis))
        throw new Error("Pick two arcs that meet at a non-tangent corner.");
    const controls = runs.map(run => run.at(size));
    if (Math.hypot(...sketchDelta(...controls)) < 1e-7)
        throw new Error("The setback would collapse the chamfer.");
    return { controls,fractions:runs.map(run => size/run.length),sense:Math.sign(side) };
}

function filletSketchLineArc(corner,lineEnd,arc,endpoint,radius) {
    if (!(radius >= .01 && radius <= 10000)) throw new Error("Enter a fillet radius between 0.01 and 10,000 mm.");
    const center = sketchCurveCenter(arc.points), [start,sweep] = sketchArcAngles(arc.points,center);
    const radialAtCorner = sketchDelta(center,arc.points[endpoint]);
    const arcRadius = Math.hypot(...radialAtCorner);
    const from = endpoint === 0 ? start : start+sweep, direction = Math.sign(sweep)*(endpoint === 0 ? 1 : -1);
    const line = sketchDelta(corner,lineEnd), length = Math.hypot(...line), tolerance = 1e-7;
    const unit = line.map(value => value/length), normal = [-unit[1],unit[0]], turn = 2*Math.PI;
    const dot = ([x,y],[u,v]) => x*u+y*v;
    if (Math.abs(dot(unit,radialAtCorner)) <= tolerance*arcRadius)
        throw new Error("Pick a line and arc that meet at a non-tangent corner.");
    let best;
    for (const side of [-1,1]) {
        const offset = corner.map((value,i) => value+side*radius*normal[i]);
        const relative = sketchDelta(offset,center);
        const base = dot(relative,unit), separation = dot(relative,normal);
        for (const distance of [arcRadius+radius,arcRadius-radius]) {
            if (Math.abs(distance) < tolerance || Math.abs(separation) > Math.abs(distance)) continue;
            const step = Math.sqrt(Math.max(0,distance**2-separation**2));
            for (const position of [base-step,base+step]) {
                if (position <= tolerance || position >= length-tolerance) continue;
                const linePoint = corner.map((value,i) => value+position*unit[i]);
                const filletCenter = linePoint.map((value,i) => value+side*radius*normal[i]);
                const radial = sketchDelta(center,filletCenter).map(value => value/distance);
                const arcPoint = center.map((value,i) => value+arcRadius*radial[i]);
                const angle = direction*(Math.atan2(radial[1],radial[0])-from);
                const progress = ((angle%turn)+turn)%turn;
                if (progress*arcRadius <= tolerance || (Math.abs(sweep)-progress)*arcRadius <= tolerance) continue;
                const a = sketchDelta(filletCenter,linePoint), b = sketchDelta(filletCenter,arcPoint);
                const bend = sketchScalarAngle(a,b), sign = Math.sign(bend);
                const lineTangent = [-sign*a[1],sign*a[0]], arcTangent = [-sign*b[1],sign*b[0]];
                const continuation = [-direction*radial[1],direction*radial[0]];
                if (Math.abs(bend) < 1e-7 || dot(lineTangent,unit) > -.999999*radius ||
                    dot(arcTangent,continuation) < .999999*radius) continue;
                const score = position+progress*arcRadius;
                if (best && best.score <= score) continue;
                const middle = Math.atan2(a[1],a[0])+bend/2;
                const via = [filletCenter[0]+radius*Math.cos(middle),filletCenter[1]+radius*Math.sin(middle)];
                const fraction = progress/Math.abs(sweep);
                best = { score,controls:[linePoint,arcPoint,via],station:endpoint === 0 ? fraction : 1-fraction };
            }
        }
    }
    if (!best) throw new Error("The fillet radius must fit on both edges at a non-tangent corner.");
    return best;
}

function sketchCircleIntersections(a,r,b,s) {
    const [x,y] = sketchDelta(a,b), distance = Math.hypot(x,y);
    if (distance < 1e-8 || distance > r+s || distance < Math.abs(r-s)) return [];
    const along = (r*r-s*s+distance*distance)/(2*distance);
    const height = Math.sqrt(Math.max(0,r*r-along*along));
    return (height ? [height,-height] : [0]).map(sign => [
        a[0]+(along*x-sign*y)/distance,a[1]+(along*y+sign*x)/distance
    ]);
}

function filletSketchArcs(first,second,corner,size) {
    if (!(size >= .01 && size <= 10000)) throw new Error("Enter a fillet radius between 0.01 and 10,000 mm.");
    const legs = [first,second].map(({ points,vertex }) => {
        const center = sketchCurveCenter(points), radius = Math.hypot(...sketchDelta(center,points[0]));
        const direction = Math.sign(sketchArcAngles(points,center)[1])*(vertex === 0 ? 1 : -1);
        const run = sketchArcRun(points,vertex,corner,points[1-vertex]);
        return { points,vertex,center,radius,direction,run };
    });
    const [a,b] = legs, dot = ([x,y],[u,v]) => x*u+y*v, tolerance = 1e-7;
    const tangents = legs.map(({ center,radius,direction }) => {
        const [x,y] = sketchDelta(center,corner);
        return [-direction*y/radius,direction*x/radius];
    });
    if (Math.abs(sketchCross2(...tangents)) < tolerance)
        throw new Error("Pick two arcs that meet at a non-tangent corner.");
    let best;
    for (const r of [a.radius+size,a.radius-size]) for (const s of [b.radius+size,b.radius-size]) {
        if (Math.min(Math.abs(r),Math.abs(s)) < tolerance) continue;
        for (const center of sketchCircleIntersections(a.center,Math.abs(r),b.center,Math.abs(s))) {
            const contacts = legs.map((leg,i) =>
                leg.center.map((value,axis) => value+(center[axis]-value)*leg.radius/[r,s][i]));
            const distances = legs.map((leg,i) => sketchArcRun(leg.points,leg.vertex,corner,contacts[i]).length);
            if (distances.some((length,i) => length <= tolerance || length >= legs[i].run.length-tolerance)) continue;
            const radii = contacts.map(point => sketchDelta(center,point));
            const bend = sketchScalarAngle(...radii), sign = Math.sign(bend);
            if (Math.abs(bend) < tolerance || legs.some((leg,i) => {
                const [x,y] = radii[i], [u,v] = sketchDelta(leg.center,contacts[i]);
                const direction = (i === 0 ? -1 : 1)*leg.direction;
                return dot([-sign*y,sign*x],[-direction*v,direction*u]) < .999999*size*leg.radius;
            })) continue;
            const score = distances[0]+distances[1];
            if (best && score >= best.score) continue;
            const angle = Math.atan2(radii[0][1],radii[0][0])+bend/2;
            const via = [center[0]+size*Math.cos(angle),center[1]+size*Math.sin(angle)];
            const fractions = legs.map((leg,i) => distances[i]/leg.run.length);
            best = { score,controls:[...contacts,via],fractions };
        }
    }
    if (!best) throw new Error("The fillet radius must fit on both arcs.");
    return best;
}

function sketchProfileArcs(profile, start, end) {
    const length = profile.length;
    function station(point) {
        for (let i = 0; i < length; i++) {
            const a = profile[i], b = profile[(i+1)%length];
            const dx = b[0]-a[0], dy = b[1]-a[1], squared = dx*dx+dy*dy;
            if (!squared) continue;
            const t = Math.max(0,Math.min(1,((point[0]-a[0])*dx+(point[1]-a[1])*dy)/squared));
            if (Math.hypot(point[0]-a[0]-dx*t,point[1]-a[1]-dy*t) <= 1e-7)
                return (i+t)%length;
        }
        return null;
    }
    const from = station(start), to = station(end);
    if (from === null || to === null || Math.abs(from-to) <= 1e-9) return [];
    function forward(a,b) {
        const vertices = [];
        if (b < a) b += length;
        for (let i = Math.floor(a+1e-9)+1; i < b-1e-9; i++) vertices.push(profile[i%length]);
        return vertices;
    }
    return [forward(from,to),forward(to,from).reverse()];
}

function splitSketchProfile(outline,path) {
    const tolerance = 1e-7;
    const delta = (a,b) => [a[0]-b[0],a[1]-b[1]];
    const cross = ([x,y],[u,v]) => x*v-y*u;
    const dot = ([x,y],[u,v]) => x*u+y*v;
    const clamp = value => Math.max(0,Math.min(1,value));
    const crossings = [];
    for (let i = 0; i+1 < path.length; i++) {
        const start = path[i], line = delta(path[i+1],start);
        for (let j = 0; j < outline.length; j++) {
            const a = outline[j], b = outline[(j+1)%outline.length], edge = delta(b,a);
            const denominator = cross(line,edge);
            if (Math.abs(denominator) <= 1e-12*Math.hypot(...line)*Math.hypot(...edge)) continue;
            const relative = delta(a,start), along = cross(relative,edge)/denominator;
            const boundary = cross(relative,line)/denominator;
            if (along < -tolerance || along > 1+tolerance || boundary < -tolerance || boundary > 1+tolerance)
                continue;
            const point = boundary <= tolerance ? a : boundary >= 1-tolerance ? b :
                a.map((value,axis) => value+boundary*edge[axis]);
            crossings.push({ order:i+clamp(along),point });
        }
    }
    crossings.sort((a,b) => a.order-b.order);
    const unique = crossings.filter((hit,i) => !i ||
        Math.abs(hit.order-crossings[i-1].order) > tolerance ||
        Math.hypot(...delta(hit.point,crossings[i-1].point)) > tolerance);
    function strictlyInside(region,point) {
        let inside = false;
        for (let i = 0; i < region.length; i++) {
            const a = region[i], b = region[(i+1)%region.length], edge = delta(b,a), offset = delta(point,a);
            const t = clamp(dot(offset,edge)/dot(edge,edge));
            if (Math.hypot(...offset.map((value,j) => value-t*edge[j])) <= tolerance) return false;
            if ((a[1] > point[1]) !== (b[1] > point[1]) && point[0] < a[0]+edge[0]*offset[1]/edge[1])
                inside = !inside;
        }
        return inside;
    }
    function clean(points) {
        for (let i = points.length-1; i >= 0 && points.length > 3; i--) {
            const a = delta(points[i],points.at(i-1)), b = delta(points[(i+1)%points.length],points[i]);
            if (Math.abs(cross(a,b)) <= 1e-9 && dot(a,b) >= 0) points.splice(i,1);
        }
        return points;
    }
    const regions = [outline];
    for (let i = 1; i < unique.length; i++) {
        const first = unique[i-1], last = unique[i];
        const start = first.point, end = last.point;
        const internal = path.slice(Math.floor(first.order)+1,Math.ceil(last.order-tolerance));
        const cut = [start,...internal,end];
        for (let j = 0; j < regions.length; j++) {
            const region = regions[j], arcs = sketchProfileArcs(region,start,end);
            if (!arcs.length || cut.slice(1).some((point,k) =>
                !strictlyInside(region,point.map((value,axis) => (value+cut[k][axis])/2)))) continue;
            const left = clean([start,...arcs[0],end,...internal.slice().reverse()]);
            const right = clean([end,...arcs[1].slice().reverse(),start,...internal]);
            try { extrudeProfile(left,1); extrudeProfile(right,1); }
            catch { continue; }
            regions.splice(j,1,left,right);
            break;
        }
    }
    return regions;
}

function stitchSketchPath(points, drawings, start, protectedDrawing = () => false) {
    const match = (a,b) => Math.hypot(a[0]-b[0],a[1]-b[1]) <= 1e-7;
    const used = new Set([start]);
    let path = points;
    while (!match(path[0],path.at(-1))) {
        let joined = false;
        for (const prepend of [false,true]) {
            const end = prepend ? path[0] : path.at(-1);
            const candidates = [];
            drawings.forEach((drawing,index) => {
                if (!drawing.open || used.has(index) || drawing.rules.length || drawing.locks ||
                    drawing.shape === "Arc" || splineShape(drawing.shape) || protectedDrawing(drawing)) return;
                const next = drawing.outline.map(({X,Y}) => [X,Y]);
                if (match(end,next[0])) candidates.push({ index, points:next });
                if (match(end,next.at(-1))) candidates.push({ index, points:next.slice().reverse() });
            });
            if (candidates.length !== 1) continue;
            const [candidate] = candidates;
            const tail = candidate.points.slice(1);
            path = prepend ? [...tail.reverse(),...path] : [...path,...tail];
            used.add(candidate.index);
            joined = true;
            break;
        }
        if (!joined) break;
    }
    const closed = path.length >= 4 && match(path[0],path.at(-1));
    return { points:closed ? path.slice(0,-1) : path, used, closed };
}

function closedSketchLoops(paths) {
    const vertices = [], bins = new Map();
    const tolerance = 1e-7;
    function vertexAt(point) {
        const [x,y] = point.map(value => Math.floor(value/tolerance));
        for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
            const existing = bins.get(`${x+dx},${y+dy}`)?.find(({ position }) =>
                Math.hypot(position[0]-point[0],position[1]-point[1]) <= tolerance);
            if (existing) return existing;
        }
        const vertex = { position:point, outgoing:[] };
        const key = `${x},${y}`;
        if (!bins.has(key)) bins.set(key,[]);
        bins.get(key).push(vertex);
        vertices.push(vertex);
        return vertex;
    }
    function connect(points,key,segment,curved) {
        const start = vertexAt(points[0]), end = vertexAt(points.at(-1));
        if (start === end && points.length === 2) return;
        points[0] = start.position;
        points[points.length-1] = end.position;
        const edge = { key,segment,curved };
        const forward = { edge,points,end };
        const reverse = { edge,points:points.slice().reverse(),end:start,reverse:forward };
        forward.reverse = reverse;
        start.outgoing.push(forward);
        end.outgoing.push(reverse);
    }
    for (const { key,outline,shape,points:controls } of paths) {
        if (outline.length < 2) continue;
        const points = outline.map(({X,Y}) => [X,Y]);
        if (shape === "Arc") connect(points,key,0,true);
        else if (shape === "Spline") {
            const steps = splineSteps(shape,controls);
            for (let i = 0; i+1 < points.length; i += steps)
                connect(points.slice(i,i+steps+1),key,i/steps,true);
        }
        else for (let i = 0; i+1 < points.length; i++) connect(points.slice(i,i+2),key,i,false);
    }
    // Remove dangling paths before tracing faces, so a spur cannot spoil an otherwise closed loop.
    const leaves = vertices.filter(vertex => vertex.outgoing.length === 1);
    for (const vertex of leaves) {
        if (vertex.outgoing.length !== 1) continue;
        const side = vertex.outgoing.pop(), adjacent = side.end.outgoing;
        adjacent.splice(adjacent.indexOf(side.reverse),1);
        if (adjacent.length === 1) leaves.push(side.end);
    }
    const angle = ({ points:[a,b] }) => Math.atan2(b[1]-a[1],b[0]-a[0]);
    for (const { outgoing } of vertices) outgoing.sort((a,b) => angle(a)-angle(b));
    const visited = new Set(), loops = [];
    for (const { outgoing } of vertices) for (const first of outgoing) {
        if (visited.has(first)) continue;
        const sides = [];
        let side = first;
        // Walk the face on the left of each directed path. The outside winds clockwise.
        while (!visited.has(side)) {
            visited.add(side);
            sides.push(side);
            const next = side.end.outgoing;
            side = next.at(next.indexOf(side.reverse)-1);
        }
        const edges = new Set(sides.map(side => side.edge));
        if (side !== first || edges.size !== sides.length) continue;
        const vertexLimit = 256;
        const count = sides.reduce((sum,side) => sum+side.points.length-1,0);
        const minimum = ({ points,edge }) => edge.curved ? Math.min(2,points.length-1) : points.length-1;
        const required = sides.reduce((sum,side) => sum+minimum(side),0);
        if (count < 3 || required > vertexLimit) continue;
        const scale = count > vertexLimit ? (vertexLimit-required)/(count-required) : 1;
        const points = sides.flatMap(side => {
            const segments = side.points.length-1, base = minimum(side);
            const samples = base+Math.floor((segments-base)*scale);
            return Array.from({ length:samples },(_,i) => side.points[Math.round(i*segments/samples)]);
        });
        const area = points.reduce((sum,[x,y],i) => {
            const [u,v] = points[(i+1)%points.length];
            return sum+x*v-y*u;
        },0);
        if (area <= tolerance) continue;
        try { extrudeProfile(points,1); }
        catch { continue; }
        const signature = [...edges].map(({key,segment}) => JSON.stringify([key,segment])).sort();
        loops.push({ points,keys:[...new Set(sides.map(side => side.edge.key))].sort(),signature });
    }
    return loops;
}

function sketchNestedRegions(outlines) {
    const polygons = outlines.map(outline => outline.map(({X,Y}) => [X,Y]));
    const parent = polygons.map(() => -1);
    const bounds = polygons.map(points => [0,1].map(axis => [
        Math.min(...points.map(point => point[axis])),Math.max(...points.map(point => point[axis]))
    ]));
    const area = polygons.map(points => Math.abs(points.reduce((sum,point,i) =>
        sum+sketchCross2(point,points[(i+1)%points.length]),0)));
    const ascending = polygons.map((_,i) => i).sort((a,b) => area[a]-area[b]);
    const edges = points => points.map((point,i) => [point,points[(i+1)%points.length]]);
    const segments = polygons.map(edges);
    const inside = ([x,y],outer) => outer.reduce((hit,[[a,b],[c,d]]) =>
        (b>y) !== (d>y) && x < a+(y-b)*(c-a)/(d-b) ? !hit : hit,false);
    for (const [i,polygon] of polygons.entries()) {
        for (const j of ascending) {
            const outer = segments[j];
            if (area[j] <= area[i] ||
                !bounds[i].every(([lo,hi],axis) => lo > bounds[j][axis][0]+1e-7 && hi < bounds[j][axis][1]-1e-7) ||
                !polygon.every(point => inside(point,outer))) continue;
            if (!segments[i].some(([a,b]) => outer.some(([c,d]) => {
                if ([0,1].some(axis => Math.max(a[axis],b[axis])+1e-7 < Math.min(c[axis],d[axis]) ||
                    Math.max(c[axis],d[axis])+1e-7 < Math.min(a[axis],b[axis]))) return false;
                const hit = sketchLineIntersection(a,b,c,d);
                if (hit) return hit.every(t => t >= -1e-7 && t <= 1+1e-7);
                const delta = sketchDelta(a,b), length = Math.hypot(...delta);
                return [c,d].every(point => Math.abs(sketchCross2(delta,sketchDelta(a,point))) <= length*1e-7);
            }))) {
                parent[i] = j;
                break;
            }
        }
    }
    const depth = index => parent[index] < 0 ? 0 : 1+depth(parent[index]);
    return polygons.map((_,i) => depth(i)%2 ? null : {
        Holes:parent.flatMap((outer,j) => outer === i ? [j] : [])
    });
}

function sketchTopologyNode(drawing,sample) {
    if (drawing.shape === "Arc") return sample === 0 ? 0 : sample === drawing.outline.length-1 ? 1 : null;
    if (splineShape(drawing.shape)) {
        const step = splineSteps(drawing.shape,drawing.points);
        return sample%step === 0 ? 2*sample/step : null;
    }
    return ["Circle","Three-point circle","Ellipse","Slot"].includes(drawing.shape) ? null : sample;
}

function sketchProfileProblems(drawings,limit = 100) {
    const tolerance = 1e-7, segments = [], ends = [], knots = [];
    const issues = [], byLocation = new Map(), curves = new Map();
    for (const [index,drawing] of drawings.entries()) {
        if (drawing.construction || drawing.outline.length < 2) continue;
        const points = drawing.outline.map(({X,Y}) => [X,Y]);
        const count = points.length-Number(drawing.open);
        const closed = !drawing.open || Math.hypot(...sketchDelta(points[0],points.at(-1))) <= tolerance;
        for (let side = 0; side < count; side++) {
            const a = points[side], b = points[(side+1)%points.length];
            segments.push({ a,b,index,side,count,closed,min:Math.min(a[0],b[0]),max:Math.max(a[0],b[0]),
                low:Math.min(a[1],b[1]),high:Math.max(a[1],b[1]) });
        }
        if (!drawing.open) continue;
        ends.push({ point:points[0],index },{ point:points.at(-1),index });
        const positions = drawing.shape === "Arc" ? [points[0],points.at(-1)] :
            drawing.shape === "Spline" ? drawing.points.filter((_,i) => i%2 === 0) : points;
        knots.push(...positions.map(point => ({ point,index })));
    }
    function report(kind,points,pair = [],paths = []) {
        const key = kind+":"+points.map(point => point.map(value => Math.round(value*1e5)).join(",")).sort().join(":");
        let entry = byLocation.get(key);
        if (!entry) {
            if (issues.length >= limit) return;
            const issue = { key,kind,points,edges:[] };
            entry = { issue, seenEdges:new Set() };
            byLocation.set(key,entry);
            issues.push(issue);
        }
        pair.forEach(({ index,side },i) => {
            const edge = `${index}:${side}`;
            if (entry.seenEdges.has(edge)) return;
            entry.seenEdges.add(edge);
            entry.issue.edges.push(paths[i]);
        });
    }
    function curveFor({ index }) {
        if (!curves.has(index)) {
            const drawing = drawings[index];
            const curved = ["Arc","Circle","Three-point circle"].includes(drawing.shape) || splineShape(drawing.shape);
            curves.set(index,curved ? sketchEditCurve(drawing) : null);
        }
        return curves.get(index);
    }
    function crossingGeometry(pair,hit) {
        const analytic = pair.map(curveFor);
        if (!analytic.some(Boolean)) return {
            point:sketchMix(pair[0].a,pair[0].b,hit[0]), edges:pair.map(({ a,b }) => [a,b])
        };
        const evaluators = pair.map(({ a,b },i) => analytic[i] ?? { at:t => sketchMix(a,b,t) });
        const ranges = pair.map(({ side },i) => analytic[i] ?
            [analytic[i].station(side,0),analytic[i].station(side,1)] : [0,1]);
        const exact = refineSketchIntersection(...evaluators,...ranges.map(([lo,hi],i) => (1-hit[i])*lo+hit[i]*hi));
        if (!exact?.every((t,i) => {
            const [lo,hi] = ranges[i], margin = analytic[i] ? (hi-lo)/2 : tolerance;
            return t >= lo-margin && t <= hi+margin && (!analytic[i] || !drawings[pair[i].index].open ||
                t >= -tolerance && t <= analytic[i].end+tolerance);
        })) return null;
        return {
            point:evaluators[0].at(exact[0]),
            edges:pair.map(({ a,b,index },i) => {
                const curve = analytic[i];
                if (!curve) return [a,b];
                const [lo,hi] = ranges[i], center = exact[i], span = 4*(hi-lo);
                const start = drawings[index].open ? Math.max(0,center-span) : center-span;
                const end = drawings[index].open ? Math.min(curve.end,center+span) : center+span;
                return Array.from({ length:17 },(_,j) => {
                    const t = j <= 8 ? start+(center-start)*j/8 : center+(end-center)*(j-8)/8;
                    return curve.at(drawings[index].open ? t : (t+curve.end)%curve.end);
                });
            })
        };
    }
    const distance = (a,b) => Math.hypot(...sketchDelta(a,b));
    const dangling = ends.filter(end => !knots.some(knot => knot.index !== end.index && distance(knot.point,end.point) <= tolerance) &&
        ends.filter(other => other.index === end.index && distance(other.point,end.point) <= tolerance).length === 1);
    const paired = new Set();
    for (const [i,{ point }] of dangling.entries()) {
        if (paired.has(i)) continue;
        let closest = 2, match = -1;
        for (let j = i+1; j < dangling.length; j++) {
            const gap = distance(point,dangling[j].point);
            if (gap < closest && !paired.has(j)) { closest = gap; match = j; }
        }
        if (match >= 0) paired.add(match);
        report("Gap",match >= 0 ? [point,dangling[match].point] : [point]);
    }
    segments.sort((a,b) => a.min-b.min);
    for (let i = 0; i < segments.length && issues.length < limit; i++) {
        const first = segments[i], { a,b } = first;
        const delta = sketchDelta(a,b), length = Math.hypot(...delta);
        if (length < tolerance) continue;
        for (let j = i+1; j < segments.length && segments[j].min <= first.max+tolerance && issues.length < limit; j++) {
            const second = segments[j], { a:c,b:d } = second;
            if (first.low > second.high+tolerance || second.low > first.high+tolerance) continue;
            const same = first.index === second.index;
            const difference = Math.abs(first.side-second.side);
            const neighbors = same && (difference === 1 || first.closed && difference === first.count-1);
            const collinear = [c,d].every(point => Math.abs(sketchCross2(delta,sketchDelta(a,point))) <= length*tolerance);
            if (collinear) {
                const axis = Math.abs(delta[0]) > Math.abs(delta[1]) ? 0 : 1;
                const [u,v] = [c,d].map(point => (point[axis]-a[axis])/delta[axis]).sort((l,r) => l-r);
                const lo = Math.max(0,u), hi = Math.min(1,v);
                if ((hi-lo)*length > tolerance) report("Overlap",[sketchMix(a,b,lo),sketchMix(a,b,hi)]);
                continue;
            }
            if (neighbors) continue;
            const hit = sketchLineIntersection(a,b,c,d);
            if (!hit?.every(t => t >= -tolerance && t <= 1+tolerance)) continue;
            const pair = [first,second], crossing = crossingGeometry(pair,hit);
            if (!crossing) continue;
            const connected = pair.every(({ a,b,index,side }) => {
                const drawing = drawings[index];
                return [a,b].some((point,i) => distance(point,crossing.point) <= tolerance &&
                    sketchTopologyNode(drawing,(side+i)%drawing.outline.length) !== null);
            });
            if (!connected) report(same ? "Self-intersection" : "Crossing",[crossing.point],pair,crossing.edges);
        }
    }
    return issues;
}

function trimSketchSegment(drawings, drawingIndex, edge, position, exactCuts = null) {
    const drawing = drawings[drawingIndex], loop = drawing.points;
    const count = loop.length - (drawing.open ? 1 : 0);
    const tolerance = 1e-8;
    const difference = (a,b) => [a[0]-b[0],a[1]-b[1]];
    const cross = (a,b) => a[0]*b[1]-a[1]*b[0];
    const dot = (a,b) => a[0]*b[0]+a[1]*b[1];
    const circular = ["Circle","Ellipse","Three-point circle"].includes(drawing.shape);
    const cuts = circular ? [] : [edge,edge+1];
    for (const cut of exactCuts ?? []) if (cut > edge+tolerance && cut < edge+1-tolerance) cuts.push(cut);
    for (let i = circular ? 0 : edge; i < (circular ? count : edge+1); i++) {
        const a = loop[i], line = difference(loop[(i+1)%loop.length],a);
        drawings.forEach((other,index) => {
            if (exactCuts && index !== drawingIndex) return;
            if (index === drawingIndex && circular) return;
            const edges = other.points.length - (other.open ? 1 : 0);
            for (let j = 0; j < edges; j++) {
                if (index === drawingIndex && (Math.abs(i-j) <= 1 || !drawing.open && Math.abs(i-j) === count-1)) continue;
                const b = other.points[j], span = difference(other.points[(j+1)%other.points.length],b);
                const delta = difference(b,a), divisor = cross(line,span);
                if (Math.abs(divisor) <= tolerance) continue;
                const t = cross(delta,span)/divisor, u = cross(delta,line)/divisor;
                if (t < -tolerance || t > 1+tolerance || u < -tolerance || u > 1+tolerance) continue;
                const station = i+Math.max(0,Math.min(1,t));
                const cut = circular && station >= count-tolerance ? 0 : station;
                if (!cuts.some(value => Math.abs(value-cut)<tolerance)) cuts.push(cut);
            }
        });
    }
    cuts.sort((a,b)=>a-b);
    const hit = edge+position;
    const after = cuts.findIndex(cut => cut > hit+tolerance);
    let start, end;
    if (circular && !cuts.length) [start,end] = [0,count];
    else if (circular && after === 0) [start,end] = [cuts.at(-1)-count,cuts[0]];
    else if (after < 0) [start,end] = circular ? [cuts.at(-1),cuts[0]+count] : cuts.slice(-2);
    else [start,end] = [cuts[after-1],cuts[after]];
    const at = station => {
        const i = Math.floor(station), a = loop[(i%loop.length+loop.length)%loop.length];
        const b = loop[((i+1)%loop.length+loop.length)%loop.length];
        const t = station-i;
        return a.map((value,axis)=>value+(b[axis]-value)*t);
    };
    const path = (a,b) => {
        if (b-a <= tolerance) return [];
        const points = [at(a)];
        for (let i = Math.floor(a)+1; i < b-tolerance; i++) points.push(at(i));
        points.push(at(b));
        return points;
    };
    const removed = path(start,end);
    const retain = (drawing.open ? [[0,start],[end,count]] : [[end,start+count]])
        .filter(([a,b]) => b-a > tolerance);
    const pieces = retain.map(([a,b]) => path(a,b));
    const shared = drawing.open || removed.length !== 2 ? -1 : drawings.findIndex((other,index) => {
        if (index === drawingIndex || other.open) return false;
        return other.points.some((a,i) => {
            const b = other.points[(i+1)%other.points.length], span = difference(b,a), length = dot(span,span);
            return length > tolerance && removed.every(point => {
                const delta = difference(point,a), t = dot(delta,span)/length;
                return t >= -tolerance && t <= 1+tolerance && Math.abs(cross(delta,span)) <= tolerance*Math.sqrt(length);
            });
        });
    });
    return { removed,pieces,retain,shared };
}

if (typeof module !== "undefined") module.exports={extrudeProfile,binaryStl,shapeProfile,solveSketchRelations,
    analyzeSketchFreedom,sketchDegreesOfFreedom,sketchDragPosition,sketchDragAnchor,projectSketchDrag,
    splineControls,findSketchConflict,stitchSketchPath,closedSketchLoops,trimSketchSegment};
