# Android release signing

How the GratisGIS Field app gets its release key, where the key lives,
and how a signed APK reaches a GitHub Release. Do the setup once.

Every update of the app must be signed with the same key. Android
refuses to install an update signed with a different one, and the only
way out is for each user to uninstall first, which deletes any
unsynced work on their phone. So the key is kept in two places (the
four GitHub secrets and an offline copy) and is never regenerated.

## One-time setup (about 10 minutes, on your Windows PC)

You need a JDK or Android Studio (for `keytool`) and the GitHub CLI
(`gh`, signed in as an owner of `palavido-dev/gratis-gis`). Open
PowerShell and paste the whole block. It creates the key outside the
repository, uploads the four secrets, and leaves two files for you to
store.

```powershell
$repo = 'C:\Users\matt\Workspace\gratis-gis'
$dir  = "$HOME\gratisgis-signing"
$ks   = "$dir\gratisgis-field-release.p12"
$alias = 'gratisgis-field'

# Find keytool: PATH first, then Android Studio's bundled JDK.
$keytool = (Get-Command keytool -ErrorAction SilentlyContinue).Source
if (-not $keytool) { $keytool = "$env:ProgramFiles\Android\Android Studio\jbr\bin\keytool.exe" }
if (-not (Test-Path $keytool)) { throw 'keytool not found. Install Android Studio or a JDK.' }
if (Test-Path $ks) { throw "$ks already exists. Do not overwrite the release key." }
New-Item -ItemType Directory -Force $dir | Out-Null

# A random password. With a PKCS12 keystore the key and the store use
# the same password, so one value fills both secrets.
$bytes = New-Object byte[] 24
[Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
$pw = [Convert]::ToBase64String($bytes) -replace '[+/=]', ''

& $keytool -genkeypair -storetype PKCS12 -keystore $ks -alias $alias `
  -keyalg RSA -keysize 4096 -validity 10000 `
  -storepass $pw -keypass $pw `
  -dname 'CN=GratisGIS Field, O=GratisGIS, C=US'
if ($LASTEXITCODE -ne 0) { throw 'keytool failed' }

# Keep the password next to the key for your password manager.
@("keystore: gratisgis-field-release.p12", "alias: $alias", "password: $pw") | Set-Content "$dir\gratisgis-field-release-passwords.txt"

# Upload the four secrets to the android-release environment.
Set-Location $repo
[Convert]::ToBase64String([IO.File]::ReadAllBytes($ks)) | gh secret set ANDROID_KEYSTORE_BASE64 --repo palavido-dev/gratis-gis --env android-release
$pw    | gh secret set ANDROID_KEYSTORE_PASSWORD --repo palavido-dev/gratis-gis --env android-release
$alias | gh secret set ANDROID_KEY_ALIAS        --repo palavido-dev/gratis-gis --env android-release
$pw    | gh secret set ANDROID_KEY_PASSWORD     --repo palavido-dev/gratis-gis --env android-release

gh secret list --repo palavido-dev/gratis-gis --env android-release | Select-String ANDROID_
Write-Host "Done. Now store the two files in $dir (see step 2 below)."
```

If you would rather not use `gh`, skip the four `gh secret set` lines
and add the secrets in the browser: repository **Settings, Secrets and
variables, Actions, Manage environment secrets, android-release,
Add environment secret**. The values are:

| Secret | Value |
| --- | --- |
| `ANDROID_KEYSTORE_BASE64` | the output of `[Convert]::ToBase64String([IO.File]::ReadAllBytes($ks))` (one long line) |
| `ANDROID_KEYSTORE_PASSWORD` | the password in `gratisgis-field-release-passwords.txt` |
| `ANDROID_KEY_ALIAS` | `gratisgis-field` |
| `ANDROID_KEY_PASSWORD` | the same password |

### 2. Store the offline copy

Put both files from `%USERPROFILE%\gratisgis-signing` into your
password manager (as attachments to one entry), then delete the folder
from the PC. GitHub secrets cannot be read back, so this copy is the
only way to recover the key if the secrets are lost or the repository
is moved. Nothing in the repository ever holds the key, and `.gitignore`
refuses `*.jks`, `*.keystore` and `*.p12` under `clients/android`.

### 3. Check it

Run the **Android release** workflow by hand (Actions, Android release,
Run workflow, version `0.0.1`). It is a dry run: it builds and signs the
APKs, prints their checksums and the signing certificate fingerprint,
and uploads them as a workflow artifact. It does not create a release.
Write the certificate fingerprint down; later releases must show the
same one.

## Releasing

1. Merge the work to `main`.
2. Tag it and push the tag: `git tag android-v0.2.0 && git push origin android-v0.2.0`.
3. The **Android release** workflow runs the unit tests, builds, signs
   and verifies the APKs, and creates a GitHub Release named
   "GratisGIS Field 0.2.0" with the APKs, a SHA-256 checksum file and the
   R8 `mapping.txt` (needed to read crash traces from a phone).

The tag must be `android-vMAJOR.MINOR.PATCH` and on `main`. The portal's
own `vX.Y.Z` tags and workflows are separate and never touch this.

### Version numbers

The tag is the only source. `android-v0.2.0` gives `versionName` 0.2.0
and `versionCode` = major x 1,000,000 + minor x 1,000 + patch, so
2000. That only goes up while minor and patch stay under 1000 (the
build refuses anything larger). Builds without a tag are 0.1.0.

The workflow checks the version before it builds anything, and a tag
that fails a check stops with a message that says why:

- No leading zeros. `0.02.0` would read as 0.2.0 and collide with the
  real `android-v0.2.0`.
- Not `0.0.0`. It gives versionCode 0, which Android refuses. Use
  0.0.1 or higher.
- Not lower than the latest published `android-v*` release. A phone
  refuses an update whose versionCode is lower than what it has, so a
  release can never go down. A dry run with a lower version only warns.

## If the secrets are missing or wrong

The workflow's first step names the missing secret and stops. A wrong
password fails the Gradle signing step. With none of the four set, a
local `assembleRelease` produces an unsigned APK, which the workflow
refuses to publish.

## Play Store later

When the Play listing exists, enrol in Play App Signing and register
this key as the **upload key**. Play then re-signs what users download
with its own key, and a lost upload key can be reset through Play
support. Until then, sideloaded installs depend on this key staying the
same.

## App bundle for Google Play

Each run also builds the release app bundle (`gratisgis-field-X.Y.Z.aab`), signed with the same key, and puts it
next to the APKs on the GitHub Release. Google Play takes the bundle, not the APKs. With Play App Signing, this key
is the upload key: Play keeps its own signing key and re-signs what is installed. Upload the bundle to a Play test
track by hand from the Play Console until an automatic upload is wanted.
