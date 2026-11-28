using System.Runtime.InteropServices.JavaScript;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Runtime.Versioning;
using System.Windows.Media.Media3D;

namespace LayerCAD;

[SupportedOSPlatform("browser")]
public static partial class BrowserGeometry
{
    public static void Main() {}

    [JSExport]
    public static string BuildPart(string json)
    {
        var part = JsonSerializer.Deserialize(json, BrowserJson.Default.Part);
        if (part is null || !part.IsValid())
            throw new ArgumentException("This part has invalid geometry or dimensions.");
        return JsonSerializer.Serialize(Geometry.Build(part), BrowserJson.Default.ListTriangle);
    }

    [JSExport]
    public static string PickFace(string json)
    {
        var request = JsonSerializer.Deserialize(json, BrowserJson.Default.FacePickRequest);
        if (request is null || request.Part.Kind == PartKind.Sketch || !request.Part.IsValid())
            return "null";
        var mesh = Geometry.Build(request.Part);
        var picker = new TrianglePicker(mesh);
        double distance = double.PositiveInfinity;
        int index = picker.Find(request.Origin, request.Direction, 0, bothSides: true, ref distance);
        var surface = index < 0 ? null : SketchSurface.Find(request.Part, mesh, index);
        if (surface is null)
            return "null";
        var center = surface.Center();
        var guide = surface.Guide(center).Select(edge => new[] { edge.Start, edge.End }).ToArray();
        return JsonSerializer.Serialize(new FacePickResult(center, surface.Frame, guide, distance,
            request.Origin + request.Direction * distance), BrowserJson.Default.FacePickResult);
    }

    [JSExport]
    public static string Bevel(string json, double amount, bool rounded)
    {
        var request = FeatureRequest(json);
        var result = FindBoreRim(request) is { } rim
            ? BevelBoreRim(request.Part, rim, amount, rounded)
            : BeveledPart(request, amount, rounded).Part;
        return JsonSerializer.Serialize(result, BrowserJson.Default.Part);
    }

    private sealed record BoreRim(int Index, HolePrism Prism, bool FromEnd, Point3D Point, Vector3D Radial);

    private static BoreRim? FindBoreRim(FeaturePickRequest request)
    {
        if (request.Kind != "Edge" || request.Point is not { } point || request.Frame is not { } frame ||
            request.Part.Holes is not { Length: > 0 } holes) return null;
        var offset = new Vector3D(request.Part.X, request.Part.Y, request.Part.Z);
        for (int i = 0; i < holes.Length; i++)
        {
            var hole = holes[i];
            if (HolePrism.Create(request.Part, hole.Axis) is not { } prism) continue;
            var axial = Vector3D.DotProduct(frame.Normal, prism.Frame.Normal);
            if (Math.Abs(axial) < 0.999999 || !hole.Through && (axial > 0) != hole.FromEnd) continue;
            bool fromEnd = axial > 0;
            var center = prism.Vertex(hole.Center, fromEnd ? prism.Thickness : 0, offset);
            var radial = point - center;
            var radius = (fromEnd == hole.FromEnd ? hole.OpeningDiameter : hole.Diameter) / 2;
            if (Math.Abs(Vector3D.DotProduct(radial, prism.Frame.Normal)) > 1e-5 ||
                Math.Abs(radial.Length - radius) > Math.Max(1e-5, radius * 0.001)) continue;
            radial.Normalize();
            return new BoreRim(i, prism, fromEnd, center + radial * radius, radial);
        }
        return null;
    }

    private static Part BevelBoreRim(Part part, BoreRim rim, double amount, bool rounded)
    {
        if (rounded) throw new ArgumentException("Choose Flat to bevel a hole rim.");
        if (!Part.ValidDimension(amount)) throw new ArgumentException("Enter a positive bevel size.");
        var holes = (HoleCut[])part.Holes!.Clone();
        var hole = holes[rim.Index];
        if (hole.Seat is not null && (rim.FromEnd != hole.FromEnd || hole.Seat.Kind != HoleSeatKind.Countersink))
            throw new ArgumentException("This hole already has a different seat.");
        holes[rim.Index] = hole with
        {
            FromEnd = rim.FromEnd,
            Seat = new HoleSeat(HoleSeatKind.Countersink, hole.Diameter + 2 * amount, Angle: 90)
        };
        var result = part with { Holes = holes };
        if (!result.IsValid()) throw new ArgumentException("The bevel is too large for the hole and surrounding material.");
        return result;
    }

