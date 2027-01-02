using System.Net;
using System.Text.Json;
using GratisGIS.Client.Auth;
using GratisGIS.Client.Publish;

namespace GratisGIS.Client.Tests;

public class DiscoveryTests
{
    [Theory]
    [InlineData("portal.example.org", "https://portal.example.org")]
    [InlineData("  https://portal.example.org/  ", "https://portal.example.org")]
    [InlineData("https://portal.example.org/api", "https://portal.example.org")]
    [InlineData("http://127.0.0.1:3000/", "http://127.0.0.1:3000")]
    [InlineData("https://host.org/gis/", "https://host.org/gis")]
    public void NormalizesWhatPeopleType(string input, string expected) => Assert.Equal(expected, PortalDiscovery.NormalizeUrl(input));

    [Theory]
    [InlineData("")]
    [InlineData("ftp://x.org")]
    [InlineData("http://portal.example.org")]
    public void RejectsNonsense(string input) => Assert.Throws<PortalException>(() => PortalDiscovery.NormalizeUrl(input));

    [Fact]
    public async Task ReadsPortalInfo()
    {
        var h = new FakeHandler().On(HttpMethod.Get, "/api/portal-info", T.PortalInfoJson);
        var (info, url) = await PortalDiscovery.DiscoverAsync(new HttpClient(h), "portal.test");
        Assert.Equal("https://portal.test", url);
        Assert.Equal("https://portal.test/api", info.ApiBaseUrl);
        Assert.Equal("https://portal.test/auth/realms/gg", info.OidcIssuer);
    }

    [Fact]
    public async Task SaysSoWhenItIsNotAPortal()
    {
        var h = new FakeHandler().On(HttpMethod.Get, "/api/portal-info", "<html>", HttpStatusCode.OK);
        var ex = await Assert.ThrowsAsync<PortalException>(() => PortalDiscovery.DiscoverAsync(new HttpClient(h), "portal.test"));
        Assert.Contains("does not look like a GratisGIS portal", ex.Message);
    }

    [Fact]
    public void RefusesAnUnknownSignInBackend() =>
        Assert.Throws<FormatException>(() => PortalInfo.Parse("""{"name":"n","version":"1","api":{"baseUrl":"https://a"},"auth":{"type":"saml","issuer":"https://i"}}"""));
}

public class PkceTests
{
    [Fact] // RFC 7636 appendix B
    public void MatchesTheRfcVector() =>
        Assert.Equal("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM", PkceChallenge.ChallengeFor("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"));

    [Fact]
    public void VerifierIsLongEnoughAndUrlSafe()
    {
        var p = PkceChallenge.Generate();
        Assert.InRange(p.Verifier.Length, 43, 128);
        Assert.Matches("^[A-Za-z0-9_-]+$", p.Verifier);
        Assert.Equal(PkceChallenge.ChallengeFor(p.Verifier), p.Challenge);
        Assert.NotEqual(p.Verifier, PkceChallenge.Generate().Verifier);
    }

    [Fact]
    public void AuthorizeUrlCarriesEverythingKeycloakNeeds()
    {
        var url = OAuthClient.BuildAuthorizeUrl("https://p/auth/realms/gg/protocol/openid-connect/auth", "http://127.0.0.1:5555/callback", "st", new PkceChallenge("v", "c"));
        Assert.Contains("client_id=arcgis-pro-addin", url);
        Assert.Contains("code_challenge=c", url);
        Assert.Contains("code_challenge_method=S256", url);
        Assert.Contains("redirect_uri=http%3A%2F%2F127.0.0.1%3A5555%2Fcallback", url);
        Assert.Contains("scope=openid%20profile%20email%20offline_access", url);
    }
}

public class SignInTests
{
    private const string Oidc = """{"authorization_endpoint":"https://portal.test/auth/authorize","token_endpoint":"https://portal.test/auth/token"}""";

    [Fact]
    public async Task BrowserFlowEndToEnd()
    {
        string? form = null;
        var h = new FakeHandler()
            .On(HttpMethod.Get, "openid-configuration", Oidc)
            .On(HttpMethod.Post, "/auth/token", r => { form = r.Content!.ReadAsStringAsync().Result; return FakeHandler.Json("""{"access_token":"A","refresh_token":"R","expires_in":300,"refresh_expires_in":1800}"""); });
        var oauth = new OAuthClient(new HttpClient(h), T.Info, () => new DateTimeOffset(2026, 1, 1, 0, 0, 0, TimeSpan.Zero));
        var tokens = await oauth.SignInAsync(authUrl =>
        {
            var q = LoopbackListener.ParseQuery(new Uri(authUrl).Query);
            // The "browser": a wrong state first (must be ignored), then the right one.
            _ = Task.Run(async () =>
            {
                using var c = new HttpClient();
                await c.GetAsync($"{q["redirect_uri"]}?code=evil&state=nope");
                await c.GetAsync($"{q["redirect_uri"]}?code=GOOD&state={q["state"]}");
            });
        }, TimeSpan.FromSeconds(10));
        Assert.Equal("A", tokens.AccessToken);
        Assert.Equal("R", tokens.RefreshToken);
        Assert.Equal(new DateTimeOffset(2026, 1, 1, 0, 5, 0, TimeSpan.Zero), tokens.AccessExpiresAt);
        Assert.Contains("code=GOOD", form);
        Assert.Contains("code_verifier=", form);
        Assert.DoesNotContain("evil", form);
    }

    [Fact]
    public async Task AnErrorWithoutOurStateIsIgnored()
    {
        var h = new FakeHandler().On(HttpMethod.Get, "openid-configuration", Oidc);
        var oauth = new OAuthClient(new HttpClient(h), T.Info);
        // A stray request must not end the sign-in; it then just times out.
        var ex = await Assert.ThrowsAsync<PortalException>(() => oauth.SignInAsync(authUrl =>
        {
            var q = LoopbackListener.ParseQuery(new Uri(authUrl).Query);
            _ = Task.Run(async () => await new HttpClient().GetAsync($"{q["redirect_uri"]}?error=x&state=wrong"));
        }, TimeSpan.FromMilliseconds(800)));
        Assert.Contains("timed out", ex.Message);
    }

    [Fact]
    public async Task SignOutForgetsTheSavedSignInEvenWhenThePortalCannotBeReached()
    {
        var now = new DateTimeOffset(2026, 1, 1, 0, 0, 0, TimeSpan.Zero);
        var h = new FakeHandler().On(HttpMethod.Get, "openid-configuration", _ => throw new HttpRequestException("network down"));
        var store = new MemoryTokenStore();
        store.Save("https://portal.test", new TokenSet("A", "R1", now.AddMinutes(5), now.AddMinutes(30)));
        var cred = new OAuthCredential(new OAuthClient(new HttpClient(h), T.Info, () => now), store, "https://portal.test", now: () => now);
        await cred.SignOutAsync(); // does not throw and does not wait on the portal
        Assert.Null(store.Load("https://portal.test"));
        Assert.False(cred.HasSession);
    }

    [Fact]
    public async Task SignOutRevokesTheRefreshToken()
    {
        var now = new DateTimeOffset(2026, 1, 1, 0, 0, 0, TimeSpan.Zero);
        var h = new FakeHandler()
            .On(HttpMethod.Get, "openid-configuration", """{"authorization_endpoint":"https://portal.test/a","token_endpoint":"https://portal.test/t","revocation_endpoint":"https://portal.test/revoke"}""")
            .On(HttpMethod.Post, "/revoke", "{}");
        var store = new MemoryTokenStore();
        store.Save("https://portal.test", new TokenSet("A", "R1", now.AddMinutes(5), now.AddMinutes(30)));
        var cred = new OAuthCredential(new OAuthClient(new HttpClient(h), T.Info, () => now), store, "https://portal.test", now: () => now);
        await cred.SignOutAsync();
        Assert.Contains("token=R1", h.Calls.Single(c => c.Url.EndsWith("/revoke")).Body);
        Assert.Null(store.Load("https://portal.test"));
    }

    [Fact]
    public async Task ABrowserErrorStopsTheWait()
    {
        var h = new FakeHandler().On(HttpMethod.Get, "openid-configuration", Oidc);
        var oauth = new OAuthClient(new HttpClient(h), T.Info);
        var ex = await Assert.ThrowsAsync<PortalException>(() => oauth.SignInAsync(authUrl =>
        {
            var q = LoopbackListener.ParseQuery(new Uri(authUrl).Query);
            _ = Task.Run(async () => await new HttpClient().GetAsync($"{q["redirect_uri"]}?error=access_denied&error_description=No&state={q["state"]}"));
        }, TimeSpan.FromSeconds(10)));
        Assert.Contains("No", ex.Message);
    }

    [Fact]
    public async Task TimesOutWhenNobodyComesBack()
    {
        var h = new FakeHandler().On(HttpMethod.Get, "openid-configuration", Oidc);
        var oauth = new OAuthClient(new HttpClient(h), T.Info);
        var ex = await Assert.ThrowsAsync<PortalException>(() => oauth.SignInAsync(_ => { }, TimeSpan.FromMilliseconds(300)));
        Assert.Contains("timed out", ex.Message);
    }

    [Fact]
    public async Task RefreshesAStaleTokenAndKeepsTheOldRefreshTokenWhenNoneComesBack()
    {
        var now = new DateTimeOffset(2026, 1, 1, 0, 0, 0, TimeSpan.Zero);
        var h = new FakeHandler()
            .On(HttpMethod.Get, "openid-configuration", Oidc)
            .On(HttpMethod.Post, "/auth/token", """{"access_token":"A2","expires_in":300}""");
        var store = new MemoryTokenStore();
        store.Save("https://portal.test", new TokenSet("A1", "R1", now.AddSeconds(-5), now.AddMinutes(30)));
        var cred = new OAuthCredential(new OAuthClient(new HttpClient(h), T.Info, () => now), store, "https://portal.test", now: () => now);
        Assert.Equal("A2", await cred.GetBearerAsync(default));
        Assert.Equal("R1", store.Load("https://portal.test")!.RefreshToken);
    }

    [Fact]
    public async Task AnExpiredRefreshTokenAsksForANewSignIn()
    {
        var now = new DateTimeOffset(2026, 1, 1, 0, 0, 0, TimeSpan.Zero);
        var store = new MemoryTokenStore();
        store.Save("https://portal.test", new TokenSet("A1", "R1", now.AddSeconds(-5), now.AddSeconds(-1)));
        var cred = new OAuthCredential(new OAuthClient(new HttpClient(new FakeHandler()), T.Info, () => now), store, "https://portal.test", now: () => now);
        Assert.False(cred.HasSession);
        var ex = await Assert.ThrowsAsync<PortalException>(() => cred.GetBearerAsync(default));
        Assert.Contains("Sign in again", ex.Message);
    }
}

public class PortalClientTests
{
    private static PortalClient Client(FakeHandler h, ICredentialProvider? cred = null) =>
        new(new HttpClient(h), "https://portal.test", T.Info, cred ?? new ApiKeyCredential("ggk_abc"));

