// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Text.Json;
using GratisGIS.Client.Move;
using Xunit;

namespace GratisGIS.Client.Tests;

public class MoveCheckTests
{
    /// <summary>A layer where every fact was read and nothing is wrong. Each test changes one thing.</summary>
    internal static LayerFacts CleanFacts() => Clean();
    private static LayerFacts Clean() => new()
    {
        Name = "Parcels", FeatureCount = 48213, SourceWkid = 4326,
        Fields = new[] { new FieldFacts("NAME", FieldKind.Text, 40), new FieldFacts("VALUE", FieldKind.Double) },
        HasCurves = false, InTopology = false, InNetwork = false, IsArchiveClass = false,
        Versioning = new VersionFacts(VersioningKind.None, true, Array.Empty<VersionInfo>()),
        Relationships = Array.Empty<RelationshipFacts>(), ExistingCopies = Array.Empty<ExistingCopy>(),
        AttachmentsRead = true, PortalListsCompared = true, DefinitionQueryRead = true,
        Environment = new EnvironmentFacts(100L << 30, 1L << 20, null, null),
    };

    /// <summary>The facts a test builds count as read, except for what the test says it did not read.</summary>
    private static CheckResult Ev(LayerFacts f) => MoveCheck.Evaluate(f with
    {
        Fields = f.Fields.Select(x => x.Kind == FieldKind.Text && x.OverLongText is null ? x with { OverLongText = 0 } : x).ToArray(),
        Attachments = f.Attachments is { Oversize: not null } a ? a with { ZeroByte = a.ZeroByte ?? 0, SameNameOnOneFeature = a.SameNameOnOneFeature ?? 0 } : f.Attachments,
    });

    private static string[] Codes(CheckResult r, Severity s) => r.Findings.Where(f => f.Severity == s).Select(f => f.Code).ToArray();

    [Fact]
    public void ALayerWhoseDefinitionQueryWasNotReadStopsTheMove()
    {
        var r = Ev(Clean() with { DefinitionQueryRead = false });
        Assert.False(r.Ready);
        Assert.Contains("definition-query-not-read", Codes(r, Severity.Stop));
    }

    [Fact]
    public void ADefinitionQueryNoneReadIsClearAndOneThatIsSetStops()
    {
        Assert.DoesNotContain("definition-query", Codes(Ev(Clean() with { DefinitionQuery = "  " }), Severity.Stop));
        var r = Ev(Clean() with { DefinitionQuery = "STATUS = 'Open'" });
        Assert.False(r.Ready);
        Assert.Contains("definition-query", Codes(r, Severity.Stop));
    }

    [Fact]
    public void ACleanLayerCanBeCopiedAndSaysWhatComesAcross()
    {
        var r = Ev(Clean());
        Assert.True(r.Ready);
        Assert.Equal("Check Parcels before moving", r.Heading);
        Assert.Equal("Nothing stops this move.", r.Headline);
        Assert.Contains(r.Infos, i => i.Title == "48,213 features, 2 fields, 0 domains");
    }

    [Theory]
    [InlineData("z")] [InlineData("topology")] [InlineData("network")] [InlineData("archive")]
    public void ThingsTheAddInCannotCarryStopTheMove(string what)
    {
        var f = what switch
        {
            "z" => Clean() with { HasZ = true },
            "topology" => Clean() with { InTopology = true },
            "network" => Clean() with { InNetwork = true },
            _ => Clean() with { IsArchiveClass = true },
        };
        var r = Ev(f);
        Assert.False(r.Ready);
        Assert.All(r.Stops, s => Assert.False(string.IsNullOrWhiteSpace(s.Fix)));
    }

    [Fact]
    public void RelationshipsStopTheMoveAndNameTheRelatedTables()
    {
        var r = Ev(Clean() with { Relationships = new[]
        {
            new RelationshipFacts("Parcel_Inspections", "Inspections", true, Cardinality.OneToMany),
            new RelationshipFacts("Parcel_Owners", "Owners", true, Cardinality.ManyToMany),
            new RelationshipFacts("Far", "Elsewhere", false, Cardinality.OneToMany, OtherDatastore: true),
        } });
        Assert.Equal(new[] { "relationship-group", "relationship-many", "relationship-elsewhere" }, Codes(r, Severity.Stop));
        Assert.Contains("Inspections", r.Stops.First().Detail);
    }

    [Fact]
    public void AVersionedLayerIsAWarningUnlessDefaultCannotBeRead()
    {
        var ok = Ev(Clean() with { Versioning = new(VersioningKind.Traditional, true, new[] { new VersionInfo("Dana_edits", "dana", null), new VersionInfo("Q4", "sam", null) }) });
        Assert.True(ok.Ready);
        var w = ok.Warnings.Single(x => x.Code == "versioned");
        Assert.Contains("2 other versions", w.Detail);
        Assert.Contains("Dana_edits", w.Detail);
        Assert.DoesNotContain("Branch versioning", w.Detail);

        var branch = Ev(Clean() with { Versioning = new(VersioningKind.Branch, true, Array.Empty<VersionInfo>()) });
        Assert.Contains("not been tested", branch.Warnings.Single(x => x.Code == "versioned").Detail);

        var bad = Ev(Clean() with { Versioning = new(VersioningKind.Traditional, false, Array.Empty<VersionInfo>()) });
        Assert.Contains("version-unreadable", Codes(bad, Severity.Stop));
    }

