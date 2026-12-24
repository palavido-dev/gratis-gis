// SPDX-License-Identifier: AGPL-3.0-or-later
using GratisGIS.Client.Move;
using Xunit;

namespace GratisGIS.Client.Tests;

public class MoveCheckTests
{
    private static LayerFacts Clean() => new()
    {
        Name = "Parcels", FeatureCount = 48213, SourceWkid = 4326,
        Fields = new[] { new FieldFacts("NAME", FieldKind.Text, 40), new FieldFacts("VALUE", FieldKind.Double) },
    };

    private static string[] Codes(CheckResult r, Severity s) => r.Findings.Where(f => f.Severity == s).Select(f => f.Code).ToArray();

    [Fact]
    public void ACleanLayerCanBeCopiedAndSaysWhatComesAcross()
    {
        var r = MoveCheck.Evaluate(Clean());
        Assert.True(r.CanCopy);
        Assert.Equal("Check Parcels before moving", r.Heading);
        Assert.Equal("Copy to GratisGIS", r.ButtonText);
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
        var r = MoveCheck.Evaluate(f);
        Assert.False(r.CanCopy);
        Assert.Equal("Cannot copy yet", r.ButtonText);
        Assert.All(r.Stops, s => Assert.False(string.IsNullOrWhiteSpace(s.Fix)));
    }

