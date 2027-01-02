// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Net;
using System.Security.Cryptography;
using System.Text.Json;
using GratisGIS.Client;
using GratisGIS.Client.Move;
using Xunit;

namespace GratisGIS.Client.Tests;

public class PhotoMoverTests
{
    private const string Item = "item-1";
    private const string Layer = "main";
    private const string Job = "11111111-1111-4111-8111-111111111111";
    private const string OldJob = "22222222-2222-4222-8222-222222222222";

    private static string Hash(byte[] b) => Convert.ToHexString(SHA256.HashData(b)).ToLowerInvariant();
    private static byte[] Bytes(string s) => System.Text.Encoding.UTF8.GetBytes(s);

    private sealed class Source : IAttachmentSource
    {
        public readonly List<SourceAttachment> Files = new();
        public readonly Dictionary<long, byte[]> Content = new();
        public readonly HashSet<string> Live = new();
        public readonly HashSet<long> ChangedAfterHash = new();
        public SourceAttachment Add(string key, long id, string name, string content, bool live = true)
        {
            var b = Bytes(content);
            var a = new SourceAttachment(key, key.ToUpperInvariant(), id, name, b.Length, Hash(b));
            Files.Add(a); Content[id] = b; if (live) Live.Add(key);
            return a;
        }
        public Task<IReadOnlyList<SourceAttachment>> ListAsync(CancellationToken ct) => Task.FromResult<IReadOnlyList<SourceAttachment>>(Files);
        public Task<byte[]> ReadAsync(SourceAttachment f, CancellationToken ct) =>
            Task.FromResult(ChangedAfterHash.Contains(f.AttachmentId) ? Bytes("changed") : Content[f.AttachmentId]);
        public Task<IReadOnlySet<string>> LiveFeatureKeysAsync(CancellationToken ct) => Task.FromResult<IReadOnlySet<string>>(Live);
    }

    private sealed class Putter : IPartPutter
    {
        public readonly List<string> Urls = new();
        public Func<string, bool> Refuse = _ => false;
        public Task PutAsync(string url, ReadOnlyMemory<byte> body, CancellationToken ct)
        {
            if (Refuse(url)) throw new PartPutException(403);
            Urls.Add(url);
            return Task.CompletedTask;
        }
    }

    private sealed class Portal
    {
        public readonly List<(string Id, string Feature, string Name, long Size, string? Sha, string? Job)> Ledger = new();
        public readonly List<string> StalePlan = new(), OrphanOwnedPlan = new(), OrphanPersonalPlan = new();
        public readonly List<JsonElement> Registered = new();
        public readonly List<JsonElement> CleanUps = new();
        public readonly HashSet<string> SkipOnServer = new();
        public int Presigns, Plans;
        public string History = "[{\"state\":\"copying\",\"from\":\"none\"}]";