    [Theory]
    [InlineData(102100)]
    [InlineData(3857)]
    [InlineData(32617)]
    public void A_projection_on_the_wgs84_datum_needs_no_transformation(int wkid)
    {
        var r = Ev(Clean() with { SourceWkid = wkid, SourceGeographicWkid = 4326 });
        Assert.True(r.Ready);
        Assert.DoesNotContain("transformation", Codes(r, Severity.Stop));
        Assert.Contains("reproject-same-datum", Codes(r, Severity.Warning));
    }

    [Fact]
    public void A_projection_on_another_or_unknown_datum_still_needs_one()
    {
        Assert.Contains("transformation", Codes(Ev(Clean() with { SourceWkid = 102113, SourceGeographicWkid = null }), Severity.Stop));
        Assert.Contains("transformation", Codes(Ev(Clean() with { SourceWkid = 2231, SourceGeographicWkid = 4269 }), Severity.Stop));
    }

    [Fact]
    public void A_transformation_with_no_datum_step_is_decided_by_the_layers_datum_and_asks_only_when_it_is_unknown()
    {
        var t = ShapeTransformation.Format(2231, 4326, null);
        var unknown = Ev(Clean() with { SourceWkid = 2231, Transformation = t });
        Assert.True(unknown.Ready);
        Assert.Contains("reproject-no-step", Codes(unknown, Severity.Warning));
        var same = Ev(Clean() with { SourceWkid = 3857, SourceGeographicWkid = 4326, Transformation = ShapeTransformation.Format(3857, 4326, null) });
        Assert.True(same.Ready);
        Assert.DoesNotContain("reproject-no-step", Codes(same, Severity.Warning));
        var other = Ev(Clean() with { SourceWkid = 2231, SourceGeographicWkid = 4269, Transformation = t });
        Assert.False(other.Ready);
        Assert.Contains("transformation-no-step", Codes(other, Severity.Stop));
    }

    [Fact]
    public void ACoordinateSystemOtherThanWgs84NeedsANamedTransformation()
    {
        var none = Ev(Clean() with { SourceWkid = 2231 });
        Assert.Contains("transformation", Codes(none, Severity.Stop));
        Assert.Contains("does not choose one itself", none.Stops.First().Detail);

        var named = Ev(Clean() with { SourceWkid = 2231, Transformation = "NAD_1983_To_WGS_1984_1" });
        Assert.True(named.Ready);
        var w = named.Warnings.Single(x => x.Code == "reproject");
        Assert.Contains("NAD_1983_To_WGS_1984_1", w.Detail);
        Assert.Contains("one way", w.Title);

        Assert.Contains("no-coordinate-system", Codes(Ev(Clean() with { SourceWkid = null }), Severity.Stop));
        // A custom system has no WKID (Pro says 0): it exists, but has no code.
        var custom = Ev(Clean() with { SourceWkid = 0 });
        Assert.Contains("coordinate-system-no-code", Codes(custom, Severity.Stop));
        Assert.DoesNotContain("no-coordinate-system", Codes(custom, Severity.Stop));
        Assert.DoesNotContain("reproject", Codes(Ev(Clean()), Severity.Warning));
    }

    [Fact]
    public void ValuesThatWouldBeCutOrLostStopTheMoveWithTheCount()
    {
        var r = Ev(Clean() with { Fields = new[]
        {
            new FieldFacts("NOTE", FieldKind.Text, 40, OverLongText: 14),
            new FieldFacts("BIG", FieldKind.BigInteger, BigNumbers: 1),
            new FieldFacts("RATIO", FieldKind.Double, NotANumber: 3),
            new FieldFacts("MONEY", FieldKind.Decimal, Precision: 30, Scale: 2),
        } });
        Assert.Equal(new[] { "text-too-long", "big-numbers", "not-a-number", "decimal-precision" }, Codes(r, Severity.Stop));
        Assert.Contains("14 values in NOTE", r.Stops.First().Title);
        Assert.Contains("1 value in BIG", r.Stops.ElementAt(1).Title);
    }

    [Fact]
    public void ADateFieldWithNoTimeZoneStopsUntilTheZoneIsKnown()
    {
        var r = Ev(Clean() with { Fields = new[] { new FieldFacts("SURVEYED", FieldKind.Date, TimeZoneKnown: false) } });
        Assert.Contains("date-zone", Codes(r, Severity.Stop));
        Assert.Equal("No time zone is set for SURVEYED", r.Stops.Single(x => x.Code == "date-zone").Title);
        var unread = Ev(Clean() with { Fields = new[] { new FieldFacts("SURVEYED", FieldKind.Date) } });
        Assert.Equal("The time zone of SURVEYED has not been read yet", unread.Stops.Single(x => x.Code == "date-zone").Title);
        var ok = Ev(Clean() with { Fields = new[] { new FieldFacts("SURVEYED", FieldKind.Date, TimeZoneKnown: true) } });
        Assert.True(ok.Ready);
        Assert.Contains(ok.Infos, i => i.Code == "date-ok");
    }

