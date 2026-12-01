import fs from 'node:fs/promises'
import path from 'node:path'
import { ES_419_REGIONS, SETUP_GUIDE_COPY, formatInfoPlistStrings, type AppleLocale } from './safari-i18n'

/**
 * The host app `safari-web-extension-converter` generates is a dead end for
 * users: an icon and one sentence telling them to go turn the extension on,
 * with no indication of where. On iOS the path is four levels deep in
 * Settings and essentially undiscoverable. These replace the generated
 * Main.html/Style.css/Script.js with a localized, platform-aware setup guide.
 *
 * Everything is derived from the extension's manifest and `_locales` — there
 * is nothing to configure. A project that wants something else can overwrite
 * these files from its own `build:done` hook; extport doesn't need a knob for
 * that.
 */

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ESCAPES[c]!)
}

function renderRichTemplateToHtml(template: string, displayName: string): string {
  return template
    .split(/(<b>.*?<\/b>)/g)
    .map((part) => {
      if (part.startsWith('<b>') && part.endsWith('</b>')) {
        return `<strong>${escapeHtml(part.slice(3, -4).replaceAll('{name}', displayName))}</strong>`
      }
      return escapeHtml(part.replaceAll('{name}', displayName))
    })
    .join('')
}

export interface SetupPageHtmlOptions {
  /** Locale for static HTML copy (default: `'en'`). */
  locale?: AppleLocale
  /** Pre-seed the platform class on `<body>` (e.g. `'ios'` for `--ios-only`). */
  initialPlatform?: 'ios' | 'mac'
  /** Whether to reference `../Script.js` (default: true). */
  includeScript?: boolean
}

export function setupPageHtml(displayName: string, options: SetupPageHtmlOptions = {}): string {
  const locale = options.locale ?? 'en'
  const copy = SETUP_GUIDE_COPY[locale]
  const name = escapeHtml(displayName)
  const dirAttr = copy.dir ? ` dir="${copy.dir}"` : ''
  const includeScript = options.includeScript ?? true
  const scriptTag = includeScript ? '\n    <script src="../Script.js" defer></script>' : ''
  const bodyTag = options.initialPlatform ? `<body class="platform-${options.initialPlatform}">` : '<body>'

  return `<!DOCTYPE html>
<html lang="${copy.lang}"${dirAttr}>
<head>
    <meta http-equiv="Content-Type" content="text/html; charset=utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'self'">
    <meta name="viewport" content="width=device-width, initial-scale=1, user-scalable=no">
    <meta name="color-scheme" content="light dark">
    <link rel="stylesheet" href="../Style.css">${scriptTag}
</head>
${bodyTag}
    <header>
        <img src="../Icon.png" width="96" height="96" alt="${escapeHtml(copy.iconAlt.replaceAll('{name}', displayName))}">
        <h1>${name}</h1>
    </header>

    <section class="status platform-mac">
        <p class="state-on badge on">${escapeHtml(copy.statusEnabled)}</p>
        <p class="state-off badge off">${escapeHtml(copy.statusDisabled)}</p>
    </section>

    <section class="steps platform-mac">
        <h2>${escapeHtml(copy.heading)}</h2>
        <ol>
            <li data-slot="mac-step-1">${renderRichTemplateToHtml(copy.macStepOpenSafari, displayName)}</li>
            <li data-slot="mac-step-2">${escapeHtml(copy.macStepSettingsPathPrefix)}<strong class="settings-path" data-preferences="${escapeHtml(copy.macPreferencesPath)}" data-settings="${escapeHtml(copy.macSettingsPath)}">${escapeHtml(copy.macSettingsPath)}</strong>${escapeHtml(copy.macStepSettingsPathSuffix)}</li>
            <li data-slot="mac-step-3">${renderRichTemplateToHtml(copy.macStepEnable, displayName)}</li>
            <li data-slot="mac-step-4">${renderRichTemplateToHtml(copy.macStepAllow, displayName)}</li>
        </ol>
        <button class="open-preferences" data-preferences="${escapeHtml(copy.macOpenPreferences)}" data-settings="${escapeHtml(copy.macOpenSettings)}">${escapeHtml(copy.macOpenSettings)}</button>
    </section>

    <section class="steps platform-ios">
        <h2>${escapeHtml(copy.heading)}</h2>
        <ol>
            <li data-slot="ios-step-1">${renderRichTemplateToHtml(copy.iosStepOpenSettings, displayName)}</li>
            <li data-slot="ios-step-2">${renderRichTemplateToHtml(copy.iosStepNavigate, displayName)}</li>
            <li data-slot="ios-step-3">${renderRichTemplateToHtml(copy.iosStepEnable, displayName)}</li>
            <li data-slot="ios-step-4">${renderRichTemplateToHtml(copy.iosStepAllow, displayName)}</li>
        </ol>
        <p class="hint">${escapeHtml(copy.iosHint.replaceAll('{name}', displayName))}</p>
    </section>
</body>
</html>
`
}

