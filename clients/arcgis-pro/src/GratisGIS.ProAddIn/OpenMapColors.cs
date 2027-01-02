// SPDX-License-Identifier: AGPL-3.0-or-later
// UNVERIFIED against ArcGIS Pro: compiled only by the Windows build.
using ArcGIS.Core.CIM;
using ArcGIS.Desktop.Mapping;
using GratisGIS.Client;

namespace GratisGIS.ProAddIn;

/// <summary>
/// Gives an opened portal layer the colors the portal map gives it: one color, a color per value, or a color per number range.
/// Close to the portal, not identical. Runs on the main CIM thread (inside QueuedTask.Run). The layer only changes in Pro.
/// </summary>
internal static class OpenMapColors
{
    public static void Apply(FeatureLayer layer, LayerColors colors, ColorsToApply plan)
    {
        var geometry = layer.ShapeType;
        CIMSymbolReference? Symbol(Rgba main)
        {
            switch (geometry)
            {
                case ArcGIS.Core.CIM.esriGeometryType.esriGeometryPoint:
                case ArcGIS.Core.CIM.esriGeometryType.esriGeometryMultipoint:
                {
                    var p = colors.Point;
                    var size = Math.Max(2, (p?.Radius ?? 5) * 2 * 0.75);
                    return SymbolFactory.Instance.ConstructPointSymbol(Color(main), size, SimpleMarkerStyle.Circle).MakeSymbolReference();
                }
                case ArcGIS.Core.CIM.esriGeometryType.esriGeometryPolyline:
                    return SymbolFactory.Instance.ConstructLineSymbol(Color(main), Math.Max(0.5, (colors.Line?.Width ?? 2) * 0.75), SimpleLineStyle.Solid).MakeSymbolReference();
                case ArcGIS.Core.CIM.esriGeometryType.esriGeometryPolygon:
                {
                    var g = colors.Polygon;
                    var stroke = SymbolFactory.Instance.ConstructStroke(Color(g?.Stroke ?? new Rgba(51, 51, 51, 1)), Math.Max(0.25, (g?.StrokeWidth ?? 1) * 0.75), SimpleLineStyle.Solid);
                    return SymbolFactory.Instance.ConstructPolygonSymbol(Color(main, g?.FillOpacity ?? 1), SimpleFillStyle.Solid, stroke).MakeSymbolReference();
                }
                default: return null;
            }
        }

        // The color a layer with one color uses: the point or line color, or the polygon's fill.
        var baseColor = geometry switch
        {
            ArcGIS.Core.CIM.esriGeometryType.esriGeometryPolyline => colors.Line?.Color,
            ArcGIS.Core.CIM.esriGeometryType.esriGeometryPolygon => colors.Polygon?.Fill,
            _ => colors.Point?.Color,
        };
        if (baseColor is null || Symbol(baseColor) is not { } baseSymbol) return; // this layer's geometry has no color in the portal map: Pro's own stays

        CIMRenderer renderer;
        if (plan.Kind == "unique-values")
        {
            renderer = new CIMUniqueValueRenderer
            {
                Fields = new[] { plan.FieldName! },
                UseDefaultSymbol = true,
                DefaultSymbol = baseSymbol,
                DefaultLabel = "Other",
                Groups = new[]
                {
                    new CIMUniqueValueGroup
                    {
                        Classes = colors.Categories.Select(c => new CIMUniqueValueClass
                        {
                            Label = c.Value,
                            Symbol = Symbol(c.Color),
                            Values = new[] { new CIMUniqueValue { FieldValues = new[] { c.Value } } },
                        }).ToArray(),
                    },
                },
            };
        }
        else if (plan.Kind == "class-breaks")
        {
            var breaks = new List<CIMClassBreak>();
            for (var i = 0; i < colors.Colors.Count; i++)
                breaks.Add(new CIMClassBreak
                {
                    UpperBound = i == colors.Stops.Count ? double.MaxValue : ColorsToApply.NextBelow(colors.Stops[i]),
                    Label = ColorsToApply.RangeLabel(colors.Stops, i),
                    Symbol = Symbol(colors.Colors[i]),
                });
            renderer = new CIMClassBreaksRenderer { Field = plan.FieldName!, MinimumBreak = -double.MaxValue, Breaks = breaks.ToArray() };
        }
        else renderer = new CIMSimpleRenderer { Symbol = baseSymbol };

        if (layer.GetDefinition() is CIMFeatureLayer def)
        {
            def.Renderer = renderer;
            layer.SetDefinition(def);
        }
    }

    private static CIMColor Color(Rgba c, double extraOpacity = 1) =>
        ColorFactory.Instance.CreateRGBColor(c.R, c.G, c.B, (int)Math.Round(Math.Clamp(c.A * extraOpacity, 0, 1) * 100));
}