    [Fact]
    public void TimeOfDayFixedWidthAndEmptyTextAreSaidNotHidden()
    {
        var r = Ev(Clean() with { Fields = new[]
        {
            new FieldFacts("OPENS", FieldKind.TimeOnly),
            new FieldFacts("CODE", FieldKind.Text, 8, FixedWidth: true),
            new FieldFacts("NOTE", FieldKind.Text, 40, EmptyText: 12, OutsideDomain: 0),
            new FieldFacts("KIND", FieldKind.Text, 10, Domain: "KindDomain", OutsideDomain: 14),
        } });
        Assert.Contains("time-only", Codes(r, Severity.Warning));
        Assert.Contains("fixed-width", Codes(r, Severity.Warning));
        Assert.Contains("empty-text", Codes(r, Severity.Info));
        var outside = r.Infos.Single(i => i.Code == "outside-domain");
        Assert.Contains("14 features hold a code in KIND that is not in its list", outside.Title);
    }

    [Fact]
    public void FieldNamesTheRulesCannotKeepAreListed()
    {
        var r = Ev(Clean() with { Fields = new[]
        {
            new FieldFacts("Name", FieldKind.Text, 5), new FieldFacts("NAME", FieldKind.Text, 5),
            new FieldFacts("submitted_by", FieldKind.Text, 5), new FieldFacts("Photo", FieldKind.Blob), new FieldFacts("Dem", FieldKind.Raster),
        } });
        Assert.Equal(new[] { "name-case", "name-reserved", "field-binary", "field-binary" }, Codes(r, Severity.Stop));
    }

    [Fact]
    public void PickListsAreOfferedMatchedOrAddedToAndNeverSilentlyCreated()
    {
        var domains = new[]
        {
            new DomainFacts("Same", DomainKind.Coded, 3, 2, new PortalListMatch("i1", "Shared kinds", true, Array.Empty<string>(), Array.Empty<string>())),
            new DomainFacts("Diff", DomainKind.Coded, 4, 1, new PortalListMatch("i2", "Old list", false, new[] { "new1" }, new[] { "old1" })),
            new DomainFacts("Fresh", DomainKind.Coded, 5, 3),
            new DomainFacts("Rng", DomainKind.Range, 0, 1),
        };
        var r = Ev(Clean() with { Domains = domains, MayCreatePickLists = true });
        Assert.Contains("pick-list-same", Codes(r, Severity.Info));
        Assert.Equal(new[] { "pick-list-differs", "pick-list-new", "range-domain" }.OrderBy(x => x), Codes(r, Severity.Warning).OrderBy(x => x));
        var diff = r.Warnings.Single(w => w.Code == "pick-list-differs");
        Assert.Contains("new1", diff.Detail);
        Assert.Contains("old1", diff.Detail);
        Assert.Contains("None is removed or renamed", diff.Detail);

        var denied = Ev(Clean() with { Domains = new[] { new DomainFacts("Fresh", DomainKind.Coded, 5, 3) }, MayCreatePickLists = false });
        Assert.Contains("pick-list-permission", Codes(denied, Severity.Stop));
        Assert.Contains("Fresh", denied.Stops.Single().Title);
    }

    [Fact]
    public void AttachmentsStopOnOversizeFilesAndListThem()
    {
        var r = Ev(Clean() with { Attachments = new AttachmentFacts(2106, 1_500_000_000L,
            new[] { ("scan1.tif", 40_000_000L), ("scan2.tif", 30_000_000L) }, ZeroByte: 2, SameNameOnOneFeature: 1) });
        var stop = r.Stops.Single();
        Assert.Equal("attachment-oversize", stop.Code);
        Assert.Contains("scan1.tif (38 MB)", stop.Detail);
        Assert.Contains("attachment-empty", Codes(r, Severity.Warning));
        Assert.Contains("attachment-same-name", Codes(r, Severity.Warning));
        Assert.Contains(r.Infos, i => i.Title == "2,106 attachments, 1.4 GB");

        var fine = Ev(Clean() with { Attachments = new AttachmentFacts(5, 5000, Array.Empty<(string, long)>(), 0, 0) });
        Assert.True(fine.Ready);
    }

    [Fact]
    public void The_oversize_stop_names_the_limit_the_portal_gave_and_says_25_MB_only_by_default()
    {
        var files = new[] { ("scan1.tif", 60_000_000L) };
        var byDefault = Ev(Clean() with { Attachments = new AttachmentFacts(3, 90_000_000L, files, 0, 0) }).Stops.Single();
        Assert.Contains("over 25 MB", byDefault.Title);
        var portal = Ev(Clean() with { Attachments = new AttachmentFacts(3, 90_000_000L, files, 0, 0, 50L * 1024 * 1024) }).Stops.Single();
        Assert.Contains("over 50 MB", portal.Title);
        Assert.Contains("up to 50 MB", portal.Detail);
    }

    [Fact]
    public void RoomForTheCopyIsCheckedBeforeAnythingIsWritten()
    {
        var gb = 1024L * 1024 * 1024;
        var tight = Ev(Clean() with
        {
            Attachments = new AttachmentFacts(10, 2 * gb, Array.Empty<(string, long)>()),
            Environment = new EnvironmentFacts(FreeDiskBytes: gb, EstimatedExportBytes: 3 * gb, QuotaRemainingBytes: 4 * gb, UploadLimitBytes: gb),
        });
        Assert.Equal(new[] { "disk-space", "quota" }, Codes(tight, Severity.Stop));
        Assert.Contains("chunked-upload", Codes(tight, Severity.Info));

        var roomy = Ev(Clean() with { Environment = new EnvironmentFacts(10 * gb, gb, null, null) });
        Assert.True(roomy.Ready);
    }