export function setupPageCss(): string {
  return `* {
    -webkit-user-select: none;
    -webkit-user-drag: none;
    cursor: default;
}

:root {
    color-scheme: light dark;
    --spacing: 20px;
    --accent: #007aff;
    --badge-bg: #f2f2f7;
    --text-secondary: #8e8e93;
    --green: #34c759;
    --red: #ff3b30;
}

@media (prefers-color-scheme: dark) {
    :root {
        --badge-bg: #2c2c2e;
        --text-secondary: #98989d;
    }
}

html {
    height: 100%;
}

body {
    display: flex;
    align-items: center;
    justify-content: center;
    flex-direction: column;
    gap: var(--spacing);
    margin: 0 calc(var(--spacing) * 2);
    height: 100%;
    font: -apple-system-short-body;
    text-align: center;
    /* Scroll rather than clip: the window is sized for the standard guide,
       but a long extension name or verbose localization can still push past it. */
    overflow-y: auto;
}

/* Until a platform is known, show neither platform's content. */
body:not(.platform-mac, .platform-ios) :is(.platform-mac, .platform-ios) {
    display: none;
}
body.platform-mac .platform-ios { display: none; }
body.platform-ios .platform-mac { display: none; }

/* Until the state is actually known the badge is absent, not pending. A
   single-platform project's ViewController gives up silently when the
   extension-state lookup fails, so a "checking…" placeholder would sit there
   forever and read as a hang. */
body:not(.state-on, .state-off) .status {
    display: none;
}
body.state-on .state-off { display: none; }
body.state-off .state-on { display: none; }

header {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 8px;
}

header img {
    border-radius: 22px;
    background: #ffffff;
    object-fit: contain;
}

h1 {
    font-size: 1.4em;
    font-weight: 600;
    margin: 0;
}

.status {
    margin: 0;
}

.badge {
    display: inline-block;
    margin: 0;
    padding: 4px 14px;
    border-radius: 12px;
    font-size: 0.85em;
    font-weight: 500;
    background: var(--badge-bg);
}
.badge.on { color: var(--green); }
.badge.off { color: var(--red); }

.steps {
    text-align: start;
    width: 100%;
    max-width: 360px;
}

.steps h2 {
    font-size: 1em;
    font-weight: 600;
    margin: 0 0 8px;
    text-align: center;
}

.steps ol {
    margin: 0;
    padding-inline-start: 1.6em;
}

.steps li {
    margin-bottom: 6px;
    line-height: 1.4;
}

.steps li:last-child {
    margin-bottom: 0;
}

button {
    display: block;
    width: 100%;
    margin-top: 14px;
    padding: 10px 20px;
    font-size: 0.95em;
    font-weight: 500;
    color: white;
    background: var(--accent);
    border: none;
    border-radius: 10px;
    cursor: pointer;
}

button:active {
    opacity: 0.7;
}

.hint {
    margin-top: 12px;
    margin-bottom: 0;
    font-size: 0.85em;
    color: var(--text-secondary);
    text-align: center;
}
`
}

