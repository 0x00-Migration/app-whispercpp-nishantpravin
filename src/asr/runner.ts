import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { AudioValidationError, validateAudioBuffer } from '../audio/validate'
import { getAppPaths } from '../config/paths'
import {
  type AsrBenchmarkCase,
  type AsrBenchmarkRun,
  type AsrLang,
  insertBenchmarkRun,
  insertJob,
  type TranscriptSegment,
  updateJobCompleted,
  updateJobFailed,
  updateJobProgress,
} from '../db/sqlite'
import {
  buildSrtFromSegments,
  buildVttFromSegments,
  isValidSrtDocument,
  parseProgressPercentLine,
  parseStdoutCueLine,
  parseWhisperJson,
} from './formats'
import { computeCer, computeRtf, computeWer } from './metrics'

export const ALLOWED_LANGS: readonly AsrLang[] = ['auto', 'en', 'zh']
const MAX_CONCURRENT_ASR = 1
const JOB_TIMEOUT_MS = 180_000
const DEFAULT_THREADS = Math.max(1, Math.min(4, os.cpus().length || 2))

export interface WhisperEngineResolution {
  binary: string
  env: Record<string, string>
  bundled: boolean
}

export interface JobStreamEvent {
  jobId: string
  status: string
  stage: string
  progressPct: number
  segment?: { startMs: number; endMs: number; text: string }
  error?: string
}

type JobListener = (evt: JobStreamEvent) => void

const listeners = new Map<string, Set<JobListener>>()
const waitQueue: Array<() => void> = []
let activeCount = 0

async function acquireSlot(): Promise<void> {
  if (activeCount < MAX_CONCURRENT_ASR) {
    activeCount++
    return
  }
  await new Promise<void>((resolve) => waitQueue.push(resolve))
  activeCount++
}

function releaseSlot(): void {
  activeCount = Math.max(0, activeCount - 1)
  const next = waitQueue.shift()
  if (next) next()
}

export function subscribeJobEvents(jobId: string, fn: JobListener): () => void {
  let set = listeners.get(jobId)
  if (!set) {
    set = new Set()
    listeners.set(jobId, set)
  }
  set.add(fn)
  return () => {
    set?.delete(fn)
    if (set && set.size === 0) listeners.delete(jobId)
  }
}

function emitJobEvent(evt: JobStreamEvent): void {
  const set = listeners.get(evt.jobId)
  if (!set) return
  for (const fn of set) {
    try {
      fn(evt)
    } catch {
      // Ignore SSE subscriber disconnect errors
    }
  }
}

export function resolveWhisperEngine(): WhisperEngineResolution {
  const paths = getAppPaths()
  const baseEnv: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === 'string') baseEnv[k] = v
  }

  if (process.platform === 'linux') {
    const vendoredBin = path.join(paths.vendorLinuxDir, 'bin', 'whisper-cli')
    const vendoredLib = path.join(paths.vendorLinuxDir, 'lib')
    if (existsSync(vendoredBin)) {
      if (existsSync(vendoredLib)) {
        baseEnv.LD_LIBRARY_PATH = baseEnv.LD_LIBRARY_PATH
          ? `${vendoredLib}:${baseEnv.LD_LIBRARY_PATH}`
          : vendoredLib
      }
      return { binary: vendoredBin, env: baseEnv, bundled: true }
    }
    return { binary: 'whisper-cli', env: baseEnv, bundled: false }
  }

  if (process.platform === 'win32') {
    const candidates = [
      process.env.WHISPER_BIN,
      path.join(paths.bundleRoot, 'vendor', 'win32-x64', 'whisper-cli.exe'),
    ].filter((c): c is string => Boolean(c))

    for (const candidate of candidates) {
      if (existsSync(candidate)) {
        return { binary: candidate, env: baseEnv, bundled: false }
      }
    }
    return { binary: 'whisper-cli.exe', env: baseEnv, bundled: false }
  }

  return { binary: 'whisper-cli', env: baseEnv, bundled: false }
}