    [Fact]
    public void ACopyThatIsAlreadyThereComesFirstAndAnUnfinishedOneStops()
    {
        var done = Ev(Clean() with { ExistingCopies = new[] { new ExistingCopy("i1", "Parcels", "Dana", new DateTime(2026, 12, 28), MoveState.Verified) } });
        var w = done.Warnings.Single(x => x.Code == "already-moved");
        Assert.Contains("moved by Dana on Dec 28", w.Detail);
        Assert.Equal("already-moved", done.Findings.First().Code);

        var partial = Ev(Clean() with { ExistingCopies = new[] { new ExistingCopy("i2", "Parcels", "Dana", new DateTime(2026, 12, 28), MoveState.Copying) } });
        Assert.Contains("copy-in-progress", Codes(partial, Severity.Stop));
        Assert.Contains("incomplete", partial.Stops.Single().Detail);

        var back = Ev(Clean() with { ExistingCopies = new[] { new ExistingCopy("i3", "Parcels", "Dana", new DateTime(2026, 12, 28), MoveState.SwitchedBack) } });
        Assert.True(back.Ready);
        Assert.Contains("moved-before", Codes(back, Severity.Info));
    }

    [Fact]
    public void SubtypesAndCurvesAreSaid()
    {
        var r = Ev(Clean() with { SubtypeFields = new[] { "KIND" }, HasCurves = true });
        Assert.Contains("subtypes", Codes(r, Severity.Warning));
        Assert.Contains("curves", Codes(r, Severity.Warning));
    }

    [Fact]
    public void EveryStopAndWarningSaysWhatToDo()
    {
        var gb = 1024L * 1024 * 1024;
        var r = Ev(Clean() with
        {
            HasZ = true, InTopology = true, SourceWkid = 2231, SubtypeFields = new[] { "K" }, HasCurves = true,
            Versioning = new(VersioningKind.Branch, true, Array.Empty<VersionInfo>()),
            Fields = new[] { new FieldFacts("T", FieldKind.TimeOnly), new FieldFacts("D", FieldKind.Date, TimeZoneKnown: false) },
            Domains = new[] { new DomainFacts("R", DomainKind.Range, 0, 1) },
            Attachments = new AttachmentFacts(3, 10, new[] { ("a", 30_000_000L) }, ZeroByte: 1),
            Environment = new EnvironmentFacts(1, 2, 1, 1),
            Relationships = new[] { new RelationshipFacts("r", "t", true, Cardinality.OneToMany) },
        });
        Assert.NotEmpty(r.Stops);
        foreach (var f in r.Findings.Where(x => x.Severity != Severity.Info))
        {
            Assert.False(string.IsNullOrWhiteSpace(f.Fix), f.Code);
            Assert.DoesNotContain("--", f.Title + f.Detail + f.Fix);
        }
        _ = gb;
    }
    [Fact]
    public void FactsTheReaderDidNotSetNeverLookLikePasses()
    {
        // What a reader that sets almost nothing produces.
        var r = MoveCheck.Evaluate(new LayerFacts
        {
            Name = "Parcels", FeatureCount = 10, SourceWkid = 4326,
            Fields = new[] { new FieldFacts("NAME", FieldKind.Text, 40), new FieldFacts("SURVEYED", FieldKind.Date) },
            Domains = new[] { new DomainFacts("Kinds", DomainKind.Coded, 3, 1) },
            Attachments = new AttachmentFacts(4, null, null),
        });
        Assert.False(r.Ready);
        Assert.Contains("date-zone", Codes(r, Severity.Stop));
        var open = Codes(r, Severity.NotChecked);
        foreach (var code in new[] { "copies-not-looked-up", "topology-not-read", "network-not-read", "archive-not-read", "relationships-not-read",
                     "versioning-not-read", "pick-lists-not-compared", "text-length-not-read", "attachments-not-read", "attachment-sizes-not-read",
                     "curves-not-read" })
            Assert.Contains(code, open);
        // Room is not an unchecked item: the start gate refuses to move when it cannot be read.
        Assert.DoesNotContain("room-not-read", open);
        Assert.Contains(r.Infos, i => i.Code == "room-at-start");
        // No "ok" information about things that were never read, and no invented new pick list.
        Assert.DoesNotContain(r.Infos, i => i.Code is "date-ok");
        Assert.DoesNotContain(r.Infos, i => i.Code is "curves");
        Assert.DoesNotContain("pick-list-new", Codes(r, Severity.Warning));
        Assert.Contains(r.Infos, i => i.Title == "4 attachments, size not read yet");
        Assert.Contains("not checked", r.Headline);
    }

    [Fact]
    public void ALayerWithAnythingUncheckedIsNeverReadyEvenWithoutStops()
    {
        var r = Ev(Clean() with { HasCurves = null });
        Assert.Empty(r.Stops);
        Assert.False(r.Ready);
        Assert.Equal("Not fully checked yet: 1 thing was not checked in this version, so this layer is not ready to move.", r.Headline);
    }