    private static (Part Part, BoxBevelTarget[] Targets) BeveledPart(FeaturePickRequest request, double amount, bool rounded)
    {
        var part = request.Part;
        var normal = request.Frame?.Normal ?? new Vector3D(0, 0, 1);
        IEnumerable<BoxBevelTarget> targets;
        if (part.BevelBox() is { } box)
        {
            var face = BoxBevelTarget.FromNormal(normal);
            if (face.AxisCount != 1)
                throw new ArgumentException("Choose an original flat face, edge, or corner.");
            targets = BoxBevelTarget.Edges.Where(edge => edge.OnFace(face));
            if (request.Point is { } point && request.Kind is "Edge" or "Corner")
            {
                static int Sign(double value, double center, double half) =>
                    Math.Abs(Math.Abs(value - center) - half) < 1e-5 ? Math.Sign(value - center) : 0;
                var target = new BoxBevelTarget(Sign(point.X, box.X, box.Width / 2),
                    Sign(point.Y, box.Y, box.Depth / 2), Sign(point.Z, box.Z + box.Height / 2, box.Height / 2));
                if (target.AxisCount != (request.Kind == "Corner" ? 3 : 2))
                    throw new ArgumentException("Choose an original box edge or corner.");
                targets = [target];
            }
        }
        else if (PolygonBevel.Create(part) is { } polygon)
        {
            targets = polygon.Perimeter(polygon.Face(normal));
            if (request.Point is { } point && request.Kind is "Edge" or "Corner")
            {
                var candidates = request.Kind == "Corner" ? polygon.Corners() : polygon.Edges();
                double Distance(BoxBevelTarget target)
                {
                    if (request.Kind == "Corner") return (polygon.Corner(target) - point).LengthSquared;
                    var (start, end) = polygon.Segment(target);
                    var span = end - start;
                    var ratio = Math.Clamp(Vector3D.DotProduct(point - start, span) / span.LengthSquared, 0, 1);
                    return (start + span * ratio - point).LengthSquared;
                }
                var nearest = candidates.MinBy(Distance);
                if (Distance(nearest) > 1e-8)
                    throw new ArgumentException("Choose an original profile edge or corner.");
                targets = [nearest];
            }
        }
        else if (RoundBevel.Surface(part) is { } round)
        {
            var axial = Vector3D.DotProduct(normal, round.Prism.Frame.Normal);
            if (request.Frame is not null && Math.Abs(axial) < 0.999999)
                throw new ArgumentException("Choose a circular end face or rim.");
            targets = [RoundBevel.Rim(request.Frame is null || axial > 0)];
        }
        else throw new ArgumentException("Bevel supports box edges, convex sketch extrusions, and circular rims.");

        var cuts = (part.BevelCuts ?? []).ToDictionary(cut => cut.Target);
        var selected = targets.ToArray();
        var angle = rounded ? null : request.BevelAngle;
        if (angle is double degrees && (!double.IsFinite(degrees) || degrees is < 1 or > 89))
            throw new ArgumentException("Enter a bevel angle between 1° and 89°.");
        foreach (var target in selected) cuts[target] = new BoxBevelCut(target, amount, Rounded: rounded, Angle: angle);
        var result = part with { Bevel = 0, BevelCuts = cuts.Values.ToArray() };
        if (!result.IsValid()) throw new ArgumentException("The bevel is too large or this geometry cannot be beveled.");
        return (result, selected);
    }

