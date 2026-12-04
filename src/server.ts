import { existsSync, rmSync, statSync } from 'node:fs'
import path from 'node:path'
import {
  ALLOWED_LANGS,
  BUNDLED_FIXTURES,
  checkWhisperHealth,
  getFixtureAudioBuffer,
  runBenchmarkSuite,
  submitTranscriptionJob,
  subscribeJobEvents,
} from './asr/runner'
import { AudioValidationError, parseByteRange } from './audio/validate'
import { getAppPaths } from './config/paths'
import {
  type AsrLang,
  deleteJobRecord,
  getJobById,
  getLatestBenchmarkRun,
  listJobs,
} from './db/sqlite'

const STATIC_MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
  '.wav': 'audio/wav',
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  })
}

function parseBool(val: unknown, fallback: boolean): boolean {
  if (typeof val === 'boolean') return val
  if (typeof val === 'string') return val.toLowerCase() === 'true' || val === '1'
  return fallback
}

function resolveLang(val: unknown): AsrLang {
  const s = typeof val === 'string' ? val.trim() : 'auto'
  return (ALLOWED_LANGS as readonly string[]).includes(s) ? (s as AsrLang) : 'auto'
}

async function handleApi(req: Request, url: URL): Promise<Response> {
  const pathname = url.pathname

  if (req.method === 'GET' && pathname === '/api/health') {
    const health = await checkWhisperHealth()
    const paths = getAppPaths()
    return jsonResponse({ ...health, dataRoot: paths.dataRoot, bundleRoot: paths.bundleRoot })
  }

  if (req.method === 'GET' && pathname === '/api/fixtures') {
    return jsonResponse({ fixtures: BUNDLED_FIXTURES })
  }

  if (req.method === 'POST' && pathname === '/api/transcribe') {
    const contentType = req.headers.get('content-type') || ''

    if (contentType.includes('multipart/form-data')) {
      const form = await req.formData()
      const file = form.get('file')
      if (!(file instanceof File)) {
        return jsonResponse({ error: 'No audio file uploaded.', code: 'NO_FILE' }, 400)
      }
      const lang = resolveLang(form.get('lang'))
      const vadEnabled = parseBool(form.get('vad'), true)
      const translateEn = parseBool(form.get('translate'), false)
      const awaitCompletion = parseBool(form.get('await'), false)

      const bytes = new Uint8Array(await file.arrayBuffer())
      const { jobId } = await submitTranscriptionJob({
        filename: file.name || 'recording.wav',
        buffer: bytes,
        lang,
        vadEnabled,
        translateEn,
        awaitCompletion,
      })
      return jsonResponse({ jobId, job: getJobById(jobId) }, awaitCompletion ? 200 : 202)
    }

    const body = (await req.json().catch(() => ({}))) as {
      fixtureId?: string
      lang?: string
      vad?: boolean
      translate?: boolean
      await?: boolean
    }
    if (!body.fixtureId) {
      return jsonResponse({ error: 'Provide either multipart file upload or fixtureId.', code: 'INVALID_REQUEST' }, 400)
    }
    const fixture = getFixtureAudioBuffer(body.fixtureId)
    if (!fixture) {
      return jsonResponse({ error: `Unknown fixtureId: ${body.fixtureId}`, code: 'FIXTURE_NOT_FOUND' }, 404)
    }

    const lang = body.lang ? resolveLang(body.lang) : fixture.spec.lang
    const vadEnabled = parseBool(body.vad, true)
    const translateEn = parseBool(body.translate, false)
    const awaitCompletion = parseBool(body.await, false)

    const { jobId } = await submitTranscriptionJob({
      filename: fixture.spec.filename,
      buffer: fixture.buffer,
      lang,
      vadEnabled,
      translateEn,
      awaitCompletion,
    })
    return jsonResponse({ jobId, job: getJobById(jobId) }, awaitCompletion ? 200 : 202)
  }

  if (req.method === 'GET' && pathname === '/api/jobs') {
    const q = url.searchParams.get('q') || undefined
    const lang = url.searchParams.get('lang') || undefined
    return jsonResponse({ jobs: listJobs(q, lang) })
  }

  const streamMatch = /^\/api\/jobs\/([^/]+)\/stream$/.exec(pathname)
  if (req.method === 'GET' && streamMatch) {
    const jobId = streamMatch[1]
    const existing = getJobById(jobId)
    if (!existing) return jsonResponse({ error: 'Job not found' }, 404)

    let cleanup: (() => void) | null = null
    const stream = new ReadableStream({
      start(controller) {
        const enc = new TextEncoder()
        const push = (payload: unknown) => {
          controller.enqueue(enc.encode(`data: ${JSON.stringify(payload)}\n\n`))
        }

        push({
          jobId: existing.id,
          status: existing.status,
          stage: existing.stage,
          progressPct: existing.progressPct,
          error: existing.errorMessage || undefined,
        })

        if (existing.status === 'completed' || existing.status === 'failed') {
          controller.close()
          return
        }

        const unsub = subscribeJobEvents(jobId, (evt) => {
          push(evt)
          if (evt.status === 'completed' || evt.status === 'failed') {
            unsub()
            try {
              controller.close()
            } catch {
              // Closed already
            }
          }
        })
        cleanup = unsub
      },
      cancel() {
        cleanup?.()
      },
    })

    return new Response(stream, {
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      },
    })
  }

  const audioMatch = /^\/api\/jobs\/([^/]+)\/audio$/.exec(pathname)
  if (req.method === 'GET' && audioMatch) {
    const job = getJobById(audioMatch[1])
    if (!job || !existsSync(job.audioPath)) {
      return jsonResponse({ error: 'Audio file not found' }, 404)
    }

    const totalBytes = statSync(job.audioPath).size
    const rangeHeader = req.headers.get('range')
    const fileRef = Bun.file(job.audioPath)

    if (rangeHeader) {
      const range = parseByteRange(rangeHeader, totalBytes)
      if (!range) {
        return new Response(null, {
          status: 416,
          headers: { 'Content-Range': `bytes */${totalBytes}` },
        })
      }
      const chunkLen = range.end - range.start + 1
      return new Response(fileRef.slice(range.start, range.end + 1), {
        status: 206,
        headers: {
          'Content-Type': job.mimeType,
          'Accept-Ranges': 'bytes',
          'Content-Range': `bytes ${range.start}-${range.end}/${totalBytes}`,
          'Content-Length': String(chunkLen),
        },
      })
    }

    return new Response(fileRef, {
      status: 200,
      headers: {
        'Content-Type': job.mimeType,
        'Accept-Ranges': 'bytes',
        'Content-Length': String(totalBytes),
      },
    })
  }

  const exportMatch = /^\/api\/jobs\/([^/]+)\/export\/(srt|vtt|txt|json)$/.exec(pathname)
  if (req.method === 'GET' && exportMatch) {
    const [, jobId, fmt] = exportMatch
    const job = getJobById(jobId)
    if (!job) return jsonResponse({ error: 'Job not found' }, 404)

    const fileMap: Record<string, { filePath: string | null; mime: string }> = {
      srt: { filePath: job.srtPath, mime: 'application/x-subrip; charset=utf-8' },
      vtt: { filePath: job.vttPath, mime: 'text/vtt; charset=utf-8' },
      txt: { filePath: job.txtPath, mime: 'text/plain; charset=utf-8' },
      json: { filePath: job.jsonPath, mime: 'application/json; charset=utf-8' },
    }
    const target = fileMap[fmt]
    if (!target?.filePath || !existsSync(target.filePath)) {
      return jsonResponse({ error: `Export ${fmt} not available for this job` }, 404)
    }

    const baseName = job.filename.replace(/\.[^.]+$/, '') || 'transcript'
    return new Response(Bun.file(target.filePath), {
      headers: {
        'Content-Type': target.mime,
        'Content-Disposition': `attachment; filename="${baseName}.${fmt}"`,
      },
    })
  }

  const jobMatch = /^\/api\/jobs\/([^/]+)$/.exec(pathname)
  if (jobMatch) {
    const jobId = jobMatch[1]
    if (req.method === 'GET') {
      const job = getJobById(jobId)
      return job ? jsonResponse({ job }) : jsonResponse({ error: 'Job not found' }, 404)
    }
    if (req.method === 'DELETE') {
      const removed = deleteJobRecord(jobId)
      if (!removed) return jsonResponse({ error: 'Job not found' }, 404)
      for (const p of [removed.audioPath, removed.srtPath, removed.vttPath, removed.txtPath, removed.jsonPath]) {
        if (p) rmSync(p, { force: true })
      }
      return jsonResponse({ deleted: true, id: jobId })
    }
  }

  if (pathname === '/api/benchmark') {
    if (req.method === 'GET') {
      return jsonResponse({ run: getLatestBenchmarkRun() })
    }
    if (req.method === 'POST') {
      const run = await runBenchmarkSuite()
      return jsonResponse({ run })
    }
  }

  return jsonResponse({ error: 'Not found' }, 404)
}