    [Fact]
    public void AReadThatFailedIsAStopNotAnEmptyAnswer()
    {
        var r = Ev(Clean() with
        {
            Relationships = null, AttachmentsRead = false,
            Failures = new[] { new ReadFailure("Relationships", "The geodatabase refused the request."), new ReadFailure("Attachments", "Table not found.") },
        });
        Assert.Equal(new[] { "read-failed", "read-failed" }, Codes(r, Severity.Stop));
        Assert.Contains("Relationships could not be read", r.Stops.First().Title);
        Assert.Contains("refused", r.Stops.First().Detail);
        // A failed read is not also reported as merely "not read".
        Assert.DoesNotContain("relationships-not-read", Codes(r, Severity.NotChecked));
        Assert.DoesNotContain("attachments-not-read", Codes(r, Severity.NotChecked));
        Assert.StartsWith("2 stops must be dealt with first", r.Headline);
    }

    [Fact]
    public void WarningsAloneStillLeaveTheLayerReady()
    {
        var r = Ev(Clean() with { SubtypeFields = new[] { "KIND" } });
        Assert.True(r.Ready);
        Assert.Equal("1 warning to accept before the copy.", r.Headline);
    }
}

public class ExistingCopyLookupTests
{
    private static SourceMatch Match(string id, bool mine = true) => new(id, "Parcels", "org", "me", null, mine, new DateTimeOffset(2026, 12, 20, 12, 0, 0, TimeSpan.Zero), 1);

    [Fact]
    public void A_lookup_that_found_nothing_is_none_not_unknown()
    {
        var (copies, why) = ExistingCopy.FromLookup("sde|a", true, Array.Empty<SourceMatch>());
        Assert.NotNull(copies); Assert.Empty(copies!); Assert.Null(why);
    }

    [Fact]
    public void Copies_found_come_back_as_finished_copies()
    {
        var (copies, _) = ExistingCopy.FromLookup("sde|a", true, new[] { Match("i1") });
        var c = Assert.Single(copies!);
        Assert.Equal("i1", c.ItemId); Assert.Equal(MoveState.Copied, c.State);
    }

    [Fact]
    public void Every_way_the_lookup_cannot_be_done_stays_not_checked_with_its_reason()
    {
        Assert.Null(ExistingCopy.FromLookup("sde|a", false, Array.Empty<SourceMatch>()).Copies);
        Assert.Contains("not signed in", ExistingCopy.FromLookup("sde|a", false, null).Why);
        Assert.Contains("cannot be named", ExistingCopy.FromLookup(null, true, null).Why);
        Assert.Contains("did not answer", ExistingCopy.FromLookup("sde|a", true, null).Why);
        var r = MoveCheck.Evaluate(MoveCheckTests.CleanFacts() with { ExistingCopies = null, CopiesNotLookedUpBecause = "You are not signed in to a portal." });
        var f = Assert.Single(r.Findings, x => x.Code == "copies-not-looked-up");
        Assert.Contains("You are not signed in to a portal.", f.Detail);
    }

    [Fact]
    public void A_layer_found_by_source_is_worded_as_published_not_moved()
    {
        var copy = ExistingCopy.From(Match("i1"));
        var r = MoveCheck.Evaluate(MoveCheckTests.CleanFacts() with { ExistingCopies = new[] { copy } });
        Assert.DoesNotContain(r.Findings, x => x.Code == "already-moved");
        var w = Assert.Single(r.Warnings, x => x.Code == "published-copy");
        Assert.DoesNotContain("moved by", w.Detail);
        Assert.Contains("plain publish", w.Detail);
        Assert.Contains("attachments, related tables or pick lists", w.Detail);
        Assert.Equal(FixKind.Choice, IssueAdvice.For(w).Kind);
    }

    [Fact]
    public void A_copy_with_no_date_says_unknown_date()
    {
        var m = new SourceMatch("i2", "Parcels", "org", "kim", null, false, DateTimeOffset.MinValue, 1);
        var r = MoveCheck.Evaluate(MoveCheckTests.CleanFacts() with { ExistingCopies = new[] { ExistingCopy.From(m) } });
        var w = Assert.Single(r.Warnings, x => x.Code == "published-copy");
        Assert.Contains("an unknown date", w.Detail);
        Assert.DoesNotContain("0001", w.Detail);
    }

    [Fact]
    public async Task A_match_that_is_not_an_object_is_unknown_not_a_crash()
    {
        var h = new FakeHandler().On(HttpMethod.Post, "/source-fingerprints/lookup", """{"results":[{"matches":["x"]}]}""");
        Assert.Null(await new SourceApi(new PortalClient(new HttpClient(h), "https://portal.test", T.Info, new ApiKeyCredential("k"))).TryFindAllAsync("sde|a"));
    }

    [Fact]
    public async Task A_failed_portal_call_is_unknown_never_an_empty_list()
    {
        var bad = new FakeHandler().On(HttpMethod.Post, "/source-fingerprints/lookup", """{"message":"boom"}""", System.Net.HttpStatusCode.InternalServerError);
        Assert.Null(await new SourceApi(new PortalClient(new HttpClient(bad), "https://portal.test", T.Info, new ApiKeyCredential("k"))).TryFindAllAsync("sde|a"));
        var wrong = new FakeHandler().On(HttpMethod.Post, "/source-fingerprints/lookup", """{"results":[]}""");
        Assert.Null(await new SourceApi(new PortalClient(new HttpClient(wrong), "https://portal.test", T.Info, new ApiKeyCredential("k"))).TryFindAllAsync("sde|a"));
        var none = new FakeHandler().On(HttpMethod.Post, "/source-fingerprints/lookup", """{"results":[{"matches":[]}]}""");
        Assert.Empty((await new SourceApi(new PortalClient(new HttpClient(none), "https://portal.test", T.Info, new ApiKeyCredential("k"))).TryFindAllAsync("sde|a"))!);
    }