    [Fact]
    public async Task SendsTheBearerAndListsItems()
    {
        var h = new FakeHandler().On(HttpMethod.Get, "/api/items", """
            {"items":[{"id":"i1","type":"data_layer","title":"Parcels","access":"org","owner":{"fullName":"Pat Lee"},"updatedAt":"2026-12-01T10:00:00Z"}],"nextCursor":"c2"}
            """);
        var page = await new ItemsApi(Client(h)).ListAsync("par cels", new[] { "data_layer", "map" }, limit: 20);
        Assert.Equal("Bearer ggk_abc", h.Calls[0].Auth);
        Assert.Contains("q=par%20cels", h.Calls[0].Url);
        Assert.Contains("type=data_layer,map", h.Calls[0].Url.Replace("%2C", ","));
        Assert.Equal("c2", page.NextCursor);
        Assert.Equal("Pat Lee", page.Items[0].OwnerName);
        Assert.True(page.Items[0].IsDataLayer);
    }

    [Fact]
    public async Task AcceptsABareArray()
    {
        var h = new FakeHandler().On(HttpMethod.Get, "/api/items", """[{"id":"i1","type":"map","title":"M"}]""");
        var page = await new ItemsApi(Client(h)).ListAsync();
        Assert.Single(page.Items);
        Assert.Null(page.NextCursor);
    }

    private sealed class Flaky : ICredentialProvider
    {
        public int Refreshes;
        public string Token = "old";
        public Task<string> GetBearerAsync(CancellationToken ct) => Task.FromResult(Token);
        public Task<bool> RefreshAfterUnauthorizedAsync(CancellationToken ct) { Refreshes++; Token = "new"; return Task.FromResult(true); }
    }

    [Fact]
    public async Task AClientThePortalDoesNotAllowGetsAPlainExplanation()
    {
        var h = new FakeHandler().On(HttpMethod.Get, "/api/items", _ =>
            FakeHandler.Json("{\"message\":\"JWT azp is not an allowed client\"}", HttpStatusCode.Unauthorized));
        var ex = await Assert.ThrowsAsync<PortalException>(() => new ItemsApi(Client(h, new Flaky())).ListAsync());
        Assert.True(ex.ClientNotAllowed);
        Assert.Contains("administrator", ex.Message);
        Assert.Contains("API key", ex.Message);
        Assert.DoesNotContain("Sign in again", ex.Message);
    }

    [Fact]
    public async Task RetriesOnceAfterA401WithARefreshedToken()
    {
        var h = new FakeHandler().On(HttpMethod.Get, "/api/items", r =>
            r.Headers.Authorization!.Parameter == "new" ? FakeHandler.Json("[]") : FakeHandler.Json("{}", HttpStatusCode.Unauthorized));
        var cred = new Flaky();
        await new ItemsApi(Client(h, cred)).ListAsync();
        Assert.Equal(1, cred.Refreshes);
        Assert.Equal(2, h.Calls.Count);
    }

    [Fact]
    public async Task AnUploadRetriedAfter401ReadsTheFileAgain()
    {
        var bodies = new List<int>();
        var h = new FakeHandler().On(HttpMethod.Post, "/ingest/stage", r =>
        {
            bodies.Add(r.Content!.ReadAsByteArrayAsync().Result.Length);
            return r.Headers.Authorization!.Parameter == "new" ? FakeHandler.Json("{}") : FakeHandler.Json("{}", HttpStatusCode.Unauthorized);
        });
        var cred = new Flaky();
        var data = new byte[1000];
        await Client(h, cred).UploadAsync("/ingest/stage", "file", "a.bin", () => new MemoryStream(data));
        Assert.Equal(2, bodies.Count);
        Assert.True(bodies[1] >= 1000);
    }

    [Fact]
    public async Task PermissionErrorsSayWhatTheServerSaid()
    {
        var h = new FakeHandler().On(HttpMethod.Post, "/api/items", """{"message":"Viewers cannot create items."}""", HttpStatusCode.Forbidden);
        var ex = await Assert.ThrowsAsync<PortalException>(() => new ItemsApi(Client(h)).CreateAsync("data_layer", "x", new { }, null));
        Assert.Equal(403, ex.StatusCode);
        Assert.Contains("Viewers cannot create items.", ex.Message);
    }
}

public class FeatureServerTests
{
    // Same cases as the portal-api serviceName() so the URLs match.
    [Theory]
    [InlineData("Parcels", "Parcels_ID")]
    [InlineData("Storm drains (2026)!", "Storm_drains_2026_ID")]
    [InlineData("  --  ", "ID")]
    [InlineData("Café Réseau", "Cafe_Re_seau_ID")]
    public void ServiceNameMatchesThePortal(string title, string expected) => Assert.Equal(expected, FeatureServer.ServiceName("ID", title));

    [Fact]
    public void LongTitlesAreCutAt60() =>
        Assert.Equal(new string('a', 60) + "_ID", FeatureServer.ServiceName("ID", new string('a', 90)));

    [Fact]
    public void BuildsTheLayerUrl() =>
        Assert.Equal("https://p.org/api/geoservices/rest/services/Parcels_ID/FeatureServer/0", FeatureServer.LayerUrl("https://p.org/", "ID", "Parcels", 0));

    [Theory]
    [InlineData("https://p.org/api/geoservices/rest/services/Parcels_0193f2a4-1111-4222-8333-444455556666/FeatureServer/2?token=x", 2)]
    [InlineData("https://p.org/api/geoservices/rest/services/Parcels_0193f2a4-1111-4222-8333-444455556666/FeatureServer", null)]
    public void ReadsTheItemOutOfALayerUrl(string url, int? layer)
    {
        var r = FeatureServer.ParseLayerUrl("https://p.org", url);
        Assert.Equal("0193f2a4-1111-4222-8333-444455556666", r!.Value.ItemId);
        Assert.Equal(layer, r.Value.LayerIndex);
    }

    [Theory]
    [InlineData("https://other.org/api/geoservices/rest/services/X_0193f2a4-1111-4222-8333-444455556666/FeatureServer/0")]
    [InlineData("https://p.org/api/geoservices/rest/services/NoId/FeatureServer/0")]
    [InlineData(@"C:\data\roads.gdb\roads")]
    public void IgnoresLayersThatAreNotThisPortals(string url) => Assert.Null(FeatureServer.ParseLayerUrl("https://p.org", url));

    [Theory]
    [InlineData("URL=https://p.org/api/geoservices/rest/services/Parcels_0193f2a4-1111-4222-8333-444455556666/FeatureServer", "3", 3)]
    [InlineData("URL=https://p.org/api/geoservices/rest/services/Parcels_0193f2a4-1111-4222-8333-444455556666/FeatureServer;TOKEN=abc", "0", 0)]
    [InlineData("URL=https://p.org/api/geoservices/rest/services/Parcels_0193f2a4-1111-4222-8333-444455556666/FeatureServer/1?token=x", "", 1)]
    public void ReadsProsConnectionString(string conn, string dataset, int layer)
    {
        var r = FeatureServer.ParseConnection("https://p.org", conn, dataset);
        Assert.Equal("0193f2a4-1111-4222-8333-444455556666", r!.Value.ItemId);
        Assert.Equal(layer, r.Value.LayerIndex);
    }

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData(@"DATABASE=C:\\data\\x.gdb")]
    [InlineData("URL=https://elsewhere.com/rest/services/X/FeatureServer")]
    public void LocalConnectionsAreNotPortalLayers(string? conn) => Assert.Null(FeatureServer.ParseConnection("https://p.org", conn, "0"));

    [Fact]
    public async Task GenerateTokenUsesTheKeyAsPassword()
    {
        var h = new FakeHandler().On(HttpMethod.Post, "generateToken", """{"token":"ggesri.x.y","expires":1767225600000,"ssl":true}""");
        var (token, exp) = await FeatureServer.GenerateTokenAsync(new HttpClient(h), "https://p.org", "pat", "ggk_k");
        Assert.Equal("ggesri.x.y", token);
        Assert.Equal(DateTimeOffset.FromUnixTimeMilliseconds(1767225600000), exp);
        Assert.Contains("password=ggk_k", h.Calls[0].Body);
        Assert.Contains("username=pat", h.Calls[0].Body);
    }

    [Fact]
    public async Task GenerateTokenFailsPlainly()
    {
        var h = new FakeHandler().On(HttpMethod.Post, "generateToken", """{"error":{"code":400,"message":"Unable to generate token."}}""");
        await Assert.ThrowsAsync<PortalException>(() => FeatureServer.GenerateTokenAsync(new HttpClient(h), "https://p.org", "pat", "bad"));
    }
}

public class EnvelopeTests
{
    [Theory]
    [InlineData("Storm Drains", "storm_drains")]
    [InlineData("2026 parcels", "l_2026_parcels")]
    [InlineData("***", "layer")]
    [InlineData("", "layer")]
    public void LayerIds(string raw, string expected) => Assert.Equal(expected, DataLayerEnvelope.SanitizeLayerId(raw));

    [Fact]
    public void LayerIdsAreCappedAt40() => Assert.Equal(40, DataLayerEnvelope.SanitizeLayerId(new string('x', 100)).Length);

    [Theory]
    [InlineData("OID", "string")]
    [InlineData("Double", "number")]
    [InlineData("SmallInteger", "number")]
    [InlineData("DateOnly", "date")]
    [InlineData("Blob", "string")]
    public void FieldTypes(string raw, string expected) => Assert.Equal(expected, DataLayerEnvelope.NormalizeFieldType(raw));

    [Fact]
    public void BuildsAV3Envelope()
    {
        var probe = new ProbeLayer("Hydrants", "Point", new[] { new ProbeField("ID", "number"), new ProbeField(" ", "string"), new ProbeField("Note", "string") }, 3);
        var env = DataLayerEnvelope.Build(new[] { DataLayerEnvelope.LayerFromProbe(probe) });
        var json = JsonSerializer.Serialize(env);
        using var doc = JsonDocument.Parse(json);
        Assert.Equal(3, doc.RootElement.GetProperty("version").GetInt32());
        var layer = doc.RootElement.GetProperty("layers")[0];
        Assert.Equal("hydrants", layer.GetProperty("id").GetString());
        Assert.Equal("point", layer.GetProperty("geometryType").GetString());
        Assert.Equal(2, layer.GetProperty("fields").GetArrayLength());
    }
}

public class PipelineTests
{
    private static (FakeHandler, PublishPipeline) Setup(string jobAnswer)
    {
        var h = new FakeHandler()
            .On(HttpMethod.Post, "/ingest/stage", """{"stagingId":"s1","driver":"GeoJSON","layers":[{"name":"roads","geometryType":"line","fields":[{"name":"Name","type":"string"}],"featureCount":10}]}""")
            .On(HttpMethod.Post, "/api/items", """{"id":"item1","type":"data_layer","title":"Roads","access":"private"}""")
            .On(HttpMethod.Post, "/import-jobs", """{"id":"j1","status":"queued"}""")
            .On(HttpMethod.Get, "/import-jobs/j1", jobAnswer)
            .On(HttpMethod.Delete, "/api/items/item1", "{}");
        var client = new PortalClient(new HttpClient(h), "https://portal.test", T.Info, new ApiKeyCredential("ggk_abc"));
        return (h, new PublishPipeline(client));
    }

    private static string TempGeoJson()
    {
        var p = Path.Combine(Path.GetTempPath(), $"gg-{Guid.NewGuid():N}.geojson");
        File.WriteAllText(p, """{"type":"FeatureCollection","features":[]}""");
        return p;
    }

