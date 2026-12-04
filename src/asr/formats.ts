import type { TranscriptSegment } from '../db/sqlite'

interface WhisperJsonToken {
  p?: number
}

interface WhisperJsonEntry {
  timestamps?: { from?: string; to?: string }
  offsets?: { from?: number; to?: number }
  text?: string
  tokens?: WhisperJsonToken[]
}

export interface WhisperJsonDocument {
  result?: {
    language?: string
  }
  transcription?: WhisperJsonEntry[]
}

function pad(n: number, width = 2): string {
  return String(Math.max(0, Math.floor(n))).padStart(width, '0')
}

export function formatSubtitleTime(ms: number, decimalSep: ',' | '.'): string {
  const clamped = Math.max(0, Math.round(ms))
  const hours = Math.floor(clamped / 3_600_000)
  const mins = Math.floor((clamped % 3_600_000) / 60_000)
  const secs = Math.floor((clamped % 60_000) / 1000)
  const remMs = clamped % 1000
  return `${pad(hours)}:${pad(mins)}:${pad(secs)}${decimalSep}${pad(remMs, 3)}`
}

export function parseClockMs(stamp: string): number {
  const m = /(\d{2}):(\d{2}):(\d{2})[.,](\d{3})/.exec(stamp.trim())
  if (!m) return 0
  return (
    Number.parseInt(m[1], 10) * 3_600_000 +
    Number.parseInt(m[2], 10) * 60_000 +
    Number.parseInt(m[3], 10) * 1000 +
    Number.parseInt(m[4], 10)
  )
}

export function parseWhisperJson(raw: string): {
  detectedLang: string
  segments: TranscriptSegment[]
  durationMs: number
} {
  const doc = JSON.parse(raw) as WhisperJsonDocument
  const detectedLang = doc.result?.language?.trim() || ''
  const entries = Array.isArray(doc.transcription) ? doc.transcription : []

  const segments: TranscriptSegment[] = []
  let maxEndMs = 0

  for (const entry of entries) {
    const text = (entry.text || '').trim()
    if (!text) continue

    const startMs =
      typeof entry.offsets?.from === 'number'
        ? entry.offsets.from
        : entry.timestamps?.from
          ? parseClockMs(entry.timestamps.from)
          : 0
    const endMs =
      typeof entry.offsets?.to === 'number'
        ? entry.offsets.to
        : entry.timestamps?.to
          ? parseClockMs(entry.timestamps.to)
          : startMs

    if (endMs > maxEndMs) maxEndMs = endMs

    const probs = (entry.tokens || [])
      .map((t) => (typeof t.p === 'number' && Number.isFinite(t.p) ? t.p : null))
      .filter((p): p is number => p !== null)

    const meanProb =
      probs.length > 0 ? Number((probs.reduce((acc, p) => acc + p, 0) / probs.length).toFixed(4)) : null

    segments.push({
      id: segments.length + 1,
      startMs,
      endMs: Math.max(startMs, endMs),
      text,
      meanProb,
    })
  }

  return { detectedLang, segments, durationMs: maxEndMs }
}

export function buildSrtFromSegments(segments: TranscriptSegment[]): string {
  return segments
    .map((seg, idx) => `${idx + 1}\n${formatSubtitleTime(seg.startMs, ',')} --> ${formatSubtitleTime(seg.endMs, ',')}\n${seg.text}`)
    .join('\n\n')
    .concat(segments.length > 0 ? '\n' : '')
}

export function buildVttFromSegments(segments: TranscriptSegment[]): string {
  const body = segments
    .map((seg) => `${formatSubtitleTime(seg.startMs, '.')} --> ${formatSubtitleTime(seg.endMs, '.')}\n${seg.text}`)
    .join('\n\n')
  return body ? `WEBVTT\n\n${body}\n` : 'WEBVTT\n'
}

export function isValidSrtDocument(srtText: string, expectedSegments: number): boolean {
  if (expectedSegments === 0) return srtText.trim() === ''
  return /\d+\r?\n\d{2}:\d{2}:\d{2},\d{3}\s*-->\s*\d{2}:\d{2}:\d{2},\d{3}\r?\n/.test(srtText)
}

export function parseProgressPercentLine(line: string): number | null {
  const m = /whisper_print_progress_callback:\s*progress\s*=\s*(\d{1,3})%/i.exec(line)
  if (!m) return null
  const val = Number.parseInt(m[1], 10)
  return Number.isNaN(val) ? null : Math.max(0, Math.min(100, val))
}

export function parseStdoutCueLine(line: string): { startMs: number; endMs: number; text: string } | null {
  const m = /^\[(\d{2}:\d{2}:\d{2}\.\d{3})\s*-->\s*(\d{2}:\d{2}:\d{2}\.\d{3})\]\s*(.+)$/.exec(line.trim())
  if (!m) return null
  return {
    startMs: parseClockMs(m[1]),
    endMs: parseClockMs(m[2]),
    text: m[3].trim(),
  }
}