export interface SetupPageScriptOptions {
  /** Default extension display name used when a runtime locale has no dedicated localized name. */
  defaultName?: string
  /** Localized extension display names keyed by Apple locale. */
  localizedNames?: Partial<Record<AppleLocale, string>>
}

export function setupPageScript(options: SetupPageScriptOptions = {}): string {
  const catalogJson = JSON.stringify(SETUP_GUIDE_COPY)
  const es419Json = JSON.stringify([...ES_419_REGIONS])
  const defaultNameJson = JSON.stringify(options.defaultName ?? '')
  const localizedNamesJson = JSON.stringify(options.localizedNames ?? {})

  return `var GUIDE_COPY = ${catalogJson};
var SUPPORTED_LOCALES = Object.keys(GUIDE_COPY);
var ES_419_REGIONS = ${es419Json};
var DEFAULT_NAME = ${defaultNameJson};
var LOCALIZED_NAMES = ${localizedNamesJson};

function resolveGuideLocale(preferredLanguages) {
    for (var i = 0; i < preferredLanguages.length; i++) {
        var raw = preferredLanguages[i];
        if (!raw) continue;
        var lower = String(raw).replace(/_/g, '-').toLowerCase();
        for (var j = 0; j < SUPPORTED_LOCALES.length; j++) {
            if (SUPPORTED_LOCALES[j].toLowerCase() === lower) return SUPPORTED_LOCALES[j];
        }
        var parts = lower.split('-');
        var lang = parts[0];
        if (lang === 'zh') {
            if (parts.indexOf('hant') !== -1 || parts.indexOf('tw') !== -1 || parts.indexOf('hk') !== -1 || parts.indexOf('mo') !== -1) {
                return 'zh-Hant';
            }
            return 'zh-Hans';
        }
        if (lang === 'es') {
            return parts[1] && ES_419_REGIONS.indexOf(parts[1]) !== -1 ? 'es-419' : 'es';
        }
        if (lang === 'pt') {
            return parts[1] === 'pt' ? 'pt-PT' : 'pt-BR';
        }
        if (lang === 'no' || lang === 'nn') return 'nb';
        if (lang === 'iw') return 'he';
        if (lang === 'in') return 'id';
        if (GUIDE_COPY[lang]) return lang;
    }
    return 'en';
}

function setRichText(el, template, name) {
    if (!el) return;
    el.textContent = '';
    var parts = template.split(/(<b>.*?<\\/b>)/g);
    for (var i = 0; i < parts.length; i++) {
        var part = parts[i];
        if (!part) continue;
        if (part.indexOf('<b>') === 0 && part.slice(-4) === '</b>') {
            var strong = document.createElement('strong');
            strong.textContent = part.slice(3, -4).split('{name}').join(name);
            el.appendChild(strong);
        } else {
            el.appendChild(document.createTextNode(part.split('{name}').join(name)));
        }
    }
}

function applyGuideLocale(locale) {
    var copy = GUIDE_COPY[locale];
    if (!copy) return;
    if (document.documentElement) {
        document.documentElement.lang = copy.lang;
        if (copy.dir) document.documentElement.dir = copy.dir;
        else if (typeof document.documentElement.removeAttribute === 'function') {
            document.documentElement.removeAttribute('dir');
        }
    }

    var h1 = document.querySelector('header h1');
    var name = LOCALIZED_NAMES[locale] || DEFAULT_NAME || (h1 ? h1.textContent : '');
    if (h1 && name) h1.textContent = name;
    var img = document.querySelector('header img');
    if (img) img.alt = copy.iconAlt.split('{name}').join(name);

    var stateOn = document.querySelector('.status .state-on');
    if (stateOn) stateOn.textContent = copy.statusEnabled;
    var stateOff = document.querySelector('.status .state-off');
    if (stateOff) stateOff.textContent = copy.statusDisabled;

    var headings = document.querySelectorAll('.steps h2');
    for (var i = 0; i < headings.length; i++) headings[i].textContent = copy.heading;

    setRichText(document.querySelector('[data-slot="mac-step-1"]'), copy.macStepOpenSafari, name);
    var macStep2 = document.querySelector('[data-slot="mac-step-2"]');
    if (macStep2) {
        macStep2.textContent = '';
        if (copy.macStepSettingsPathPrefix) macStep2.appendChild(document.createTextNode(copy.macStepSettingsPathPrefix));
        var strongPath = document.createElement('strong');
        strongPath.className = 'settings-path';
        strongPath.dataset.preferences = copy.macPreferencesPath;
        strongPath.dataset.settings = copy.macSettingsPath;
        strongPath.textContent = copy.macSettingsPath;
        macStep2.appendChild(strongPath);
        if (copy.macStepSettingsPathSuffix) macStep2.appendChild(document.createTextNode(copy.macStepSettingsPathSuffix));
    }
    setRichText(document.querySelector('[data-slot="mac-step-3"]'), copy.macStepEnable, name);
    setRichText(document.querySelector('[data-slot="mac-step-4"]'), copy.macStepAllow, name);

    var button = document.querySelector('button.open-preferences');
    if (button) {
        button.dataset.preferences = copy.macOpenPreferences;
        button.dataset.settings = copy.macOpenSettings;
        button.textContent = copy.macOpenSettings;
    }

    setRichText(document.querySelector('[data-slot="ios-step-1"]'), copy.iosStepOpenSettings, name);
    setRichText(document.querySelector('[data-slot="ios-step-2"]'), copy.iosStepNavigate, name);
    setRichText(document.querySelector('[data-slot="ios-step-3"]'), copy.iosStepEnable, name);
    setRichText(document.querySelector('[data-slot="ios-step-4"]'), copy.iosStepAllow, name);

    var hint = document.querySelector('.steps .hint');
    if (hint) hint.textContent = copy.iosHint.split('{name}').join(name);
}

// Prefer Locale.preferredLanguages injected by ViewController.swift (which reflects
// both the device language and any iOS Per-App Language override). When the matched
// built-in guide differs from the static .lproj HTML loaded by NSBundle, rewrite the
// guide before show() reveals it.
var preferredLanguages =
    typeof window !== 'undefined' && Array.isArray(window.__PREFERRED_LANGUAGES__) && window.__PREFERRED_LANGUAGES__.length > 0
        ? window.__PREFERRED_LANGUAGES__
        : (typeof navigator !== 'undefined' && Array.isArray(navigator.languages) && navigator.languages.length > 0
            ? navigator.languages
            : (typeof navigator !== 'undefined' && navigator.language ? [navigator.language] : []));
if (preferredLanguages.length > 0) {
    var matchedLocale = resolveGuideLocale(preferredLanguages);
    var currentLang = document.documentElement ? document.documentElement.lang : '';
    if (matchedLocale !== currentLang) {
        applyGuideLocale(matchedLocale);
    }
}

// The generated ViewController calls show() with a different signature
// depending on how the project was converted: a macOS/iOS project passes the
// platform first, a single-platform project omits it. Sniff rather than
// require a matching ViewController, so this file works with any layout the
// converter produces.
function show(a, b, c) {
    var hasPlatform = typeof a === 'string';
    var platform = hasPlatform ? a : 'mac';
    var enabled = hasPlatform ? b : a;
    var useSettingsInsteadOfPreferences = hasPlatform ? c : b;

    document.body.classList.toggle('platform-mac', platform === 'mac');
    document.body.classList.toggle('platform-ios', platform === 'ios');

    // "Preferences" was renamed to "Settings" in macOS 13. Each localized
    // Main.html (or applyGuideLocale) carries both wordings in data-* so this
    // stays locale-agnostic and defaults to macOS 13+ "Settings".
    if (typeof useSettingsInsteadOfPreferences === 'boolean') {
        var key = useSettingsInsteadOfPreferences ? 'settings' : 'preferences';
        var paths = document.querySelectorAll('.settings-path');
        for (var i = 0; i < paths.length; i++) {
            if (paths[i].dataset && paths[i].dataset[key]) paths[i].textContent = paths[i].dataset[key];
        }
        var button = document.querySelector('button.open-preferences');
        if (button && button.dataset && button.dataset[key]) button.textContent = button.dataset[key];
    }

    if (typeof enabled === 'boolean') {
        document.body.classList.toggle('state-on', enabled);
        document.body.classList.toggle('state-off', !enabled);
    } else {
        document.body.classList.remove('state-on');
        document.body.classList.remove('state-off');
    }
}

function openPreferences() {
    webkit.messageHandlers.controller.postMessage('open-preferences');
}

var openButton = document.querySelector('button.open-preferences');
if (openButton) openButton.addEventListener('click', openPreferences);

// A single-platform project's generated ViewController only calls show() if
// the extension-state lookup succeeds — it bails out on error without telling
// the page anything. Since the instructions are hidden until a platform is
// known, that left the window showing nothing but the icon. Seed the platform
// here so content always renders; a later show() from native still refines it.
if (!/platform-(mac|ios)/.test(document.body.className)) {
    var isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
        (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
    show(isIOS ? 'ios' : 'mac');
}
`
}