function serveStaticUi(pathname: string): Response {
  const { webDistDir } = getAppPaths()
  const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '')
  const candidate = path.resolve(webDistDir, relPath)
  const resolvedRoot = path.resolve(webDistDir)

  if (candidate.startsWith(resolvedRoot) && existsSync(candidate)) {
    const ext = path.extname(candidate).toLowerCase()
    return new Response(Bun.file(candidate), {
      headers: { 'Content-Type': STATIC_MIME[ext] || 'application/octet-stream' },
    })
  }

  const fallbackIndex = path.join(resolvedRoot, 'index.html')
  if (existsSync(fallbackIndex)) {
    return new Response(Bun.file(fallbackIndex), {
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    })
  }
  return new Response('UI build missing. Run `bun run build:web`.', { status: 404 })
}

export async function handleRequest(req: Request): Promise<Response> {
  const url = new URL(req.url)
  try {
    if (url.pathname.startsWith('/api/')) {
      return await handleApi(req, url)
    }
    return serveStaticUi(url.pathname)
  } catch (err) {
    if (err instanceof AudioValidationError) {
      return jsonResponse({ error: err.message, code: err.code }, err.status)
    }
    const message = err instanceof Error ? err.message : 'Internal Server Error'
    return jsonResponse({ error: message, code: 'INTERNAL_ERROR' }, 500)
  }
}

export function createAppServer(port = Number(process.env.PORT) || 3000) {
  return Bun.serve({ port, fetch: handleRequest })
}

const defaultPort = Number(process.env.PORT) || 3000

export default {
  port: defaultPort,
  fetch: handleRequest,
}
