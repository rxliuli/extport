import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SUPPORTED_APPLE_LOCALES } from '../src/safari-i18n'
import {
  patchViewControllerSwift,
  resizeMacWindow,
  resolveAppPaths,
  setupPageCss,
  setupPageHtml,
  setupPageScript,
  writeSetupPage,
} from '../src/safari-setup-page'

describe('setupPageHtml', () => {
  it('names the extension in both platforms’ instructions', () => {
    const html = setupPageHtml('Blocker for Twitter')
    expect(html).toContain('<h1>Blocker for Twitter</h1>')
    expect(html).toContain('platform-mac')
    expect(html).toContain('platform-ios')
    // The iOS path differs from macOS and is the whole reason for this page.
    expect(html).toContain('Apps → Safari → Extensions')
  })

  it('renders valid localized Main.html for all 36 built-in Apple locales', () => {
    for (const locale of SUPPORTED_APPLE_LOCALES) {
      const html = setupPageHtml('Pangu Spacing', { locale })
      expect(html, locale).toContain(`lang="${locale}"`)
      expect(html, locale).toContain('<h1>Pangu Spacing</h1>')
      expect(html, locale).toContain('class="settings-path" data-preferences="')
      expect(html, locale).toContain('class="open-preferences" data-preferences="')
      expect(html, locale).toContain('data-slot="mac-step-1"')
      expect(html, locale).toContain('data-slot="ios-step-4"')
      expect(html, locale).toContain('class="hint"')
      expect(html, locale).not.toContain('{name}')
      expect(html, locale).not.toContain('<b>')
    }
  })

  it('uses Apple official UI terms and RTL direction where required', () => {
    const zhHans = setupPageHtml('Pangu Spacing', { locale: 'zh-Hans' })
    expect(zhHans).toContain('data-settings="Safari 浏览器 → 设置 → 扩展"')
    expect(zhHans).toContain('App → Safari 浏览器 → 扩展')

    const es419 = setupPageHtml('Pangu Spacing', { locale: 'es-419' })
    expect(es419).toContain('data-settings="Safari → Configuración → Extensiones"')
    expect(es419).toContain('<strong>Configuración</strong>')

    const he = setupPageHtml('Pangu Spacing', { locale: 'he' })
    expect(he).toContain('<html lang="he" dir="rtl">')
    expect(he).toContain('יישומים ← Safari ← הרחבות')

    const ar = setupPageHtml('Pangu Spacing', { locale: 'ar' })
    expect(ar).toContain('<html lang="ar" dir="rtl">')
    expect(ar).toContain('التطبيقات ← سفاري ← الملحقات')
  })

  it('escapes a name that would otherwise inject markup', () => {
    const html = setupPageHtml('Tom & Jerry <script>alert(1)</script>')
    expect(html).not.toContain('<script>alert(1)</script>')
    expect(html).toContain('Tom &amp; Jerry &lt;script&gt;')
  })

  it('keeps the CSP, color-scheme meta, and relative asset paths the converter expects', () => {
    const html = setupPageHtml('X')
    expect(html).toContain(`content="default-src 'self'"`)
    expect(html).toContain('<meta name="color-scheme" content="light dark">')
    expect(html).toContain('href="../Style.css"')
    expect(html).toContain('src="../Script.js"')
    expect(html).toContain('src="../Icon.png"')
  })

  it('can pre-seed platform-ios while keeping Script.js enabled', () => {
    const html = setupPageHtml('X', { initialPlatform: 'ios' })
    expect(html).toContain('<body class="platform-ios">')
    expect(html).toContain('src="../Script.js"')
  })
})

describe('setupPageCss', () => {
  it('uses logical properties for RTL and gives the icon a light rounded backing', () => {
    const css = setupPageCss()
    expect(css).toContain('color-scheme: light dark;')
    expect(css).toContain('header img')
    expect(css).toContain('background: #ffffff;')
    expect(css).toContain('text-align: start;')
    expect(css).toContain('padding-inline-start: 1.6em;')
    expect(css).not.toContain('text-align: left;')
    expect(css).not.toContain('padding-left: 1.6em;')
  })
})

