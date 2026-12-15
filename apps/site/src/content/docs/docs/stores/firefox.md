---
title: Firefox Add-ons (AMO) publishing & credentials
description: Configure Mozilla AMO JWT API credentials, add-on slug, and source zip uploads to publish Firefox extensions automatically with extport.
---

extport publishes to Firefox Add-ons (AMO) using its [JWT-based Add-on API](https://addons-server.readthedocs.io/en/latest/topics/api/auth.html) —
the same credentials the `web-ext sign` CLI and AMO's own API docs use.

## Credential fields

Under **Settings → Store credentials → Firefox**, extport asks for:

| Field | Where it comes from |
| --- | --- |
| JWT Issuer | [AMO Developer Hub → Manage API Keys](https://addons.mozilla.org/en-US/developers/addon/api/key/) → "JWT issuer" |
| JWT Secret | The same page, shown once when the key is generated |

If you don't already have API keys, generate a new key pair from the [Developer Hub](https://addons.mozilla.org/en-US/developers/addon/api/key/) —
regenerating invalidates the previous secret, so rotate the credential in extport's Settings right after.

![The Manage API Keys page in the AMO Developer Hub, showing the JWT issuer and JWT secret fields](../../../../assets/screenshots/firefox-api-keys.png)

## Store item id

The **store item id** is your add-on's id or slug, found in its AMO listing URL or in the Developer Hub's "Manage"
page for that add-on.

For example, [Redirector](https://store.rxliuli.com/extensions/redirector/)'s Firefox listing is at
`addons.mozilla.org/firefox/addon/redirector-url/` — the `redirector-url` slug is the store item id. Pasting the
whole listing URL into the dashboard's store item id field also works — it extracts the slug for you.

## Source zip

AMO requires the original, unminified source alongside a minified/bundled submission. In a WXT project, running
`pnpm zip:firefox` automatically produces `.output/{name}-{version}-sources.zip`, which `extport push` and
`extport-dev/actions/push@v1` pick up with zero extra flags. Outside WXT, pass `--source-zip path/to/sources.zip`
alongside `--store firefox` — see [Publishing](/docs/publishing/) for the push command shape.
