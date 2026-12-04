import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isValidSrtDocument } from '../src/asr/formats'
import { computeCer, computeWer } from '../src/asr/metrics'
import { runWhisperCli } from '../src/asr/runner'
import { closeDb } from '../src/db/sqlite'
import { createAppServer } from '../src/server'

const ROOT = path.resolve(import.meta.dir, '..')

async function main() {
  const tempData = mkdtempSync(path.join(os.tmpdir(), 'whispercpp-acde-val-'))
  process.env.ACDE_APP_DATA = tempData

  const server = createAppServer(0)
  const baseUrl = `http://127.0.0.1:${server.port}`

  try {
    const health = await (await fetch(`${baseUrl}/api/health`)).json()
    console.log('=== HEALTH ===')
    console.log(JSON.stringify(health, null, 2))
    if (!health.ok) {
      throw new Error('Whisper engine health check failed')
    }

    // 1. Run deterministic benchmark via live HTTP API
    console.log('\n=== RUNNING BENCHMARK & ACCURACY VALIDATION ===')
    const benchRes = await fetch(`${baseUrl}/api/benchmark`, { method: 'POST' })
    const benchJson = await benchRes.json()
    console.log(JSON.stringify(benchJson, null, 2))

    // 2. CLI Parity + SSE Progress Test on jfk_en.wav
    const cliWork = mkdtempSync(path.join(os.tmpdir(), 'whispercpp-cli-parity-'))
    try {
      const cliOut = await runWhisperCli({
        audioPath: path.join(ROOT, 'fixtures', 'audio', 'jfk_en.wav'),
        workDir: cliWork,
        lang: 'en',
        vadEnabled: false,
        translateEn: false,
      })

      const sseResp = await fetch(`${baseUrl}/api/transcribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fixtureId: 'jfk_en', lang: 'en', vad: false, translate: false, await: false }),
      })
      const sseStart = (await sseResp.json()) as { jobId: string }

      // Consume SSE stream and verify non-decreasing progress reaching 100
      const streamResp = await fetch(`${baseUrl}/api/jobs/${sseStart.jobId}/stream`)
      const reader = streamResp.body!.getReader()
      const decoder = new TextDecoder()
      let sseBuf = ''
      const progressTrace: number[] = []
      let finishedStatus = ''
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        sseBuf += decoder.decode(value, { stream: true })
        const chunks = sseBuf.split('\n\n')
        sseBuf = chunks.pop() ?? ''
        for (const chunk of chunks) {
          const line = chunk.trim()
          if (!line.startsWith('data:')) continue
          const evt = JSON.parse(line.slice(5).trim()) as { status: string; progressPct: number }
          if (typeof evt.progressPct === 'number' && evt.progressPct >= 0) {
            progressTrace.push(evt.progressPct)
          }
          if (evt.status === 'completed' || evt.status === 'failed') {
            finishedStatus = evt.status
          }
        }
      }

      const apiJob = (await (await fetch(`${baseUrl}/api/jobs/${sseStart.jobId}`)).json()) as {
        job: {
          transcriptText: string
          segmentCount: number
          inferenceMs: number
        }
      }
      const apiText = apiJob.job.transcriptText
      const cliParityWer = computeWer(cliOut.transcriptText, apiText)
      const cliParityExactMatch = cliOut.transcriptText === apiText && cliParityWer === 0
      const sseMonotonic = progressTrace.every((v, i) => i === 0 || v >= progressTrace[i - 1])
      const sseReached100 = finishedStatus === 'completed' && progressTrace.includes(100)

      // 3. SRT Export verification
      const srtResp = await fetch(`${baseUrl}/api/jobs/${sseStart.jobId}/export/srt`)
      const srtBody = await srtResp.text()
      const srtValid = srtResp.status === 200 && isValidSrtDocument(srtBody, apiJob.job.segmentCount)

      // 4. HTTP 206 Range audio streaming verification
      const rangeResp = await fetch(`${baseUrl}/api/jobs/${sseStart.jobId}/audio`, {
        headers: { Range: 'bytes=0-1023' },
      })
      const rangeBytes = (await rangeResp.arrayBuffer()).byteLength

      // 5. Corrupt non-audio upload rejection
      const badForm = new FormData()
      badForm.append('file', new File(['not an audio recording'], 'bad.wav', { type: 'audio/wav' }))
      const badResp = await fetch(`${baseUrl}/api/transcribe`, { method: 'POST', body: badForm })
      const badJson = (await badResp.json()) as { code?: string }

      // 6. Warm latency measurement (3 runs on jfk_en with VAD)
      const warmTimes: number[] = []
      for (let i = 0; i < 3; i++) {
        const r = await (
          await fetch(`${baseUrl}/api/transcribe`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ fixtureId: 'jfk_en', lang: 'en', vad: true, await: true }),
          })
        ).json()
        warmTimes.push(r.job.inferenceMs)
      }
      warmTimes.sort((a, b) => a - b)

      // 7. Persistence verification across server stop & restart
      server.stop(true)
      closeDb()
      const server2 = createAppServer(0)
      const baseUrl2 = `http://127.0.0.1:${server2.port}`
      const jobsAfterRestart = await (await fetch(`${baseUrl2}/api/jobs`)).json()
      const foundAfterRestart = jobsAfterRestart.jobs.some((j: { id: string }) => j.id === sseStart.jobId)
      server2.stop(true)
      closeDb()

      const gtEn = readFileSync(path.join(ROOT, 'fixtures', 'ground_truth', 'jfk_en.txt'), 'utf8').trim()
      const zhCase = benchJson.run.cases.find((c: { fixtureId: string }) => c.fixtureId === 'zh_sample')
      const silCase = benchJson.run.cases.find((c: { fixtureId: string }) => c.fixtureId === 'silence_only')

      const summary = {
        cliParityExactMatch,
        cliParityWer,
        enJfkWer: computeWer(gtEn, apiText),
        zhSampleCer: zhCase?.cer ?? null,
        silenceVadSegments: silCase?.segmentCount ?? null,
        sseProgressTrace: progressTrace,
        sseMonotonic,
        sseReached100,
        srtStatus: srtResp.status,
        srtValid,
        srtBytes: srtBody.length,
        audioRangeStatus: rangeResp.status,
        audioRangeBytes: rangeBytes,
        corruptAudioStatus: badResp.status,
        corruptAudioCode: badJson.code,
        warmLatenciesMs: warmTimes,
        warmP50Ms: warmTimes[Math.floor(warmTimes.length / 2)],
        persistedAfterRestart: foundAfterRestart,
        processRssMiB: Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1)),
      }

      console.log('\n=== SUMMARY ===')
      console.log(JSON.stringify(summary, null, 2))

      const outFile = process.env.VALIDATION_OUT
      if (outFile) {
        mkdirSync(path.dirname(outFile), { recursive: true })
        await Bun.write(outFile, JSON.stringify({ health, benchmark: benchJson.run, summary }, null, 2))
      }

      if (
        !cliParityExactMatch ||
        !sseMonotonic ||
        !sseReached100 ||
        !srtValid ||
        rangeResp.status !== 206 ||
        badResp.status !== 422 ||
        !foundAfterRestart
      ) {
        process.exitCode = 1
      }
    } finally {
      rmSync(cliWork, { recursive: true, force: true })
    }
  } finally {
    try {
      server.stop(true)
    } catch {
      // Already stopped
    }
    closeDb()
    try {
      rmSync(tempData, { recursive: true, force: true })
    } catch {
      // Ignore Windows temp handle lock on shutdown
    }
  }
}

await main()
