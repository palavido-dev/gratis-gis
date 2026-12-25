// SPDX-License-Identifier: AGPL-3.0-or-later
using GratisGIS.Client.Move;
using Xunit;

namespace GratisGIS.Client.Tests;

public class DatumReadTests
{
    [Theory]
    [InlineData("PROJCS[\"WGS_1984_Web_Mercator_Auxiliary_Sphere\",GEOGCS[\"GCS_WGS_1984\",DATUM[\"D_WGS_1984\",SPHEROID[\"WGS_1984\",6378137.0,298.257223563]],PRIMEM[\"Greenwich\",0.0]],PROJECTION[\"Mercator_Auxiliary_Sphere\"]]", 4326)]
    [InlineData("PROJCS[\"WGS_1984_UTM_Zone_17N\",GEOGCS[\"GCS_WGS_1984\",DATUM[\"D_WGS_1984\",SPHEROID[\"WGS_1984\",6378137.0,298.257223563]]]]", 4326)]
    [InlineData("GEOGCS[\"GCS_WGS_1984\",DATUM[\"D_WGS_1984\",SPHEROID[\"WGS_1984\",6378137.0,298.257223563]]]", 4326)]
    [InlineData("PROJCS[\"NAD_1983_StatePlane_Colorado_North_FIPS_0501_Feet\",GEOGCS[\"GCS_North_American_1983\",DATUM[\"D_North_American_1983\",SPHEROID[\"GRS_1980\",6378137.0,298.257222101]]]]", 4269)]
    [InlineData("PROJCS[\"WGS_1984_Major_Auxiliary_Sphere\",GEOGCS[\"GCS_WGS_1984_Major_Auxiliary_Sphere\",DATUM[\"D_WGS_1984_Major_Auxiliary_Sphere\",SPHEROID[\"WGS_1984_Major_Auxiliary_Sphere\",6378137.0,0.0]]]]", null)]
    [InlineData("PROJCS[\"Custom\",GEOGCS[\"My_Own\",DATUM[\"D_WGS_1984\",SPHEROID[\"x\",1,2]]]]", null)]
    [InlineData("", null)]
    [InlineData("not a coordinate system", null)]
    public void Only_the_datums_it_is_sure_of_are_named(string wkt, int? expected) => Assert.Equal(expected, DatumRead.GeographicWkid(wkt));

    private const string Good = "GEOGCS[\"GCS_WGS_1984\",DATUM[\"D_WGS_1984\",SPHEROID[\"WGS_1984\",6378137.0,298.257223563]],PRIMEM[\"Greenwich\",0.0],UNIT[\"Degree\",0.0174532925199433]]";

    [Fact]
    public void The_standard_text_is_read_and_a_borrowed_name_is_not_enough()
    {
        Assert.Equal(4326, DatumRead.GeographicWkid(Good));
        // The right names, another spheroid.
        Assert.Null(DatumRead.GeographicWkid(Good.Replace("6378137.0,298.257223563", "6378160.0,298.25")));
        Assert.Null(DatumRead.GeographicWkid(Good.Replace("298.257223563", "297.0")));
        // The right names, a prime meridian that is not Greenwich.
        Assert.Null(DatumRead.GeographicWkid(Good.Replace("PRIMEM[\"Greenwich\",0.0]", "PRIMEM[\"Paris\",2.33722917]")));
        // The right names, a built-in shift to WGS 84.
        Assert.Null(DatumRead.GeographicWkid(Good.Replace("298.257223563]]", "298.257223563,TOWGS84[1,2,3,0,0,0,0]]]")));
        // The right names, no spheroid to check.
        Assert.Null(DatumRead.GeographicWkid("GEOGCS[\"GCS_WGS_1984\",DATUM[\"D_WGS_1984\"],PRIMEM[\"Greenwich\",0.0]]"));
    }

    [Fact]
    public void A_code_the_text_states_has_to_agree_with_the_one_found()
    {
        var withCodes = "GEOGCS[\"GCS_WGS_1984\",DATUM[\"D_WGS_1984\",SPHEROID[\"WGS_1984\",6378137.0,298.257223563,AUTHORITY[\"EPSG\",\"7030\"]],AUTHORITY[\"EPSG\",\"6326\"]],PRIMEM[\"Greenwich\",0.0],UNIT[\"Degree\",0.0174532925199433],AUTHORITY[\"EPSG\",\"{0}\"]]";
        Assert.Equal(4326, DatumRead.GeographicWkid(string.Format(withCodes, "4326")));
        Assert.Null(DatumRead.GeographicWkid(string.Format(withCodes, "4269")));   // says it is NAD 83 while the datum says WGS 84
    }
}