/**
 * Injects `Locale.preferredLanguages` into the WKWebView at `.atDocumentStart`
 * so the setup guide follows the device language across all 36 built-in Apple
 * locales even when the app bundle only declares the extension's `_locales`
 * (keeping App Store language metadata and iOS Per-App Language settings honest).
 *
 * Anchors before `self.webView.loadFileURL(` so it works uniformly across
 * `both`, `--macos-only`, and `--ios-only` converter templates.
 */
export function patchViewControllerSwift(source: string): string {
  if (source.includes('__PREFERRED_LANGUAGES__')) return source
  const match = source.match(/^([ \t]*)self\.webView\.loadFileURL\(/m)
  if (!match) return source
  const indent = match[1]!
  const injection = [
    `${indent}if let preferredLanguagesJSON = try? JSONSerialization.data(withJSONObject: Locale.preferredLanguages),`,
    `${indent}   let preferredLanguages = String(data: preferredLanguagesJSON, encoding: .utf8) {`,
    `${indent}    let script = WKUserScript(source: "window.__PREFERRED_LANGUAGES__ = \\(preferredLanguages);", injectionTime: .atDocumentStart, forMainFrameOnly: true)`,
    `${indent}    self.webView.configuration.userContentController.addUserScript(script)`,
    `${indent}}`,
    '',
    match[0],
  ].join('\n')
  return source.replace(match[0], injection)
}

/**
 * The converter sizes the macOS window for its one-sentence placeholder, which
 * clips the guide. Both the window's contentRect and the view/webview frames
 * carry the same height, so a plain substitution covers all of them.
 */
export function resizeMacWindow(storyboard: string, from = 325, to = 480): string {
  return storyboard.replaceAll(`height="${from}"`, `height="${to}"`)
}

async function exists(target: string): Promise<boolean> {
  return fs
    .access(target)
    .then(() => true)
    .catch(() => false)
}

/**
 * Converting for both platforms groups sources under `Shared (App)`/`macOS
 * (App)`; converting for one platform lays them out flat under the project
 * name. Probe rather than infer from projectType — the layout is the
 * converter's decision, and this stays correct if that changes.
 */
export async function resolveAppPaths(
  projectRoot: string,
  projectName: string,
): Promise<{ app: string; resources: string; macStoryboard: string } | undefined> {
  const candidates = [
    {
      app: path.join(projectRoot, 'Shared (App)'),
      storyboard: path.join(projectRoot, 'macOS (App)', 'Base.lproj', 'Main.storyboard'),
    },
    {
      app: path.join(projectRoot, projectName),
      storyboard: path.join(projectRoot, projectName, 'Base.lproj', 'Main.storyboard'),
    },
  ]
  for (const candidate of candidates) {
    const resources = path.join(candidate.app, 'Resources')
    if (await exists(resources)) return { app: candidate.app, resources, macStoryboard: candidate.storyboard }
  }
  return undefined
}

export interface WriteSetupPageOptions {
  projectName: string
  projectRoot: string
  projectType?: 'macos' | 'ios' | 'both'
  /** Apple `.lproj` locales to write alongside `Base.lproj` (defaults to `['en']`). */
  locales?: readonly AppleLocale[]
  /** Apple development locale used for `Base.lproj/Main.html` fallback (defaults to `'en'`). */
  developmentLocale?: AppleLocale
  /** Per-locale display names when `manifest.name` is localized via `__MSG_*__`. */
  localizedNames?: Partial<Record<AppleLocale, string>>
  /** Default display name when a locale has no explicit localized name (defaults to `projectName`). */
  defaultDisplayName?: string
}

/** Returns false when the expected layout isn't there, so the caller can warn without failing the build. */
export async function writeSetupPage(options: WriteSetupPageOptions): Promise<boolean> {
  const paths = await resolveAppPaths(options.projectRoot, options.projectName)
  if (!paths) return false

  const developmentLocale = options.developmentLocale ?? 'en'
  const locales: readonly AppleLocale[] =
    options.locales && options.locales.length > 0 ? options.locales : [developmentLocale]
  const localizedNames = options.localizedNames ?? {}
  const defaultDisplayName = options.defaultDisplayName ?? options.projectName
  const hasLocalizedNames = Object.keys(localizedNames).length > 0

  // Pre-seed `platform-ios` on `--ios-only` so there's no layout flash, while
  // still including `Script.js` across all three project types for 36-language
  // runtime localization.
  const isIosOnly = options.projectType === 'ios'
  const baseHtmlOptions = isIosOnly ? { initialPlatform: 'ios' as const, includeScript: true } : { includeScript: true }

  const baseDir = path.join(paths.resources, 'Base.lproj')
  await fs.mkdir(baseDir, { recursive: true })
  await fs.writeFile(
    path.join(baseDir, 'Main.html'),
    setupPageHtml(localizedNames[developmentLocale] ?? defaultDisplayName, {
      ...baseHtmlOptions,
      locale: developmentLocale,
    }),
  )

  for (const locale of locales) {
    const localeDir = path.join(paths.resources, `${locale}.lproj`)
    await fs.mkdir(localeDir, { recursive: true })
    const localeDisplayName = localizedNames[locale] ?? defaultDisplayName
    await fs.writeFile(
      path.join(localeDir, 'Main.html'),
      setupPageHtml(localeDisplayName, { ...baseHtmlOptions, locale }),
    )
    if (hasLocalizedNames) {
      await fs.writeFile(path.join(localeDir, 'InfoPlist.strings'), formatInfoPlistStrings(localeDisplayName))
    }
  }

  await fs.writeFile(path.join(paths.resources, 'Style.css'), setupPageCss())
  await fs.writeFile(
    path.join(paths.resources, 'Script.js'),
    setupPageScript({ defaultName: defaultDisplayName, localizedNames }),
  )

  const viewControllerPath = path.join(paths.app, 'ViewController.swift')
  if (await exists(viewControllerPath)) {
    const swift = await fs.readFile(viewControllerPath, 'utf-8')
    await fs.writeFile(viewControllerPath, patchViewControllerSwift(swift))
  }

  // iOS-only projects have no macOS storyboard, and iOS is full-screen anyway.
  if (await exists(paths.macStoryboard)) {
    const storyboard = await fs.readFile(paths.macStoryboard, 'utf-8')
    await fs.writeFile(paths.macStoryboard, resizeMacWindow(storyboard))
  }

  return true
}
