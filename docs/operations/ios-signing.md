# iOS signing and TestFlight

How the GratisGIS Field iOS app gets signed and reaches TestFlight with no
Mac. Everything below runs in PowerShell on a Windows PC plus two Apple web
sites. Do the one-time setup once, then every build is a tag or a button.

What you need first:

- The Apple Developer Program membership (the paid one), signed in as the
  Account Holder. Only the Account Holder can turn on App Store Connect API
  access.
- Git for Windows (it ships `openssl.exe`) and the GitHub CLI (`gh`, signed
  in as an owner of `palavido-dev/gratis-gis`).
- An iPhone with the TestFlight app from the App Store.

The signing certificate is valid for one year. Put a reminder in your
calendar for 11 months from the day you create it. When it lapses, repeat
steps 3 and 4, then step 5 (the profile depends on the certificate) and
replace the three secrets they change.

## One-time setup

### 1. Find your Team ID

developer.apple.com, Account, Membership details. Copy the 10 character
Team ID.

### 2. Register the app identifier

developer.apple.com, Certificates, Identifiers and Profiles, Identifiers, the
blue plus.

1. Choose App IDs, Continue, then App, Continue.
2. Description: `GratisGIS Field`.
3. Bundle ID: choose Explicit and type `org.gratisgis.field`.
4. Leave Capabilities as they are (the spike needs none). Continue, Register.

### 3. Make a private key and a certificate request

The private key never leaves your PC except as a GitHub secret. Lose it and
you redo steps 3 to 5.

```powershell
$dir = "$HOME\gratisgis-ios-signing"
New-Item -ItemType Directory -Force $dir | Out-Null
$openssl = "C:\Program Files\Git\usr\bin\openssl.exe"
if (-not (Test-Path $openssl)) { throw 'openssl.exe not found. Install Git for Windows.' }

& $openssl req -new -newkey rsa:2048 -nodes `
  -keyout "$dir\ios-dist.key" -out "$dir\ios-dist.csr" `
  -subj "/CN=GratisGIS Field/C=US"
```

### 4. Get the distribution certificate from Apple

1. developer.apple.com, Certificates, the blue plus.
2. Choose Apple Distribution, Continue.
3. Upload `ios-dist.csr` from the folder above, Continue.
4. Download the certificate. Save it as `$HOME\gratisgis-ios-signing\distribution.cer`.

Then turn it and the key into a `.p12` file. The odd flags matter: a `.p12`
made by OpenSSL 3 with its default settings is refused by macOS, and the
runner is a Mac.

```powershell
$dir = "$HOME\gratisgis-ios-signing"
$openssl = "C:\Program Files\Git\usr\bin\openssl.exe"
$pw = [guid]::NewGuid().ToString('N')

& $openssl x509 -inform DER -in "$dir\distribution.cer" -out "$dir\ios-dist.pem"
& $openssl pkcs12 -export `
  -inkey "$dir\ios-dist.key" -in "$dir\ios-dist.pem" `
  -out "$dir\ios-dist.p12" -passout "pass:$pw" `
  -certpbe PBE-SHA1-3DES -keypbe PBE-SHA1-3DES -macalg sha1

