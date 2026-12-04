export const MAX_AUDIO_BYTES = 50 * 1024 * 1024

export class AudioValidationError extends Error {
  readonly code: string
  readonly status: number

  constructor(message: string, code = 'INVALID_AUDIO', status = 422) {
    super(message)
    this.code = code
    this.status = status
  }
}

export interface ValidatedAudioInfo {
  mimeType: string
  ext: string
  durationMs: number
  sampleRate: number | null
  channels: number | null
}

function parseWavMetadata(buf: Uint8Array): { durationMs: number; sampleRate: number; channels: number } | null {
  if (buf.length < 44) return null
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)

  let offset = 12
  let sampleRate = 0
  let channels = 0
  let byteRate = 0
  let dataSize = 0

  while (offset + 8 <= buf.length) {
    const chunkId = String.fromCharCode(buf[offset], buf[offset + 1], buf[offset + 2], buf[offset + 3])
    const chunkSize = view.getUint32(offset + 4, true)
    const bodyStart = offset + 8

    if (chunkId === 'fmt ' && chunkSize >= 16 && bodyStart + 16 <= buf.length) {
      channels = view.getUint16(bodyStart + 2, true)
      sampleRate = view.getUint32(bodyStart + 4, true)
      byteRate = view.getUint32(bodyStart + 8, true)
    } else if (chunkId === 'data') {
      dataSize = Math.min(chunkSize, Math.max(0, buf.length - bodyStart))
      break
    }

    const padded = chunkSize + (chunkSize % 2)
    offset = bodyStart + padded
  }

  if (sampleRate <= 0 || channels <= 0 || byteRate <= 0) return null
  const durationMs = dataSize > 0 ? Math.round((dataSize / byteRate) * 1000) : 0
  return { durationMs, sampleRate, channels }
}

function sniffAudioMagic(buf: Uint8Array): { mimeType: string; ext: string } | null {
  if (buf.length < 12) return null

  // WAV: RIFF....WAVE
  if (
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x41 &&
    buf[10] === 0x56 &&
    buf[11] === 0x45
  ) {
    return { mimeType: 'audio/wav', ext: 'wav' }
  }

  // FLAC: fLaC
  if (buf[0] === 0x66 && buf[1] === 0x4c && buf[2] === 0x61 && buf[3] === 0x43) {
    return { mimeType: 'audio/flac', ext: 'flac' }
  }

  // OGG: OggS
  if (buf[0] === 0x4f && buf[1] === 0x67 && buf[2] === 0x67 && buf[3] === 0x53) {
    return { mimeType: 'audio/ogg', ext: 'ogg' }
  }

  // MP3: ID3v2 header or MPEG ADTS frame sync (0xFF 0xE0..0xFF)
  if (
    (buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) ||
    (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0 && (buf[1] & 0x06) !== 0x00)
  ) {
    return { mimeType: 'audio/mpeg', ext: 'mp3' }
  }

  return null
}

/**
 * Validates audio byte length and file container signatures before invoking
 * whisper-cli. Rejects invalid/corrupt payloads with HTTP 422 INVALID_AUDIO.
 */
export function validateAudioBuffer(buf: Uint8Array): ValidatedAudioInfo {
  if (buf.byteLength === 0) {
    throw new AudioValidationError('Uploaded audio file is empty.', 'EMPTY_AUDIO', 422)
  }
  if (buf.byteLength > MAX_AUDIO_BYTES) {
    throw new AudioValidationError('Audio file exceeds 50 MiB upload limit.', 'AUDIO_TOO_LARGE', 413)
  }

  const magic = sniffAudioMagic(buf)
  if (!magic) {
    throw new AudioValidationError(
      'Unsupported or corrupt audio container. Upload a valid WAV, MP3, FLAC, or OGG recording (or convert M4A/WebM via the studio uploader).',
      'INVALID_AUDIO',
      422,
    )
  }

  if (magic.ext === 'wav') {
    const wav = parseWavMetadata(buf)
    if (!wav) {
      throw new AudioValidationError('Corrupt or incomplete WAV header.', 'INVALID_AUDIO', 422)
    }
    return {
      mimeType: magic.mimeType,
      ext: magic.ext,
      durationMs: wav.durationMs,
      sampleRate: wav.sampleRate,
      channels: wav.channels,
    }
  }

  return {
    mimeType: magic.mimeType,
    ext: magic.ext,
    durationMs: 0,
    sampleRate: null,
    channels: null,
  }
}

export interface ByteRangeSpec {
  start: number
  end: number
}

/**
 * Parses an HTTP `Range: bytes=start-end` header for safe 206 streaming.
 */
export function parseByteRange(rangeHeader: string | null, totalBytes: number): ByteRangeSpec | null {
  if (!rangeHeader || totalBytes <= 0) return null
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim())
  if (!match) return null

  const [, rawStart, rawEnd] = match
  if (!rawStart && !rawEnd) return null

  let start = rawStart ? Number.parseInt(rawStart, 10) : 0
  let end = rawEnd ? Number.parseInt(rawEnd, 10) : totalBytes - 1

  if (!rawStart && rawEnd) {
    const suffixLen = Number.parseInt(rawEnd, 10)
    if (Number.isNaN(suffixLen) || suffixLen <= 0) return null
    start = Math.max(0, totalBytes - suffixLen)
    end = totalBytes - 1
  }

  if (Number.isNaN(start) || Number.isNaN(end) || start < 0 || start >= totalBytes) {
    return null
  }
  end = Math.min(end, totalBytes - 1)
  if (end < start) return null
  return { start, end }
}
