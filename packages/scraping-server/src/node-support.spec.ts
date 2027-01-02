import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'

import {
  isSupportedSqliteNodeVersion,
  SUPPORTED_SQLITE_NODE_RANGE,
} from './node-support'

describe('isSupportedSqliteNodeVersion', () => {
  it.each([
    ['20.19.5', false],
    ['22.0.0', false],
    ['22.13.0', false],
    ['22.13.1', false],
    ['22.19.0', false],
    ['22.19.9', false],
    ['22.20.0', true],
    ['22.24.0', true],
    ['23.0.0', false],
    ['23.11.1', false],
    ['24.0.0', false],
    ['24.10.0', false],
    ['24.10.9', false],
    ['24.11.0', true],
    ['24.24.0', true],
    ['25.0.0', false],
    ['25.9.0', false],
    ['26.0.0', true],
    ['26.5.1', true],
    ['27.0.0', true],
  ])('treats Node.js %s as supported: %s', (version, supported) => {
    expect(isSupportedSqliteNodeVersion(version)).toBe(supported)
  })

  it('declares the same range as engines.node', async () => {
    const manifest = JSON.parse(
      await readFile(new URL('../package.json', import.meta.url), 'utf8')
    ) as { engines: { node: string } }
    expect(manifest.engines.node).toBe(SUPPORTED_SQLITE_NODE_RANGE)
  })
})
