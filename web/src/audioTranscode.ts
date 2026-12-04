const DIRECT_EXTS = new Set(['wav', 'mp3', 'flac', 'ogg'])

function encodePcm16MonoWav(samples: Float32Array, sampleRate: number): Blob {
  const dataBytes = samples.length * 2
  const buf = new ArrayBuffer(44 + dataBytes)
  const view = new DataView(buf)

  const writeAscii = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i))
    }
  }

  writeAscii(0, 'RIFF')
  view.setUint32(4, 36 + dataBytes, true)
  writeAscii(8, 'WAVE')
  writeAscii(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  writeAscii(36, 'data')
  view.setUint32(40, dataBytes, true)

  let offset = 44
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]))
    view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true)
    offset += 2
  }
  return new Blob([buf], { type: 'audio/wav' })
}

/**
 * Sends WAV/MP3/FLAC/OGG directly to whisper-cli's built-in decoders.
 * For browser-recorded WebM/M4A/Opus containers, decodes via Web Audio API
 * to a 16 kHz mono 16-bit PCM WAV so FFmpeg is never required.
 */
export async function prepareAudioFileForUpload(file: File): Promise<File> {
  const ext = file.name.split('.').pop()?.toLowerCase() || ''
  if (DIRECT_EXTS.has(ext)) {
    return file
  }

  const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
  if (!AudioCtx) {
    return file
  }

  const ctx = new AudioCtx()
  try {
    const raw = await file.arrayBuffer()
    const decoded = await ctx.decodeAudioData(raw)
    const targetRate = 16000
    const frameLen = Math.max(1, Math.ceil(decoded.duration * targetRate))
    const offline = new OfflineAudioContext(1, frameLen, targetRate)
    const src = offline.createBufferSource()
    src.buffer = decoded
    src.connect(offline.destination)
    src.start(0)
    const rendered = await offline.startRendering()
    const wavBlob = encodePcm16MonoWav(rendered.getChannelData(0), targetRate)
    const base = file.name.replace(/\.[^.]+$/, '') || 'recording'
    return new File([wavBlob], `${base}.wav`, { type: 'audio/wav' })
  } catch {
    // Let backend return structured 422 if container is unreadable
    return file
  } finally {
    await ctx.close().catch(() => {})
  }
}