export async function checkWhisperHealth(): Promise<{
  ok: boolean
  version: string | null
  bundled: boolean
  binary: string
  modelsOk: boolean
  missingAssets: string[]
}> {
  const paths = getAppPaths()
  const required = ['ggml-base-q5_1.bin', 'ggml-silero-v6.2.0.bin']
  const missingAssets = required.filter((f) => !existsSync(path.join(paths.modelsDir, f)))
  const modelsOk = missingAssets.length === 0
  const engine = resolveWhisperEngine()

  let version: string | null = null
  let ok = false
  try {
    const proc = Bun.spawn([engine.binary, '--version'], {
      env: engine.env,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    const combined = `${stdout}\n${stderr}`.trim()
    const line = combined.split(/\r?\n/).find((l) => l.trim().length > 0) || null
    if (code === 0 && line) {
      version = line.trim()
      ok = modelsOk
    }
  } catch {
    ok = false
  }

  return {
    ok,
    version,
    bundled: engine.bundled,
    binary: engine.binary,
    modelsOk,
    missingAssets,
  }
}

export interface DirectCliOptions {
  audioPath: string
  workDir: string
  lang: AsrLang
  vadEnabled: boolean
  translateEn: boolean
  onProgress?: (pct: number) => void
  onCue?: (cue: { startMs: number; endMs: number; text: string }) => void
}

export interface DirectCliResult {
  detectedLang: string
  durationMs: number
  segments: TranscriptSegment[]
  transcriptText: string
  srtText: string
  vttText: string
  jsonText: string
  txtPath: string
  srtPath: string
  vttPath: string
  jsonPath: string
  inferenceMs: number
}

async function readStreamLines(
  stream: ReadableStream<Uint8Array>,
  onLine: (line: string) => void,
): Promise<string> {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let full = ''
  let carry = ''

  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    const chunk = decoder.decode(value, { stream: true })
    full += chunk
    carry += chunk
    const parts = carry.split(/[\r\n]+/)
    carry = parts.pop() ?? ''
    for (const part of parts) {
      if (part.trim()) onLine(part)
    }
  }
  const rem = decoder.decode()
  if (rem) {
    full += rem
    carry += rem
  }
  if (carry.trim()) onLine(carry)
  return full
}

export async function runWhisperCli(opts: DirectCliOptions): Promise<DirectCliResult> {
  const paths = getAppPaths()
  const engine = resolveWhisperEngine()
  const outBase = path.join(opts.workDir, 'result')
  const asrModel = path.join(paths.modelsDir, 'ggml-base-q5_1.bin')
  const vadModel = path.join(paths.modelsDir, 'ggml-silero-v6.2.0.bin')

  const args = [
    engine.binary,
    '-m',
    asrModel,
    '-f',
    opts.audioPath,
    '-of',
    outBase,
    '-l',
    opts.lang,
    '-t',
    String(DEFAULT_THREADS),
    '-pp',
    '-otxt',
    '-osrt',
    '-ovtt',
    '-ojf',
  ]

  if (opts.translateEn) {
    args.push('-tr')
  }
  if (opts.vadEnabled && existsSync(vadModel)) {
    args.push('--vad', '-vm', vadModel)
  }

  const started = performance.now()
  const proc = Bun.spawn(args, {
    env: engine.env,
    stdout: 'pipe',
    stderr: 'pipe',
  })

  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    try {
      proc.kill('SIGKILL')
    } catch {
      // Ignore
    }
  }, JOB_TIMEOUT_MS)

  let lastProgress = 0
  try {
    const [stdout, stderr, code] = await Promise.all([
      readStreamLines(proc.stdout, (line) => {
        const cue = parseStdoutCueLine(line)
        if (cue && opts.onCue) opts.onCue(cue)
      }),
      readStreamLines(proc.stderr, (line) => {
        const pct = parseProgressPercentLine(line)
        if (pct !== null && pct > lastProgress) {
          lastProgress = pct
          opts.onProgress?.(pct)
        }
      }),
      proc.exited,
    ])

    const inferenceMs = Math.round(performance.now() - started)
    if (timedOut) {
      throw new Error(`whisper-cli timed out after ${JOB_TIMEOUT_MS / 1000}s`)
    }
    if (code !== 0) {
      throw new Error(`whisper-cli exited with code ${code}: ${(stderr || stdout).trim()}`)
    }

    const txtPath = `${outBase}.txt`
    const srtPath = `${outBase}.srt`
    const vttPath = `${outBase}.vtt`
    const jsonPath = `${outBase}.json`

    const jsonText = existsSync(jsonPath) ? readFileSync(jsonPath, 'utf8') : '{"transcription":[]}'
    const parsed = parseWhisperJson(jsonText)
    const srtText = existsSync(srtPath) ? readFileSync(srtPath, 'utf8') : buildSrtFromSegments(parsed.segments)
    const vttText = existsSync(vttPath) ? readFileSync(vttPath, 'utf8') : buildVttFromSegments(parsed.segments)
    const rawTxt = existsSync(txtPath) ? readFileSync(txtPath, 'utf8').trim() : ''
    const transcriptText = rawTxt || parsed.segments.map((s) => s.text).join(' ').trim()

    if (!existsSync(srtPath)) await Bun.write(srtPath, srtText)
    if (!existsSync(vttPath)) await Bun.write(vttPath, vttText)
    if (!existsSync(txtPath)) await Bun.write(txtPath, transcriptText)
    if (!existsSync(jsonPath)) await Bun.write(jsonPath, jsonText)

    return {
      detectedLang: parsed.detectedLang || opts.lang,
      durationMs: parsed.durationMs,
      segments: parsed.segments,
      transcriptText,
      srtText,
      vttText,
      jsonText,
      txtPath,
      srtPath,
      vttPath,
      jsonPath,
      inferenceMs,
    }
  } finally {
    clearTimeout(timer)
  }
}