    [Fact]
    public async Task Layers_of_any_size_count_as_copies()
    {
        var h = new FakeHandler().On(HttpMethod.Post, "/source-fingerprints/lookup", """
            {"results":[{"matches":[{"id":"b","title":"Two layers","access":"org","ownerUsername":"me","ownerName":null,"mine":true,"copiedAt":"2026-06-04T12:00:00Z","layerCount":2}]}]}
            """);
        var r = await new SourceApi(new PortalClient(new HttpClient(h), "https://portal.test", T.Info, new ApiKeyCredential("k"))).TryFindAllAsync("sde|a");
        Assert.Equal("b", Assert.Single(r!).Id);
    }
}

public class ClassNameTests
{
    [Fact]
    public void Qualified_and_plain_names_are_the_same_class()
    {
        Assert.True(ClassNames.Lists(new[] { "gis.DBO.Parcels", "Roads" }, "Parcels"));
        Assert.True(ClassNames.Lists(new[] { "Parcels" }, "gis.dbo.parcels"));
        Assert.False(ClassNames.Lists(new[] { "gis.dbo.Parcels_old" }, "Parcels"));
        Assert.False(ClassNames.Lists(Array.Empty<string>(), "Parcels"));
        Assert.False(ClassNames.Lists(new[] { "Parcels" }, ""));
        Assert.False(ClassNames.Lists(new[] { "Parcels" }, null));
    }
}

public class ClassMembershipTests
{
    private static CheckResult Ev(LayerFacts f) => MoveCheck.Evaluate(f with { Fields = f.Fields.Select(x => x.Kind == FieldKind.Text ? x with { OverLongText = 0 } : x).ToArray() });

    [Fact]
    public void A_shapefile_has_none_of_them()
    {
        var m = ClassMembership.Decide(SourceStore.Shapefile, null, null, null, RegistrationKind.Unknown);
        Assert.Equal((false, false, false), (m.InTopology, m.InNetwork, m.IsArchive));
        Assert.Equal(VersioningKind.None, m.Versioning!.Kind);
    }

    [Fact]
    public void A_plain_file_geodatabase_class_outside_a_feature_dataset_is_ready()
    {
        var m = ClassMembership.Decide(SourceStore.Geodatabase, inFeatureDataset: false, inTopologyRead: null, archiveEnabled: false, RegistrationKind.Nonversioned);
        var r = Ev(MoveCheckTests.CleanFacts() with { InTopology = m.InTopology, InNetwork = m.InNetwork, IsArchiveClass = m.IsArchive, Versioning = m.Versioning });
        Assert.True(r.Ready);
        Assert.DoesNotContain(r.Findings, f => f.Code is "topology-not-read" or "network-not-read" or "archive-not-read" or "versioning-not-read");
    }

    [Fact]
    public void Whatever_cannot_be_established_stays_not_read_and_blocks_ready()
    {
        // In a feature dataset: the network is never read.
        var inside = ClassMembership.Decide(SourceStore.Geodatabase, true, false, false, RegistrationKind.Nonversioned);
        Assert.Null(inside.InNetwork);
        Assert.False(inside.InTopology);
        Assert.False(Ev(MoveCheckTests.CleanFacts() with { InTopology = inside.InTopology, InNetwork = inside.InNetwork, IsArchiveClass = inside.IsArchive, Versioning = inside.Versioning }).Ready);
        // Unknown whether it sits in a dataset (another kind of geodatabase): nothing is assumed.
        var unknown = ClassMembership.Decide(SourceStore.Geodatabase, null, null, null, RegistrationKind.Unknown);
        Assert.Null(unknown.InTopology); Assert.Null(unknown.InNetwork); Assert.Null(unknown.IsArchive); Assert.Null(unknown.Versioning);
        // Versioned: its other versions are not read.
        Assert.Null(ClassMembership.Decide(SourceStore.Geodatabase, false, null, false, RegistrationKind.Versioned).Versioning);
        // A feature service has no feature datasets and can publish networks and topologies: all unknown, whatever was passed.
        var service = ClassMembership.Decide(SourceStore.Service, false, false, false, RegistrationKind.Nonversioned);
        Assert.Null(service.InTopology); Assert.Null(service.InNetwork); Assert.Null(service.IsArchive); Assert.Null(service.Versioning);
        // Anything else, or a failed read: all unknown.
        var other = ClassMembership.Decide(SourceStore.Other, false, false, false, RegistrationKind.Nonversioned);
        Assert.Null(other.InTopology); Assert.Null(other.Versioning);
    }

    [Fact]
    public void An_archive_class_is_still_stopped()
    {
        var m = ClassMembership.Decide(SourceStore.Geodatabase, false, null, true, RegistrationKind.Nonversioned);
        var r = Ev(MoveCheckTests.CleanFacts() with { InTopology = m.InTopology, InNetwork = m.InNetwork, IsArchiveClass = m.IsArchive, Versioning = m.Versioning });
        Assert.False(r.Ready);
        Assert.Contains("archive", r.Findings.Where(f => f.Severity == Severity.Stop).Select(f => f.Code));
    }
}