    [Fact]
    public async Task PublishesAFileFromStageToDone()
    {
        var (h, pipe) = Setup("""{"id":"j1","status":"succeeded","totalFeatures":10,"processedFeatures":10}""");
        var f = TempGeoJson();
        try
        {
            var outcome = await pipe.PublishFileAsync(f, "Roads", null, "private", null, TimeSpan.FromMilliseconds(5));
            Assert.Equal("item1", outcome.ItemId);
            Assert.Equal(new[] { "roads" }, outcome.LayerIds);
            Assert.Contains(h.Calls, c => c.Url.EndsWith("/items/item1/layers/roads/import-jobs") && c.Body.Contains("\"stagingId\":\"s1\"") && c.Body.Contains("\"mode\":\"replace\""));
            Assert.DoesNotContain(h.Calls, c => c.Method == HttpMethod.Delete);
        }
        finally { File.Delete(f); }
    }

    [Fact]
    public async Task RemovesTheHalfMadeItemWhenTheImportFails()
    {
        var (h, pipe) = Setup("""{"id":"j1","status":"failed","errorMessage":"bad geometry"}""");
        var f = TempGeoJson();
        try
        {
            var ex = await Assert.ThrowsAsync<PortalException>(() => pipe.PublishFileAsync(f, "Roads", null, "private", null, TimeSpan.FromMilliseconds(5)));
            Assert.Contains("bad geometry", ex.Message);
            Assert.Contains(h.Calls, c => c.Method == HttpMethod.Delete && c.Url.EndsWith("/items/item1"));
        }
        finally { File.Delete(f); }
    }

    [Fact]
    public async Task CancelCancelsTheJobAndRemovesTheItem()
    {
        var (h, pipe) = Setup("""{"id":"j1","status":"running","totalFeatures":10,"processedFeatures":2}""");
        h.On(HttpMethod.Post, "/import-jobs/j1/cancel", """{"id":"j1","status":"cancelled"}""");
        var f = TempGeoJson();
        using var cts = new CancellationTokenSource();
        try
        {
            var task = pipe.PublishFileAsync(f, "Roads", null, "private", new Progress<(double, string)>(p => { if (p.Item2 == "Importing features") cts.Cancel(); }), TimeSpan.FromMilliseconds(5), cts.Token);
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() => task);
            Assert.Contains(h.Calls, c => c.Url.EndsWith("/import-jobs/j1/cancel"));
            Assert.Contains(h.Calls, c => c.Method == HttpMethod.Delete);
        }
        finally { File.Delete(f); }
    }

    [Fact]
    public async Task AnEmptyProbeIsTheUsersToFix()
    {
        var h = new FakeHandler().On(HttpMethod.Post, "/ingest/stage", """{"stagingId":"s1","layers":[]}""");
        var pipe = new PublishPipeline(new PortalClient(new HttpClient(h), "https://portal.test", T.Info, new ApiKeyCredential("k")));
        var f = TempGeoJson();
        try { await Assert.ThrowsAsync<NoLayersProbedException>(() => pipe.PublishFileAsync(f, "x", null, "private", null)); }
        finally { File.Delete(f); }
    }
}

public class MapBuilderTests
{
    [Fact]
    public void BuildsACompleteMapDocument()
    {
        var data = MapBuilder.Build(new[]
        {
            new MapBuilder.MapLayer("Storm Drains", "i1", "drains", false, 0.5),
            new MapBuilder.MapLayer("Storm Drains", "i2", "other"),
        }, -77.9, 34.2, 11.5);
        using var doc = JsonDocument.Parse(JsonSerializer.Serialize(data));
        var r = doc.RootElement;
        Assert.Equal(1, r.GetProperty("version").GetInt32());
        Assert.Equal(11.5, r.GetProperty("zoom").GetDouble());
        Assert.Equal(-77.9, r.GetProperty("center")[0].GetDouble());
        Assert.False(r.TryGetProperty("view", out _));
        foreach (var k in new[] { "bearing", "pitch", "search" }) Assert.True(r.TryGetProperty(k, out _), k);
        var l0 = r.GetProperty("layers")[0];
        Assert.Equal("drains", l0.GetProperty("source").GetProperty("layerKey").GetString());
        Assert.False(l0.GetProperty("visible").GetBoolean());
        foreach (var k in new[] { "style", "renderer", "popup", "interactions", "labels", "search", "filter", "scale", "access" }) Assert.True(l0.TryGetProperty(k, out _), k);
        Assert.NotEqual(l0.GetProperty("id").GetString(), r.GetProperty("layers")[1].GetProperty("id").GetString());
    }

    [Fact]
    public void KeepsTheOrderItWasGiven()
    {
        var data = MapBuilder.Build(new[] { new MapBuilder.MapLayer("Top", "i1", "a"), new MapBuilder.MapLayer("Bottom", "i2", "b") }, 0, 0, 3);
        using var doc = JsonDocument.Parse(JsonSerializer.Serialize(data));
        Assert.Equal("Top", doc.RootElement.GetProperty("layers")[0].GetProperty("title").GetString());
    }

    [Fact]
    public void ZoomForScaleMatchesThePortal()
    {
        // The portal's zoomForScale: MapLibre zoom on 512 px tiles at 96 dpi.
        Assert.Equal(13.2, MapBuilder.ZoomForScale(24000, 40), 1);
        Assert.Equal(11.15, MapBuilder.ZoomForScale(100000, 40), 2);
        Assert.Equal(0.0, MapBuilder.ZoomForScale(295829355.45, 0), 1);   // zoom 0 shows the world at 1:295,829,355 at the equator
        Assert.Equal(22.0, MapBuilder.ZoomForScale(1, 0), 3);
        Assert.True(MapBuilder.ZoomForScale(24000, 34) > MapBuilder.ZoomForScale(100000, 34));
    }
}

public class SourceKeyTests
{
    private const string Sde1 = "ENCRYPTED_PASSWORD=00abc;SERVER=gisdb01;INSTANCE=sde:sqlserver:gisdb01;DBCLIENT=sqlserver;DATABASE=Infra;USER=alice;VERSION=dbo.DEFAULT;AUTHENTICATION_MODE=DBMS";
    private const string Sde2 = "SERVER=GISDB01;INSTANCE=sde:sqlserver:gisdb01;DATABASE=infra;USER=bob;VERSION=sde.DEFAULT;AUTHENTICATION_MODE=OSA";

    [Fact]
    public void DifferentPeoplesConnectionsToOneFeatureClassGiveOneName()
    {
        var a = SourceKey.Identity("SDE", Sde1, "Infra.dbo.Parcels");
        Assert.NotNull(a);
        Assert.Equal(a, SourceKey.Identity("SDE", Sde2, "infra.DBO.parcels"));
        Assert.DoesNotContain("alice", a!);
        Assert.DoesNotContain("00abc", a!);
    }

    [Fact]
    public void ADifferentFeatureClassOrDatabaseIsADifferentSource()
    {
        var a = SourceKey.Identity("SDE", Sde1, "Infra.dbo.Parcels");
        Assert.NotEqual(a, SourceKey.Identity("SDE", Sde1, "Infra.dbo.Roads"));
        Assert.NotEqual(a, SourceKey.Identity("SDE", Sde1.Replace("DATABASE=Infra", "DATABASE=Other"), "Infra.dbo.Parcels"));
    }

    [Fact]
    public void ANetworkFileGeodatabaseIsNamedByPathAndClass()
    {
        var a = SourceKey.Identity("FileGDB", @"DATABASE=\\fileserver\gis\City.gdb", "Parcels");
        Assert.NotNull(a);
        Assert.Equal(a, SourceKey.Identity("FileGDB", @"DATABASE=\\FILESERVER/gis/city.gdb/", "PARCELS"));
        Assert.NotEqual(a, SourceKey.Identity("FileGDB", @"DATABASE=\\fileserver\gis\Other.gdb", "Parcels"));
    }

    [Theory]
    [InlineData("FileGDB", @"DATABASE=C:\Data\City.gdb", "Parcels")] // a local drive is a different folder on every computer
    [InlineData("Shapefile", @"DATABASE=C:\data", "roads")]
    [InlineData("SDE", "SERVER=gisdb01;INSTANCE=sde:sqlserver:gisdb01;DATABASE=infra;VERSION=USER1.Edits", "Infra.dbo.Parcels")] // a named version
    [InlineData("SDE", "VERSION=dbo.DEFAULT", "Infra.dbo.Parcels")] // nothing says where the database is
    [InlineData("SDE", Sde1, "")]
    [InlineData("SDE", "", "Parcels")]
    [InlineData(null, null, null)]
    public void WhatCannotBeNamedSoEveryoneAgreesIsNotNamed(string? factory, string? conn, string? dataset) =>
        Assert.Null(SourceKey.Identity(factory, conn, dataset));

    [Fact]
    public void AnUnversionedSourceHasNoVersionKey() =>
        Assert.NotNull(SourceKey.Identity("SDE", "SERVER=gisdb01;INSTANCE=sde:sqlserver:gisdb01;DATABASE=infra", "Infra.dbo.Parcels"));

    private static SourceMatch M(string id, bool mine, int layers, string when) =>
        new(id, "T" + id, "org", mine ? "me" : "other", null, mine, DateTimeOffset.Parse(when), layers);

    [Fact]
    public void OffersSingleLayerItemsOwnFirstThenNewest()
    {
        var o = SourceMatch.Offerable(new[] { M("a", false, 1, "2026-09-01"), M("b", true, 1, "2026-01-01"), M("c", true, 2, "2026-12-01"), M("d", false, 1, "2026-10-01") });
        Assert.Equal(new[] { "b", "d", "a" }, o.Select(m => m.Id));
    }

    [Fact]
    public void ReuseIsTheDefaultOnlyForExactlyOneLayerOfYourOwn()
    {
        Assert.Equal("b", SourceMatch.DefaultChoice(SourceMatch.Offerable(new[] { M("b", true, 1, "2026-01-01") }))!.Id);
        Assert.Null(SourceMatch.DefaultChoice(SourceMatch.Offerable(new[] { M("a", false, 1, "2026-09-01") }))); // someone else's: the person chooses
        Assert.Null(SourceMatch.DefaultChoice(SourceMatch.Offerable(new[] { M("a", true, 1, "2026-09-01"), M("b", true, 1, "2026-01-01") }))); // several: ask
        Assert.Null(SourceMatch.DefaultChoice(SourceMatch.Offerable(new[] { M("a", true, 3, "2026-09-01") }))); // not a single-layer item
    }

    [Fact]
    public void DescribesWhoOwnsItAndWhenItWasPublished()
    {
        var d = new SourceMatch("i", "Parcels", "org", "kim", "Kim Lee", false, new DateTimeOffset(2026, 6, 3, 12, 0, 0, TimeSpan.Zero), 1).Describe();
        Assert.Contains("Parcels", d);
        Assert.Contains("Kim Lee", d);
        Assert.Contains("2026", d);
    }

    [Fact]
    public async Task LookupSendsTheIdentityAndReadsTheMatches()
    {
        var h = new FakeHandler().On(HttpMethod.Post, "/source-fingerprints/lookup", """
            {"results":[{"matches":[{"id":"a","title":"Parcels","access":"org","ownerUsername":"kim","ownerName":"Kim Lee","mine":false,"copiedAt":"2026-06-03T12:00:00Z","layerCount":1},
                        {"id":"b","title":"Two layers","access":"org","ownerUsername":"me","ownerName":null,"mine":true,"copiedAt":"2026-06-04T12:00:00Z","layerCount":2}]}]}
            """);
        var api = new SourceApi(new PortalClient(new HttpClient(h), "https://portal.test", T.Info, new ApiKeyCredential("k")));
        var found = await api.FindAsync("sde|x|y|z|w");
        Assert.Equal(new[] { "a" }, found.Select(m => m.Id));
        Assert.Contains("\"identities\":[\"sde|x|y|z|w\"]", h.Calls[0].Body);
    }