describe('setupPageScript', () => {
  const evaluate = (
    script: string,
    opts: {
      userAgent?: string
      maxTouchPoints?: number
      preferredLanguages?: string[]
      initialLang?: string
    } = {},
  ) => {
    const userAgent = opts.userAgent ?? 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)'
    const maxTouchPoints = opts.maxTouchPoints ?? 0
    const classes = new Set<string>()
    const body = {
      classList: {
        add: (c: string) => classes.add(c),
        remove: (c: string) => classes.delete(c),
        toggle: (c: string, on: boolean) => (on ? classes.add(c) : classes.delete(c)),
      },
      get className() {
        return [...classes].join(' ')
      },
    }
    const documentElement = {
      lang: opts.initialLang ?? 'en',
      dir: '',
      removeAttribute(attr: string) {
        if (attr === 'dir') this.dir = ''
      },
    }
    const h1 = { textContent: 'Default Ext' }
    const settingsPath = {
      textContent: 'Safari → Settings → Extensions',
      dataset: { preferences: 'Safari → Preferences → Extensions', settings: 'Safari → Settings → Extensions' },
    }
    const openBtn = {
      textContent: 'Open Safari Settings…',
      dataset: { preferences: 'Open Safari Preferences…', settings: 'Open Safari Settings…' },
      addEventListener: () => {},
    }
    const document = {
      body,
      documentElement,
      createElement: (tag: string) => ({
        tag,
        textContent: '',
        className: '',
        dataset: {} as Record<string, string>,
        appendChild: () => {},
      }),
      createTextNode: (text: string) => ({ text }),
      querySelectorAll: (sel: string) => (sel === '.settings-path' ? [settingsPath] : []),
      querySelector: (sel: string) => {
        if (sel === 'header h1') return h1
        if (sel === 'button.open-preferences') return openBtn
        return null
      },
    }
    const win = { __PREFERRED_LANGUAGES__: opts.preferredLanguages }
    const fn = new Function('window', 'document', 'navigator', 'webkit', `${script}; return show`)
    return {
      show: fn(win, document, { userAgent, maxTouchPoints, languages: ['en-US'], language: 'en-US' }, {}) as (
        ...args: unknown[]
      ) => void,
      classes,
      documentElement,
      h1,
      settingsPath,
      openBtn,
    }
  }

  it('embeds all 36 built-in locales without innerHTML', () => {
    const script = setupPageScript({ defaultName: 'Pangu Spacing', localizedNames: { 'zh-Hans': '盘古之白' } })
    expect(script).toContain('window.__PREFERRED_LANGUAGES__')
    expect(script).toContain('applyGuideLocale')
    expect(script).not.toContain('innerHTML')
    for (const locale of SUPPORTED_APPLE_LOCALES) {
      expect(script, locale).toContain(`"${locale}":`)
    }
  })

  it('applies runtime locale and localized display name from window.__PREFERRED_LANGUAGES__', () => {
    const script = setupPageScript({
      defaultName: 'Pangu Spacing',
      localizedNames: { en: 'Pangu Spacing', 'zh-Hans': '盘古之白' },
    })
    const { documentElement, h1, openBtn } = evaluate(script, {
      preferredLanguages: ['zh-Hans-CN', 'en-US'],
      initialLang: 'en',
    })
    expect(documentElement.lang).toBe('zh-Hans')
    expect(h1.textContent).toBe('盘古之白')
    expect(openBtn.textContent).toBe('打开 Safari 浏览器设置…')
  })

  it('falls back to defaultName when runtime locale is outside extension _locales (e.g. Arabic RTL)', () => {
    const script = setupPageScript({
      defaultName: 'Pangu Spacing',
      localizedNames: { en: 'Pangu Spacing', 'zh-Hans': '盘古之白' },
    })
    const { documentElement, h1 } = evaluate(script, {
      preferredLanguages: ['ar-SA'],
      initialLang: 'en',
    })
    expect(documentElement.lang).toBe('ar')
    expect(documentElement.dir).toBe('rtl')
    expect(h1.textContent).toBe('Pangu Spacing')
  })

  it('switches macOS 12 Preferences vs macOS 13+ Settings wording via show()', () => {
    const { show, settingsPath, openBtn } = evaluate(setupPageScript())
    show('mac', true, false)
    expect(settingsPath.textContent).toBe('Safari → Preferences → Extensions')
    expect(openBtn.textContent).toBe('Open Safari Preferences…')
    show('mac', true, true)
    expect(settingsPath.textContent).toBe('Safari → Settings → Extensions')
    expect(openBtn.textContent).toBe('Open Safari Settings…')
  })

  it('reads the three-argument form a macOS/iOS project uses', () => {
    const { show, classes } = evaluate(setupPageScript())
    show('mac', true, true)
    expect(classes).toContain('platform-mac')
    expect(classes).toContain('state-on')
  })

  it('reads the two-argument form a single-platform project uses', () => {
    const { show, classes } = evaluate(setupPageScript())
    show(false, true)
    expect(classes).toContain('platform-mac')
    expect(classes).toContain('state-off')
  })

  it('shows iOS content with no extension state (iOS cannot query it)', () => {
    const { show, classes } = evaluate(setupPageScript())
    show('ios')
    expect(classes).toContain('platform-ios')
    expect(classes).not.toContain('platform-mac')
    expect(classes).not.toContain('state-on')
    expect(classes).not.toContain('state-off')
  })

  it('detects iPadOS desktop-mode user agent as iOS via maxTouchPoints', () => {
    const { classes } = evaluate(setupPageScript(), {
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
      maxTouchPoints: 5,
    })
    expect(classes).toContain('platform-ios')
    expect(classes).not.toContain('platform-mac')
  })

  it('picks a platform on its own when native never calls show()', () => {
    const { classes } = evaluate(setupPageScript())
    expect(classes).toContain('platform-mac')
    expect(classes).not.toContain('state-on')
    expect(classes).not.toContain('state-off')
  })

  it('falls back to iOS on an iOS user agent', () => {
    const { classes } = evaluate(setupPageScript(), {
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)',
    })
    expect(classes).toContain('platform-ios')
    expect(classes).not.toContain('platform-mac')
  })

  it('lets a later native show() refine the state it seeded', () => {
    const { show, classes } = evaluate(setupPageScript())
    expect(classes).toContain('platform-mac')
    show(true, true)
    expect(classes).toContain('platform-mac')
    expect(classes).toContain('state-on')
  })
})

