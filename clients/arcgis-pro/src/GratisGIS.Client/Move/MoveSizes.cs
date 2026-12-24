// SPDX-License-Identifier: AGPL-3.0-or-later
namespace GratisGIS.Client.Move;

/// <param name="ExportBytes">Estimated size of the zipped geodatabase.</param>
/// <param name="AttachmentBytes">Total size of the attachments to upload.</param>
/// <param name="UploadLimitBytes">The largest single upload the portal takes. Null when not read.</param>
/// <param name="FreeDiskBytes">Free space where the export is written. Null when not read.</param>
/// <param name="QuotaFreeBytes">What the org's storage quota still allows. Null when the org has no quota.</param>
public sealed record SizeFacts(long ExportBytes, long AttachmentBytes, long? UploadLimitBytes, long? FreeDiskBytes, long? QuotaFreeBytes, bool QuotaRead = true);

public sealed record SizeFinding(string Code, bool Stops, string Message);

/// <summary>The size checks done before anything is copied (plan H2). Pure.</summary>
public static class MoveSizes
{
    /// <summary>The export is written, zipped and kept until the upload ends, so ask for this many times its size.</summary>
    public const double DiskMargin = 2.0;

    public static IReadOnlyList<SizeFinding> Check(SizeFacts f)
    {
        var r = new List<SizeFinding>();
        if (f.UploadLimitBytes is null)
            r.Add(new("upload-limit-unread", true, "The portal's upload limit has not been read, so the add-in cannot tell whether the data fits."));
        else if (f.ExportBytes > f.UploadLimitBytes)
            r.Add(new("upload-too-big", false, $"The zipped geodatabase (about {Mb(f.ExportBytes)}) is over the portal's single upload limit of {Mb(f.UploadLimitBytes.Value)}. It will be sent in parts."));

        if (f.FreeDiskBytes is null)
            r.Add(new("disk-unread", true, "The free space on this computer has not been read."));
        else if (f.ExportBytes * DiskMargin > f.FreeDiskBytes)
            r.Add(new("disk-short", true, $"This computer has {Mb(f.FreeDiskBytes.Value)} free and the export needs about {Mb((long)(f.ExportBytes * DiskMargin))}. Free some space or choose another folder."));

        if (!f.QuotaRead)
            r.Add(new("quota-unread", true, "The organization's storage quota has not been read."));
        else if (f.QuotaFreeBytes is { } q && f.ExportBytes + f.AttachmentBytes > q)
            r.Add(new("quota-short", true, $"The organization has {Mb(q)} of storage left and this layer needs about {Mb(f.ExportBytes + f.AttachmentBytes)} with its attachments. Nothing is copied."));
        return r;
    }

    private static string Mb(long bytes) => bytes >= 1L << 30 ? $"{bytes / (double)(1L << 30):0.#} GB" : $"{bytes / (double)(1L << 20):0.#} MB";
}