    [Fact]
    public void RelationshipsStopTheMoveAndNameTheRelatedTables()
    {
        var r = MoveCheck.Evaluate(Clean() with { Relationships = new[]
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
        var ok = MoveCheck.Evaluate(Clean() with { Versioning = new(VersioningKind.Traditional, true, new[] { new VersionInfo("Dana_edits", "dana", null), new VersionInfo("Q4", "sam", null) }) });
        Assert.True(ok.CanCopy);
        var w = ok.Warnings.Single(x => x.Code == "versioned");
        Assert.Contains("2 other versions", w.Detail);
        Assert.Contains("Dana_edits", w.Detail);
        Assert.DoesNotContain("Branch versioning", w.Detail);

        var branch = MoveCheck.Evaluate(Clean() with { Versioning = new(VersioningKind.Branch, true, Array.Empty<VersionInfo>()) });
        Assert.Contains("not been tested", branch.Warnings.Single(x => x.Code == "versioned").Detail);

        var bad = MoveCheck.Evaluate(Clean() with { Versioning = new(VersioningKind.Traditional, false, Array.Empty<VersionInfo>()) });
        Assert.Contains("version-unreadable", Codes(bad, Severity.Stop));
    }

    [Fact]
    public void ACoordinateSystemOtherThanWgs84NeedsANamedTransformation()
    {
        var none = MoveCheck.Evaluate(Clean() with { SourceWkid = 2231 });
        Assert.Contains("transformation", Codes(none, Severity.Stop));
        Assert.Contains("does not choose one itself", none.Stops.First().Detail);

        var named = MoveCheck.Evaluate(Clean() with { SourceWkid = 2231, Transformation = "NAD_1983_To_WGS_1984_1" });
        Assert.True(named.CanCopy);
        var w = named.Warnings.Single(x => x.Code == "reproject");
        Assert.Contains("NAD_1983_To_WGS_1984_1", w.Detail);
        Assert.Contains("one way", w.Title);

        Assert.Contains("no-coordinate-system", Codes(MoveCheck.Evaluate(Clean() with { SourceWkid = null }), Severity.Stop));
        Assert.DoesNotContain("reproject", Codes(MoveCheck.Evaluate(Clean()), Severity.Warning));
    }

    [Fact]
    public void ValuesThatWouldBeCutOrLostStopTheMoveWithTheCount()
    {
        var r = MoveCheck.Evaluate(Clean() with { Fields = new[]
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
        var r = MoveCheck.Evaluate(Clean() with { Fields = new[] { new FieldFacts("SURVEYED", FieldKind.Date, TimeZoneKnown: false) } });
        Assert.Contains("date-zone", Codes(r, Severity.Stop));
        var ok = MoveCheck.Evaluate(Clean() with { Fields = new[] { new FieldFacts("SURVEYED", FieldKind.Date) } });
        Assert.True(ok.CanCopy);
        Assert.Contains(ok.Infos, i => i.Code == "date-ok");
    }

    [Fact]
    public void TimeOfDayFixedWidthAndEmptyTextAreSaidNotHidden()
    {
        var r = MoveCheck.Evaluate(Clean() with { Fields = new[]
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
        var r = MoveCheck.Evaluate(Clean() with { Fields = new[]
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
        var r = MoveCheck.Evaluate(Clean() with { Domains = domains, MayCreatePickLists = true });
        Assert.Contains("pick-list-same", Codes(r, Severity.Info));
        Assert.Equal(new[] { "pick-list-differs", "pick-list-new", "range-domain" }.OrderBy(x => x), Codes(r, Severity.Warning).OrderBy(x => x));
        var diff = r.Warnings.Single(w => w.Code == "pick-list-differs");
        Assert.Contains("new1", diff.Detail);
        Assert.Contains("old1", diff.Detail);
        Assert.Contains("None is removed or renamed", diff.Detail);

        var denied = MoveCheck.Evaluate(Clean() with { Domains = new[] { new DomainFacts("Fresh", DomainKind.Coded, 5, 3) }, MayCreatePickLists = false });
        Assert.Contains("pick-list-permission", Codes(denied, Severity.Stop));
        Assert.Contains("Fresh", denied.Stops.Single().Title);
    }

    [Fact]
    public void AttachmentsStopOnOversizeFilesAndListThem()
    {
        var r = MoveCheck.Evaluate(Clean() with { Attachments = new AttachmentFacts(2106, 1_500_000_000L,
            new[] { ("scan1.tif", 40_000_000L), ("scan2.tif", 30_000_000L) }, ZeroByte: 2, SameNameOnOneFeature: 1) });
        var stop = r.Stops.Single();
        Assert.Equal("attachment-oversize", stop.Code);
        Assert.Contains("scan1.tif (38 MB)", stop.Detail);
        Assert.Contains("attachment-empty", Codes(r, Severity.Warning));
        Assert.Contains("attachment-same-name", Codes(r, Severity.Warning));
        Assert.Contains(r.Infos, i => i.Title == "2,106 attachments, 1.4 GB");

        var fine = MoveCheck.Evaluate(Clean() with { Attachments = new AttachmentFacts(5, 5000, Array.Empty<(string, long)>()) });
        Assert.True(fine.CanCopy);
    }

    [Fact]
    public void RoomForTheCopyIsCheckedBeforeAnythingIsWritten()
    {
        var gb = 1024L * 1024 * 1024;
        var tight = MoveCheck.Evaluate(Clean() with
        {
            Attachments = new AttachmentFacts(10, 2 * gb, Array.Empty<(string, long)>()),
            Environment = new EnvironmentFacts(FreeDiskBytes: gb, EstimatedExportBytes: 3 * gb, QuotaRemainingBytes: 4 * gb, UploadLimitBytes: gb),
        });
        Assert.Equal(new[] { "disk-space", "quota" }, Codes(tight, Severity.Stop));
        Assert.Contains("chunked-upload", Codes(tight, Severity.Info));

        var roomy = MoveCheck.Evaluate(Clean() with { Environment = new EnvironmentFacts(10 * gb, gb, null, null) });
        Assert.True(roomy.CanCopy);
    }

    [Fact]
    public void ACopyThatIsAlreadyThereComesFirstAndAnUnfinishedOneStops()
    {
        var done = MoveCheck.Evaluate(Clean() with { ExistingCopies = new[] { new ExistingCopy("i1", "Parcels", "Dana", new DateTime(2026, 12, 28), MoveState.Verified) } });
        var w = done.Warnings.Single(x => x.Code == "already-moved");
        Assert.Contains("moved by Dana on Dec 28", w.Detail);
        Assert.Equal("already-moved", done.Findings.First().Code);

        var partial = MoveCheck.Evaluate(Clean() with { ExistingCopies = new[] { new ExistingCopy("i2", "Parcels", "Dana", new DateTime(2026, 12, 28), MoveState.Copying) } });
        Assert.Contains("copy-in-progress", Codes(partial, Severity.Stop));
        Assert.Contains("incomplete", partial.Stops.Single().Detail);

        var back = MoveCheck.Evaluate(Clean() with { ExistingCopies = new[] { new ExistingCopy("i3", "Parcels", "Dana", new DateTime(2026, 12, 28), MoveState.SwitchedBack) } });
        Assert.True(back.CanCopy);
        Assert.Contains("moved-before", Codes(back, Severity.Info));
    }

    [Fact]
    public void SubtypesAndCurvesAreSaid()
    {
        var r = MoveCheck.Evaluate(Clean() with { SubtypeFields = new[] { "KIND" }, HasCurves = true });
        Assert.Contains("subtypes", Codes(r, Severity.Warning));
        Assert.Contains("curves", Codes(r, Severity.Info));
    }

    [Fact]
    public void EveryStopAndWarningSaysWhatToDo()
    {
        var gb = 1024L * 1024 * 1024;
        var r = MoveCheck.Evaluate(Clean() with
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
}
