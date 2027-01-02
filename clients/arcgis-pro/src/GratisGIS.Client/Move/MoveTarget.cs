// SPDX-License-Identifier: AGPL-3.0-or-later
using GratisGIS.Client.Publish;

namespace GratisGIS.Client.Move;

/// <summary>The portal item and layer a move copies into. The layer is empty: the rows come in with the copy.</summary>
public sealed record MoveTargetLayer(string ItemId, string LayerId, string Title);

/// <summary>The empty target could not be made. Nothing was copied and nothing in the source was changed.</summary>
public sealed class MoveTargetException : Exception
{
    public MoveTargetException(string message, Exception? inner = null) : base(message, inner) { }
}

/// <summary>
/// Makes the portal layer a move copies into, from an export that holds the layer's schema and no rows (so a 50 GB layer is not sent twice).
/// The portal reads the fields and domains from the file, the item is made private, and the layer is left empty for the copy to replace into.
/// </summary>
public static class MoveTarget
{
    public static async Task<MoveTargetLayer> CreateAsync(PortalClient client, string schemaZipPath, string className, string title, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(client);
        if (string.IsNullOrWhiteSpace(title)) throw new MoveTargetException("The new layer needs a title.");
        StageResult staged;
        try
        {
            staged = await PublishApi.StageAsync(client, Path.GetFileName(schemaZipPath), () => File.OpenRead(schemaZipPath), ct).ConfigureAwait(false);
        }
        catch (OperationCanceledException) { throw; }
        catch (PortalException ex) { throw new MoveTargetException("The portal could not read the layer's schema: " + ex.Message, ex); }

        // Exactly one layer, and it is the one exported. Anything else is not guessed at.
        var matches = staged.Layers.Where(l => string.Equals(l.Name, className, StringComparison.OrdinalIgnoreCase)).ToList();
        if (matches.Count != 1 || staged.Layers.Count != 1)
            throw new MoveTargetException($"The portal found {staged.Layers.Count} layers in the schema file and the move expects exactly one, \"{className}\". Nothing was created.");

        var layer = DataLayerEnvelope.LayerFromProbe(matches[0]);
        try
        {
            var item = await new ItemsApi(client).CreateAsync("data_layer", title.Trim(), DataLayerEnvelope.Build(new[] { layer }), null, "private", ct).ConfigureAwait(false);
            return new MoveTargetLayer(item.Id, (string)layer["id"]!, item.Title);
        }
        catch (OperationCanceledException) { throw; }
        catch (PortalException ex) { throw new MoveTargetException("The portal could not create the layer: " + ex.Message, ex); }
    }
}