        public FakeHandler Handler()
        {
            var h = new FakeHandler();
            h.On(HttpMethod.Get, "/items/" + Item, _ => FakeHandler.Json("{}"));
            h.On(HttpMethod.Get, "/move-state", _ => FakeHandler.Json("{\"moveState\":{\"state\":\"copying\",\"runId\":\"run1\",\"history\":" + History + "},\"incomplete\":true,\"next\":[]}"));
            h.On(HttpMethod.Get, "/move-attachments", _ => FakeHandler.Json("{\"files\":[" + string.Join(",", Ledger.Select(L)) + "],\"nextCursor\":null}"));
            h.On(HttpMethod.Post, "/storage/presign-upload", _ =>
            {
                Presigns++;
                return FakeHandler.Json("{\"uploadUrl\":\"https://store.test/put/k" + Presigns + "\",\"publicUrl\":\"/api/x/k" + Presigns + "\",\"key\":\"feature-attachment/o/k" + Presigns + "\",\"contentType\":\"image/jpeg\",\"maxBytes\":26214400}");
            });
            h.On(HttpMethod.Post, "/attachments", req =>
            {
                Registered.Add(JsonDocument.Parse(req.Content!.ReadAsStringAsync().Result).RootElement.Clone());
                return FakeHandler.Json("{\"id\":\"new\"}");
            });
            h.On(HttpMethod.Post, "/move-attachments/plan", _ =>
            {
                Plans++;
                return FakeHandler.Json("{\"stale\":[" + string.Join(",", StalePlan.Select(Find)) + "],\"orphanOwned\":[" + string.Join(",", OrphanOwnedPlan.Select(Find)) + "],\"orphanPersonal\":[" + string.Join(",", OrphanPersonalPlan.Select(Find)) + "],\"nextCursor\":null,\"until\":\"2026-12-25T10:00:00.000Z\"}");
            });
            h.On(HttpMethod.Post, "/move-attachments/clean-up", req =>
            {
                var b = JsonDocument.Parse(req.Content!.ReadAsStringAsync().Result).RootElement.Clone();
                CleanUps.Add(b);
                var ids = b.GetProperty("staleIds").EnumerateArray().Select(x => x.GetString()!)
                    .Concat(b.GetProperty("agreeOwnFileIds").EnumerateArray().Select(x => x.GetString()!)).Concat(OrphanOwnedPlan).ToList();
                var removed = ids.Where(i => !SkipOnServer.Contains(i)).ToList();
                var skipped = ids.Where(SkipOnServer.Contains).Select(i => "{\"id\":\"" + i + "\",\"reason\":\"The photo is an answer on a form.\"}");
                return FakeHandler.Json("{\"removed\":" + removed.Count + ",\"removedIds\":[" + string.Join(",", removed.Select(i => "\"" + i + "\"")) + "],\"skipped\":[" + string.Join(",", skipped) + "],\"nextCursor\":null,\"until\":\"2026-12-25T10:00:00.000Z\"}");
            });
            return h;
        }

        private string Find(string id) => L(Ledger.First(l => l.Id == id));
        private static string L((string Id, string Feature, string Name, long Size, string? Sha, string? Job) e) =>
            "{\"id\":\"" + e.Id + "\",\"featureId\":\"" + e.Feature + "\",\"fileName\":\"" + e.Name + "\",\"sizeBytes\":" + e.Size + ",\"sha256\":" + (e.Sha is null ? "null" : "\"" + e.Sha + "\"") + ",\"copyJobId\":" + (e.Job is null ? "null" : "\"" + e.Job + "\"") + "}";
    }

    private static (PhotoMover Mover, Putter Put, PortalClient C) Rig(Portal p)
    {
        var put = new Putter();
        var c = new PortalClient(new HttpClient(p.Handler()), "https://portal.test", T.Info, new ApiKeyCredential("k"));
        return (new PhotoMover(new AttachmentApi(c, put), new MoveApi(c)), put, c);
    }

    private static PhotoRequest Req(IReadOnlySet<string>? agreed = null) => new(Item, Layer, "run1", Job, agreed);

    [Fact]
    public async Task Uploads_what_is_missing_tagged_with_the_copy_job_and_its_hash_and_skips_what_the_portal_holds()
    {
        var src = new Source();
        var a = src.Add("f1", 1, "a.jpg", "photo a");
        src.Add("f2", 2, "b.jpg", "photo b");
        var p = new Portal();
        p.Ledger.Add(("L1", "f2", "b.jpg", src.Files[1].SizeBytes, src.Files[1].Sha256, Job));
        var (mover, put, _) = Rig(p);
        var r = await mover.RunAsync(Req(), src);
        Assert.Equal(Req().RunId, r.RunId);
        Assert.Equal(Req().CopyJobId, r.CopyJobId);
        Assert.Equal(1, r.Uploaded);
        Assert.Equal(1, r.AlreadyThere);
        Assert.Single(put.Urls);
        var reg = Assert.Single(p.Registered);
        Assert.Equal(Job, reg.GetProperty("copyJobId").GetString());
        Assert.Equal(a.Sha256, reg.GetProperty("sha256").GetString());
        Assert.Equal("a.jpg", reg.GetProperty("fileName").GetString());
        Assert.Equal("image/jpeg", reg.GetProperty("mime").GetString());
    }

