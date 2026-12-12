# Contributor License Agreement (protected paths only)

DRAFT for lawyer review. Not in force until Matt approves and merges it.

You only need this if you want to change a path listed in
[.github/protected-paths.txt](../../.github/protected-paths.txt): the iOS
field app and the field engine files bundled into it. Everything else in the
repository takes contributions under plain AGPL-3.0-or-later, as
[CONTRIBUTING.md](../../CONTRIBUTING.md) says.

Why: the project distributes the iOS app through Apple's App Store, which
needs a license permission that every copyright holder of that code has to
give (see [clients/ios/APP-STORE-EXCEPTION.md](../../clients/ios/APP-STORE-EXCEPTION.md)).

## Agreement

"Owner" means [CONFIRM WITH A LAWYER: Matt Palavido and/or Kittle and Birch, LLC,
whichever holds the copyright]. "Contribution" means code, documentation or
other work you submit to a protected path.

1. **You keep your copyright.** You are not transferring ownership.
2. **License to the Owner.** You grant the Owner a perpetual, worldwide,
   non-exclusive, royalty-free, irrevocable license to use, copy, modify,
   distribute and sublicense your Contribution under any license terms the
   Owner chooses, including AGPL-3.0-or-later with the App Store additional
   permission, and including proprietary terms for distributing the app
   through app stores.
3. **License to everyone else.** Your Contribution is also available to the
   public under AGPL-3.0-or-later, plus the App Store additional permission.
4. **Patents.** You grant the Owner and recipients a patent license for the
   claims your Contribution necessarily infringes, for the Contribution as
   submitted.
5. **Your right to contribute.** The Contribution is your original work (or
   you have the right to submit it), and your employer, if any, has agreed
   or waived rights. Say so in the pull request if you copied anything.
6. **No obligation.** The Owner may decline or remove a Contribution.

## How to sign

Comment on your pull request: `I have read the CLA in docs/legal/CLA.md and I agree to it.`
Then the Owner adds your GitHub login to
[.github/cla-signers.txt](../../.github/cla-signers.txt). Until that line
exists, the "Protected paths" check fails on your commits.