    [Fact]
    public async Task ManySourcesGoInOneCallAndComeBackInOrder()
    {
        var h = new FakeHandler().On(HttpMethod.Post, "/source-fingerprints/lookup", """
            {"results":[{"matches":[]},{"matches":[{"id":"b","title":"B","access":"org","ownerUsername":"me","ownerName":null,"mine":true,"copiedAt":"2026-06-04T12:00:00Z","layerCount":1}]},{"matches":[]}]}
            """);
        var api = new SourceApi(new PortalClient(new HttpClient(h), "https://portal.test", T.Info, new ApiKeyCredential("k")));
        var r = await api.FindManyAsync(new[] { "s1", "s2", "s3" });
        Assert.Single(h.Calls);
        Assert.Equal(new[] { 0, 1, 0 }, r.Select(x => x.Count));
        Assert.Equal("b", r[1][0].Id);
    }

    [Fact]
    public async Task AnAnswerOfTheWrongLengthIsNoMatchRatherThanTheWrongLayer()
    {
        var h = new FakeHandler().On(HttpMethod.Post, "/source-fingerprints/lookup", """{"results":[{"matches":[]}]}""");
        var api = new SourceApi(new PortalClient(new HttpClient(h), "https://portal.test", T.Info, new ApiKeyCredential("k")));
        var r = await api.FindManyAsync(new[] { "s1", "s2" });
        Assert.Equal(2, r.Count);
        Assert.All(r, x => Assert.Empty(x));
    }

    [Fact]
    public async Task ALookupThatFailsIsNoMatchAndNeverStopsPublishing()
    {
        var h = new FakeHandler().On(HttpMethod.Post, "/source-fingerprints/lookup", """{"message":"boom"}""", System.Net.HttpStatusCode.InternalServerError);
        var api = new SourceApi(new PortalClient(new HttpClient(h), "https://portal.test", T.Info, new ApiKeyCredential("k")));
        Assert.Empty(await api.FindAsync("x"));
    }

    [Fact]
    public async Task RecordingTheSourcePutsItOnTheItem()
    {
        var h = new FakeHandler().On(HttpMethod.Put, "/source-fingerprints/i1", "{}");
        var api = new SourceApi(new PortalClient(new HttpClient(h), "https://portal.test", T.Info, new ApiKeyCredential("k")));
        await api.TrySetAsync("i1", "sde|x");
        Assert.Contains("\"identity\":\"sde|x\"", h.Calls[0].Body);
    }
}


public class RestoreLinkTests
{
    [Theory]
    [InlineData("https://p.org", "0193f2a4-1111-4222-8333-444455556666", "sites", "https://p.org/items/0193f2a4-1111-4222-8333-444455556666/restore?layer=sites")]
    [InlineData("https://p.org/", "0193f2a4-1111-4222-8333-444455556666", "Pump stations", "https://p.org/items/0193f2a4-1111-4222-8333-444455556666/restore?layer=Pump%20stations")]
    [InlineData("https://host.org/gis", "0193f2a4-1111-4222-8333-444455556666", null, "https://host.org/gis/items/0193f2a4-1111-4222-8333-444455556666/restore")]
    [InlineData("https://p.org", "0193f2a4-1111-4222-8333-444455556666", "", "https://p.org/items/0193f2a4-1111-4222-8333-444455556666/restore")]
    public void BuildsThePortalPage(string portal, string item, string? layer, string expected) =>
        Assert.Equal(expected, RestoreLink.PageUrl(portal, item, layer));

    private static (PortalClient, FakeHandler) Portal(string json, HttpStatusCode code)
    {
        var h = new FakeHandler().On(HttpMethod.Get, "/restore/available", json, code);
        return (new PortalClient(new HttpClient(h), "https://portal.test", T.Info, new ApiKeyCredential("k")), h);
    }

    [Fact]
    public async Task OpensThePageWhenThePortalSaysTheLayerCanBeRestored()
    {
        var (c, h) = Portal("""{"available":true,"maxRecords":20000,"directRecords":500}""", HttpStatusCode.OK);
        Assert.Null(await RestoreLink.CheckAsync(c, "item-1", "pump stations", "Pumps"));
        Assert.Contains("/api/items/item-1/layers/pump%20stations/restore/available", h.Calls[0].Url);
    }

    [Fact]
    public async Task SaysOnlyTheOwnerOrAnAdminMayRestoreWhenThePortalRefuses()
    {
        var (c, _) = Portal("""{"message":"Forbidden"}""", HttpStatusCode.Forbidden);
        var why = await RestoreLink.CheckAsync(c, "item-1", "pumps", "Pumps");
        Assert.Contains("owner of \"Pumps\" or a portal administrator", why);
    }

    [Fact]
    public async Task SaysTheFeatureIsOffWhenThePortalAnswersNotFound()
    {
        var (c, _) = Portal("""{"message":"Not found"}""", HttpStatusCode.NotFound);
        Assert.Equal(RestoreLink.NotAvailableMessage, await RestoreLink.CheckAsync(c, "item-1", "pumps", "Pumps"));
    }

    [Fact]
    public async Task SaysTheLayerIsUnknownWhenThePortalSaysSo()
    {
        var (c, _) = Portal("""{"message":"Layer not found"}""", HttpStatusCode.NotFound);
        var why = await RestoreLink.CheckAsync(c, "item-1", "pumps", "Pumps");
        Assert.Equal(RestoreLink.LayerNotFoundMessage("Pumps"), why);
        Assert.NotEqual(RestoreLink.NotAvailableMessage, why);
    }

    [Fact]
    public void The_not_found_text_does_not_claim_a_single_cause()
    {
        Assert.Contains("switched on", RestoreLink.NotAvailableMessage);
        Assert.Contains("cannot see", RestoreLink.NotAvailableMessage);
    }

    [Fact]
    public async Task SaysTheFeatureIsOffWhenTheAnswerIsNotAvailable()
    {
        var (c, _) = Portal("""{"available":false}""", HttpStatusCode.OK);
        Assert.Equal(RestoreLink.NotAvailableMessage, await RestoreLink.CheckAsync(c, "item-1", "pumps", "Pumps"));
    }
}

public class CatalogScopeTests
{
    private static PortalClient Client(FakeHandler h) =>
        new(new HttpClient(h), "https://portal.test", T.Info, new ApiKeyCredential("ggk_abc"));

    private static string Items(int n) => "[" + string.Join(",", Enumerable.Range(0, n).Select(i => $"{{\"id\":\"i{i}\",\"type\":\"data_layer\",\"title\":\"T{i}\"}}")) + "]";

    [Fact]
    public async Task A_full_page_gives_the_offset_of_the_next_and_a_short_page_is_the_end()
    {
        var h = new FakeHandler().On(HttpMethod.Get, "/api/items", _ => FakeHandler.Json(Items(50)));
        var p1 = await new ItemsApi(Client(h)).ListAsync();
        Assert.Equal("50", p1.NextCursor);
        var h2 = new FakeHandler().On(HttpMethod.Get, "/api/items", _ => FakeHandler.Json(Items(7)));
        var p2 = await new ItemsApi(Client(h2)).ListAsync(cursor: "50");
        Assert.Contains("offset=50", h2.Calls[0].Url);
        Assert.Null(p2.NextCursor);
    }

    [Fact]
    public async Task A_group_is_asked_for_with_the_portals_own_parameter_and_the_chosen_types()
    {
        var h = new FakeHandler().On(HttpMethod.Get, "/api/items", _ => FakeHandler.Json("[]"));
        await CatalogSearch.RunAsync(Client(h), CatalogScope.Group("g-1", "Randolph County"), TypeFilter.Maps, "roads", null, _ => Task.FromResult("me"), default);
        var url = h.Calls[0].Url;
        Assert.Contains("sharedWithGroupId=g-1", url);
        Assert.Contains("type=map", url);
        Assert.DoesNotContain("type=data_layer", url);
        Assert.Contains("q=roads", url);
        Assert.DoesNotContain("ownerId", url);
    }

    [Fact]
    public async Task Only_mine_adds_the_owner_and_everything_adds_nothing()
    {
        var h = new FakeHandler().On(HttpMethod.Get, "/api/items", _ => FakeHandler.Json("[]"));
        await CatalogSearch.RunAsync(Client(h), CatalogScope.Mine, TypeFilter.Layers, null, null, _ => Task.FromResult("me-1"), default);
        Assert.Contains("ownerId=me-1", h.Calls[0].Url);
        var h2 = new FakeHandler().On(HttpMethod.Get, "/api/items", _ => FakeHandler.Json("[]"));
        await CatalogSearch.RunAsync(Client(h2), CatalogScope.Everything, TypeFilter.LayersAndMaps, null, null, _ => throw new InvalidOperationException("no id needed"), default);
        Assert.DoesNotContain("ownerId", h2.Calls[0].Url);
        Assert.DoesNotContain("sharedWithGroupId", h2.Calls[0].Url);
    }

    [Fact]
    public async Task Shared_with_me_keeps_only_the_chosen_types_and_text_and_has_no_next_page()
    {
        var h = new FakeHandler().On(HttpMethod.Get, "/api/items/shared-with-me", _ => FakeHandler.Json(
            "[{\"id\":\"a\",\"type\":\"data_layer\",\"title\":\"Roads\"},{\"id\":\"b\",\"type\":\"map\",\"title\":\"Roads map\"},{\"id\":\"c\",\"type\":\"form\",\"title\":\"Roads form\"},{\"id\":\"d\",\"type\":\"map\",\"title\":\"Parcels\"}]"));
        var page = await CatalogSearch.RunAsync(Client(h), CatalogScope.SharedWithMe, TypeFilter.LayersAndMaps, "roads", null, _ => Task.FromResult("me"), default);
        Assert.Equal(new[] { "a", "b" }, page.Items.Select(i => i.Id).ToArray());
        Assert.Null(page.NextCursor);
    }

    [Fact]
    public async Task My_groups_are_the_listed_groups_whose_ids_are_on_my_record_by_title()
    {
        var h = new FakeHandler()
            .On(HttpMethod.Get, "/api/users/me", _ => FakeHandler.Json("{\"id\":\"u\",\"groupIds\":[\"g1\",\"g3\"]}"))
            .On(HttpMethod.Get, "/api/groups", _ => FakeHandler.Json("[{\"id\":\"g1\",\"title\":\"Randolph County\"},{\"id\":\"g2\",\"title\":\"Open data\"},{\"id\":\"g3\",\"title\":\"  \"}]"));
        var mine = await new GroupsApi(Client(h)).MineAsync();
        Assert.Equal(new[] { "Randolph County" }, mine.Select(g => g.Title).ToArray());
        Assert.Equal("g1", mine[0].Id);
    }

    [Fact]
    public async Task No_groups_on_my_record_asks_for_no_list()
    {
        var h = new FakeHandler().On(HttpMethod.Get, "/api/users/me", _ => FakeHandler.Json("{\"id\":\"u\"}"));
        Assert.Empty(await new GroupsApi(Client(h)).MineAsync());
        Assert.Single(h.Calls);
    }
}