    [Fact]
    public async Task A_file_that_cannot_be_read_stops_everything_before_anything_is_sent_or_removed()
    {
        var src = new Source();
        src.Add("f1", 1, "a.jpg", "photo a");
        src.Files.Add(new SourceAttachment("f2", "F2", 2, "bad.jpg", 10, null));
        var p = new Portal();
        var (mover, put, _) = Rig(p);
        var ex = await Assert.ThrowsAsync<PhotosStoppedException>(() => mover.RunAsync(Req(), src));
        Assert.Contains("F2", ex.Messages[0]);
        Assert.Empty(put.Urls);
        Assert.Empty(p.Registered);
        Assert.Empty(p.CleanUps);
    }

    [Fact]
    public async Task A_failed_send_leaves_the_layer_copying_and_removes_nothing()
    {
        var src = new Source();
        src.Add("f1", 1, "a.jpg", "photo a");
        src.Add("f2", 2, "b.jpg", "photo b");
        var p = new Portal();
        p.Ledger.Add(("S1", "f1", "old.jpg", 5, new string('c', 64), Job));
        p.StalePlan.Add("S1");
        var (mover, put, _) = Rig(p);
        put.Refuse = u => u.EndsWith("/k2");
        var ex = await Assert.ThrowsAsync<PhotosIncompleteException>(() => mover.RunAsync(Req(), src));
        Assert.Contains("b.jpg", ex.Message);
        Assert.Contains("Start the copy again", ex.Message);
        Assert.Empty(p.CleanUps);
        Assert.Equal(0, p.Plans);
    }

    [Fact]
    public async Task A_file_that_changed_after_it_was_checked_is_not_sent()
    {
        var src = new Source();
        src.Add("f1", 1, "a.jpg", "photo a");
        src.ChangedAfterHash.Add(1);
        var p = new Portal();
        var (mover, put, _) = Rig(p);
        var ex = await Assert.ThrowsAsync<PhotosIncompleteException>(() => mover.RunAsync(Req(), src));
        Assert.Contains("changed", ex.Message);
        Assert.Empty(put.Urls);
        Assert.Empty(p.Registered);
    }

    [Fact]
    public async Task Stale_files_of_this_move_go_but_only_the_ones_the_plan_names_and_a_persons_file_never()
    {
        var src = new Source();
        var a = src.Add("f1", 1, "a.jpg", "photo a");
        var p = new Portal();
        // matched by the source: stays. Stale: a copy of this move uploaded it and the source no longer has it. Person's: no job.
        p.Ledger.Add(("KEEP", "f1", "a.jpg", a.SizeBytes, a.Sha256, Job));
        p.Ledger.Add(("STALE", "f1", "gone.jpg", 7, new string('d', 64), Job));
        p.Ledger.Add(("PERSON", "f1", "mine.jpg", 7, new string('e', 64), null));
        p.StalePlan.AddRange(new[] { "STALE", "PERSON" }); // even if the portal listed it, the add-in does not name a person's file
        var (mover, _, _) = Rig(p);
        var r = await mover.RunAsync(Req(), src);
        var body = Assert.Single(p.CleanUps);
        Assert.Equal(new[] { "STALE" }, body.GetProperty("staleIds").EnumerateArray().Select(x => x.GetString()).ToArray());
        Assert.Equal(0, body.GetProperty("agreeOwnFileIds").GetArrayLength());
        Assert.Equal(Job, body.GetProperty("copyJobId").GetString());
        Assert.Equal("run1", body.GetProperty("runId").GetString());
        Assert.Equal(1, r.StaleRemoved);
    }

