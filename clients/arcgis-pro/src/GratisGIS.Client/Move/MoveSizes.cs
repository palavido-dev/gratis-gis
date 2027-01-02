// SPDX-License-Identifier: AGPL-3.0-or-later
namespace GratisGIS.Client.Move;

/// <summary>What the organization's storage quota allows. There is no default: a caller must say what it found.</summary>
public readonly record struct QuotaFacts
{
    private QuotaFacts(bool read, long? freeBytes) { Read = read; FreeBytes = freeBytes; }
    public bool Read { get; }
    /// <summary>Null with <see cref="Read"/> true means the org has no quota.</summary>
    public long? FreeBytes { get; }
    public static QuotaFacts Unread => default;
    public static QuotaFacts NoQuota => new(true, null);
    public static QuotaFacts Free(long bytes) => new(true, bytes);
}

/// <summary>Every size is null until it was read. A size that could not be read is never 0.</summary>
/// <param name="ExportBytes">Estimated size of the zipped geodatabase.</param>
/// <param name="AttachmentBytes">Total size of the attachments to upload.</param>
/// <param name="UploadLimitBytes">The largest single upload the portal takes.</param>
/// <param name="FreeDiskBytes">Free space where the export is written.</param>
public sealed record SizeFacts(long? ExportBytes, long? AttachmentBytes, long? UploadLimitBytes, long? FreeDiskBytes, QuotaFacts Quota);

public sealed record SizeFinding(string Code, bool Stops, string Message);

/// <summary>The size checks done before anything is copied (plan H2). Pure. Any size not read is a stop.</summary>
public static class MoveSizes
{
    /// <summary>The export is written, zipped and kept until the upload ends, so ask for this many times its size.</summary>
    public const double DiskMargin = 2.0;

    public static IReadOnlyList<SizeFinding> Check(SizeFacts f)
    {
        var r = new List<SizeFinding>();
        if (f.ExportBytes is null)
            r.Add(new("export-unread", true, "The size of the export has not been worked out, so the add-in cannot tell whether it fits."));
        if (f.AttachmentBytes is null)
            r.Add(new("attachments-unread", true, "The size of the attachments has not been read, so the add-in cannot tell whether they fit."));
        if (f.UploadLimitBytes is null)
            r.Add(new("upload-limit-unread", true, "The portal's upload limit has not been read, so the add-in cannot tell whether the data fits."));
        else if (f.ExportBytes is { } e && e > f.UploadLimitBytes)
            r.Add(new("upload-too-big", false, $"The zipped geodatabase (about {Mb(e)}) is over the portal's single upload limit of {Mb(f.UploadLimitBytes.Value)}. It will be sent in parts."));

        if (f.FreeDiskBytes is null)
            r.Add(new("disk-unread", true, "The free space on this computer has not been read."));
        else if (f.ExportBytes is { } x && x * DiskMargin > f.FreeDiskBytes)
            r.Add(new("disk-short", true, $"This computer has {Mb(f.FreeDiskBytes.Value)} free and the export needs about {Mb((long)(x * DiskMargin))}. Free some space or choose another folder."));

        if (!f.Quota.Read)
            r.Add(new("quota-unread", true, "The organization's storage quota has not been read."));
        else if (f.Quota.FreeBytes is { } q && f.ExportBytes is { } eb && f.AttachmentBytes is { } ab && eb + ab > q)
            r.Add(new("quota-short", true, $"The organization has {Mb(q)} of storage left and this layer needs about {Mb(eb + ab)} with its attachments. Nothing is copied."));
        return r;
    }

    private static string Mb(long bytes) => bytes >= 1L << 30 ? $"{bytes / (double)(1L << 30):0.#} GB" : $"{bytes / (double)(1L << 20):0.#} MB";
}