# Keep this password with the .p12 file. It becomes a GitHub secret below.
$pw | Set-Content "$dir\ios-dist.p12.password.txt"
```

### 5. Make the provisioning profile

developer.apple.com, Certificates, Identifiers and Profiles, Profiles, the
blue plus.

1. Under Distribution choose App Store Connect, Continue.
2. App ID: `GratisGIS Field (org.gratisgis.field)`, Continue.
3. Select the certificate you made in step 4, Continue.
4. Name it `GratisGIS Field App Store`, Generate. The workflow reads the name from the file, so only the app ID and the certificate have to be the right ones.
5. Download it and save it as `$HOME\gratisgis-ios-signing\GratisGIS_Field_App_Store.mobileprovision`.

### 6. Make an App Store Connect API key

appstoreconnect.apple.com, Users and Access, Integrations, App Store Connect
API. If it asks you to request access first, do that (Account Holder only).

1. Team Keys, the plus. Name: `GratisGIS CI`. Access: App Manager. Generate.
2. Download the `.p8` file. Apple lets you download it once only. Save it as
   `$HOME\gratisgis-ios-signing\AuthKey.p8`.
3. Write down the Key ID (in the table) and the Issuer ID (at the top of the
   page, a UUID).

### 7. Create the app record

appstoreconnect.apple.com, Apps, the plus, New App.

1. Platform iOS. Name: `GratisGIS Field`. If Apple says the name is taken, use
   another such as `GratisGIS Field App`. The name on the phone's home screen
   is set separately in the app and stays `GratisGIS Field`.
2. Primary language English (U.S.).
3. Bundle ID: `GratisGIS Field - org.gratisgis.field`.
4. SKU: `gratisgis-field`. User access: Full Access. Create.

### 8. Add yourself as an internal tester

App Store Connect, your app, TestFlight, Internal Testing, the plus beside it,
create a group named `Matt`, tick Enable automatic distribution, and add your
Apple ID. Internal builds need no Apple review.

### 9. Put the secrets in GitHub

The secrets live in the `ios-release` environment, not at repository level. That environment only runs for `main` and `ios-v*` tags, and has you as the required reviewer, so no other branch can read the signing key. If the environment does not exist yet, create it first: GitHub, the repository, Settings, Environments, New environment, `ios-release`, then limit deployment branches and tags to `main` and `ios-v*` and add yourself as a required reviewer.

Replace `YOUR_TEAM_ID`, `YOUR_KEY_ID` and `YOUR_ISSUER_ID` with the values
from steps 1 and 6.

```powershell
$repo = 'palavido-dev/gratis-gis'
$dir  = "$HOME\gratisgis-ios-signing"
function B64($p) { [Convert]::ToBase64String([IO.File]::ReadAllBytes($p)) }

gh secret set IOS_CERT_P12_BASE64   --repo $repo --env ios-release --body (B64 "$dir\ios-dist.p12")
gh secret set IOS_CERT_PASSWORD     --repo $repo --env ios-release --body (Get-Content "$dir\ios-dist.p12.password.txt" -Raw).Trim()
gh secret set IOS_PROFILE_BASE64    --repo $repo --env ios-release --body (B64 "$dir\GratisGIS_Field_App_Store.mobileprovision")
gh secret set IOS_TEAM_ID           --repo $repo --env ios-release --body 'YOUR_TEAM_ID'
gh secret set ASC_KEY_ID            --repo $repo --env ios-release --body 'YOUR_KEY_ID'
gh secret set ASC_ISSUER_ID         --repo $repo --env ios-release --body 'YOUR_ISSUER_ID'
gh secret set ASC_KEY_P8_BASE64     --repo $repo --env ios-release --body (B64 "$dir\AuthKey.p8")
```

Then copy the whole `gratisgis-ios-signing` folder to somewhere safe and
offline (the same place as the Android key). It holds the only copy of the
private key and the `.p8`.

## Every build

- Manual: GitHub, Actions, "iOS field app", Run workflow. Tick Upload, type a
  version such as `0.0.1`, Run.
- Tag: `git tag ios-v0.0.1 && git push origin ios-v0.0.1`. Pushing a tag is
  done from your PC, not from the cloud.

The run builds the engine bundle, runs the unit tests on a simulator, signs,
exports and uploads. The build number is the run number times 100 plus the attempt, so it
goes up on every run and every re-run, which Apple requires. About ten minutes after the upload
finishes, App Store Connect finishes processing and TestFlight on your phone
offers the build. If it never shows, open the build in App Store Connect,
TestFlight and read the processing message.

## When it goes wrong

- "No profile for team ..." or a code signing error in Archive: the profile
  must be for `org.gratisgis.field` and must contain the certificate from
  step 4. Regenerate the profile after any new certificate.
- "Missing secrets": the run lists which. Run step 9 again for those.
- altool says the app record is missing: step 7, and the bundle ID must be
  `org.gratisgis.field`.
- Anything odd: a Scaleway Mac mini by the hour is the fallback for a look at
  Xcode itself. See plan/ios-field-app-plan.md.

## What the cost is

The repository is public, and GitHub's standard runners, macOS included, are free for public repositories ([billing docs](https://docs.github.com/en/billing/managing-billing-for-github-actions/about-billing-for-github-actions)). The engine bundle is still built on a Linux runner to keep the Mac jobs short. If the repository ever goes private, macOS minutes are billed at the rates in plan/ios-field-app-plan.md.
