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
}
