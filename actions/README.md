# extport-dev/actions

> This repository is a read-only mirror published automatically from [`rxliuli/extport/actions`](https://github.com/rxliuli/extport/tree/main/actions). Open issues and pull requests there.

GitHub Actions for publishing browser extensions with [extport](https://dash.extport.dev). Both actions are thin wrappers around [`@extport/cli`](https://www.npmjs.com/package/@extport/cli) installed globally at run time — all the real logic lives in the CLI.

In a monorepo where the WXT project isn't at the repo root, set `working-directory` on the action itself — GitHub's own `working-directory:` step property has no effect on a `uses:` step, only `run:` steps, so it can't be set on the line that calls these actions.

```yaml
- uses: extport-dev/actions/push@v1
  with:
    working-directory: packages/my-extension
    store: chrome
    api-key: ${{ secrets.EXTPORT_API_KEY }}
```

## `push`

Uploads an artifact (or, for Safari, just registers a version already delivered to App Store Connect).

```yaml
# Explicit:
- uses: extport-dev/actions/push@v1
  with:
    file: dist.zip
    extension: my-extension
    version: 1.2.3
    store: chrome # chrome | firefox | edge | safari
    api-key: ${{ secrets.EXTPORT_API_KEY }}

# In a WXT project, this pushes every enabled store configured for the
# extension, inferring each store's zip from .output/ and its version from
# the zip's own manifest.json (package.json for safari, which has no zip):
- uses: extport-dev/actions/push@v1
  with:
    api-key: ${{ secrets.EXTPORT_API_KEY }}
```

| Input               | Required | Description                                                                                                                                                                                    |
| ------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `file`              | no       | Path to the zip to upload. In a WXT project, omit to infer `.output/{name}-{version}-{store}.zip` (always omit for `store: safari`)                                                            |
| `extension`         | no       | Falls back to the repo's `extport.config.json`                                                                                                                                                 |
| `version`           | no       | 1-4 dot-separated integers. Omit to infer it from the zip's manifest.json, or package.json for `store: safari`                                                                                 |
| `store`             | no       | `chrome`, `firefox`, `edge`, or `safari`. With `file` set, omit for one universal zip to every configured store. With both `file` and `store` omitted, pushes every enabled store individually |
| `source-zip`        | no       | Source zip for Firefox AMO review (`store: firefox` only)                                                                                                                                      |
| `api-key`           | yes      | Pass `secrets.EXTPORT_API_KEY`                                                                                                                                                                 |
| `api-url`           | no       | Defaults to `https://dash.extport.dev`                                                                                                                                                         |
| `cli-version`       | no       | Pinned `@extport/cli` version this action tag currently runs                                                                                                                                   |
| `working-directory` | no       | Defaults to `.` — set for a monorepo where the WXT project isn't at the repo root                                                                                                              |

## `safari-build`

Builds, signs, and uploads a Safari extension to App Store Connect. Needs a macOS runner with Xcode 27 (`runs-on: xcode-27`, required for the iOS 27 SDK / ITMS-90725 from April 2027). Doesn't submit for review, and doesn't register the version with extport — follow it with `push` (`store: safari`, no `file`) for that.

```yaml
# Explicit:
- uses: extport-dev/actions/safari-build@v1
  with:
    project-path: ./ios
    team-id: ${{ secrets.APPLE_TEAM_ID }}
    issuer-id: ${{ secrets.APPLE_API_ISSUER }}
    key-id: ${{ secrets.APPLE_API_KEY_ID }}
    key-base64: ${{ secrets.APPLE_API_KEY }} # base64-encoded .p8 contents
    certificate-base64: ${{ secrets.APPLE_CERTIFICATE_BASE64 }} # base64-encoded .p12 contents
    certificate-password: ${{ secrets.APPLE_CERTIFICATE_PASSWORD }}

# With a committed extport.config.json (e.g. from @extport/wxt or `extport init`),
# only the actual secrets need to be passed:
- uses: extport-dev/actions/safari-build@v1
  with:
    key-base64: ${{ secrets.APPLE_API_KEY }}
    certificate-base64: ${{ secrets.APPLE_CERTIFICATE_BASE64 }}
    certificate-password: ${{ secrets.APPLE_CERTIFICATE_PASSWORD }}
```

| Input                     | Required | Description                                                                                              |
| ------------------------- | -------- | -------------------------------------------------------------------------------------------------------- |
| `project-path`            | no       | Directory containing the `.xcodeproj`. Omit to fall back to the checked-out repo's `extport.config.json` |
| `team-id`                 | no       | Apple Developer Team ID. Omit to fall back to the checked-out repo's `extport.config.json`               |
| `issuer-id`               | no       | App Store Connect API issuer id. Omit to fall back to the checked-out repo's `extport.config.json`       |
| `key-id`                  | no       | App Store Connect API key id. Omit to fall back to the checked-out repo's `extport.config.json`          |
| `key-base64`              | no       | Base64-encoded `.p8` key contents — never commit the raw file                                            |
| `certificate-base64`      | **yes**  | Base64-encoded `.p12` signing certificate contents — see "Signing certificate" below                     |
| `certificate-password`    | **yes**  | Password the `.p12` was exported with                                                                    |
| `platform`                | no       | `macos` or `ios` — omit to build every platform the project ships                                        |
| `version`                 | no       | Fails loudly if the built app's version doesn't match                                                    |
| `macos-deployment-target` | no       | Defaults to `12.0`                                                                                       |
| `cli-version`             | no       | Pinned `@extport/cli` version this action tag currently runs                                             |
| `working-directory`       | no       | Defaults to `.` — set for a monorepo where the WXT project isn't at the repo root                        |

### Signing certificate

`certificate-base64`/`certificate-password` are required, on purpose, with no silent fallback. Cloud signing
(`CODE_SIGN_STYLE=Automatic` + `-allowProvisioningUpdates`) resolves a signing identity from the runner's _local_
keychain — which starts empty on every GitHub-hosted macOS runner. Without a certificate already sitting there, it
asks Apple to mint a brand new certificate each run. That certificate's private key is destroyed with the runner at
the end of the job, so it's permanently unusable from that point on: every run without this input burns one
certificate for good, silently, until your account hits Apple's cap on how many of that type it'll let you have —
confirmed against a real account that hit exactly this wall after a few days of otherwise-unremarkable CI runs
("Your account has reached the maximum number of certificates"). This used to be an optional input with that
fallback; it isn't anymore — omitting it now fails the run immediately with a clear error instead of degrading into
the same silent failure mode again.

Generate one certificate yourself, export it as a `.p12` (Keychain Access → your certificate → Export, or
`security export`), base64-encode it, and store both the file and its export password as repo secrets:

```sh
base64 -i Certificates.p12 | pbcopy
```

Pass it via `certificate-base64`/`certificate-password` and every run reuses that same certificate instead of minting
a new one — it's tied to your Apple Developer account, not to any one app, so the same `.p12` works for every project
you build with this action.

## Versioning

`v1` moves forward in place to track fixes and the latest compatible `@extport/cli` (the `cli-version` default) — the usual convention for a major-version action tag (same as `actions/checkout@v4`). Pin `cli-version` yourself if you need a specific `@extport/cli` release regardless of what `v1` currently defaults to.