public class SharedWithMeCapTests
{
    [Fact]
    public async Task Two_hundred_raw_rows_are_capped_even_when_the_filter_keeps_few()
    {
        var rows = string.Join(",", Enumerable.Range(0, 200).Select(i => $"{{\"id\":\"i{i}\",\"type\":\"{(i < 5 ? "data_layer" : "form")}\",\"title\":\"T{i}\"}}"));
        var h = new FakeHandler().On(HttpMethod.Get, "/api/items/shared-with-me", _ => FakeHandler.Json("[" + rows + "]"));
        var api = new ItemsApi(new PortalClient(new HttpClient(h), "https://portal.test", T.Info, new ApiKeyCredential("k")));
        var page = await api.SharedWithMeAsync(null, new[] { "data_layer" });
        Assert.Equal(5, page.Items.Count);
        Assert.True(page.Capped);
        var h2 = new FakeHandler().On(HttpMethod.Get, "/api/items/shared-with-me", _ => FakeHandler.Json("[{\"id\":\"a\",\"type\":\"map\",\"title\":\"M\"}]"));
        var api2 = new ItemsApi(new PortalClient(new HttpClient(h2), "https://portal.test", T.Info, new ApiKeyCredential("k")));
        Assert.False((await api2.SharedWithMeAsync(null, null)).Capped);
    }
}

public class SharingTests
{
    private static PortalClient Client(FakeHandler h) =>
        new(new HttpClient(h), "https://portal.test", T.Info, new ApiKeyCredential("k"));

    private static System.Text.Json.JsonElement J(string s) => System.Text.Json.JsonDocument.Parse(s).RootElement.Clone();

    [Fact]
    public void The_owners_empty_list_means_nobody_but_someone_elses_empty_list_means_unknown()
    {
        var mine = SharingApi.Parse(J("{\"access\":\"org\",\"ownerId\":\"me\",\"shares\":[]}"), "me");
        Assert.True(mine.GroupsKnown);
        Assert.Empty(mine.Groups);
        var other = SharingApi.Parse(J("{\"access\":\"org\",\"ownerId\":\"someone\",\"shares\":[]}"), "me");
        Assert.False(other.GroupsKnown);
        var noSession = SharingApi.Parse(J("{\"access\":\"private\",\"ownerId\":\"me\"}"), null);
        Assert.False(noSession.GroupsKnown);
    }

    [Fact]
    public void Group_shares_are_read_and_user_shares_are_left_alone()
    {
        var s = SharingApi.Parse(J("{\"access\":\"private\",\"ownerId\":\"me\",\"shares\":[{\"principalType\":\"group\",\"principalId\":\"g1\",\"permission\":\"edit\"},{\"principalType\":\"user\",\"principalId\":\"u1\",\"permission\":\"view\"}]}"), "x");
        Assert.True(s.GroupsKnown);
        Assert.Equal(new[] { new GroupShare("g1", "edit") }, s.Groups.ToArray());
    }

    [Fact]
    public void A_change_adds_missing_groups_and_removes_unticked_ones_and_leaves_the_rest()
    {
        var c = ShareChange.Plan(new[] { new GroupShare("a", "edit"), new GroupShare("b", "view") }, new[] { "A", "c" });
        Assert.Equal(new[] { "c" }, c.Add.ToArray());
        Assert.Equal(new[] { "b" }, c.Remove.ToArray());
        Assert.True(ShareChange.Plan(new[] { new GroupShare("a", "view") }, new[] { "a" }).IsEmpty);
    }

    [Fact]
    public void Only_a_shown_group_is_removed_and_a_group_with_no_box_is_never_touched()
    {
        var current = new[] { new GroupShare("mine", "view"), new GroupShare("other", "edit") };
        var c = ShareChange.Plan(current, Array.Empty<string>(), new[] { "mine" });
        Assert.Equal(new[] { "mine" }, c.Remove.ToArray());
        Assert.Empty(c.Add);
    }

    [Fact]
    public void When_the_groups_could_not_be_read_nothing_is_removed()
    {
        var current = new[] { new GroupShare("a", "view"), new GroupShare("b", "view") };
        var c = ShareChange.Plan(current, Array.Empty<string>(), Array.Empty<string>());
        Assert.Empty(c.Remove);
        Assert.Empty(c.Add);
        Assert.True(c.IsEmpty);
    }

    [Fact]
    public async Task One_refused_step_is_reported_and_the_others_still_run()
    {
        var h = new FakeHandler()
            .On(HttpMethod.Post, "/api/items/i1/share", r => r.Content!.ReadAsStringAsync().Result.Contains("g-bad")
                ? FakeHandler.Json("{\"message\":\"Only the owner can change sharing\"}", HttpStatusCode.Forbidden) : FakeHandler.Json("{}"))
            .On(HttpMethod.Delete, "/api/items/i1/share", _ => FakeHandler.Json("{}"))
            .On(HttpMethod.Get, "/api/users/me", _ => FakeHandler.Json("{\"id\":\"me\"}"))
            .On(HttpMethod.Get, "/api/items/i1", _ => FakeHandler.Json("{\"ownerId\":\"me\",\"shares\":[]}"))
            .On(new HttpMethod("PATCH"), "/api/items/i1", _ => FakeHandler.Json("{}"));
        var names = new Dictionary<string, string> { ["g-ok"] = "Roads", ["g-bad"] = "Parks", ["g-old"] = "Old" };
        var res = await new SharingApi(Client(h)).ApplyAsync("i1", "private", "org", new ShareChange(new[] { "g-bad", "g-ok" }, new[] { "g-old" }), names);
        Assert.False(res.AllDone);
        Assert.Single(res.Failed);
        Assert.Equal("Share with Parks", res.Failed[0].What);
        Assert.Contains("Only the owner", res.Failed[0].Why);
        Assert.Contains("Shared with Roads", res.Done);
        Assert.Contains("Stopped sharing with Old", res.Done);
        Assert.Contains("Visibility is now Your organization", res.Done);
        Assert.Contains(h.Calls, c => c.Method == HttpMethod.Delete);
    }

    [Fact]
    public async Task A_group_that_already_has_edit_is_never_sent_a_lower_share()
    {
        var h = new FakeHandler()
            .On(HttpMethod.Get, "/api/users/me", _ => FakeHandler.Json("{\"id\":\"me\"}"))
            .On(HttpMethod.Get, "/api/items/i1", _ => FakeHandler.Json("{\"ownerId\":\"me\",\"shares\":[{\"principalType\":\"group\",\"principalId\":\"g\",\"permission\":\"edit\"}]}"))
            .On(HttpMethod.Post, "/api/items/i1/share", _ => FakeHandler.Json("{}"));
        var res = await new SharingApi(Client(h)).ApplyAsync("i1", "private", "private", new ShareChange(new[] { "g" }, Array.Empty<string>()), new Dictionary<string, string> { ["g"] = "Roads" });
        Assert.True(res.AllDone);
        Assert.Contains("Roads already had access, left as it was", res.Done);
        Assert.DoesNotContain(h.Calls, c => c.Method == HttpMethod.Post);
    }

    [Fact]
    public async Task An_expired_share_is_said_to_be_expired_and_nothing_is_sent()
    {
        var h = new FakeHandler()
            .On(HttpMethod.Get, "/api/users/me", _ => FakeHandler.Json("{\"id\":\"me\"}"))
            .On(HttpMethod.Get, "/api/items/i1", _ => FakeHandler.Json("{\"ownerId\":\"me\",\"shares\":[{\"principalType\":\"group\",\"principalId\":\"g\",\"permission\":\"edit\",\"expiresAt\":\"2020-01-01T00:00:00Z\"}]}"))
            .On(HttpMethod.Post, "/api/items/i1/share", _ => FakeHandler.Json("{}"));
        var res = await new SharingApi(Client(h)).ApplyAsync("i1", "private", "private", new ShareChange(new[] { "g" }, Array.Empty<string>()), new Dictionary<string, string> { ["g"] = "Roads" });
        Assert.False(res.AllDone);
        Assert.Contains("has expired", res.Failed[0].Why);
        Assert.DoesNotContain(h.Calls, c => c.Method == HttpMethod.Post);
        Assert.DoesNotContain("already had access", string.Join("|", res.Done));
    }

    [Fact]
    public async Task When_the_portal_does_not_show_how_it_is_shared_nothing_is_sent()
    {
        var h = new FakeHandler()
            .On(HttpMethod.Get, "/api/users/me", _ => FakeHandler.Json("{\"id\":\"me\"}"))
            .On(HttpMethod.Get, "/api/items/i1", _ => FakeHandler.Json("{\"ownerId\":\"someone-else\",\"shares\":[]}"))
            .On(HttpMethod.Post, "/api/items/i1/share", _ => FakeHandler.Json("{}"));
        var res = await new SharingApi(Client(h)).ApplyAsync("i1", "private", "private", new ShareChange(new[] { "g" }, Array.Empty<string>()), new Dictionary<string, string> { ["g"] = "Roads" });
        Assert.False(res.AllDone);
        Assert.Contains("does not show how this is shared now", res.Failed[0].Why);
        Assert.DoesNotContain(h.Calls, c => c.Method == HttpMethod.Post);
    }

    [Fact]
    public async Task If_who_I_am_cannot_be_read_nothing_is_sent_either()
    {
        var h = new FakeHandler()
            .On(HttpMethod.Get, "/api/users/me", _ => FakeHandler.Json("{\"message\":\"no\"}", HttpStatusCode.InternalServerError))
            .On(HttpMethod.Get, "/api/items/i1", _ => FakeHandler.Json("{\"ownerId\":\"me\",\"shares\":[]}"))
            .On(HttpMethod.Post, "/api/items/i1/share", _ => FakeHandler.Json("{}"));
        var res = await new SharingApi(Client(h)).ApplyAsync("i1", "private", "private", new ShareChange(new[] { "g" }, Array.Empty<string>()), new Dictionary<string, string> { ["g"] = "Roads" });
        Assert.False(res.AllDone);
        Assert.DoesNotContain(h.Calls, c => c.Method == HttpMethod.Post);
    }

    [Fact]
    public async Task No_change_calls_nothing()
    {
        var h = new FakeHandler();
        var res = await new SharingApi(Client(h)).ApplyAsync("i1", "org", "ORG", new ShareChange(Array.Empty<string>(), Array.Empty<string>()), new Dictionary<string, string>());
        Assert.True(res.AllDone);
        Assert.Empty(h.Calls);
    }

    [Fact]
    public async Task A_layer_the_group_cannot_open_and_one_the_portal_did_not_answer_for_both_count_as_unreadable()
    {
        var h = new FakeHandler()
            .On(HttpMethod.Get, "/api/items/m1", _ => FakeHandler.Json("{\"data\":{\"layers\":[{\"source\":{\"itemId\":\"l1\"}},{\"source\":{\"itemId\":\"l2\"}},{\"source\":{\"itemId\":\"l3\"}}]}}"))
            .On(HttpMethod.Get, "/api/items/m1/dependencies", _ => FakeHandler.Json("[{\"id\":\"l1\",\"type\":\"data_layer\",\"title\":\"Roads\"},{\"id\":\"l2\",\"type\":\"data_layer\",\"title\":\"Parks\"},{\"id\":\"l3\",\"type\":\"data_layer\",\"title\":\"Trails\"}]"))
            .On(HttpMethod.Get, "/api/items/principal-access", _ => FakeHandler.Json("{\"l1\":{\"group:g\":true},\"l2\":{\"group:g\":false}}"));
        var bad = await new SharingApi(Client(h)).UnreadableByGroupAsync("m1", "g");
        Assert.Equal(new[] { "l2", "l3" }, bad.Select(b => b.Id).ToArray());
        Assert.Contains("ids=l1%2Cl2%2Cl3", h.Calls.Last().Url.Replace(",", "%2C"));
        Assert.Contains("Parks, Trails", SharingApi.UnreadableNote("Randolph", bad));
    }

