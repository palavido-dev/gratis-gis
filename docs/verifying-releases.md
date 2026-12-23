# Verifying a release

Every release tag (`vX.Y.Z`) is built and signed by this repository's
`Publish images` workflow. This page shows how to check the signatures
and how to download the software bill of materials (SBOM) for each image.

You need [cosign](https://docs.sigstore.dev/cosign/system_config/installation/),
`jq`, and `curl`. Checking an image or an SBOM attestation needs cosign
v3 or newer, because the signatures are stored in the new bundle
format. The `verify-blob` checks (the manifest and the SBOM archive)
also work with v2.4. Replace `v2.6.0` with the release you
are checking. The checks reach `github.com`, `ghcr.io`,
`tuf-repo-cdn.sigstore.dev` and `rekor.sigstore.dev`.

Signatures are keyless. There is no key to download: cosign checks that
the signing certificate was issued to this repository's publish workflow
for exactly this tag and commit. Every command below passes the same
identity flags, so set them once:

```bash
TAG=v2.6.0
REPO=palavido-dev/gratis-gis
COMMIT=$(git ls-remote "https://github.com/$REPO" "refs/tags/$TAG^{}" | cut -f1)
ID_FLAGS=(
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
  --certificate-identity-regexp '^https://github\.com/palavido-dev/gratis-gis/\.github/workflows/publish-images\.yml@refs/tags/v[0-9]+\.[0-9]+\.[0-9]+$'
  --certificate-github-workflow-repository "$REPO"
  --certificate-github-workflow-ref "refs/tags/$TAG"
  --certificate-github-workflow-sha "$COMMIT"
)
```

(For an annotated tag the `^{}` line prints the commit. If it prints
nothing, the tag is lightweight: use `refs/tags/$TAG` without `^{}`.)

## The release manifest

`release-manifest.json` lists the version, the commit and the digest of
every image. It is signed, and `infra/deploy.sh` checks it for you on a
release deploy (see [UPGRADING.md](./UPGRADING.md)). To check it by hand:

```bash
BASE="https://github.com/$REPO/releases/download/$TAG"
curl -fsSLO "$BASE/release-manifest.json"
curl -fsSLO "$BASE/release-manifest.json.sigstore.json"
cosign verify-blob --bundle release-manifest.json.sigstore.json "${ID_FLAGS[@]}" release-manifest.json
jq -r '.images | to_entries[] | "\(.key)  \(.value)"' release-manifest.json
```

A manifest that verifies also has to name this tag and commit
(`jq -r '.tag, .commit' release-manifest.json`).

## An image

Each image in the manifest is signed by digest:

```bash
IMAGE=$(jq -r '.images["portal-api"]' release-manifest.json)
cosign verify "${ID_FLAGS[@]}" "$IMAGE"
```

The database image (`postgres`) is listed too. A server that builds it
locally does not run the published copy.

## The SBOM

Each image has a CycloneDX SBOM that lists the operating system
packages and the language packages inside it. It was made from the image
as published, then signed, in two ways.

**From the registry**, attached to the image as a signed attestation.
This checks the signature and prints the SBOM:

```bash
cosign verify-attestation --type cyclonedx "${ID_FLAGS[@]}" "$IMAGE" \
  | jq -r '.payload | @base64d | fromjson | .predicate' > portal-api.cdx.json
jq '.components | length' portal-api.cdx.json
```

**From the release**, as one archive with its signature bundle:

```bash
curl -fsSLO "$BASE/release-sboms.tar.gz"
curl -fsSLO "$BASE/release-sboms.tar.gz.sigstore.json"
cosign verify-blob --bundle release-sboms.tar.gz.sigstore.json "${ID_FLAGS[@]}" release-sboms.tar.gz
tar -xzf release-sboms.tar.gz   # sbom-<image>.cdx.json, one per image
```

The files are plain CycloneDX JSON, so any tool that reads CycloneDX
(Dependency-Track, Grype, Trivy, `cyclonedx-cli`) can use them, for
example `grype sbom:./sbom-portal-api.cdx.json`.

SBOMs were first published with the release after 2.6.0. Earlier
releases have signed images and a signed manifest but no SBOM.
