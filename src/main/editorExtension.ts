import { createHash } from 'node:crypto'
import { crc32 } from 'node:zlib'
import manifestSource from '../editor-extension/package.json?raw'
import extensionSource from '../editor-extension/extension.js?raw'
import coreSource from '../editor-extension/core.js?raw'

/**
 * Maestro's own editor extension — review comments sent to Claude — packed into a `.vsix` at
 * runtime, because `--install-extension` takes an id or a `.vsix` and nothing else.
 *
 * The sources are bundled into main as strings, so the packaged app carries them with no extra
 * files. The version is a hash of those sources: any change to them is a new version, and the
 * next code-server start installs it over the old one.
 */

export const EDITOR_EXTENSION_ID = 'maestro.review'

const files: Record<string, string> = {
  'extension.js': extensionSource,
  'core.js': coreSource
}

export const EDITOR_EXTENSION_VERSION = (() => {
  const hash = createHash('sha256')
  hash.update(manifestSource)
  for (const [name, body] of Object.entries(files)) hash.update(name).update(body)
  return `0.0.${parseInt(hash.digest('hex').slice(0, 7), 16)}`
})()

function manifest(): string {
  const parsed = JSON.parse(manifestSource) as Record<string, unknown>
  return JSON.stringify({ ...parsed, version: EDITOR_EXTENSION_VERSION }, null, 2)
}

function vsixManifest(): string {
  return `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="review" Version="${EDITOR_EXTENSION_VERSION}" Publisher="maestro" />
    <DisplayName>Maestro Review</DisplayName>
    <Description xml:space="preserve">Comment on code and send the comments to this session's Claude.</Description>
    <Categories>Other</Categories>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="^1.80.0" />
    </Properties>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code" />
  </Installation>
  <Dependencies />
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
  </Assets>
</PackageManifest>
`
}

const CONTENT_TYPES = `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension=".json" ContentType="application/json" /><Default Extension=".js" ContentType="application/javascript" /><Default Extension=".vsixmanifest" ContentType="text/xml" /></Types>
`

/** A zip with every entry stored uncompressed — a few kilobytes, so deflate would buy nothing. */
function zip(entries: Array<[string, Buffer]>): Buffer {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const [name, data] of entries) {
    const nameBytes = Buffer.from(name, 'utf8')
    const crc = crc32(data)

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4) // version needed
    local.writeUInt16LE(0x0800, 6) // UTF-8 names
    local.writeUInt16LE(0, 8) // stored
    local.writeUInt32LE(0, 10) // time, date
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nameBytes.length, 26)
    local.writeUInt16LE(0, 28)
    locals.push(local, nameBytes, data)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4) // version made by
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(0, 10)
    central.writeUInt32LE(0, 12)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(nameBytes.length, 28)
    // Extra, comment, disk, internal attributes stay zero.
    central.writeUInt32LE(0, 38) // external attributes
    central.writeUInt32LE(offset, 42)
    centrals.push(central, nameBytes)

    offset += local.length + nameBytes.length + data.length
  }
  const directory = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, directory, end])
}

export function editorExtensionVsix(): Buffer {
  const text = (s: string): Buffer => Buffer.from(s, 'utf8')
  return zip([
    ['[Content_Types].xml', text(CONTENT_TYPES)],
    ['extension.vsixmanifest', text(vsixManifest())],
    ['extension/package.json', text(manifest())],
    ...Object.entries(files).map(([name, body]): [string, Buffer] => [`extension/${name}`, text(body)])
  ])
}