    [Fact]
    public async Task A_layer_the_map_names_but_the_portal_did_not_list_is_one_this_person_cannot_open()
    {
        var h = new FakeHandler()
            .On(HttpMethod.Get, "/api/items/m1", _ => FakeHandler.Json("{\"data\":{\"layers\":[{\"source\":{\"itemId\":\"l1\"}},{\"source\":{\"itemId\":\"hidden\"}}]}}"))
            .On(HttpMethod.Get, "/api/items/m1/dependencies", _ => FakeHandler.Json("[{\"id\":\"l1\",\"type\":\"data_layer\",\"title\":\"Roads\",\"access\":\"org\"}]"))
            .On(HttpMethod.Get, "/api/items/principal-access", _ => FakeHandler.Json("{\"l1\":{\"group:g\":true}}"));
        var bad = await new SharingApi(Client(h)).UnreadableByGroupAsync("m1", "g");
        Assert.Equal(new[] { "hidden" }, bad.Select(b => b.Id).ToArray());
        Assert.Contains("a layer you cannot open yourself", SharingApi.UnreadableNote("Randolph", bad));
    }

    [Fact]
    public async Task A_map_opened_to_the_organization_or_the_public_names_the_layers_that_would_not_open()
    {
        var h = new FakeHandler()
            .On(HttpMethod.Get, "/api/items/m1", _ => FakeHandler.Json("{\"data\":{\"layers\":[{\"source\":{\"itemId\":\"a\"}},{\"source\":{\"itemId\":\"b\"}},{\"source\":{\"itemId\":\"c\"}}]}}"))
            .On(HttpMethod.Get, "/api/items/m1/dependencies", _ => FakeHandler.Json("[{\"id\":\"a\",\"title\":\"Roads\",\"type\":\"data_layer\",\"access\":\"public\"},{\"id\":\"b\",\"title\":\"Parks\",\"type\":\"data_layer\",\"access\":\"org\"}]"));
        var api = new SharingApi(Client(h));
        var org = await api.UnreadableForAccessAsync("m1", "org");
        Assert.Equal(new[] { "c" }, org.Select(x => x.Id).ToArray());
        var pub = await api.UnreadableForAccessAsync("m1", "public");
        Assert.Equal(new[] { "b", "c" }, pub.Select(x => x.Id).ToArray());
        Assert.Empty(await api.UnreadableForAccessAsync("m1", "private"));
        Assert.StartsWith("Some layers stay closed to everyone on the internet, so people there would see the map without them: ", SharingApi.UnreadableAccessNote("public", pub));
        Assert.StartsWith("One layer stays closed to your organization, so people there would see the map without it: ", SharingApi.UnreadableAccessNote("org", org));
        var lines = await api.AccessLinesAsync("m1", "public");
        Assert.Single(lines);
        Assert.StartsWith("Not done: Some layers stay closed to everyone on the internet", lines[0]);
        Assert.Empty(await api.AccessLinesAsync("m1", "private"));
    }

    [Fact]
    public async Task If_the_layer_check_fails_for_an_opened_map_it_says_so()
    {
        var h = new FakeHandler().On(HttpMethod.Get, "/api/items/m1", _ => FakeHandler.Json("{\"message\":\"boom\"}", HttpStatusCode.InternalServerError));
        var lines = await new SharingApi(Client(h)).AccessLinesAsync("m1", "org");
        Assert.Single(lines);
        Assert.StartsWith("Not done: could not check the layers of the map", lines[0]);
    }
}

public class ShareNewTests
{
    private static PortalClient Client(FakeHandler h) =>
        new(new HttpClient(h), "https://portal.test", T.Info, new ApiKeyCredential("k"));

    private static FakeHandler MapHandler() => new FakeHandler()
        .On(HttpMethod.Post, "/api/items/m1/share", _ => FakeHandler.Json("{}"))
        .On(HttpMethod.Post, "/api/items/l2/share", _ => FakeHandler.Json("{}"))
        .On(HttpMethod.Post, "/api/items/l3/share", _ => FakeHandler.Json("{\"message\":\"Only the owner can change sharing\"}", HttpStatusCode.Forbidden))
        .On(HttpMethod.Get, "/api/users/me", _ => FakeHandler.Json("{\"id\":\"me\"}"))
        .On(HttpMethod.Get, "/api/items/l2", _ => FakeHandler.Json("{\"ownerId\":\"me\",\"shares\":[]}"))
        .On(HttpMethod.Get, "/api/items/l3", _ => FakeHandler.Json("{\"ownerId\":\"me\",\"shares\":[]}"))
        .On(HttpMethod.Get, "/api/items/m1", _ => FakeHandler.Json("{\"ownerId\":\"me\",\"shares\":[],\"data\":{\"layers\":[{\"source\":{\"itemId\":\"l1\"}},{\"source\":{\"itemId\":\"l2\"}},{\"source\":{\"itemId\":\"l3\"}}]}}"))
        .On(HttpMethod.Get, "/api/items/m1/dependencies", _ => FakeHandler.Json("[{\"id\":\"l1\",\"title\":\"Roads\",\"type\":\"data_layer\"},{\"id\":\"l2\",\"title\":\"Parks\",\"type\":\"data_layer\"},{\"id\":\"l3\",\"title\":\"Trails\",\"type\":\"data_layer\"}]"))
        .On(HttpMethod.Get, "/api/items/principal-access", _ => FakeHandler.Json("{\"l1\":{\"group:g\":true},\"l2\":{\"group:g\":false},\"l3\":{\"group:g\":false}}"));

    private static readonly Dictionary<string, string> Randolph = new() { ["g"] = "Randolph" };

    [Fact]
    public async Task Saying_no_shares_the_map_and_changes_nothing_on_the_layers_already_on_the_portal()
    {
        var h = MapHandler();
        var lines = await new SharingApi(Client(h)).ShareNewAsync("m1", true, new[] { "g" }, Randolph);
        Assert.Contains("Shared with Randolph", lines);
        Assert.DoesNotContain(h.Calls, c => c.Method == HttpMethod.Post && (c.Url.Contains("/items/l2/") || c.Url.Contains("/items/l3/") || c.Url.Contains("/items/l1/")));
        Assert.DoesNotContain(h.Calls, c => c.Method.Method == "PATCH" || c.Method == HttpMethod.Delete);
        Assert.Contains(lines, l => l.StartsWith("Left as they were, as you chose:") && l.Contains("Parks, Trails"));
        Assert.DoesNotContain(lines, l => l.Contains("Roads"));
    }

    [Fact]
    public async Task Layers_uploaded_in_the_same_publish_follow_the_maps_groups_and_the_others_stay()
    {
        var h = MapHandler();
        var lines = await new SharingApi(Client(h)).ShareNewAsync("m1", true, new[] { "g" }, Randolph, default, "private", new[] { "l2" });
        Assert.Contains("Shared Parks with Randolph", lines);
        Assert.Contains(h.Calls, c => c.Url.Contains("/items/l2/share"));
        Assert.DoesNotContain(h.Calls, c => c.Url.Contains("/items/l3/share"));
        Assert.Contains(lines, l => l.StartsWith("Left as they were") && l.Contains("Trails") && !l.Contains("Parks"));
    }

    [Fact]
    public async Task Yes_for_a_group_shares_the_existing_layers_and_a_refusal_is_said()
    {
        var h = MapHandler();
        var lines = await new SharingApi(Client(h)).ShareNewAsync("m1", true, new[] { "g" }, Randolph, default, "private", null, new[] { "g" });
        Assert.Contains("Shared Parks with Randolph", lines);
        Assert.Contains(lines, l => l.StartsWith("Not done:") && l.Contains("Trails"));
    }

    [Fact]
    public async Task The_question_is_asked_before_anything_exists_from_the_layers_alone()
    {
        var h = new FakeHandler().On(HttpMethod.Get, "/api/items/principal-access", _ => FakeHandler.Json("{\"l1\":{\"group:g\":true},\"l2\":{\"group:g\":false}}"));
        var closed = await new SharingApi(Client(h)).ClosedToGroupAsync(new[] { ("l1", "Roads"), ("l2", "Parks"), ("l3", "Trails") }, "g");
        Assert.Equal(new[] { "l2", "l3" }, closed.Select(c => c.Id).ToArray());
        var q = SharingApi.ExistingLayerQuestion("Randolph", closed);
        Assert.StartsWith("People in Randolph cannot open these layers that are already on the portal: Parks, Trails.", q);
        Assert.Contains("If you say No, they stay as they are and the group sees the map without them.", q);
        Assert.StartsWith("People in Randolph cannot open this layer that is already on the portal: Parks.", SharingApi.ExistingLayerQuestion("Randolph", closed.Take(1).ToList()));
    }

    [Fact]
    public async Task A_layer_is_shared_alone_and_a_refusal_comes_back_as_a_line_not_an_error()
    {
        var h = new FakeHandler().On(HttpMethod.Post, "/api/items/l1/share", _ => FakeHandler.Json("{\"message\":\"no\"}", HttpStatusCode.Forbidden));
        var lines = await new SharingApi(Client(h)).ShareNewAsync("l1", false, new[] { "g" }, new Dictionary<string, string> { ["g"] = "Randolph" });
        Assert.Single(lines);
        Assert.StartsWith("Not done: Share with Randolph", lines[0]);
        Assert.Empty(await new SharingApi(Client(h)).ShareNewAsync("l1", false, Array.Empty<string>(), new Dictionary<string, string>()));
    }
}

public class UsageTests
{
    private static PortalClient Client(FakeHandler h) =>
        new(new HttpClient(h), "https://portal.test", T.Info, new ApiKeyCredential("k"));

    [Fact]
    public async Task A_maps_users_and_collections_are_listed()
    {
        var h = new FakeHandler()
            .On(HttpMethod.Get, "/api/items/m1/dependents", _ => FakeHandler.Json("[{\"id\":\"c1\",\"type\":\"data_collection\",\"title\":\"Hydrant survey\"},{\"id\":\"d1\",\"type\":\"dashboard\",\"title\":\"Ops\"}]"))
            .On(HttpMethod.Get, "/api/items/m1/collection-use", _ => FakeHandler.Json("{\"count\":12,\"collections\":[{\"id\":\"c1\",\"title\":\"Hydrant survey\"}]}"));
        var r = await new UsageApi(Client(h)).GetAsync("m1", true);
        var text = r.Describe("Water", true);
        Assert.Contains("used by 2 items you can open", text);
        Assert.Contains("Data collections: Hydrant survey", text);
        Assert.Contains("12 data collections follow this map", text);
        Assert.Contains("and more", text);
    }

    [Fact]
    public async Task A_collection_lookup_that_fails_says_so_and_is_never_read_as_none()
    {
        var h = new FakeHandler()
            .On(HttpMethod.Get, "/api/items/m1/dependents", _ => FakeHandler.Json("[]"))
            .On(HttpMethod.Get, "/api/items/m1/collection-use", _ => FakeHandler.Json("{\"message\":\"You need edit access\"}", HttpStatusCode.Forbidden));
        var r = await new UsageApi(Client(h)).GetAsync("m1", true);
        Assert.False(r.Collections.Known);
        var text = r.Describe("Water", true);
        Assert.Contains("could not be checked", text);
        Assert.Contains("You need edit access", text);
        Assert.DoesNotContain("No data collection", text);
        Assert.Contains("Items you cannot open may still use it", text);
    }

