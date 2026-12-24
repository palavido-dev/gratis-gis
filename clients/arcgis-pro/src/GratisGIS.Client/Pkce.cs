// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Security.Cryptography;
using System.Text;

namespace GratisGIS.Client.Auth;

/// <summary>A PKCE (RFC 7636) verifier and its S256 challenge.</summary>
public sealed record PkceChallenge(string Verifier, string Challenge)
{
    public const string Method = "S256";

    public static PkceChallenge Generate()
    {
        var verifier = B64Url(RandomNumberGenerator.GetBytes(96));
        return new PkceChallenge(verifier, ChallengeFor(verifier));
    }

    public static string ChallengeFor(string verifier) =>
        B64Url(SHA256.HashData(Encoding.ASCII.GetBytes(verifier)));

    internal static string B64Url(byte[] raw) =>
        Convert.ToBase64String(raw).TrimEnd('=').Replace('+', '-').Replace('/', '_');
}
