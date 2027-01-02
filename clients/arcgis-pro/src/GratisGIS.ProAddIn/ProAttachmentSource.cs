// SPDX-License-Identifier: AGPL-3.0-or-later
// UNVERIFIED against ArcGIS Pro: written from the Pro SDK reference without Pro to compile in. Used only by the move, behind MoveGate.
using System.Security.Cryptography;
using ArcGIS.Core.Data;
using ArcGIS.Desktop.Framework.Threading.Tasks;
using ArcGIS.Desktop.Mapping;
using GratisGIS.Client.Move;

namespace GratisGIS.ProAddIn;

/// <summary>
/// The source layer's attachment table, read only. Every listing hashes the bytes it reads at that moment (never a value kept from before), a file
/// that cannot be read gets no hash (which stops the move), and a feature is named by its GlobalID in the portal's own form (lower case, no braces),
/// which is what the copy keeps as the portal feature id. The rules that plan and check the upload are in <see cref="AttachmentPlanner"/> and <see cref="PhotoMover"/>.
/// </summary>
internal sealed class ProAttachmentSource : IAttachmentSource
{
    private readonly FeatureLayer _layer;
    public ProAttachmentSource(FeatureLayer layer) => _layer = layer;

    private const string AttachId = "ATTACHMENTID", Rel = "REL_GLOBALID", Name = "ATT_NAME", Size = "DATA_SIZE", Data = "DATA";

    /// <summary>A GlobalID as the portal keeps it: lower case, no braces.</summary>
    internal static string Key(object? v) => (v?.ToString() ?? "").Trim().Trim('{', '}').ToLowerInvariant();

    private static byte[]? Bytes(object? blob)
    {
        if (blob is byte[] b) return b;
        if (blob is MemoryStream ms) return ms.ToArray();
        if (blob is Stream s) { using var copy = new MemoryStream(); s.CopyTo(copy); return copy.ToArray(); }
        return null;
    }

    private Table OpenAttachments(FeatureClass fc)
    {
        if (fc.GetDatastore() is not Geodatabase gdb) throw new InvalidOperationException("The layer is not in a geodatabase, so its attachments cannot be read.");
        return gdb.OpenDataset<Table>(fc.GetName() + "__ATTACH");
    }

    public Task<IReadOnlyList<SourceAttachment>> ListAsync(CancellationToken ct) =>
        QueuedTask.Run<IReadOnlyList<SourceAttachment>>(() =>
        {
            using var fc = _layer.GetFeatureClass();
            using var def = fc.GetDefinition();
            var oidField = def.GetObjectIDField();
            var gidField = def.GetGlobalIDField();
            // The record number people know (the object id), by the feature's GlobalID.
            var oidByKey = new Dictionary<string, string>(StringComparer.Ordinal);
            using (var fcur = fc.Search(new QueryFilter { SubFields = oidField + "," + gidField }, false))
                while (fcur.MoveNext())
                {
                    ct.ThrowIfCancellationRequested();
                    using var row = fcur.Current;
                    oidByKey[Key(row[gidField])] = Convert.ToString(row[oidField], System.Globalization.CultureInfo.InvariantCulture) ?? "";
                }
            var list = new List<SourceAttachment>();
            using var table = OpenAttachments(fc);
            using var cur = table.Search(new QueryFilter { SubFields = string.Join(",", AttachId, Rel, Name, Size, Data) }, false);
            while (cur.MoveNext())
            {
                ct.ThrowIfCancellationRequested();
                using var row = cur.Current;
                var key = Key(row[Rel]);
                var bytes = Bytes(row[Data]);
                list.Add(new SourceAttachment(key, oidByKey.TryGetValue(key, out var oid) ? oid : "?",
                    Convert.ToInt64(row[AttachId], System.Globalization.CultureInfo.InvariantCulture), Convert.ToString(row[Name]) ?? "",
                    bytes?.LongLength ?? Convert.ToInt64(row[Size] ?? 0L, System.Globalization.CultureInfo.InvariantCulture),
                    bytes is null ? null : Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant()));
            }
            return list;
        });

    /// <summary>The total size of the files, from the table's own size column (no file is read). Null when it cannot be read: that is a stop, never zero.</summary>
    public Task<long?> TotalBytesAsync(CancellationToken ct) =>
        QueuedTask.Run(() =>
        {
            try
            {
                using var fc = _layer.GetFeatureClass();
                using var table = OpenAttachments(fc);
                long total = 0;
                using var cur = table.Search(new QueryFilter { SubFields = Size }, false);
                while (cur.MoveNext()) { ct.ThrowIfCancellationRequested(); using var row = cur.Current; total += Convert.ToInt64(row[Size] ?? 0L, System.Globalization.CultureInfo.InvariantCulture); }
                return (long?)total;
            }
            catch (OperationCanceledException) { throw; }
            catch (Exception) { return null; }
        });

    public Task<byte[]> ReadAsync(SourceAttachment file, CancellationToken ct) =>
        QueuedTask.Run(() =>
        {
            using var fc = _layer.GetFeatureClass();
            using var table = OpenAttachments(fc);
            using var cur = table.Search(new QueryFilter { WhereClause = $"{AttachId} = {file.AttachmentId}", SubFields = AttachId + "," + Data }, false);
            if (!cur.MoveNext()) throw new IOException($"The file {file.FileName} is no longer in the source.");
            using var row = cur.Current;
            return Bytes(row[Data]) ?? throw new IOException($"The file {file.FileName} could not be read from the source.");
        });

    public Task<IReadOnlySet<string>> LiveFeatureKeysAsync(CancellationToken ct) =>
        QueuedTask.Run<IReadOnlySet<string>>(() =>
        {
            using var fc = _layer.GetFeatureClass();
            using var def = fc.GetDefinition();
            var gid = def.GetGlobalIDField();
            var keys = new HashSet<string>(StringComparer.Ordinal);
            using var cur = fc.Search(new QueryFilter { SubFields = gid }, false);
            while (cur.MoveNext()) { ct.ThrowIfCancellationRequested(); using var row = cur.Current; keys.Add(Key(row[gid])); }
            return keys;
        });
}