    [Fact]
    public async Task A_stale_file_on_a_record_with_a_new_file_goes_only_after_the_new_file_is_confirmed()
    {
        var src = new Source();
        src.Add("f1", 1, "renamed.jpg", "photo a");
        var p = new Portal();
        p.Ledger.Add(("OLD", "f1", "original.jpg", 9, new string('f', 64), Job));
        p.StalePlan.Add("OLD");
        var (mover, _, _) = Rig(p);
        var r = await mover.RunAsync(Req(), src);
        Assert.Equal(1, r.Uploaded);
        var body = Assert.Single(p.CleanUps);
        Assert.Equal(new[] { "OLD" }, body.GetProperty("staleIds").EnumerateArray().Select(x => x.GetString()).ToArray());
        // The upload was registered before the clean-up.
        Assert.Single(p.Registered);
    }

    [Fact]
    public async Task A_persons_own_file_on_a_gone_feature_stays_and_is_listed_unless_they_agreed_to_that_exact_file()
    {
        var src = new Source();
        src.Add("f1", 1, "a.jpg", "photo a");
        var p = new Portal();
        p.Ledger.Add(("MINE1", "gone", "m1.jpg", 3, new string('1', 64), null));
        p.Ledger.Add(("MINE2", "gone", "m2.jpg", 3, new string('2', 64), null));
        p.OrphanPersonalPlan.AddRange(new[] { "MINE1", "MINE2" });
        var (mover, _, _) = Rig(p);
        var none = await mover.RunAsync(Req(), src);
        Assert.Equal(2, none.PersonalOrphansLeft.Count);
        Assert.DoesNotContain(p.CleanUps, c => c.GetProperty("agreeOwnFileIds").GetArrayLength() > 0);

        var p2 = new Portal();
        p2.Ledger.AddRange(p.Ledger);
        p2.OrphanPersonalPlan.AddRange(new[] { "MINE1", "MINE2" });
        var (mover2, _, _) = Rig(p2);
        var some = await mover2.RunAsync(Req(new HashSet<string> { "MINE1" }), src);
        var body = Assert.Single(p2.CleanUps);
        Assert.Equal(new[] { "MINE1" }, body.GetProperty("agreeOwnFileIds").EnumerateArray().Select(x => x.GetString()).ToArray());
        Assert.Equal("MINE2", Assert.Single(some.PersonalOrphansLeft).Id);
    }

    [Fact]
    public async Task Files_of_an_earlier_move_are_not_this_moves_to_remove()
    {
        // OldJob belongs to a move that was switched back: the history restarts the move, so its files are not stale now.
        var src = new Source();
        src.Add("f1", 1, "a.jpg", "photo a");
        var p = new Portal
        {
            History = "[{\"state\":\"copying\",\"from\":\"none\"},{\"state\":\"copied\",\"from\":\"copying\",\"evidence\":{\"copyJobId\":\"" + OldJob + "\"}},"
                + "{\"state\":\"switchedBack\",\"from\":\"switched\"},{\"state\":\"copying\",\"from\":\"switchedBack\"}]",
        };
        p.Ledger.Add(("EARLIER", "f1", "earlier.jpg", 4, new string('9', 64), OldJob));
        p.StalePlan.Add("EARLIER");
        var (mover, _, _) = Rig(p);
        await mover.RunAsync(Req(), src);
        Assert.DoesNotContain(p.CleanUps, c => c.GetProperty("staleIds").EnumerateArray().Any(x => x.GetString() == "EARLIER"));
    }

    [Fact]
    public async Task Resuming_after_a_stop_sends_only_what_the_portal_does_not_hold_yet()
    {
        var src = new Source();
        var a = src.Add("f1", 1, "a.jpg", "photo a");
        src.Add("f2", 2, "b.jpg", "photo b");
        var p = new Portal();
        p.Ledger.Add(("L1", "f1", "a.jpg", a.SizeBytes, a.Sha256, Job)); // the first run got this far
        var (mover, put, _) = Rig(p);
        var r = await mover.RunAsync(Req(), src);
        Assert.Equal(1, r.Uploaded);
        Assert.Equal("b.jpg", Assert.Single(p.Registered).GetProperty("fileName").GetString());
        Assert.Single(put.Urls);
    }

