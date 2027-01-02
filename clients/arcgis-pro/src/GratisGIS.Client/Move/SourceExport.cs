// SPDX-License-Identifier: AGPL-3.0-or-later
using System.IO.Compression;

namespace GratisGIS.Client.Move;

/// <summary>The export of the source did not finish or did not add up. Nothing was sent anywhere and nothing in the source was changed.</summary>
public sealed class SourceExportException : Exception
{
    public SourceExportException(string message, Exception? inner = null) : base(message, inner) { }
}

/// <summary>What the Pro add-in supplies for the export. Every method only reads the source.</summary>
public interface ISourceExporter
{
    /// <summary>Where the source stands right now (a time, state id or edit date). Called before anything else reads the source.</summary>
    Task<string> ReadSourcePointAsync(CancellationToken ct);
    /// <summary>How many rows the source holds right now, or null when that cannot be read.</summary>
    Task<long?> CountSourceAsync(CancellationToken ct);
    /// <summary>Writes the source as a new class named <paramref name="className"/> inside the new file geodatabase folder <paramref name="gdbPath"/>, in WGS84 at full precision.</summary>
    Task ExportAsync(string gdbPath, string className, IProgress<(double Fraction, string Message)>? progress, CancellationToken ct);
    /// <summary>How many rows the exported class holds, or null when that cannot be read.</summary>
    Task<long?> CountExportedAsync(string gdbPath, string className, CancellationToken ct);
}

/// <param name="ZipPath">The file to upload (a zipped file geodatabase).</param>
/// <param name="WorkFolder">The folder made for this export. <see cref="SourceExport.Clean"/> removes it once the copy is done.</param>
/// <param name="Rows">Rows in the export. Equal to the source's count before and after, or the export does not return.</param>
public sealed record SourceExportResult(string ZipPath, string WorkFolder, string ClassName, long Rows, string SourcePoint);

/// <summary>
/// The export step of a move, in a fixed order: room on the drive, the source point (before anything is read), the source count, the export,
/// the exported count, the source count again, then the zip. Any size or count that cannot be read, or that disagrees, stops the export.
/// It only writes inside a new folder it makes under <c>parentFolder</c>.
/// </summary>
public static class SourceExport
{
    /// <summary>The geodatabase plus its zip exist at once, so twice the estimate must be free.</summary>
    public const int RoomFactor = 2;

    public static bool ValidClassName(string? n) =>
        !string.IsNullOrEmpty(n) && n.Length <= 60 && (char.IsLetter(n[0]) && n[0] < 128) && n.All(c => c < 128 && (char.IsLetterOrDigit(c) || c == '_'));

    public static async Task<SourceExportResult> RunAsync(ISourceExporter source, string parentFolder, string className, long? estimatedBytes,
        Func<string, long?> freeBytes, IProgress<(double Fraction, string Message)>? progress = null, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(source);
        progress = SafeProgress<(double Fraction, string Message)>.Wrap(progress);
        if (!ValidClassName(className))
            throw new SourceExportException("The layer's name cannot be used as a name in the export. Nothing was exported.");
        if (estimatedBytes is not { } need || need < 0)
            throw new SourceExportException("The size of the export could not be worked out, so the room it needs is not known. Nothing was exported.");
        long? free;
        try { free = freeBytes(parentFolder); } catch (Exception) { free = null; }
        if (free is not { } room)
            throw new SourceExportException("The free space on the drive for the export could not be read. Nothing was exported.");
        if (room < checked(need * RoomFactor))
            throw new SourceExportException($"The drive for the export has {Mb(room)} MB free and the export needs about {Mb(need * RoomFactor)} MB. Free some space or pick another drive. Nothing was exported.");

        var work = Path.Combine(parentFolder, "gratisgis-move-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(work);
        try
        {
            ct.ThrowIfCancellationRequested();
            string point;
            try { point = await source.ReadSourcePointAsync(ct).ConfigureAwait(false); }
            catch (OperationCanceledException) { throw; }
            catch (Exception ex) { throw new SourceExportException("Where the source stands could not be read, so the export did not start.", ex); }
            if (string.IsNullOrWhiteSpace(point))
                throw new SourceExportException("Where the source stands could not be read, so the export did not start.");

            var before = await CountAsync(source, ct, "the source").ConfigureAwait(false);
            var gdb = Path.Combine(work, className + ".gdb");
            progress?.Report((0.05, "Exporting the layer"));
            try { await source.ExportAsync(gdb, className, Scale(progress, 0.05, 0.8), ct).ConfigureAwait(false); }
            catch (OperationCanceledException) { throw; }
            catch (SourceExportException) { throw; }
            catch (Exception ex) { throw new SourceExportException("The export failed: " + ex.Message + " Nothing was sent and the source was not changed.", ex); }
            if (!Directory.Exists(gdb))
                throw new SourceExportException("The export finished but left no geodatabase. Nothing was sent.");

            long? exported;
            try { exported = await source.CountExportedAsync(gdb, className, ct).ConfigureAwait(false); }
            catch (OperationCanceledException) { throw; }
            catch (Exception) { exported = null; }
            if (exported is not { } ex2) throw new SourceExportException("The rows in the export could not be counted, so it cannot be compared with the source. Nothing was sent.");
            if (ex2 != before) throw new SourceExportException($"The export holds {ex2} rows but the source had {before}. Nothing was sent.");

            var after = await CountAsync(source, ct, "the source after the export").ConfigureAwait(false);
            if (after != before)
                throw new SourceExportException($"The source changed while it was exported ({before} rows before, {after} after). Export again once the editing has stopped. Nothing was sent.");

            progress?.Report((0.9, "Packing the export"));
            ct.ThrowIfCancellationRequested();
            var zip = Path.Combine(work, className + ".gdb.zip");
            ZipFile.CreateFromDirectory(gdb, zip, CompressionLevel.Fastest, includeBaseDirectory: true);
            progress?.Report((1, "Export ready"));
            return new SourceExportResult(zip, work, className, before, point);
        }
        catch
        {
            Clean(work);
            throw;
        }
    }

    private static async Task<long> CountAsync(ISourceExporter s, CancellationToken ct, string what)
    {
        long? n;
        try { n = await s.CountSourceAsync(ct).ConfigureAwait(false); }
        catch (OperationCanceledException) { throw; }
        catch (Exception) { n = null; }
        return n is { } v && v >= 0 ? v : throw new SourceExportException($"The rows in {what} could not be counted. Nothing was exported.");
    }

    /// <summary>Removes the folder an export made. Only a folder this class made (by its name) is removed; anything else is left alone.</summary>
    public static void Clean(string workFolder)
    {
        try
        {
            if (Path.GetFileName(workFolder.TrimEnd('/', '\\')).StartsWith("gratisgis-move-", StringComparison.Ordinal) && Directory.Exists(workFolder))
                Directory.Delete(workFolder, true);
        }
        catch (Exception) { /* a temp folder that stays is harmless */ }
    }

    private static string Mb(long bytes) => (bytes / (1024 * 1024)).ToString(System.Globalization.CultureInfo.InvariantCulture);

    private static IProgress<(double Fraction, string Message)>? Scale(IProgress<(double Fraction, string Message)>? p, double from, double span) =>
        p is null ? null : new Progress<(double Fraction, string Message)>(v => p.Report((from + Math.Clamp(v.Fraction, 0, 1) * span, v.Message)));
}
