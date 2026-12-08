import { describe, expect, it } from 'vitest'
import { buildPushUrl, resolvePushContext, resolvePushOptions } from '../src/args'

const env = { EXTPORT_API_KEY: 'sk_live_' + 'a'.repeat(40) }

describe('resolvePushOptions', () => {
  it('resolves a full invocation', () => {
    const options = resolvePushOptions({ file: 'dist.zip', extension: 'my-ext', version: '1.2.3', store: 'chrome' }, env)
    expect(options).toMatchObject({ file: 'dist.zip', extension: 'my-ext', version: '1.2.3', store: 'chrome', apiUrl: 'https://dash.extport.dev' })
  })

  it('prefers raw flags over env for key and url, and strips a trailing slash from the url', () => {
    const options = resolvePushOptions({ file: 'd.zip', extension: 'e', version: '1', apiKey: 'sk_live_x', apiUrl: 'http://localhost:8787/' }, env)
    expect(options.apiKey).toBe('sk_live_x')
    expect(options.apiUrl).toBe('http://localhost:8787')
  })

  it('requires a file for every store other than safari', () => {
    expect(() => resolvePushOptions({ extension: 'e', version: '1', store: 'chrome' }, env)).toThrow(/zip file/)
    expect(() => resolvePushOptions({ extension: 'e', version: '1' }, env)).toThrow(/zip file/)
  })

  it('allows --store safari with no file — the binary already reached ASC out-of-band', () => {
    const options = resolvePushOptions({ extension: 'e', version: '1', store: 'safari' }, env)
    expect(options.file).toBeUndefined()
    expect(options.store).toBe('safari')
  })

  it('requires extension, version (1-4 dot-separated integers), and an api key', () => {
    expect(() => resolvePushOptions({ file: 'd.zip', version: '1' }, env)).toThrow(/--extension/)
    expect(() => resolvePushOptions({ file: 'd.zip', extension: 'e' }, env)).toThrow(/--version/)
    expect(() => resolvePushOptions({ file: 'd.zip', extension: 'e', version: 'v1' }, env)).toThrow(/--version/)
    expect(() => resolvePushOptions({ file: 'd.zip', extension: 'e', version: '1' }, {})).toThrow(/API key/)
  })

  it('accepts --source-zip only alongside --store firefox', () => {
    const options = resolvePushOptions({ file: 'd.zip', extension: 'e', version: '1', store: 'firefox', sourceZip: 'src.zip' }, env)
    expect(options.sourceZip).toBe('src.zip')

    expect(() => resolvePushOptions({ file: 'd.zip', extension: 'e', version: '1', store: 'chrome', sourceZip: 'src.zip' }, env)).toThrow(
      /--source-zip is only valid with --store firefox/,
    )
    expect(() => resolvePushOptions({ file: 'd.zip', extension: 'e', version: '1', sourceZip: 'src.zip' }, env)).toThrow(
      /--source-zip is only valid with --store firefox/,
    )
  })

  it('falls back to defaults (project config / extport login) when a flag and env are both absent', () => {
    const options = resolvePushOptions({ file: 'd.zip', version: '1' }, {}, { extension: 'scrub', apiKey: 'sk_live_from_login', apiUrl: 'https://dash.extport.dev/' })
    expect(options).toMatchObject({ extension: 'scrub', apiKey: 'sk_live_from_login', apiUrl: 'https://dash.extport.dev' })
  })

  it('raw flags beat env, and env beats defaults', () => {
    const options = resolvePushOptions(
      { file: 'd.zip', version: '1', extension: 'flag-ext' },
      { EXTPORT_API_KEY: 'sk_live_env' },
      { extension: 'default-ext', apiKey: 'sk_live_default' },
    )
    expect(options.extension).toBe('flag-ext')
    expect(options.apiKey).toBe('sk_live_env')
  })

  it('takes file and version from defaults (WXT inference) when raw flags omit them', () => {
    const options = resolvePushOptions({ extension: 'e', store: 'chrome' }, env, { file: '.output/e-1.0.0-chrome.zip', version: '1.0.0' })
    expect(options).toMatchObject({ file: '.output/e-1.0.0-chrome.zip', version: '1.0.0' })
  })

  it('prefers a raw flag over an inferred default for file and version', () => {
    const options = resolvePushOptions({ file: 'explicit.zip', version: '2.0.0', extension: 'e', store: 'chrome' }, env, {
      file: '.output/e-1.0.0-chrome.zip',
      version: '1.0.0',
    })
    expect(options).toMatchObject({ file: 'explicit.zip', version: '2.0.0' })
  })
  it('passes safariPlatforms from defaults only when pushing to safari', () => {
    const safari = resolvePushOptions({ extension: 'e', version: '1.0.0', store: 'safari' }, env, {
      safariPlatforms: ['macos'],
    })
    expect(safari.platforms).toEqual(['macos'])

    const chrome = resolvePushOptions({ file: 'd.zip', extension: 'e', version: '1.0.0', store: 'chrome' }, env, {
      safariPlatforms: ['macos'],
    })
    expect(chrome.platforms).toBeUndefined()
  })
})

