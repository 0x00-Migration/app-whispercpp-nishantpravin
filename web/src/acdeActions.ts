export interface AcdeActionBridge {
  refreshJobs: () => Promise<void>
  selectJob: (jobId: string) => Promise<void>
}

export async function registerWhisperActions(bridge: AcdeActionBridge): Promise<() => void> {
  try {
    const spec = 'acde:actions'
    const mod = (await import(/* @vite-ignore */ spec)) as {
      registerActions?: (handlers: Record<string, (input: Record<string, unknown>) => Promise<unknown>>) => () => void
      default?: {
        register?: (handlers: Record<string, (input: Record<string, unknown>) => Promise<unknown>>) => () => void
      }
    }

    const handlers: Record<string, (input: Record<string, unknown>) => Promise<unknown>> = {
      transcribe_audio: async (input) => {
        const fixtureId = typeof input.fixtureId === 'string' && input.fixtureId ? input.fixtureId : 'jfk_en'
        const lang = typeof input.lang === 'string' ? input.lang : undefined
        const vad = typeof input.vad === 'boolean' ? input.vad : true
        const translate = typeof input.translate === 'boolean' ? input.translate : false

        const res = await fetch('/api/transcribe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ fixtureId, lang, vad, translate, await: true }),
        })
        const data = (await res.json()) as {
          jobId?: string
          error?: string
          job?: {
            status: string
            lang: string
            segmentCount: number
            durationMs: number
            inferenceMs: number
            rtf: number
            transcriptText: string
            segments: unknown[]
          }
        }
        if (!res.ok || !data.jobId || !data.job) {
          throw new Error(data.error || 'Transcription action failed')
        }
        await bridge.refreshJobs()
        await bridge.selectJob(data.jobId)
        return {
          jobId: data.jobId,
          status: data.job.status,
          lang: data.job.lang,
          segmentCount: data.job.segmentCount,
          durationMs: data.job.durationMs,
          inferenceMs: data.job.inferenceMs,
          rtf: data.job.rtf,
          text: data.job.transcriptText,
          segments: data.job.segments,
        }
      },

      export_subtitles: async (input) => {
        const jobId = String(input.jobId || '')
        const format = String(input.format || 'srt')
        if (!jobId) throw new Error('jobId is required')
        const res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}/export/${encodeURIComponent(format)}`)
        if (!res.ok) throw new Error(`Export failed (${res.status})`)
        const content = await res.text()
        return {
          jobId,
          format,
          downloadUrl: `/api/jobs/${jobId}/export/${format}`,
          bytes: content.length,
          content,
        }
      },

      list_transcripts: async (input) => {
        const params = new URLSearchParams()
        if (typeof input.query === 'string' && input.query.trim()) params.set('q', input.query.trim())
        if (typeof input.lang === 'string' && input.lang.trim()) params.set('lang', input.lang.trim())
        const res = await fetch(`/api/jobs?${params.toString()}`)
        const data = (await res.json()) as {
          jobs: Array<{
            id: string
            filename: string
            lang: string
            durationMs: number
            segmentCount: number
            createdAt: string
          }>
        }
        return {
          jobs: (data.jobs || []).map((j) => ({
            id: j.id,
            filename: j.filename,
            lang: j.lang,
            durationMs: j.durationMs,
            segmentCount: j.segmentCount,
            createdAt: j.createdAt,
          })),
        }
      },

      run_asr_benchmark: async () => {
        const res = await fetch('/api/benchmark', { method: 'POST' })
        const data = (await res.json()) as {
          error?: string
          run?: { id: string; engineVersion: string; cases: unknown[] }
        }
        if (!res.ok || !data.run) {
          throw new Error(data.error || 'Benchmark failed')
        }
        return {
          runId: data.run.id,
          engineVersion: data.run.engineVersion,
          cases: data.run.cases,
        }
      },
    }

    if (typeof mod.registerActions === 'function') {
      return mod.registerActions(handlers)
    }
    if (mod.default && typeof mod.default.register === 'function') {
      return mod.default.register(handlers)
    }
  } catch {
    // Plain browser mode outside Dopame runtime
  }
  return () => {}
}