    [Fact]
    public async Task A_layer_asks_nothing_about_collections()
    {
        var h = new FakeHandler().On(HttpMethod.Get, "/api/items/l1/dependents", _ => FakeHandler.Json("[{\"id\":\"m1\",\"type\":\"map\",\"title\":\"Water\"}]"));
        var r = await new UsageApi(Client(h)).GetAsync("l1", false);
        Assert.Single(h.Calls);
        Assert.Contains("Maps: Water", r.Describe("Pipes", false));
    }

    [Fact]
    public async Task An_answer_without_a_count_is_unknown()
    {
        var h = new FakeHandler().On(HttpMethod.Get, "/api/items/m1/collection-use", _ => FakeHandler.Json("{\"collections\":[]}"));
        Assert.False((await new UsageApi(Client(h)).CollectionUseAsync("m1")).Known);
    }
}

public class MapUpdateTests
{
    private static System.Text.Json.JsonElement Stored(string layers, string extra = "") =>
        System.Text.Json.JsonDocument.Parse("{\"version\":1,\"basemap\":\"streets\",\"center\":[1,2],\"zoom\":5," + extra + "\"layers\":[" + layers + "]}").RootElement.Clone();

    private static string L(string id, string item, string key, bool mark, string title = "T") =>
        $"{{\"id\":\"{id}\",\"title\":\"{title}\",\"source\":{{\"kind\":\"data-layer\",\"itemId\":\"{item}\",\"layerKey\":\"{key}\"}},\"interactions\":{{\"editingEnabled\":{(mark ? "true" : "false")}}},\"editableSetBy\":\"someone\",\"access\":{{\"policy\":\"custom\"}},\"style\":{{\"x\":1}}}}";

    private static MapBuilder.MapLayer P(string title, string item, string key) => new(title, item, key);

    [Fact]
    public void A_layer_that_is_in_both_is_sent_back_exactly_as_stored_with_its_mark_id_and_access()
    {
        var stored = Stored(L("my-own-id", "I1", "a", true, "Roads"), "\"drawings\":[{\"k\":1}],\"search\":{\"enabled\":true},");
        var plan = MapUpdate.Plan(stored, new[] { P("Roads in Pro", "i1", "a") }, 0, 0, 5);
        var layer = plan.Data["layers"]![0]!;
        Assert.Equal("my-own-id", (string?)layer["id"]);
        Assert.True(layer["interactions"]!["editingEnabled"]!.GetValue<bool>());
        Assert.Equal("someone", (string?)layer["editableSetBy"]);
        Assert.Equal("custom", (string?)layer["access"]!["policy"]);
        Assert.Equal("Roads", (string?)layer["title"]);
        Assert.Equal(new[] { "Roads" }, plan.Kept.ToArray());
        Assert.Empty(plan.Added);
        Assert.True(plan.Data["search"]!["enabled"]!.GetValue<bool>());
        Assert.Equal("streets", (string?)plan.Data["basemap"]);
        Assert.Single(plan.Data["drawings"]!.AsArray());
    }

    [Fact]
    public void A_new_layer_goes_on_top_unmarked_with_an_id_that_clashes_with_nothing()
    {
        var stored = Stored(L("pro-0-parks", "i1", "a", true, "Roads"));
        var plan = MapUpdate.Plan(stored, new[] { P("Parks", "i2", "b"), P("Roads", "i1", "a") }, 0, 0, 5);
        Assert.Equal(2, plan.Data["layers"]!.AsArray().Count);
        var top = plan.Data["layers"]![0]!;
        Assert.Equal("Parks", (string?)top["title"]);
        Assert.NotEqual("pro-0-parks", (string?)top["id"]);
        Assert.False(top["interactions"]!["editingEnabled"]!.GetValue<bool>());
        Assert.Equal("pro-0-parks", (string?)plan.Data["layers"]![1]!["id"]);
        Assert.Equal(new[] { "Parks" }, plan.Added.ToArray());
    }

    [Fact]
    public void A_portal_layer_missing_from_pro_stays_unless_the_person_takes_it_out_and_a_marked_one_is_called_out()
    {
        var stored = Stored(L("e1", "i1", "a", false, "Roads") + "," + L("e2", "i2", "b", true, "Hydrants") + ",{\"id\":\"tiles\",\"title\":\"Tiles\",\"source\":{\"kind\":\"tile\"}}");
        var pro = new[] { P("Roads", "i1", "a") };
        Assert.Equal(3, MapUpdate.Plan(stored, pro, 0, 0, 5).Data["layers"]!.AsArray().Count);
        var notIn = MapUpdate.NotInPro(stored, pro);
        Assert.Equal(new[] { "e2" }, notIn.Select(n => n.EntryId).ToArray());
        Assert.True(notIn[0].FieldMark);
        var plan = MapUpdate.Plan(stored, pro, 0, 0, 5, new HashSet<string> { "e2", "tiles" });
        Assert.Equal(new[] { "Hydrants" }, plan.Removed.ToArray());
        Assert.Equal(new[] { "Hydrants" }, plan.MarksRemoved.ToArray());
        Assert.Contains(plan.Data["layers"]!.AsArray(), l => (string?)l!["id"] == "tiles");
        Assert.Contains("crews lose them", plan.Summary());
    }

    [Fact]
    public void The_same_layer_drawn_twice_is_matched_entry_by_entry()
    {
        var stored = Stored(L("e1", "i1", "a", true, "A1") + "," + L("e2", "i1", "a", false, "A2"));
        var plan = MapUpdate.Plan(stored, new[] { P("A", "i1", "a") }, 0, 0, 5);
        Assert.Equal(new[] { "A1" }, plan.Kept.ToArray());
        Assert.Equal(new[] { "e2" }, MapUpdate.NotInPro(stored, new[] { P("A", "i1", "a") }).Select(n => n.EntryId).ToArray());
    }

    [Fact]
    public void A_stored_entry_with_no_layer_key_is_matched_by_its_item_and_not_added_again()
    {
        var entry = "{\"id\":\"old\",\"title\":\"Roads\",\"source\":{\"kind\":\"data-layer\",\"itemId\":\"I1\"},\"interactions\":{\"editingEnabled\":true}}";
        var stored = Stored(entry);
        var pro = new[] { P("Roads", "i1", "a") };
        var plan = MapUpdate.Plan(stored, pro, 0, 0, 5);
        Assert.Single(plan.Data["layers"]!.AsArray());
        Assert.Empty(plan.Added);
        Assert.Equal(new[] { "Roads" }, plan.Kept.ToArray());
        Assert.Empty(MapUpdate.NotInPro(stored, pro));
    }

    [Fact]
    public void An_exact_layer_match_wins_over_an_entry_with_no_layer_key()
    {
        var stored = Stored("{\"id\":\"nokey\",\"title\":\"A\",\"source\":{\"kind\":\"data-layer\",\"itemId\":\"i1\"}}," + L("exact", "i1", "b", false, "B"));
        var plan = MapUpdate.Plan(stored, new[] { P("B", "i1", "b") }, 0, 0, 5);
        Assert.Equal(new[] { "B" }, plan.Kept.ToArray());
        Assert.Equal(new[] { "nokey" }, MapUpdate.NotInPro(stored, new[] { P("B", "i1", "b") }).Select(n => n.EntryId).ToArray());
    }

    [Fact]
    public void A_field_mark_that_is_not_a_true_or_false_is_not_a_mark_and_does_not_throw()
    {
        var stored = Stored("{\"id\":\"e\",\"title\":\"T\",\"source\":{\"kind\":\"data-layer\",\"itemId\":\"i9\",\"layerKey\":\"a\"},\"interactions\":{\"editingEnabled\":\"yes\"}}");
        var notIn = MapUpdate.NotInPro(stored, new[] { P("X", "i1", "a") });
        Assert.False(notIn[0].FieldMark);
    }

    [Fact]
    public void A_map_with_no_readable_layer_list_is_refused()
    {
        var bad = System.Text.Json.JsonDocument.Parse("{\"version\":1}").RootElement.Clone();
        Assert.Throws<PortalException>(() => MapUpdate.Plan(bad, new[] { P("A", "i1", "a") }, 0, 0, 5));
    }

    private static PortalClient Client(FakeHandler h) =>
        new(new HttpClient(h), "https://portal.test", T.Info, new ApiKeyCredential("k"));

    [Fact]
    public async Task The_write_carries_the_time_it_was_read_and_a_409_says_nothing_was_written()
    {
        var h = new FakeHandler()
            .On(HttpMethod.Get, "/api/items/m1", _ => FakeHandler.Json("{\"id\":\"m1\",\"type\":\"map\",\"title\":\"Water\",\"updatedAt\":\"2027-01-01T10:00:00.123Z\",\"data\":{\"layers\":[]}}"))
            .On(new HttpMethod("PATCH"), "/api/items/m1", r => FakeHandler.Json("{\"message\":\"This item changed\"}", HttpStatusCode.Conflict));
        var api = new MapUpdateApi(Client(h));
        var stored = await api.ReadAsync("m1");
        Assert.Equal("2027-01-01T10:00:00.123Z", stored.UpdatedAt);
        var ex = await Assert.ThrowsAsync<PortalException>(() => api.WriteAsync("m1", new System.Text.Json.Nodes.JsonObject { ["layers"] = new System.Text.Json.Nodes.JsonArray() }, stored.UpdatedAt));
        Assert.Contains("nothing was written", ex.Message);
        Assert.Contains("\"expectedUpdatedAt\":\"2027-01-01T10:00:00.123Z\"", h.Calls.Last().Body);
    }

    [Fact]
    public async Task A_map_without_an_updated_time_is_not_updated()
    {
        var h = new FakeHandler().On(HttpMethod.Get, "/api/items/m1", _ => FakeHandler.Json("{\"id\":\"m1\",\"type\":\"map\",\"data\":{\"layers\":[]}}"));
        await Assert.ThrowsAsync<PortalException>(() => new MapUpdateApi(Client(h)).ReadAsync("m1"));
    }
}

public class MapOpenTests
{
    private static System.Text.Json.JsonElement J(string s) => System.Text.Json.JsonDocument.Parse(s).RootElement.Clone();

    private const string Doc = "{\"center\":[-80.1,39.2],\"zoom\":12,\"layers\":["
        + "{\"id\":\"g1\",\"title\":\"Utilities\",\"source\":{\"kind\":\"group\"}},"
        + "{\"id\":\"a\",\"title\":\"Hydrants\",\"visible\":false,\"opacity\":0.5,\"groupId\":\"g1\",\"source\":{\"kind\":\"data-layer\",\"itemId\":\"i1\",\"layerKey\":\"k1\"}},"
        + "{\"id\":\"b\",\"title\":\"Aerial\",\"source\":{\"kind\":\"tile\",\"itemId\":\"t1\"}},"
        + "{\"id\":\"c\",\"title\":\"Roads\",\"source\":{\"kind\":\"data-layer\",\"itemId\":\"i2\",\"layerKey\":\"k2\"}},"
        + "{\"id\":\"d\",\"title\":\"No key\",\"source\":{\"kind\":\"data-layer\",\"itemId\":\"i3\"}}]}";