    [Theory]
    [InlineData("a.JPG", "image/jpeg")]
    [InlineData("scan.tif", "image/tiff")]
    [InlineData("notes.xyz", "application/octet-stream")]
    public void The_content_type_is_a_plain_guess_from_the_name(string name, string mime) => Assert.Equal(mime, PhotoMover.MimeFor(name));

    [Fact]
    public async Task Removal_counts_come_from_the_portals_own_lists_so_a_skipped_file_is_never_counted()
    {
        var src = new Source();
        src.Add("f1", 1, "a.jpg", "photo a");
        var p = new Portal();
        p.Ledger.Add(("ST1", "f1", "s1.jpg", 3, new string('1', 64), Job));
        p.Ledger.Add(("ST2", "f1", "s2.jpg", 3, new string('2', 64), Job));
        p.Ledger.Add(("OW", "gone", "o.jpg", 3, new string('3', 64), Job));
        p.Ledger.Add(("PE", "gone", "p.jpg", 3, new string('4', 64), null));
        p.StalePlan.AddRange(new[] { "ST1", "ST2" });
        p.OrphanOwnedPlan.Add("OW");
        p.OrphanPersonalPlan.Add("PE");
        p.SkipOnServer.Add("ST2");
        var (mover, _, _) = Rig(p);
        var r = await mover.RunAsync(Req(new HashSet<string> { "PE" }), src);
        Assert.Equal(1, r.StaleRemoved);       // ST1 only: the portal skipped ST2
        Assert.Equal(2, r.OrphansRemoved);     // the copy's own orphan and the one the person agreed to
        Assert.Contains(r.Notes, n => n.Contains("s2.jpg") && n.Contains("answer on a form"));
    }

    [Fact]
    public async Task A_source_file_over_the_portals_limit_is_named_before_the_copy_starts()
    {
        var src = new Source();
        src.Add("f1", 1, "small.jpg", "x");
        var big = new SourceAttachment("f2", "F2", 2, "huge.tif", 40L * 1024 * 1024, new string('a', 64));
        src.Files.Add(big);
        var ex = await Assert.ThrowsAsync<PhotosStoppedException>(() => PhotoMover.PreflightAsync(src, AttachmentLimit.DefaultBytes));
        Assert.Contains("F2", ex.Messages[0]);
        Assert.Contains("huge.tif", ex.Messages[0]);
        Assert.Contains("25 MB", ex.Messages[0]);
        // A portal that allows more lets it through; one that allows less stops a smaller file.
        await PhotoMover.PreflightAsync(src, 50L * 1024 * 1024);
        await Assert.ThrowsAsync<PhotosStoppedException>(() => PhotoMover.PreflightAsync(src, 0));
    }

    [Fact]
    public void The_limit_comes_from_the_portal_when_it_says_and_from_the_default_when_it_does_not()
    {
        Assert.Equal(AttachmentLimit.DefaultBytes, AttachmentLimit.For(T.Info));
        Assert.Equal(AttachmentLimit.DefaultBytes, AttachmentLimit.For(null));
        var info = PortalInfo.Parse("""
            {"name":"Demo","version":"2.1.0","api":{"baseUrl":"https://portal.test/api/"},"auth":{"type":"oidc","issuer":"https://portal.test/auth/realms/gg/"},"limits":{"attachmentMaxBytes":52428800}}
            """);
        Assert.Equal(52428800, AttachmentLimit.For(info));
        var bad = PortalInfo.Parse("""
            {"name":"Demo","version":"2.1.0","api":{"baseUrl":"https://portal.test/api/"},"auth":{"type":"oidc","issuer":"https://portal.test/auth/realms/gg/"},"limits":{"attachmentMaxBytes":-5}}
            """);
        Assert.Equal(AttachmentLimit.DefaultBytes, AttachmentLimit.For(bad));
    }
}