public class RoomAtStartTests
{
    private static LayerFacts Plain() => MoveCheckTests.CleanFacts() with { Environment = null, Fields = new[] { new FieldFacts("NAME", FieldKind.Text, 40) { OverLongText = 0 } } };

    [Fact]
    public void Disk_space_clearly_too_small_is_warned_and_an_estimate_says_so()
    {
        var r = MoveCheck.Evaluate(Plain() with { Disk = new DiskFacts(1L << 20, 5L << 30) });
        var w = Assert.Single(r.Findings, x => x.Code == "disk-estimate");
        Assert.Equal(Severity.Warning, w.Severity);
        Assert.Contains("estimate", w.Detail);
    }

    [Fact]
    public void Enough_disk_space_gives_only_the_note_and_the_layer_can_be_ready()
    {
        var r = MoveCheck.Evaluate(Plain() with { Disk = new DiskFacts(100L << 30, 1L << 30) });
        Assert.DoesNotContain(r.Findings, x => x.Code == "disk-estimate");
        var note = Assert.Single(r.Findings, x => x.Code == "room-at-start");
        Assert.Equal(Severity.Info, note.Severity);
        Assert.Contains("nothing is moved", note.Detail);
        Assert.True(r.Ready);
    }

    [Fact]
    public void An_unreadable_drive_still_gives_the_note_naming_all_three()
    {
        var r = MoveCheck.Evaluate(Plain() with { Disk = null });
        Assert.Contains("Free space on this computer", Assert.Single(r.Findings, x => x.Code == "room-at-start").Detail);
    }

    [Fact]
    public void The_estimate_grows_with_rows_and_is_never_negative()
    {
        var fields = new[] { new FieldFacts("A", FieldKind.Text, 40), new FieldFacts("B", FieldKind.Double) };
        Assert.True(ExportEstimate.Bytes(1_000_000, fields, true, false) > ExportEstimate.Bytes(1_000, fields, true, false));
        Assert.True(ExportEstimate.Bytes(1000, fields, true, false) > ExportEstimate.Bytes(1000, fields, true, true));
        Assert.Equal(0, ExportEstimate.Bytes(-5, fields, true, true));
    }
}

public class StartGateRefusesWhenAnyRoomSizeIsUnreadTests
{
    private static SizeFacts Ok() => new(1L << 30, 1L << 30, 5L << 30, 100L << 30, QuotaFacts.Free(50L << 30));

    [Fact]
    public void Each_of_the_three_unread_on_its_own_stops_the_move()
    {
        Assert.Contains(MoveSizes.Check(Ok() with { FreeDiskBytes = null }), x => x.Code == "disk-unread" && x.Stops);
        Assert.Contains(MoveSizes.Check(Ok() with { Quota = QuotaFacts.Unread }), x => x.Code == "quota-unread" && x.Stops);
        Assert.Contains(MoveSizes.Check(Ok() with { UploadLimitBytes = null }), x => x.Code == "upload-limit-unread" && x.Stops);
    }
}

public class LocalSourceCopiesTests
{
    [Fact]
    public void A_local_source_gives_a_note_not_an_unchecked_item_and_does_not_block_ready()
    {
        var facts = MoveCheckTests.CleanFacts() with
        {
            ExistingCopies = null, SourceIsLocal = true,
            Fields = new[] { new FieldFacts("NAME", FieldKind.Text, 40) { OverLongText = 0 } },
        };
        var r = MoveCheck.Evaluate(facts);
        Assert.DoesNotContain(r.Findings, x => x.Code == "copies-not-looked-up");
        Assert.Contains(r.Findings, x => x.Code == "copies-local" && x.Severity == Severity.Info);
    }

    [Fact]
    public void A_lookup_that_failed_for_another_reason_stays_unchecked()
    {
        var r = MoveCheck.Evaluate(MoveCheckTests.CleanFacts() with { ExistingCopies = null, SourceIsLocal = false });
        Assert.Contains(r.Findings, x => x.Code == "copies-not-looked-up" && x.Severity == Severity.NotChecked);
    }
}

public class SourceIsLocalTests
{
    [Theory]
    [InlineData("Shapefile", "DATABASE=C:\\data", true)]
    [InlineData("SQLite", "DATABASE=C:\\data\\a.geodatabase", true)]
    [InlineData("FileGDB", "DATABASE=C:\\data\\a.gdb", true)]
    [InlineData("FileGDB", "DATABASE=\\\\server\\share\\a.gdb", false)]
    [InlineData("FileGDB", "", false)]
    [InlineData("SDE", "SERVER=s;INSTANCE=sde:sqlserver:s;DATABASE=d;VERSION=dbo.Edits", false)]
    [InlineData("SDE", "DATABASE=d", false)]
    [InlineData("FeatureService", "URL=https://example.com/FeatureServer", false)]
    [InlineData(null, null, false)]
    public void Only_a_file_on_this_computer_is_local(string? factory, string? conn, bool local) =>
        Assert.Equal(local, SourceKey.IsLocal(factory, conn));

