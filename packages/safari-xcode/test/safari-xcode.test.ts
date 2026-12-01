import { describe, expect, it } from 'vitest'
import { parseProjectVersion } from '../src/safari-xcode'

describe('parseProjectVersion', () => {
  it('encodes major/minor/patch into a single integer', () => {
    expect(parseProjectVersion('1.2.3')).toBe(10203)
    expect(parseProjectVersion('0.1.0')).toBe(100)
    expect(parseProjectVersion('0.0.0')).toBe(1)
  })
})