describe('resolvePushContext', () => {
  it('resolves extension, apiUrl, and apiKey without needing a file or version', () => {
    const ctx = resolvePushContext({ extension: 'e' }, env)
    expect(ctx).toEqual({ extension: 'e', apiUrl: 'https://dash.extport.dev', apiKey: env.EXTPORT_API_KEY })
  })

  it('requires an extension and an api key', () => {
    expect(() => resolvePushContext({}, env)).toThrow(/--extension/)
    expect(() => resolvePushContext({ extension: 'e' }, {})).toThrow(/API key/)
  })

  it('refuses to send a stored apiKey to a different origin unless an explicit key is provided', () => {
    const stored = { extension: 'e', apiKey: 'sk_live_prod', apiUrl: 'https://dash.extport.dev' }
    expect(resolvePushContext({}, {}, stored)).toEqual({ extension: 'e', apiUrl: 'https://dash.extport.dev', apiKey: 'sk_live_prod' })
    expect(resolvePushContext({ apiUrl: 'https://dash.extport.dev:443/' }, {}, stored)).toEqual({
      extension: 'e',
      apiUrl: 'https://dash.extport.dev:443',
      apiKey: 'sk_live_prod',
    })

    expect(() => resolvePushContext({ apiUrl: 'http://127.0.0.1:8787' }, {}, stored)).toThrow(/stored API key belongs to https:\/\/dash\.extport\.dev/)
    expect(() => resolvePushContext({}, { EXTPORT_API_URL: 'http://127.0.0.1:8787' }, stored)).toThrow(
      /stored API key belongs to https:\/\/dash\.extport\.dev/,
    )

    expect(resolvePushContext({ apiUrl: 'http://127.0.0.1:8787', apiKey: 'sk_live_local' }, {}, stored)).toEqual({
      extension: 'e',
      apiUrl: 'http://127.0.0.1:8787',
      apiKey: 'sk_live_local',
    })
  })
})

describe('buildPushUrl', () => {
  it('builds the artifacts endpoint with query params', () => {
    const url = buildPushUrl({
      file: 'd.zip',
      extension: 'my-ext',
      version: '1.2.3',
      store: 'firefox',
      apiUrl: 'https://api.example.com',
      apiKey: 'k',
    })
    expect(url).toBe('https://api.example.com/api/v1/artifacts?extension=my-ext&version=1.2.3&store=firefox')
  })

  it('includes platforms query param for safari when provided', () => {
    const url = buildPushUrl({
      extension: 'my-ext',
      version: '1.2.3',
      store: 'safari',
      platforms: ['macos'],
      apiUrl: 'https://api.example.com',
      apiKey: 'k',
    })
    expect(url).toBe('https://api.example.com/api/v1/artifacts?extension=my-ext&version=1.2.3&store=safari&platforms=macos')
  })
})
