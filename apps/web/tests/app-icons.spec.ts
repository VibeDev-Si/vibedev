/** Committed install icon dimensions and the generator's SVG crop and safe-zone scale. */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  APP_ICON_VARIANTS, ICON_OUTPUT_DIRECTORY, MASKABLE_ARTWORK_SCALE, TILE_SOURCE,
  maskableDocument, roundedDocument, tileDocument,
} from '../scripts/render-app-icons.ts'
import { pngSize } from './png-size.ts'

describe('web install icons', () => {
  it('ships every declared variant at its declared edge', async () => {
    for (const variant of APP_ICON_VARIANTS) {
      expect(pngSize(await readFile(join(ICON_OUTPUT_DIRECTORY, variant.file))))
        .toEqual([variant.size, variant.size])
    }
  })

  it('squares the tile corners and scales only the maskable artwork', async () => {
    const source = await readFile(TILE_SOURCE, 'utf8')
    const tile = tileDocument(source)
    const maskable = maskableDocument(source)
    expect(tile).toContain('viewBox="0 0 1024 1024"')
    expect(tile).not.toContain('rx="265.225"')
    expect(tile).toContain('<rect x="0" y="0" width="1024" height="1024" fill="#0a0c14"/>')
    expect(tile).not.toContain(`scale(${MASKABLE_ARTWORK_SCALE})`)
    expect(tile).toContain('<g id="tray-glyph">')
    expect(tile).toContain(source.match(/<path\b[^>]*>/u)![0])
    expect(maskable).toContain(`transform="translate(512 512) scale(${MASKABLE_ARTWORK_SCALE}) translate(-512 -512)"`)
  })

  it('keeps the rounded corners of the VibeDev tile and its unscaled artwork for the generic icons', async () => {
    const source = await readFile(TILE_SOURCE, 'utf8')
    const rounded = roundedDocument(source)
    const macos = await readFile(new URL('../../desktop/resources/icon-macos.svg', import.meta.url), 'utf8')
    expect(rounded).toContain('viewBox="0 0 1024 1024"')
    expect(rounded).toContain('<rect x="0" y="0" width="1024" height="1024" rx="265.225" fill="#0a0c14"/>')
    expect(rounded).not.toContain(`scale(${MASKABLE_ARTWORK_SCALE})`)
    expect(rounded).toContain('<g id="tray-glyph">')
    expect(rounded).toContain(source.match(/<path\b[^>]*>/u)![0])
    // The macOS tile (824 units) carries the same corner ratio as the full-bleed tile.
    const [, edge, rx] = macos.match(/<rect\b[^>]*\bwidth="(\d+(?:\.\d+)?)"[^>]*\brx="(\d+(?:\.\d+)?)"[^>]*fill="#0a0c14"/u)!
    expect(Number(rx) / Number(edge)).toBeCloseTo(265.225 / 1024, 3)
  })
  it('rejects non-PNG bytes and incomplete image headers', () => {
    expect(() => pngSize(Buffer.from('<svg/>'))).toThrow(/PNG IHDR/)
    expect(() => pngSize(Buffer.alloc(33))).toThrow(/PNG IHDR/)
  })

  it('fails loudly on a source without the tile it transforms', () => {
    expect(() => tileDocument('')).toThrow(/no root element/)
    expect(() => tileDocument('<svg></svg>')).toThrow(/no rounded tile background/)
    expect(() => maskableDocument('<svg><rect x="0" y="0" width="1024" height="1024" rx="265.225" fill="#0a0c14"/></svg>'))
      .toThrow(/no artwork group/)
  })
})
