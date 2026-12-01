import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { convertExtensionToXcodeProject, parseProjectVersion } from '../src/safari-xcode'

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('parseProjectVersion', () => {
  it('encodes major/minor/patch into a single integer', () => {
    expect(parseProjectVersion('1.2.3')).toBe(10203)
    expect(parseProjectVersion('0.1.0')).toBe(100)
    expect(parseProjectVersion('0.0.0')).toBe(1)
  })
})

describe('convertExtensionToXcodeProject', () => {
  it('fails fast before invoking xcrun when the resolved iOS app name contains forbidden CFBundleExecutable characters', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'extport-safari-xcode-validate-'))
    tempDirs.push(dir)
    const src = path.join(dir, 'dist')
    await mkdir(path.join(src, '_locales', 'en'), { recursive: true })
    await writeFile(
      path.join(src, 'manifest.json'),
      JSON.stringify({ name: '__MSG_extension_name__', default_locale: 'en' }),
    )
    await writeFile(
      path.join(src, '_locales', 'en', 'messages.json'),
      JSON.stringify({ extension_name: { message: 'Pangu Spacing (Unofficial)' } }),
    )

    await expect(
      convertExtensionToXcodeProject({
        sourceDir: src,
        outputDir: path.join(dir, 'out'),
        projectName: '__MSG_extension_name__',
        version: '0.0.4',
        appCategory: 'public.app-category.productivity',
        bundleIdentifier: 'com.example.pangu',
        projectType: 'both',
        openProject: false,
      }),
    ).rejects.toThrow(/CFBundleExecutable.*\( \)/)
  })
})