    [JSExport]
    public static string BevelPreview(string json, double amount, bool rounded)
    {
        var request = FeatureRequest(json);
        if (FindBoreRim(request) is { } rim)
        {
            var updated = BevelBoreRim(request.Part, rim, amount, rounded);
            var hole = updated.Holes![rim.Index];
            var offset = new Vector3D(updated.X, updated.Y, updated.Z);
            var axis = rim.Prism.Frame.Normal;
            var region = HoleGeometry.Bore(rim.Prism, hole, HolePrism.Circle(hole.Center, hole.Diameter / 2), offset)
                .Where(triangle => Math.Abs(Vector3D.DotProduct(TriangleNormal(triangle), axis)) is > 1e-6 and < 0.999999)
                .ToArray();
            var outward = rim.Radial + axis * (rim.FromEnd ? -1 : 1);
            return SerializePreview(region, rim.Point, outward / outward.Length, amount * Math.Sqrt(2));
        }
        var (result, targets) = BeveledPart(request, amount, rounded);
        var handle = targets[0];
        var cut = result.BevelCuts!.First(item => item.Target == handle);
        Point3D origin;
        Vector3D direction;
        double length;
        Func<Triangle, bool> highlight;
        if (PolygonBevel.Create(result) is { } polygon)
        {
            (origin, direction, length) = polygon.Arrow(cut);
            highlight = polygon.Highlight(result.BevelCuts!.Where(item => targets.Contains(item.Target)));
        }
        else if (RoundBevel.Surface(request.Part) is { } round)
        {
            var offset = new Vector3D(result.X, result.Y, result.Z);
            var center = round.Prism.Vertex(round.Center, handle.Z > 0 ? round.High : round.Low, offset);
            var axis = round.Prism.Frame.Normal;
            var radial = (request.Point ?? center) - center;
            radial -= axis * Vector3D.DotProduct(radial, axis);
            if (radial.LengthSquared < 1e-8) radial = round.Prism.Frame.Horizontal.Vector;
            radial.Normalize();
            origin = center + radial * round.Radius;
            direction = -(radial + axis * (handle.Z * cut.Slope));
            length = amount / direction.Length;
            direction.Normalize();
            highlight = triangle =>
            {
                double axial = Vector3D.DotProduct(TriangleNormal(triangle), axis);
                return Math.Abs(axial) is > 1e-6 and < 0.999999 && targets.Contains(RoundBevel.Rim(axial > 0));
            };
        }
        else
        {
            var box = result.BevelBox()!;
            origin = new Point3D(box.X + handle.X * box.Width / 2, box.Y + handle.Y * box.Depth / 2,
                box.Z + (handle.Z + 1) * box.Height / 2);
            direction = -cut.FlatNormal;
            length = amount / direction.Length;
            direction.Normalize();
            highlight = triangle =>
            {
                var target = BoxBevelTarget.FromNormal(TriangleNormal(triangle));
                return targets.Contains(target) || rounded && target.AxisCount == 3 &&
                    targets.Contains(target with { X = 0 }) && targets.Contains(target with { Y = 0 }) &&
                    targets.Contains(target with { Z = 0 });
            };
        }
        return SerializePreview(Geometry.Build(result).Where(highlight).ToArray(), origin, direction, length);
    }

    private static Vector3D TriangleNormal(Triangle triangle)
    {
        var normal = Vector3D.CrossProduct(triangle.B - triangle.A, triangle.C - triangle.A);
        normal.Normalize();
        return normal;
    }

    [JSExport]
    public static string Hole(string json, double diameter) =>
        JsonSerializer.Serialize(HoleChange(json, diameter).Result, BrowserJson.Default.Part);

    [JSExport]
    public static string HolePreview(string json, double diameter)
    {
        var change = HoleChange(json, diameter);
        return SerializePreview(change.Region, change.ArrowStart!.Value, change.ArrowDirection, change.ArrowLength);
    }

    [JSExport]
    public static double HoleDefaultDiameter(string json)
    {
        var placement = GetHolePlacement(FeatureRequest(json));
        return Math.Clamp(Math.Floor(placement.Clearance * 100) / 100, 0.01, 5);
    }

    private static string SerializePreview(IReadOnlyList<Triangle> region, Point3D origin, Vector3D direction, double length) =>
        JsonSerializer.Serialize(new FeaturePreviewResult(region, origin, origin + direction * length),
            BrowserJson.Default.FeaturePreviewResult);

    private static BuildChange HoleChange(string json, double diameter)
    {
        var request = FeatureRequest(json);
        var placement = GetHolePlacement(request);
        if (!Part.ValidDimension(diameter))
            throw new ArgumentException("Enter a positive hole diameter.");
        var seat = request.HoleType switch
        {
            "Counterbore" => new HoleSeat(HoleSeatKind.Counterbore, request.SeatDiameter, Depth: request.SeatSize),
            "Countersink" => new HoleSeat(HoleSeatKind.Countersink, request.SeatDiameter, Angle: request.SeatSize),
            _ => null
        };
        var change = placement.Preview(diameter, request.Depth, request.Through, seat);
        return change ?? throw new ArgumentException("The hole does not fit at that point. Use a smaller diameter or pick another point.");
    }

    private static HolePlacement GetHolePlacement(FeaturePickRequest request) =>
        request.Point is { } point && request.Frame is { } frame &&
        HolePlacement.Find(request.Part, point, frame.Normal) is { } placement
            ? placement : throw new ArgumentException("Select a clear point on a flat end or face.");