describe('patchViewControllerSwift', () => {
  it('injects Locale.preferredLanguages before loadFileURL idempotently across all templates', () => {
    const iosOnly = [
      '        self.webView.navigationDelegate = self',
      '        self.webView.scrollView.isScrollEnabled = false',
      '        self.webView.loadFileURL(Bundle.main.url(forResource: "Main", withExtension: "html")!, allowingReadAccessTo: Bundle.main.resourceURL!)',
    ].join('\n')

    const patched = patchViewControllerSwift(iosOnly)
    expect(patched).toContain('window.__PREFERRED_LANGUAGES__')
    expect(patched).toContain('Locale.preferredLanguages')
    expect(patched).toContain('injectionTime: .atDocumentStart')
    expect(patched.indexOf('__PREFERRED_LANGUAGES__')).toBeLessThan(patched.indexOf('loadFileURL('))
    expect(patchViewControllerSwift(patched)).toBe(patched)
  })

  it('returns source unchanged when the loadFileURL anchor is absent', () => {
    const custom = 'class ViewController {}'
    expect(patchViewControllerSwift(custom)).toBe(custom)
  })
})

describe('resizeMacWindow', () => {
  it('grows every height the converter wrote at the placeholder size', () => {
    const storyboard = '<rect key="contentRect" height="325"/><rect key="frame" height="325"/>'
    expect(resizeMacWindow(storyboard)).toBe('<rect key="contentRect" height="480"/><rect key="frame" height="480"/>')
  })

  it('leaves other heights alone', () => {
    expect(resizeMacWindow('<rect height="1027"/>')).toBe('<rect height="1027"/>')
  })
})

