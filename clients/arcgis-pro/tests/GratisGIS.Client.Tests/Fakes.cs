using System.Net;
using System.Text;

namespace GratisGIS.Client.Tests;

/// <summary>Routes requests to canned answers and records what was sent.</summary>
public sealed class FakeHandler : HttpMessageHandler
{
    public readonly List<(HttpMethod Method, string Url, string? Auth, string Body)> Calls = new();
    private readonly List<(Func<HttpRequestMessage, bool> Match, Func<HttpRequestMessage, HttpResponseMessage> Answer)> _routes = new();

    public FakeHandler On(HttpMethod m, string urlContains, Func<HttpRequestMessage, HttpResponseMessage> answer)
    {
        _routes.Add((r => r.Method == m && r.RequestUri!.AbsoluteUri.Contains(urlContains, StringComparison.Ordinal), answer));
        return this;
    }

    public FakeHandler On(HttpMethod m, string urlContains, string json, HttpStatusCode code = HttpStatusCode.OK) =>
        On(m, urlContains, _ => Json(json, code));

    public static HttpResponseMessage Json(string json, HttpStatusCode code = HttpStatusCode.OK) =>
        new(code) { Content = new StringContent(json, Encoding.UTF8, "application/json") };

    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
    {
        var body = request.Content is null ? "" : await request.Content.ReadAsStringAsync(ct);
        Calls.Add((request.Method, request.RequestUri!.AbsoluteUri, request.Headers.Authorization?.ToString(), body));
        foreach (var (match, answer) in Enumerable.Reverse(_routes))
            if (match(request)) return answer(request);
        return Json("{\"message\":\"no route\"}", HttpStatusCode.NotFound);
    }
}

public static class T
{
    public const string PortalInfoJson = """
        {"name":"Demo","version":"2.1.0","api":{"baseUrl":"https://portal.test/api/"},"auth":{"type":"oidc","issuer":"https://portal.test/auth/realms/gg/"}}
        """;
    public static PortalInfo Info => PortalInfo.Parse(PortalInfoJson);
}