    [JSExport]
    public static string Thread(string json, int surfaceIndex, string metric, double length, double pitch, double depth,
        double chamfer, bool leftHanded, bool reverse)
    {
        var part = JsonSerializer.Deserialize(json, BrowserJson.Default.Part)
            ?? throw new ArgumentException("Select a body.");
        var surface = ThreadSurface.Get(part, surfaceIndex)
            ?? throw new ArgumentException("Choose a cylindrical outer surface, tube bore, or existing hole.");
        if (chamfer != 0 && !Part.ValidDimension(chamfer))
            throw new ArgumentException("Enter a chamfer of 0 mm or at least 0.01 mm.");
        if (chamfer > 0 && surfaceIndex >= 0)
        {
            var holes = (HoleCut[])part.Holes!.Clone();
            var hole = holes[surfaceIndex];
            if (hole.Seat is not null && (hole.Seat.Kind != HoleSeatKind.Countersink || hole.Seat.Angle != 90))
                throw new ArgumentException("The hole already has a different seat.");
            if (reverse && !hole.Through)
                throw new ArgumentException("A blind hole can only be threaded from its opening.");
            holes[surfaceIndex] = hole with { FromEnd = reverse ? !hole.FromEnd : hole.FromEnd,
                Seat = new HoleSeat(HoleSeatKind.Countersink, hole.Diameter + 2 * chamfer, Angle: 90) };
            part = part with { Holes = holes };
            if (!HoleGeometry.IsValid(part) || ThreadSurface.Get(part, surfaceIndex) is not { } shortened)
                throw new ArgumentException("Reduce the chamfer to fit the hole opening.");
            surface = shortened;
        }
        double DiameterError(MetricThreadSize item) => Math.Abs(ThreadGeometry.MajorDiameter(surface, item) - item.Diameter);
        bool ValidSize(MetricThreadSize size) => ThreadGeometry.FitsStock(surface, size) &&
            DiameterError(size) <= Math.Max(0.05, size.Pitch * 0.16);
        bool automatic = string.IsNullOrWhiteSpace(metric);
        var size = metric == "custom" ? null : automatic
            ? MetricThreadSize.Coarse.Where(ValidSize).MinBy(DiameterError)
            : MetricThreadSize.Find(metric.Trim().ToUpperInvariant());
        if (!automatic && metric != "custom" && (size is null || !ValidSize(size)))
            throw new ArgumentException("Use a shaft at the nominal diameter or a bore sized for tapping.");
        if (automatic && size is null)
        {
            pitch = Math.Clamp(surface.Radius * 0.2, 0.02, 3.5);
            depth = Math.Clamp(surface.Radius * 0.08, 0.01, 1.5);
        }
        pitch = size?.Pitch ?? pitch;
        depth = size?.RadialDepth(surface.External) ?? depth;
        if (length == 0) length = Math.Min(surface.Length, pitch * 40);
        var fromEnd = surfaceIndex < 0 ? !reverse : part.Holes![surfaceIndex].FromEnd;
        if (reverse && surfaceIndex >= 0 && chamfer == 0)
        {
            if (!part.Holes![surfaceIndex].Through)
                throw new ArgumentException("A blind hole can only be threaded from its opening.");
            fromEnd = !fromEnd;
        }
        var thread = new ThreadSpec(surfaceIndex, pitch, depth, length, leftHanded, fromEnd, size?.Name,
            StartChamfer: surfaceIndex < 0 ? chamfer : 0);
        return FeatureResult(part with { Threads = [.. (part.Threads ?? []).Where(item => item.Surface != surfaceIndex), thread] },
            "The thread does not fit this surface. Try a shorter length or allow more clearance.");
    }

    private static FeaturePickRequest FeatureRequest(string json) =>
        JsonSerializer.Deserialize(json, BrowserJson.Default.FeaturePickRequest)
            ?? throw new ArgumentException("Select a body.");

    private static string FeatureResult(Part part, string error) => part.IsValid()
        ? JsonSerializer.Serialize(part, BrowserJson.Default.Part)
        : throw new ArgumentException(error);

