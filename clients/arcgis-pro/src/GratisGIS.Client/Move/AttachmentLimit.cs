// SPDX-License-Identifier: AGPL-3.0-or-later
namespace GratisGIS.Client.Move;

/// <summary>The largest file the portal takes as an attachment. Read from the portal when it says, otherwise the limit the portal has always had.</summary>
public static class AttachmentLimit
{
    /// <summary>What portals have always taken (25 MB). Used only when the portal does not name a limit.</summary>
    public const long DefaultBytes = 25L * 1024 * 1024;

    public static long For(PortalInfo? info) => info?.AttachmentLimitBytes is > 0 and var n ? n : DefaultBytes;

    /// <summary>The files over the limit, largest first, so the check and the pre-flight name them before anything is copied.</summary>
    public static IReadOnlyList<SourceAttachment> Oversize(IEnumerable<SourceAttachment> files, long limitBytes) =>
        files.Where(f => f.SizeBytes > limitBytes).OrderByDescending(f => f.SizeBytes).ToList();
}
