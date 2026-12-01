---
title: Analytics
description: Install counts, active users, and version adoption across every store — one anonymous ping a day, nothing else.
---

Analytics gives you the view no single store console can: weekly active users, installs, and version adoption
**combined across Chrome, Firefox, Edge, and Safari** in one dashboard, instead of checking four consoles by hand.
It's the same idea as [Publishing](/docs/publishing/)'s one-dashboard-for-review-status, applied to usage.

The model in one sentence: your extension sends **one anonymous ping per install per day** — a random id, its
version, and the browser's UI language — and extport derives everything else (browser, OS, country) from the
request itself, server-side.

## 1. Turn it on with WXT

With [`@extport/wxt`](/docs/wxt/) (recommended), install `@extport/sdk` and enable one flag:

```sh
pnpm add @extport/sdk
```

```ts
// wxt.config.ts
export default defineConfig({
  modules: ['@extport/wxt'],
  manifest: {
    // Required by @extport/wxt — backs @extport/sdk's browser.storage.local persistence
    permissions: ['storage'],
  },
  extport: {
    extension: 'ext_…',
    analytics: true,
  },
})
```

This injects the daily ping into your background script and adds Firefox's `data_collection_permissions` declaration to
the manifest automatically — nothing to write in your own source.

:::tip[Already using @wxt-dev/analytics?]
extport is a built-in provider in WXT's official [`@wxt-dev/analytics`](https://wxt.dev/analytics.html#extport) module —
useful if you already run PostHog or Umami alongside for custom events, or want to try extport Analytics without adding
`@extport/wxt`:

```ts
// app.config.ts
import { extport } from '@wxt-dev/analytics/providers/extport'

export default defineAppConfig({
  analytics: {
    providers: [extport({ extensionId: 'ext_…' })],
  },
})
```

Pick one integration — don't enable `extport.analytics: true` in `wxt.config.ts` at the same time.
:::

:::note[Without WXT?]
Add `"storage"` to your `manifest.json` permissions and call `attachAnalytics` from your background entrypoint:

```ts
import { attachAnalytics } from '@extport/sdk/analytics'

attachAnalytics({ extensionId: 'ext_…' })
```
:::

With `@extport/wxt` or `attachAnalytics`, the ping is on by default (mirroring how Firefox's own install-prompt toggle
works — on, with an easy way to turn it off) and never throws: a network hiccup or a missing id just means no ping that
day, never a broken extension.

## 2. Declare it to the stores

Checking the box on your side isn't the whole story — each store asks developers what data they collect, and
now there's a real (if minimal) answer. The exact fields the ping sends, and why each box is or isn't checked:

**Chrome Web Store** — under your listing's Privacy practices tab:

- Check **Location** — the ping's country comes from the request itself (Chrome's own example text names "region,
  IP address").
- Leave everything else unchecked — the ping carries no personal identifiers, no behavioral data, and no browsing
  history.
- Checking any box makes the listing's **privacy policy URL** field required — link to your own policy describing
  this (a short template: random install id, version, language, IP used only for the country lookup and never
  stored, 90-day raw retention).

**Firefox** — nothing to fill in by hand if you use `@extport/wxt`: it adds the `technicalAndInteraction`
data-collection declaration to your manifest automatically. If you're using `@wxt-dev/analytics/providers/extport` or
wiring `@extport/sdk/analytics` directly, add `browser_specific_settings.gecko.data_collection_permissions` to your
manifest yourself (the runtime consent check still happens automatically). Firefox shows the declaration in the
install prompt and lets users manage it later under `about:addons`. Your listing still needs a privacy policy link.

**App Store Connect** (Safari-shipping extensions) — under App Privacy:

- Data type: **Identifiers → Device ID**.
- Purpose: **Analytics**.
- Linked to the user's identity: **No**.
- Used for tracking: **No** — this isn't the third-party data linkage Apple's "tracking" definition covers.

**Edge Add-ons** — no separate data-disclosure form as of writing; the same privacy policy link covers it.

## 3. Read the dashboard

Open either the fleet-wide [**Analytics**](https://dash.extport.dev/analytics) page (for combined weekly active users,
all-time installs, reporting extensions, and per-extension rankings across your entire fleet) or a single extension's
**Analytics** tab. Every chart reads straight from the daily rollup:

![The Analytics tab for Redirector, showing weekly-active-users/all-time-installs/latest-version-adoption stat cards, the per-store weekly actives chart, and the country/language/OS breakdown cards](../../../assets/screenshots/dashboard-analytics.jpg)

- **Active users** — weekly actives (rolling 7 days, the same metric the Chrome Web Store console headlines), one
  line per store, so a review going sideways on one store or a release adopting slowly shows up as that store's line
  diverging from the others. A weekly window also absorbs the natural day-to-day jitter of extension usage — a
  browser that stays closed for a day isn't a lost user.
- **Weekly users by country / language / OS** — top 5 + Other for each, over the same rolling week.
- **Installs** — same-day exact: one bar per day for installs first seen that day, across every store.
- **Version saturation** — daily actives stacked by version, so a release's adoption curve visibly eats the layer
  below it. This is the number to watch before assuming an old version's users are gone.

## How the rest behaves

- **The chart window is fixed and always ends yesterday** — the last day fully rolled up, same convention the store
  consoles themselves use. Days without data still draw as zero, so a new install shows up as a line rising out of a
  flat month, not a floating point.
- **There is no uninstall count, and no "departures" chart.** Nothing runs at the moment of uninstall, so the only
  honest signals are activity and installs: when people leave, the weekly-actives curve drops — that's the churn
  signal. An inferred count ("silent for 30 days") could not be drawn anyway: it is only confirmable 30 days after
  the fact, which leaves the newest month of any chart permanently blank. The per-install records are kept, so
  "of the people who installed in June, how many are still active" stays answerable.
- **Firefox's own toggle is respected automatically.** If someone declines `technicalAndInteraction` at install (or
  turns it off later in `about:addons`), the SDK checks that permission fresh on every ping — no code of yours needs
  to react to it.
- **Nothing here is behavioral.** No URL, no page content, no feature usage — the wire protocol is exactly one event
  (the daily ping), so there's nothing to add and nothing to accidentally over-collect.
