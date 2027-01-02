// SPDX-License-Identifier: AGPL-3.0-or-later
using GratisGIS.Client.Move;
using Xunit;

namespace GratisGIS.Client.Tests;

public class SavedConnectionTests
{
    private const string Json = "{\"WorkspaceConnectionString\":\"ENCRYPTED_PASSWORD=00022e68hunter2secret;DATABASE=sde\"}";
    private static byte[] Flip(byte[] b) => b.Select(x => (byte)(x ^ 0x5A)).Reverse().ToArray();
    private static byte[] Unflip(byte[] b) => b.Reverse().Select(x => (byte)(x ^ 0x5A)).ToArray();

    [Fact]
    public void FileHoldsNoReadablePassword()
    {
        var file = SavedConnection.Build("Parcels", "uri", Json, "X > 1", DateTimeOffset.UtcNow, Flip);
        Assert.DoesNotContain("hunter2", file);
        Assert.DoesNotContain("ENCRYPTED_PASSWORD", file);
        Assert.DoesNotContain("WorkspaceConnectionString", file);
    }

    [Fact]
    public void RoundTripsWithTheSameProtector() =>
        Assert.Equal(Json, SavedConnection.Read(SavedConnection.Build("Parcels", "uri", Json, null, DateTimeOffset.UtcNow, Flip), Unflip));

    [Fact]
    public void AnUnreadableFileReadsAsNothing()
    {
        var file = SavedConnection.Build("Parcels", "uri", Json, null, DateTimeOffset.UtcNow, Flip);
        Assert.Null(SavedConnection.Read(file, _ => throw new System.Security.Cryptography.CryptographicException("other account")));
        Assert.Null(SavedConnection.Read("not json", Unflip));
        Assert.Null(SavedConnection.Read("{\"connection\":\"" + Json.Replace("\"", "\\\"") + "\"}", Unflip));
    }

    [Fact]
    public void NothingToSaveIsRefused() =>
        Assert.Throws<ArgumentException>(() => SavedConnection.Build("Parcels", "uri", "", null, DateTimeOffset.UtcNow, Flip));
}
