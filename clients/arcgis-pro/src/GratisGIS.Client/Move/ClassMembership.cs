// SPDX-License-Identifier: AGPL-3.0-or-later
namespace GratisGIS.Client.Move;

public enum SourceStore { Other, Shapefile, Geodatabase, Service }

public enum RegistrationKind { Unknown, Nonversioned, Versioned }

/// <summary>What the reader could establish about topology, network, archiving and versioning for one class. Null is "not read".</summary>
public sealed record Membership(bool? InTopology, bool? InNetwork, bool? IsArchive, VersionFacts? Versioning);

/// <summary>
/// Turns what the reader saw into the four facts, and answers "no" only where it is certain.
/// A shapefile has none of them (they are geodatabase features). In a geodatabase, topologies and networks live in feature datasets, so a class
/// outside every feature dataset is in neither. Archiving and "not versioned" are read from the class itself. Whatever cannot be established stays null,
/// and a null keeps the layer from being called ready.
/// </summary>
public static class ClassMembership
{
    private static readonly VersionFacts NotVersioned = new(VersioningKind.None, true, Array.Empty<VersionInfo>());

    /// <param name="inFeatureDataset">True or false when it could be established for this kind of geodatabase, null when not.</param>
    /// <param name="inTopologyRead">What the topology definitions say, when they were read.</param>
    /// <param name="archiveEnabled">What the class says about archiving, when it could be read.</param>
    public static Membership Decide(SourceStore store, bool? inFeatureDataset, bool? inTopologyRead, bool? archiveEnabled, RegistrationKind registration)
    {
        switch (store)
        {
            case SourceStore.Shapefile:
                return new Membership(false, false, false, NotVersioned);
            case SourceStore.Geodatabase:
                var outside = inFeatureDataset == false;
                return new Membership(
                    outside ? false : inTopologyRead,
                    outside ? false : null, // a network is never read: geometric networks cannot be reached, utility networks are not read
                    archiveEnabled,
                    registration == RegistrationKind.Nonversioned ? NotVersioned : null); // a versioned class needs its other versions read
            default:
                return new Membership(null, null, null, null);
        }
    }
}