export interface FixtureSpec {
  id: string
  filename: string
  lang: AsrLang
  label: string
  groundTruthFile?: string
}

export const BUNDLED_FIXTURES: readonly FixtureSpec[] = [
  {
    id: 'jfk_en',
    filename: 'jfk_en.wav',
    lang: 'en',
    label: 'jfk_en.wav (English · 11s)',
    groundTruthFile: 'jfk_en.txt',
  },
  {
    id: 'zh_sample',
    filename: 'zh_sample.wav',
    lang: 'zh',
    label: 'zh_sample.wav (Mandarin Chinese)',
    groundTruthFile: 'zh_sample.txt',
  },
  {
    id: 'silence_only',
    filename: 'silence_only.wav',
    lang: 'auto',
    label: 'silence_only.wav (3s Silence · VAD Test)',
    groundTruthFile: 'silence_only.txt',
  },
]

export function getFixtureAudioBuffer(fixtureId: string): { spec: FixtureSpec; buffer: Uint8Array } | null {
  const spec = BUNDLED_FIXTURES.find((f) => f.id === fixtureId)
  if (!spec) return null
  const audioPath = path.join(getAppPaths().fixturesDir, 'audio', spec.filename)
  if (!existsSync(audioPath)) return null
  return { spec, buffer: new Uint8Array(readFileSync(audioPath)) }
}

export function getFixtureGroundTruth(spec: FixtureSpec): string | null {
  if (!spec.groundTruthFile) return null
  const gtPath = path.join(getAppPaths().fixturesDir, 'ground_truth', spec.groundTruthFile)
  return existsSync(gtPath) ? readFileSync(gtPath, 'utf8').trim() : null
}

export async function submitTranscriptionJob(params: {
  filename: string
  buffer: Uint8Array
  lang: AsrLang
  vadEnabled: boolean
  translateEn: boolean
  awaitCompletion?: boolean
}): Promise<{ jobId: string }> {
  const validated = validateAudioBuffer(params.buffer)
  const paths = getAppPaths()
  const jobId = crypto.randomUUID()
  const storedAudioPath = path.join(paths.uploadsDir, `${jobId}.${validated.ext}`)
  await Bun.write(storedAudioPath, params.buffer)

  insertJob({
    id: jobId,
    filename: params.filename,
    mimeType: validated.mimeType,
    audioBytes: params.buffer.byteLength,
    durationMs: validated.durationMs,
    lang: params.lang,
    detectedLang: '',
    vadEnabled: params.vadEnabled,
    translateEn: params.translateEn,
    status: 'queued',
    stage: 'queued',
    progressPct: 0,
    transcriptText: '',
    segments: [],
    segmentCount: 0,
    inferenceMs: 0,
    rtf: 0,
    srtBytes: 0,
    audioPath: storedAudioPath,
    srtPath: null,
    vttPath: null,
    txtPath: null,
    jsonPath: null,
    errorMessage: null,
    createdAt: new Date().toISOString(),
  })

  const runPromise = executeJobAsync(jobId, storedAudioPath, validated.durationMs, params.lang, params.vadEnabled, params.translateEn)
  if (params.awaitCompletion) {
    await runPromise
  } else {
    void runPromise
  }
  return { jobId }
}

