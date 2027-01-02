using System.Net;
using GratisGIS.Client.Auth;

namespace GratisGIS.Client.Tests;

public class SignInWaitTests
{
    private const string Oidc = """{"authorization_endpoint":"https://portal.test/auth/authorize","token_endpoint":"https://portal.test/auth/token"}""";

    private static Task BrowserComesBack(string authUrl)
    {
        var q = LoopbackListener.ParseQuery(new Uri(authUrl).Query);
        return Task.Run(async () => await new HttpClient().GetAsync($"{q["redirect_uri"]}?code=SECRETCODE&state={q["state"]}"));
    }

    [Fact]
    public async Task ATurnedDownCodeSaysWhatThePortalSaidAndIsNotCalledATimeout()
    {
        var h = new FakeHandler().On(HttpMethod.Get, "openid-configuration", Oidc)
            .On(HttpMethod.Post, "/auth/token", _ => FakeHandler.Json("""{"error":"invalid_grant","error_description":"Code not valid"}""", HttpStatusCode.BadRequest));
        var lines = new List<string>();
        var oauth = new OAuthClient(new HttpClient(h), T.Info, log: lines.Add);
        var ex = await Assert.ThrowsAsync<PortalException>(() => oauth.SignInAsync(u => _ = BrowserComesBack(u), TimeSpan.FromSeconds(10)));
        Assert.Contains("invalid_grant: Code not valid", ex.Message);
        Assert.Contains("Press Sign in to try again", ex.Message);
        Assert.DoesNotContain("timed out", ex.Message);
        Assert.Contains(lines, l => l.Contains("The browser came back after"));
        Assert.Contains(lines, l => l.Contains("code exchange failed") && l.Contains("Code not valid"));
    }

    [Fact]
    public async Task TheLogNeverHoldsTheCodeOrTheState()
    {
        var h = new FakeHandler().On(HttpMethod.Get, "openid-configuration", Oidc)
            .On(HttpMethod.Post, "/auth/token", _ => FakeHandler.Json("""{"access_token":"ATOKEN","refresh_token":"RTOKEN","expires_in":300,"refresh_expires_in":1800}"""));
        string? state = null;
        var lines = new List<string>();
        var oauth = new OAuthClient(new HttpClient(h), T.Info, log: lines.Add);
        await oauth.SignInAsync(u => { state = LoopbackListener.ParseQuery(new Uri(u).Query)["state"]; _ = BrowserComesBack(u); }, TimeSpan.FromSeconds(10));
        var all = string.Join("\n", lines);
        Assert.DoesNotContain("SECRETCODE", all);
        Assert.DoesNotContain("ATOKEN", all);
        Assert.DoesNotContain("RTOKEN", all);
        Assert.DoesNotContain(state!, all);
        Assert.Contains("Signed in.", all);
    }

    [Fact]
    public async Task ATimeoutNamesHowLongItWaitedAndTellsThePersonWhatToDo()
    {
        var h = new FakeHandler().On(HttpMethod.Get, "openid-configuration", Oidc);
        var oauth = new OAuthClient(new HttpClient(h), T.Info);
        var ex = await Assert.ThrowsAsync<PortalException>(() => oauth.SignInAsync(_ => { }, TimeSpan.FromMilliseconds(300)));
        Assert.Contains("timed out", ex.Message);
        Assert.Contains("within 1 seconds", ex.Message);
        Assert.Contains("Press Sign in to try again", ex.Message);
    }

    [Fact]
    public async Task ARefreshThePortalTurnsDownStillSaysTheSignInExpired()
    {
        var h = new FakeHandler().On(HttpMethod.Get, "openid-configuration", Oidc)
            .On(HttpMethod.Post, "/auth/token", _ => FakeHandler.Json("""{"error":"invalid_grant"}""", HttpStatusCode.BadRequest));
        var oauth = new OAuthClient(new HttpClient(h), T.Info);
        var ex = await Assert.ThrowsAsync<PortalException>(() => oauth.RefreshAsync(new TokenSet("A", "R", DateTimeOffset.UtcNow, DateTimeOffset.UtcNow.AddHours(1))));
        Assert.Contains("sign-in has expired", ex.Message);
    }

    [Theory]
    [InlineData(10 * 60, "10 minutes")]
    [InlineData(60, "60 seconds")]
    [InlineData(120, "2 minutes")]
    [InlineData(30, "30 seconds")]
    public void Describes(int seconds, string expected) => Assert.Equal(expected, OAuthClient.Describe(TimeSpan.FromSeconds(seconds)));

    [Fact]
    public void TheTokenErrorIsReadEvenWhenTheBodyIsNotJson()
    {
        Assert.Equal("invalid_grant: Code not valid", OAuthClient.ReadTokenError("""{"error":"invalid_grant","error_description":"Code not valid"}""", out var e));
        Assert.Equal("invalid_grant", e);
        Assert.Equal("", OAuthClient.ReadTokenError("<html>", out var e2));
        Assert.Null(e2);
    }

    [Fact]
    public void TheFileLogKeepsOneLinePerStepAndStaysSmall()
    {
        var dir = Path.Combine(Path.GetTempPath(), "gg-signin-" + Guid.NewGuid().ToString("N"));
        try
        {
            var log = new SignInLog(Path.Combine(dir, "signin.log"), () => new DateTimeOffset(2027, 1, 2, 3, 4, 5, TimeSpan.Zero));
            log.Write("first\nsecond");
            Assert.Equal(new[] { "2027-01-02 03:04:05Z first second" }, File.ReadAllLines(log.Path));
            var big = new string('x', 1000);
            for (var i = 0; i < 200; i++) log.Write(big);
            Assert.True(new FileInfo(log.Path).Length < SignInLog.MaxBytes + 2000);
            Assert.Contains(big, File.ReadAllText(log.Path));
        }
        finally { try { Directory.Delete(dir, true); } catch (IOException) { } }
    }

    [Fact]
    public void AnUnwritableLogNeverBreaksASignIn()
    {
        var blocker = Path.GetTempFileName(); // a file where a folder is needed
        try { new SignInLog(Path.Combine(blocker, "sub", "signin.log")).Write("x"); }
        finally { File.Delete(blocker); }
    }
}