    [Fact]
    public void Layers_come_in_order_with_group_visibility_and_opacity_and_the_rest_is_skipped_with_a_reason()
    {
        var plan = MapOpen.Plan("Water", J(Doc));
        Assert.Equal(new[] { "Hydrants", "Roads", "No key" }, plan.Layers.Select(l => l.Title).ToArray());
        Assert.Null(plan.Layers[2].LayerKey);
        Assert.Equal("g1", plan.Layers[0].GroupId);
        Assert.Equal("Utilities", plan.Layers[0].Group);
        Assert.False(plan.Layers[0].Visible);
        Assert.Equal(0.5, plan.Layers[0].Opacity);
        Assert.Null(plan.Layers[1].Group);
        Assert.Equal(new[] { "Aerial" }, plan.Skipped.Select(s => s.Title).ToArray());
        Assert.NotNull(plan.View);
        Assert.Equal(-80.1, plan.View!.Longitude);
    }

    [Fact]
    public void Groups_carry_their_parent_so_a_group_in_a_group_opens_inside_it()
    {
        var plan = MapOpen.Plan("Water", J("{\"layers\":["
            + "{\"id\":\"outer\",\"title\":\"Outer\",\"source\":{\"kind\":\"group\"}},"
            + "{\"id\":\"inner\",\"title\":\"Inner\",\"groupId\":\"outer\",\"visible\":false,\"source\":{\"kind\":\"group\"}},"
            + "{\"id\":\"a\",\"title\":\"Hydrants\",\"groupId\":\"inner\",\"source\":{\"kind\":\"data-layer\",\"itemId\":\"i1\",\"layerKey\":\"k1\"}},"
            + "{\"id\":\"loop\",\"title\":\"Loop\",\"groupId\":\"loop\",\"source\":{\"kind\":\"group\"}}]}"));
        var inner = plan.Groups.Single(g => g.Id == "inner");
        Assert.Equal(("Inner", false, "outer"), (inner.Title, inner.Visible, inner.ParentId));
        Assert.Null(plan.Groups.Single(g => g.Id == "outer").ParentId);
        Assert.Null(plan.Groups.Single(g => g.Id == "loop").ParentId);
        Assert.Equal("inner", plan.Layers.Single().GroupId);
    }

    [Fact]
    public void A_layer_with_no_source_is_named_as_not_opened_never_dropped()
    {
        var plan = MapOpen.Plan("Water", J("{\"layers\":[{\"id\":\"x\",\"title\":\"Lost\"}]}"));
        Assert.Empty(plan.Layers);
        Assert.Equal("Lost", plan.Skipped.Single().Title);
        Assert.True(plan.NeedsWindow);
    }

    [Fact]
    public void The_basemap_is_named_as_staying_in_the_portal()
    {
        var plan = MapOpen.Plan("Water", J("{\"basemap\":\"b-1\",\"layers\":[{\"id\":\"a\",\"title\":\"A\",\"source\":{\"kind\":\"data-layer\",\"itemId\":\"i\",\"layerKey\":\"k\"}}]}"));
        Assert.Contains("the basemap", plan.Lost);
        Assert.Equal("1 layer. The basemap stays in the portal.", plan.Notice());
        Assert.Contains("Not shown in Pro: the basemap.", plan.Report());
    }

    [Fact]
    public void A_layer_that_cannot_be_added_says_why_in_its_own_terms()
    {
        var priv = OpenFailure.Reason("org", "matt", "Failed to add data");
        Assert.Contains("not shared with everyone", priv);
        Assert.Contains("your user name (matt)", priv);
        Assert.Contains("Add an API key", priv);
        Assert.True(OpenFailure.NeedsKey("private"));
        Assert.False(OpenFailure.NeedsKey("public"));
        Assert.False(OpenFailure.NeedsKey(null));
        Assert.Contains("restart Pro", OpenFailure.Reason("public", "matt", "x"));
        Assert.Contains("canceled or refused", OpenFailure.Reason(null, "matt", "x"));
    }

    [Fact]
    public void The_report_names_what_opened_and_what_was_not_opened()
    {
        var r = MapOpen.Plan("Water", J(Doc)).Report();
        Assert.Contains("Opened \"Water\" with 3 layers.", r);
        Assert.Contains("Aerial: Image layers are not opened in Pro yet.", r);
        Assert.Contains("The portal map keeps everything.", r);
        Assert.DoesNotContain("colours", r);
    }

    [Fact]
    public void Only_what_the_map_really_had_is_named_as_not_shown()
    {
        var plain = MapOpen.Plan("Water", J(Doc));
        Assert.Empty(plain.Lost);
        Assert.DoesNotContain("labels", plain.Notice());
        Assert.Equal("3 layers.", plain.Notice());
        var rich = MapOpen.Plan("Water", J("{\"layers\":[{\"id\":\"a\",\"title\":\"A\",\"labels\":{\"enabled\":true},\"filter\":{\"combinator\":\"all\",\"clauses\":[{\"field\":\"x\",\"op\":\"=\",\"value\":\"1\"}]},"
            + "\"scale\":{\"minZoom\":5,\"maxZoom\":null},\"interactions\":{\"editingEnabled\":true},\"popup\":{\"enabled\":true,\"mode\":\"all\",\"fields\":[],\"titleTemplate\":\"\",\"bodyTemplate\":\"\"},"
            + "\"source\":{\"kind\":\"data-layer\",\"itemId\":\"i\",\"layerKey\":\"k\"}}],\"drawings\":[{}]}"));
        Assert.Equal(new[] { "labels", "field marks", "drawings" }, rich.Lost.ToArray());
        Assert.DoesNotContain("pop-ups", rich.Lost);
        var styled = MapOpen.Plan("Water", J("{\"layers\":[{\"id\":\"a\",\"title\":\"A\",\"legendGeometry\":\"point\",\"style\":{\"point\":{\"color\":\"#f00\",\"symbol\":\"icon\"}},"
            + "\"source\":{\"kind\":\"data-layer\",\"itemId\":\"i\",\"layerKey\":\"k\"}}]}"));
        Assert.Equal(new[] { "icons" }, styled.Lost.ToArray());
        var more = MapOpen.Plan("Water", J("{\"layers\":[{\"id\":\"a\",\"title\":\"A\",\"style\":{\"polygon\":{\"fillColor\":\"#f00\",\"strokeDashStyle\":\"dashed\"}},\"scaledSymbology\":[{}],"
            + "\"source\":{\"kind\":\"data-layer\",\"itemId\":\"i\",\"layerKey\":\"k\"}}]}"));
        Assert.Equal(new[] { "dashed lines", "symbols that change with zoom" }, more.Lost.ToArray());
        Assert.Equal("1 layer. Labels, field marks and drawings stay in the portal.", rich.Notice());
        Assert.Equal("Opened \"Water\"", rich.NoticeTitle());
    }

    [Fact]
    public void A_map_that_opened_whole_needs_no_window()
    {
        Assert.False(MapOpen.Plan("Water", J("{\"layers\":[{\"id\":\"a\",\"title\":\"A\",\"source\":{\"kind\":\"data-layer\",\"itemId\":\"i\",\"layerKey\":\"k\"}}]}")).NeedsWindow);
        Assert.True(MapOpen.Plan("Water", J(Doc)).NeedsWindow);
    }

    [Fact]
    public void The_scale_for_a_zoom_undoes_the_zoom_for_a_scale()
    {
        var scale = MapOpen.ScaleForZoom(13.2, 40);
        Assert.InRange(GratisGIS.Client.Publish.MapBuilder.ZoomForScale(scale, 40), 13.19, 13.21);
        Assert.InRange(MapOpen.ScaleForZoom(99, 0), 1, 200000);
    }

    [Fact]
    public void A_map_with_no_center_has_no_view()
    {
        Assert.Null(MapOpen.Plan("X", J("{\"layers\":[]}")).View);
        Assert.Null(MapOpen.Plan("X", J("{\"center\":[1],\"zoom\":3,\"layers\":[]}")).View);
    }

    private static PortalClient Client(FakeHandler h) => new(new HttpClient(h), "https://portal.test", T.Info, new ApiKeyCredential("k"));

    [Fact]
    public async Task Layers_are_found_through_the_portals_numbering_and_unreachable_or_unnumbered_ones_are_skipped()
    {
        var name1 = FeatureServer.ServiceName("i1", "Hydrant data");
        var h = new FakeHandler()
            .On(HttpMethod.Get, "/api/items/i1", _ => FakeHandler.Json("{\"title\":\"Hydrant data\",\"access\":\"org\"}"))
            .On(HttpMethod.Get, $"/api/geoservices/rest/services/{name1}/FeatureServer/layers", _ => FakeHandler.Json("{\"layers\":[{\"id\":7,\"name\":\"Hydrants\",\"gratisLayerId\":\"k1\"}]}"))
            .On(HttpMethod.Get, "/api/items/i2", _ => FakeHandler.Json("{\"message\":\"gone\"}", HttpStatusCode.NotFound));
        var plan = MapOpen.Plan("Water", J(Doc));
        var (ok, skipped) = await MapOpenResolver.ResolveAsync(Client(h), plan);
        Assert.Single(ok);
        Assert.Equal("org", ok[0].Access);
        Assert.Equal($"https://portal.test/api/geoservices/rest/services/{name1}/FeatureServer/7", ok[0].Url);
        Assert.Contains(skipped, s => s.Title == "Roads" && s.Reason.Contains("not reachable"));
    }

    [Fact]
    public async Task A_layer_key_the_portal_has_no_number_for_is_skipped_never_guessed()
    {
        var name1 = FeatureServer.ServiceName("i1", "Hydrant data");
        var h = new FakeHandler()
            .On(HttpMethod.Get, "/api/items/i1", _ => FakeHandler.Json("{\"title\":\"Hydrant data\"}"))
            .On(HttpMethod.Get, $"/api/geoservices/rest/services/{name1}/FeatureServer/layers", _ => FakeHandler.Json("{\"layers\":[{\"id\":0,\"name\":\"Other\",\"gratisLayerId\":\"zzz\"}]}"));
        var (ok, skipped) = await MapOpenResolver.ResolveAsync(Client(h), MapOpen.Plan("W", J(Doc.Replace("\"itemId\":\"i2\"", "\"itemId\":\"i1\""))));
        Assert.Empty(ok);
        Assert.All(skipped, s => Assert.True(s.Reason.Contains("not guessed") || s.Reason.Contains("not reachable"), s.Reason));
        Assert.Equal(3, skipped.Count);
    }

    [Fact]
    public async Task A_layer_with_no_key_is_opened_only_when_the_portal_leaves_one_possibility()
    {
        var name = FeatureServer.ServiceName("i3", "Solo");
        var h = new FakeHandler()
            .On(HttpMethod.Get, "/api/items/i3", _ => FakeHandler.Json("{\"title\":\"Solo\",\"data\":{\"layers\":[{\"id\":\"only\"}]}}"))
            .On(HttpMethod.Get, $"/api/geoservices/rest/services/{name}/FeatureServer/layers", _ => FakeHandler.Json("{\"layers\":[{\"id\":4,\"name\":\"Solo\",\"gratisLayerId\":\"only\"}]}"));
        var plan = MapOpen.Plan("W", J("{\"layers\":[{\"id\":\"d\",\"title\":\"No key\",\"source\":{\"kind\":\"data-layer\",\"itemId\":\"i3\"}}]}"));
        var (ok, skipped) = await MapOpenResolver.ResolveAsync(Client(h), plan);
        Assert.Empty(skipped);
        Assert.EndsWith("/FeatureServer/4", ok.Single().Url);
    }
}