    [JSExport]
    public static string Constrain(string json)
    {
        var request = JsonSerializer.Deserialize(json, BrowserJson.Default.ConstraintRequest);
        if (request is null || request.Points.Length is < 3 or > SketchGeometry.MaxVertices ||
            (uint)request.Preferred >= request.Points.Length ||
            request.Rules.Any(rule => (uint)rule.Vertex >= request.Points.Length || !Enum.IsDefined(rule.Kind)))
            throw new ArgumentException("Select a valid sketch vertex.");
        var solved = SketchConstraintSolver.Solve(request.Points, request.Rules, request.Preferred);
        if (!SketchGeometry.TryTriangulate(solved, out _, out _))
            throw new ArgumentException("That constraint would make the profile invalid.");
        return JsonSerializer.Serialize(solved, BrowserJson.Default.SketchPointArray);
    }

    [JSExport]
    public static string Model(string tool, string json, double a, double b, double c, double d)
    {
        var parts = JsonSerializer.Deserialize(json, BrowserJson.Default.PartArray) ?? [];
        if (parts.Any(part => !part.IsValid()) || !new[] { a,b,c,d }.All(double.IsFinite))
            throw new ArgumentException("Invalid modeling inputs.");
        var mesh = tool switch
        {
            "Sphere" when Part.ValidDimension(a) => ModelingMeshes.Sphere(a / 2),
            "Torus" when Part.ValidDimension(a) && Part.ValidDimension(b) && b < a => ModelingMeshes.Torus(a,b),
            "Coil" when Part.ValidDimension(a) && Part.ValidDimension(b) && b < a && c >= 2*b && c <= 10000 && d is >= 0.25 and <= 30 =>
                ModelingMeshes.Coil(a,b,c,d),
            "Revolve" when parts is [{ Profile: { } outline } sketch] => ModelingMeshes.Revolve(sketch,outline,b != 0,a),
            "Loft" when parts.Count(part => part.Profile is not null) >= 2 =>
                ModelingMeshes.Loft(parts.Where(part => part.Profile is not null).Select(part => (part,part.Profile!)).ToArray(),
                    parts.LastOrDefault() is { Profile: null, OpenPaths: { Length: > 0 } rail } guide ? (guide, rail[0]) : null),
            "Sweep" when parts is [{ Profile: { } sweepProfile }, { OpenPaths: { Length: > 0 } sweepPaths } pathSketch] =>
                ModelingMeshes.Sweep(pathSketch, sweepPaths[0], sweepProfile, centerProfile: false),
            "Pipe" when parts is [{ OpenPaths: { Length: > 0 } paths } sketch] && a > b && b > 0 =>
                ModelingMeshes.Pipe(sketch,paths[0],a,b),
            "Rib" when parts is [{ OpenPaths: { Length: > 0 } paths } sketch] &&
                Part.ValidDimension(a) && Part.ValidDimension(b) =>
                ModelingMeshes.Sweep(sketch, paths[0],
                    [new(-a / 2, 0), new(a / 2, 0), new(a / 2, b), new(-a / 2, b)], centerProfile: false),
            _ => null
        };
        if (mesh is null || !new MeshData(mesh.ToArray()).IsValid())
            throw new ArgumentException("The tool could not build a valid body from these inputs.");
        return JsonSerializer.Serialize(mesh, BrowserJson.Default.ListTriangle);
    }
}

[JsonSerializable(typeof(Part))]
[JsonSerializable(typeof(Part[]))]
[JsonSerializable(typeof(List<Triangle>))]
[JsonSerializable(typeof(FacePickRequest))]
[JsonSerializable(typeof(FacePickResult))]
[JsonSerializable(typeof(FeaturePickRequest))]
[JsonSerializable(typeof(FeaturePreviewResult))]
[JsonSerializable(typeof(ConstraintRequest))]
[JsonSerializable(typeof(SketchPoint[]))]
internal partial class BrowserJson : JsonSerializerContext;

internal sealed record FacePickRequest(Part Part, Point3D Origin, Vector3D Direction);
internal sealed record FacePickResult(Point3D Center, SketchFrame Frame, SketchPoint[][] Guide, double Distance, Point3D Point);
internal sealed record FeaturePickRequest(Part Part, string? Kind, Point3D? Point, SketchFrame? Frame,
    bool Through = true, double Depth = 0, string? HoleType = null, double SeatDiameter = 0, double SeatSize = 0,
    double? BevelAngle = null);
internal sealed record FeaturePreviewResult(IReadOnlyList<Triangle> Region, Point3D Origin, Point3D End);
internal sealed record ConstraintRequest(SketchPoint[] Points, ProfileConstraint[] Rules, int Preferred);