describe('resolveAppPaths / writeSetupPage', () => {
  let root: string
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'extport-setup-page-'))
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('finds the grouped layout a macOS+iOS conversion produces', async () => {
    await mkdir(join(root, 'Shared (App)', 'Resources', 'Base.lproj'), { recursive: true })
    const paths = await resolveAppPaths(root, 'My Ext')
    expect(paths?.app).toBe(join(root, 'Shared (App)'))
    expect(paths?.resources).toBe(join(root, 'Shared (App)', 'Resources'))
    expect(paths?.macStoryboard).toBe(join(root, 'macOS (App)', 'Base.lproj', 'Main.storyboard'))
  })

  it('finds the flat layout a single-platform conversion produces', async () => {
    await mkdir(join(root, 'My Ext', 'Resources', 'Base.lproj'), { recursive: true })
    const paths = await resolveAppPaths(root, 'My Ext')
    expect(paths?.app).toBe(join(root, 'My Ext'))
    expect(paths?.resources).toBe(join(root, 'My Ext', 'Resources'))
    expect(paths?.macStoryboard).toBe(join(root, 'My Ext', 'Base.lproj', 'Main.storyboard'))
  })

  it('reports failure instead of throwing when neither layout is present', async () => {
    expect(await resolveAppPaths(root, 'My Ext')).toBeUndefined()
    expect(await writeSetupPage({ projectName: 'My Ext', projectRoot: root })).toBe(false)
  })

  it('writes localized Main.html, InfoPlist.strings, Style.css, Script.js, patches ViewController.swift, and resizes storyboard', async () => {
    await mkdir(join(root, 'Shared (App)', 'Resources', 'Base.lproj'), { recursive: true })
    await mkdir(join(root, 'macOS (App)', 'Base.lproj'), { recursive: true })
    const storyboard = join(root, 'macOS (App)', 'Base.lproj', 'Main.storyboard')
    await writeFile(storyboard, '<rect key="contentRect" height="325"/>')
    const vcPath = join(root, 'Shared (App)', 'ViewController.swift')
    await writeFile(vcPath, '        self.webView.loadFileURL(url, allowingReadAccessTo: root)\n')

    expect(
      await writeSetupPage({
        projectName: 'My Ext',
        projectRoot: root,
        locales: ['en', 'zh-Hans'],
        localizedNames: { en: 'My Ext', 'zh-Hans': '我的扩展' },
      }),
    ).toBe(true)

    expect(await readFile(join(root, 'Shared (App)', 'Resources', 'Base.lproj', 'Main.html'), 'utf-8')).toContain(
      '<h1>My Ext</h1>',
    )
    const zhHtml = await readFile(join(root, 'Shared (App)', 'Resources', 'zh-Hans.lproj', 'Main.html'), 'utf-8')
    expect(zhHtml).toContain('<html lang="zh-Hans">')
    expect(zhHtml).toContain('<h1>我的扩展</h1>')

    const zhStrings = await readFile(
      join(root, 'Shared (App)', 'Resources', 'zh-Hans.lproj', 'InfoPlist.strings'),
      'utf-8',
    )
    expect(zhStrings).toContain('"CFBundleDisplayName" = "我的扩展";')

    expect(await readFile(join(root, 'Shared (App)', 'Resources', 'Style.css'), 'utf-8')).toContain(
      'text-align: start;',
    )
    const script = await readFile(join(root, 'Shared (App)', 'Resources', 'Script.js'), 'utf-8')
    expect(script).toContain('function show(')
    expect(script).toContain('"zh-Hans":"我的扩展"')
    expect(await readFile(vcPath, 'utf-8')).toContain('window.__PREFERRED_LANGUAGES__')
    expect(await readFile(storyboard, 'utf-8')).toContain('height="480"')
  })

  it('writes Script.js and pre-seeds platform-ios for an iOS-only project so 36-language guide works uniformly', async () => {
    await mkdir(join(root, 'My Ext', 'Resources', 'Base.lproj'), { recursive: true })
    const vcPath = join(root, 'My Ext', 'ViewController.swift')
    await writeFile(vcPath, '        self.webView.loadFileURL(url, allowingReadAccessTo: root)\n')

    expect(
      await writeSetupPage({
        projectName: 'My Ext',
        projectRoot: root,
        projectType: 'ios',
        locales: ['en', 'ja'],
      }),
    ).toBe(true)

    const html = await readFile(join(root, 'My Ext', 'Resources', 'Base.lproj', 'Main.html'), 'utf-8')
    expect(html).toContain('<body class="platform-ios">')
    expect(html).toContain('src="../Script.js"')
    expect(await readFile(join(root, 'My Ext', 'Resources', 'Script.js'), 'utf-8')).toContain('applyGuideLocale')
    expect(await readFile(join(root, 'My Ext', 'Resources', 'ja.lproj', 'Main.html'), 'utf-8')).toContain(
      '<html lang="ja">',
    )
    expect(await readFile(vcPath, 'utf-8')).toContain('Locale.preferredLanguages')
  })
})
