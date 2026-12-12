# Signing and notarizing the Mac app

Every `v*` tag builds the Mac `.dmg` on GitHub Actions (`.github/workflows/build.yml`).
The build signs the app with your **Developer ID Application** certificate, has Apple
notarize it, staples the ticket to the app and to the `.dmg`, and checks both with
Gatekeeper. If the secrets below are missing, a tag build fails instead of publishing an
unsigned `.dmg`.

`forge3d.design/download/mac` sends people to the newest GitHub release's
`*-arm64.dmg`, so once a signed release is out, that is what they get.

## One-time setup (needs a paid Apple Developer Program membership)

1. **Create the certificate.** Only the Account Holder of the team can create a
   Developer ID certificate. On your Mac: Xcode > Settings > Accounts > select your
   Apple ID and team > Manage Certificates > **+** > **Developer ID Application**.
   ([Apple: Create Developer ID certificates](https://developer.apple.com/help/account/certificates/create-developer-id-certificates/))
2. **Export it as a .p12.** Keychain Access > login > My Certificates > right-click
   "Developer ID Application: …" > Export > format `.p12`, pick a password.
3. **Turn the .p12 into text** (Terminal):
   `base64 -i ~/Desktop/Certificates.p12 | pbcopy`
4. **Make an app-specific password** at account.apple.com > Sign-In and Security >
   App-Specific Passwords. ([Apple Support](https://support.apple.com/en-us/102654))
5. **Find your Team ID** at developer.apple.com/account > Membership details.
6. **Add five repository secrets** in GitHub: repo Settings > Secrets and variables >
   Actions > New repository secret.

| Secret | Value |
|---|---|
| `CSC_LINK` | the base64 text from step 3 |
| `CSC_KEY_PASSWORD` | the .p12 password from step 2 |
| `APPLE_ID` | your Apple ID email |
| `APPLE_APP_SPECIFIC_PASSWORD` | the password from step 4 |
| `APPLE_TEAM_ID` | the 10-character Team ID from step 5 |

These names are the ones electron-builder reads
([electron-builder: notarization](https://www.electron.build/docs/notarization)).
Never commit them.

## Releasing

Bump `version` in `package.json`, then push a tag `vX.Y.Z`. You can also start
"Build installers" by hand from the Actions tab: without the secrets it makes an
unsigned test copy and does not touch any release.

## Checking a downloaded .dmg

```bash
spctl -a -t open --context context:primary-signature -v Forge3D-*-arm64.dmg   # accepted, source=Notarized Developer ID
xcrun stapler validate Forge3D-*-arm64.dmg                                    # The validate action worked!
```

## Local builds

`npm run dist` makes an unsigned `.dmg`. `npm run dist:signed` signs with the
Developer ID certificate in your login keychain and notarizes when `APPLE_ID`,
`APPLE_APP_SPECIFIC_PASSWORD` and `APPLE_TEAM_ID` are set in your shell.

The Apple membership is yearly. A Developer ID certificate lasts up to 5 years, but
notarizing new builds needs an active membership.
