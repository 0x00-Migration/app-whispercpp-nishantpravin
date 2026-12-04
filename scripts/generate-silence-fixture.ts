import path from 'node:path'

const ROOT = path.resolve(import.meta.dir, '..')
const sampleRate = 16000
const channels = 1
const bitsPerSample = 16
const durationSeconds = 3
const numSamples = sampleRate * durationSeconds
const dataBytes = numSamples * channels * (bitsPerSample / 8)
const header = Buffer.alloc(44)

header.write('RIFF', 0)
header.writeUInt32LE(36 + dataBytes, 4)
header.write('WAVE', 8)
header.write('fmt ', 12)
header.writeUInt32LE(16, 16)
header.writeUInt16LE(1, 20)
header.writeUInt16LE(channels, 22)
header.writeUInt32LE(sampleRate, 24)
header.writeUInt32LE(sampleRate * channels * (bitsPerSample / 8), 28)
header.writeUInt16LE(channels * (bitsPerSample / 8), 32)
header.writeUInt16LE(bitsPerSample, 34)
header.write('data', 36)
header.writeUInt32LE(dataBytes, 40)

const wav = Buffer.concat([header, Buffer.alloc(dataBytes)])
const outPath = path.join(ROOT, 'fixtures', 'audio', 'silence_only.wav')
await Bun.write(outPath, wav)
console.log(`Generated ${outPath} (${wav.byteLength} bytes)`)