    [Fact]
    public void A_named_sde_version_has_no_identity_and_is_still_not_local()
    {
        const string conn = "SERVER=s;INSTANCE=sde:sqlserver:s;DATABASE=d;VERSION=dbo.Edits";
        Assert.Null(SourceKey.Identity("SDE", conn, "parcels"));
        Assert.False(SourceKey.IsLocal("SDE", conn));
    }
}

public class PickListCompareTests
{
    private static PortalPickList P(params string[] codes) => new("id1", "Kinds", codes);

    [Fact]
    public void Not_asked_or_two_lists_of_one_name_is_not_compared()
    {
        Assert.False(PickListCompare.Compare("Kinds", new[] { "A" }, null).Compared);
        Assert.False(PickListCompare.Compare("Kinds", new[] { "A" }, new[] { P("A"), P("A") }).Compared);
    }

    [Fact]
    public void No_list_of_that_name_is_compared_and_new()
    {
        var (compared, match) = PickListCompare.Compare("Kinds", new[] { "A" }, Array.Empty<PortalPickList>());
        Assert.True(compared); Assert.Null(match);
    }

    [Fact]
    public void Same_codes_in_any_order_are_the_same_and_different_codes_name_both_sides()
    {
        Assert.True(PickListCompare.Compare("Kinds", new[] { "A", "B" }, new[] { P("B", "A") }).Match!.SameValues);
        var m = PickListCompare.Compare("Kinds", new[] { "A", "C" }, new[] { P("A", "B") }).Match!;
        Assert.False(m.SameValues);
        Assert.Equal(new[] { "C" }, m.OnlyInSource);
        Assert.Equal(new[] { "B" }, m.OnlyOnPortal);
    }

    [Fact]
    public void A_list_whose_name_differs_only_in_case_is_not_compared()
    {
        Assert.False(PickListCompare.Compare("kinds", new[] { "A" }, new[] { P("A") }).Compared);
    }

    [Fact]
    public void A_code_that_differs_only_in_case_is_not_the_same()
    {
        Assert.False(PickListCompare.Compare("Kinds", new[] { "a" }, new[] { P("A") }).Match!.SameValues);
    }

    [Fact]
    public void A_row_that_cannot_be_read_is_not_a_list()
    {
        Assert.NotNull(PickListApi.Parse(JsonDocument.Parse("{\"id\":\"1\",\"title\":\"K\",\"data\":{\"entries\":[{\"code\":\"A\"},{\"code\":2}]}}").RootElement));
        Assert.Null(PickListApi.Parse(JsonDocument.Parse("{\"id\":\"1\",\"title\":\"K\"}").RootElement));
        Assert.Null(PickListApi.Parse(JsonDocument.Parse("{\"id\":\"1\",\"title\":\"K\",\"data\":{\"entries\":[{\"label\":\"x\"}]}}").RootElement));
    }

    [Fact]
    public void The_check_says_why_pick_lists_were_not_compared()
    {
        var f = MoveCheckTests.CleanFacts() with
        {
            Domains = new[] { new DomainFacts("Kinds", DomainKind.Coded, 2, 1) }, PortalListsCompared = false,
            PickListsNotComparedBecause = "You are not signed in to a portal.",
        };
        var n = Assert.Single(MoveCheck.Evaluate(f).Findings, x => x.Code == "pick-lists-not-compared");
        Assert.Contains("not signed in", n.Detail);
    }

    [Fact]
    public void One_list_that_cannot_be_matched_does_not_stop_the_others_being_checked()
    {
        var f = MoveCheckTests.CleanFacts() with
        {
            PortalListsCompared = true,
            Domains = new[]
            {
                new DomainFacts("Kinds", DomainKind.Coded, 2, 1) { NotComparedBecause = "The portal has more than one pick list named \"Kinds\"." },
                new DomainFacts("Status", DomainKind.Coded, 3, 2),
            },
        };
        var r = MoveCheck.Evaluate(f).Findings;
        var one = Assert.Single(r, x => x.Code == "pick-list-not-compared");
        Assert.Contains("Kinds", one.Title);
        Assert.Contains("more than one", one.Detail);
        // The list that could be compared is still judged: it is new.
        Assert.Contains(r, x => x.Code == "pick-list-new" && x.Title.Contains("Status"));
        Assert.DoesNotContain(r, x => x.Code == "pick-list-new" && x.Title.Contains("Kinds"));
        Assert.DoesNotContain(r, x => x.Code == "pick-lists-not-compared");
    }

    [Fact]
    public void The_reason_names_the_list_and_what_is_wrong_with_it()
    {
        var two = new[] { new PortalPickList("a", "Kinds", new[] { "1" }), new PortalPickList("b", "Kinds", new[] { "1" }) };
        Assert.Contains("more than one", PickListCompare.WhyNot("Kinds", two));
        Assert.Contains("capital letters", PickListCompare.WhyNot("Kinds", new[] { new PortalPickList("a", "KINDS", new[] { "1" }) }));
        Assert.Contains("could not be read", PickListCompare.WhyNot("Kinds", null));
        Assert.Null(PickListCompare.WhyNot("Kinds", new[] { new PortalPickList("a", "Kinds", new[] { "1" }) }));
        Assert.Null(PickListCompare.WhyNot("Kinds", Array.Empty<PortalPickList>()));
    }
}