async function executeJobAsync(
  jobId: string,
  audioPath: string,
  headerDurationMs: number,
  lang: AsrLang,
  vadEnabled: boolean,
  translateEn: boolean,
): Promise<void> {
  const paths = getAppPaths()
  const workDir = path.join(paths.tmpDir, jobId)
  await acquireSlot()

  try {
    mkdirSync(workDir, { recursive: true })
    updateJobProgress(jobId, 'running', 'loading_model', 2)
    emitJobEvent({ jobId, status: 'running', stage: 'loading_model', progressPct: 2 })

    const res = await runWhisperCli({
      audioPath,
      workDir,
      lang,
      vadEnabled,
      translateEn,
      onProgress: (pct) => {
        const mapped = Math.max(5, Math.min(98, pct))
        updateJobProgress(jobId, 'running', 'transcribing', mapped)
        emitJobEvent({ jobId, status: 'running', stage: 'transcribing', progressPct: mapped })
      },
      onCue: (cue) => {
        emitJobEvent({
          jobId,
          status: 'running',
          stage: 'transcribing',
          progressPct: -1,
          segment: cue,
        })
      },
    })

    const finalDurationMs = headerDurationMs > 0 ? headerDurationMs : res.durationMs
    const outSrt = path.join(paths.outputsDir, `${jobId}.srt`)
    const outVtt = path.join(paths.outputsDir, `${jobId}.vtt`)
    const outTxt = path.join(paths.outputsDir, `${jobId}.txt`)
    const outJson = path.join(paths.outputsDir, `${jobId}.json`)

    renameSync(res.srtPath, outSrt)
    renameSync(res.vttPath, outVtt)
    renameSync(res.txtPath, outTxt)
    renameSync(res.jsonPath, outJson)

    const srtBytes = statSync(outSrt).size
    const rtf = computeRtf(res.inferenceMs, finalDurationMs)

    updateJobCompleted(jobId, {
      detectedLang: res.detectedLang,
      durationMs: finalDurationMs,
      transcriptText: res.transcriptText,
      segments: res.segments,
      inferenceMs: res.inferenceMs,
      rtf,
      srtBytes,
      srtPath: outSrt,
      vttPath: outVtt,
      txtPath: outTxt,
      jsonPath: outJson,
    })

    emitJobEvent({ jobId, status: 'completed', stage: 'completed', progressPct: 100 })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    updateJobFailed(jobId, message)
    emitJobEvent({ jobId, status: 'failed', stage: 'failed', progressPct: 0, error: message })
  } finally {
    rmSync(workDir, { recursive: true, force: true })
    releaseSlot()
  }
}

export async function runBenchmarkSuite(): Promise<AsrBenchmarkRun> {
  const health = await checkWhisperHealth()
  if (!health.ok) {
    throw new AudioValidationError(
      `Whisper engine unavailable: missing [${health.missingAssets.join(', ')}]`,
      'ENGINE_UNAVAILABLE',
      503,
    )
  }

  const matrix: Array<{ fixtureId: string; lang: AsrLang; vadEnabled: boolean; notes: string }> = [
    { fixtureId: 'jfk_en', lang: 'en', vadEnabled: false, notes: 'English reference without VAD' },
    { fixtureId: 'jfk_en', lang: 'en', vadEnabled: true, notes: 'English reference with Silero VAD v6.2.0' },
    { fixtureId: 'zh_sample', lang: 'zh', vadEnabled: true, notes: 'Simplified Chinese AISHELL-1 sample' },
    { fixtureId: 'silence_only', lang: 'auto', vadEnabled: true, notes: 'Silence guard with Silero VAD enabled' },
  ]

  const cases: AsrBenchmarkCase[] = []
  for (const item of matrix) {
    const loaded = getFixtureAudioBuffer(item.fixtureId)
    if (!loaded) continue

    const info = validateAudioBuffer(loaded.buffer)
    const workDir = path.join(getAppPaths().tmpDir, `bench-${crypto.randomUUID()}`)
    mkdirSync(workDir, { recursive: true })
    const tmpAudio = path.join(workDir, loaded.spec.filename)
    await Bun.write(tmpAudio, loaded.buffer)

    try {
      const res = await runWhisperCli({
        audioPath: tmpAudio,
        workDir,
        lang: item.lang,
        vadEnabled: item.vadEnabled,
        translateEn: false,
      })

      const gt = getFixtureGroundTruth(loaded.spec)
      const durationMs = info.durationMs > 0 ? info.durationMs : res.durationMs
      const rtf = computeRtf(res.inferenceMs, durationMs)
      const wer = gt !== null ? computeWer(gt, res.transcriptText) : null
      const cer = gt !== null ? computeCer(gt, res.transcriptText) : null
      const srtValid = isValidSrtDocument(res.srtText, res.segments.length)

      cases.push({
        fixtureId: item.fixtureId,
        lang: item.lang,
        vadEnabled: item.vadEnabled,
        wer,
        cer,
        segmentCount: res.segments.length,
        durationMs,
        inferenceMs: res.inferenceMs,
        rtf,
        srtValid,
        notes: item.notes,
      })
    } finally {
      rmSync(workDir, { recursive: true, force: true })
    }
  }

  const run: AsrBenchmarkRun = {
    id: crypto.randomUUID(),
    engineVersion: health.version || 'whisper.cpp unknown',
    createdAt: new Date().toISOString(),
    cases,
  }
  insertBenchmarkRun(run)
  return run
}
