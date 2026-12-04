import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { registerWhisperActions } from './acdeActions'
import { prepareAudioFileForUpload } from './audioTranscode'

type AsrLang = 'auto' | 'en' | 'zh'

interface TranscriptSegment {
  id: number
  startMs: number
  endMs: number
  text: string
  meanProb: number | null
}

interface TranscriptionJob {
  id: string
  filename: string
  mimeType: string
  audioBytes: number
  durationMs: number
  lang: AsrLang
  detectedLang: string
  vadEnabled: boolean
  translateEn: boolean
  status: 'queued' | 'running' | 'completed' | 'failed'
  stage: string
  progressPct: number
  transcriptText: string
  segments: TranscriptSegment[]
  segmentCount: number
  inferenceMs: number
  rtf: number
  srtBytes: number
  errorMessage: string | null
  createdAt: string
}

interface FixtureItem {
  id: string
  filename: string
  lang: AsrLang
  label: string
}

interface HealthInfo {
  ok: boolean
  version: string | null
  bundled: boolean
  modelsOk: boolean
  missingAssets: string[]
}

interface BenchmarkCase {
  fixtureId: string
  lang: AsrLang
  vadEnabled: boolean
  wer: number | null
  cer: number | null
  segmentCount: number
  durationMs: number
  inferenceMs: number
  rtf: number
  srtValid: boolean
  notes: string
}

interface BenchmarkRun {
  id: string
  engineVersion: string
  createdAt: string
  cases: BenchmarkCase[]
}

const STAGE_LABELS: Record<string, string> = {
  queued: 'Queued',
  loading_model: 'Loading model',
  transcribing: 'Transcribing',
  finalizing: 'Finalizing',
  completed: 'Completed',
  failed: 'Failed',
}

function fmtShortStamp(ms: number): string {
  const totalSec = Math.max(0, ms / 1000)
  const mins = Math.floor(totalSec / 60)
  const secs = Math.floor(totalSec % 60)
  const rem = Math.floor((ms % 1000) / 10)
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(rem).padStart(2, '0')}`
}

function fmtSec(ms: number): string {
  if (!ms) return '—'
  return `${(ms / 1000).toFixed(2)}s`
}

async function copyTextSafe(text: string): Promise<void> {
  if (navigator.clipboard && window.isSecureContext) {
    await navigator.clipboard.writeText(text)
    return
  }
  const ta = document.createElement('textarea')
  ta.value = text
  ta.style.position = 'fixed'
  ta.style.left = '-9999px'
  document.body.appendChild(ta)
  ta.select()
  document.execCommand('copy')
  document.body.removeChild(ta)
}

export default function App() {
  const [health, setHealth] = useState<HealthInfo | null>(null)
  const [fixtures, setFixtures] = useState<FixtureItem[]>([])
  const [jobs, setJobs] = useState<TranscriptionJob[]>([])
  const [activeJob, setActiveJob] = useState<TranscriptionJob | null>(null)
  const [liveSegments, setLiveSegments] = useState<TranscriptSegment[]>([])

  const [selectedFile, setSelectedFile] = useState<File | null>(null)
  const [dragging, setDragging] = useState(false)
  const [lang, setLang] = useState<AsrLang>('auto')
  const [vadEnabled, setVadEnabled] = useState(true)
  const [translateEn, setTranslateEn] = useState(false)

  const [searchQuery, setSearchQuery] = useState('')
  const [tab, setTab] = useState<'transcript' | 'benchmark'>('transcript')
  const [statusMsg, setStatusMsg] = useState<string>('')
  const [isErrorStatus, setIsErrorStatus] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [playbackMs, setPlaybackMs] = useState(0)

  const [benchmarkRun, setBenchmarkRun] = useState<BenchmarkRun | null>(null)
  const [runningBenchmark, setRunningBenchmark] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<TranscriptionJob | null>(null)

  const audioRef = useRef<HTMLAudioElement | null>(null)
  const esRef = useRef<EventSource | null>(null)

  const notify = useCallback((msg: string, isError = false) => {
    setStatusMsg(msg)
    setIsErrorStatus(isError)
  }, [])

  const fetchJobs = useCallback(async (q?: string) => {
    const params = new URLSearchParams()
    if (q && q.trim()) params.set('q', q.trim())
    const res = await fetch(`/api/jobs?${params.toString()}`)
    if (!res.ok) return
    const data = (await res.json()) as { jobs: TranscriptionJob[] }
    setJobs(data.jobs || [])
    return data.jobs || []
  }, [])

  const loadJob = useCallback(async (jobId: string) => {
    const res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`)
    if (!res.ok) return
    const data = (await res.json()) as { job: TranscriptionJob }
    setActiveJob(data.job)
    if (data.job.status === 'completed') {
      setLiveSegments(data.job.segments)
    }
  }, [])

  const watchJobStream = useCallback(
    (jobId: string) => {
      if (esRef.current) {
        esRef.current.close()
        esRef.current = null
      }
      setLiveSegments([])
      const es = new EventSource(`/api/jobs/${encodeURIComponent(jobId)}/stream`)
      esRef.current = es

      es.onmessage = async (event) => {
        try {
          const evt = JSON.parse(event.data) as {
            status: TranscriptionJob['status']
            stage: string
            progressPct: number
            segment?: { startMs: number; endMs: number; text: string }
            error?: string
          }

          if (evt.segment) {
            const cue = evt.segment
            setLiveSegments((prev) => [
              ...prev,
              { id: prev.length + 1, startMs: cue.startMs, endMs: cue.endMs, text: cue.text, meanProb: null },
            ])
          }

          setActiveJob((prev) =>
            prev && prev.id === jobId
              ? {
                  ...prev,
                  status: evt.status,
                  stage: evt.stage,
                  progressPct: evt.progressPct >= 0 ? evt.progressPct : prev.progressPct,
                  errorMessage: evt.error || prev.errorMessage,
                }
              : prev,
          )

          if (evt.status === 'completed' || evt.status === 'failed') {
            es.close()
            esRef.current = null
            await loadJob(jobId)
            await fetchJobs(searchQuery)
            if (evt.status === 'completed') {
              notify('Transcription completed.')
            } else {
              notify(evt.error || 'Transcription failed.', true)
            }
          }
        } catch {
          // Ignore parse errors
        }
      }

      es.onerror = () => {
        es.close()
        esRef.current = null
      }
    },
    [fetchJobs, loadJob, notify, searchQuery],
  )

  useEffect(() => {
    void (async () => {
      const [hRes, fRes, bRes, initialJobs] = await Promise.all([
        fetch('/api/health').then((r) => r.json() as Promise<HealthInfo>),
        fetch('/api/fixtures').then((r) => r.json() as Promise<{ fixtures: FixtureItem[] }>),
        fetch('/api/benchmark').then((r) => r.json() as Promise<{ run: BenchmarkRun | null }>),
        fetchJobs(),
      ])
      setHealth(hRes)
      setFixtures(fRes.fixtures || [])
      if (bRes.run) setBenchmarkRun(bRes.run)
      if (initialJobs && initialJobs.length > 0) {
        setActiveJob(initialJobs[0])
        if (initialJobs[0].status === 'queued' || initialJobs[0].status === 'running') {
          watchJobStream(initialJobs[0].id)
        }
      }
    })()

    let dispose: () => void = () => {}
    void registerWhisperActions({
      refreshJobs: async () => {
        await fetchJobs()
      },
      selectJob: async (id) => {
        setTab('transcript')
        await loadJob(id)
      },
    }).then((fn) => {
      dispose = fn
    })

    return () => {
      dispose()
      esRef.current?.close()
    }
  }, [fetchJobs, loadJob, watchJobStream])

  useEffect(() => {
    const timer = setTimeout(() => {
      void fetchJobs(searchQuery)
    }, 150)
    return () => clearTimeout(timer)
  }, [searchQuery, fetchJobs])

  const handleTranscribeFile = async () => {
    if (!selectedFile) return
    setSubmitting(true)
    setTab('transcript')
    notify(`Uploading and transcribing ${selectedFile.name}...`)
    try {
      const readyFile = await prepareAudioFileForUpload(selectedFile)
      const form = new FormData()
      form.append('file', readyFile)
      form.append('lang', lang)
      form.append('vad', String(vadEnabled))
      form.append('translate', String(translateEn))

      const res = await fetch('/api/transcribe', { method: 'POST', body: form })
      const data = (await res.json()) as { jobId?: string; job?: TranscriptionJob; error?: string }
      if (!res.ok || !data.jobId || !data.job) {
        notify(data.error || 'Failed to start transcription.', true)
        return
      }
      setActiveJob(data.job)
      await fetchJobs(searchQuery)
      watchJobStream(data.jobId)
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Upload failed.', true)
    } finally {
      setSubmitting(false)
    }
  }

  const handleRunFixture = async (fixture: FixtureItem) => {
    setSubmitting(true)
    setTab('transcript')
    setLang(fixture.lang)
    notify(`Running ${fixture.filename}...`)
    try {
      const res = await fetch('/api/transcribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fixtureId: fixture.id,
          lang: fixture.lang,
          vad: vadEnabled,
          translate: translateEn,
        }),
      })
      const data = (await res.json()) as { jobId?: string; job?: TranscriptionJob; error?: string }
      if (!res.ok || !data.jobId || !data.job) {
        notify(data.error || 'Failed to start sample transcription.', true)
        return
      }
      setActiveJob(data.job)
      await fetchJobs(searchQuery)
      watchJobStream(data.jobId)
    } finally {
      setSubmitting(false)
    }
  }

  const handleCopyPlain = async () => {
    if (!activeJob?.transcriptText) return
    await copyTextSafe(activeJob.transcriptText)
    notify('Copied plain transcript to clipboard.')
  }

  const handleCopyTimestamped = async () => {
    if (!activeJob?.segments.length) return
    const lines = activeJob.segments.map((s) => `[${fmtShortStamp(s.startMs)} --> ${fmtShortStamp(s.endMs)}] ${s.text}`)
    await copyTextSafe(lines.join('\n'))
    notify('Copied timestamped transcript to clipboard.')
  }

  const handleDeleteConfirm = async () => {
    if (!deleteTarget) return
    const id = deleteTarget.id
    const res = await fetch(`/api/jobs/${encodeURIComponent(id)}`, { method: 'DELETE' })
    setDeleteTarget(null)
    if (!res.ok) {
      notify('Could not delete transcript.', true)
      return
    }
    const updated = await fetchJobs(searchQuery)
    if (activeJob?.id === id) {
      setActiveJob(updated && updated.length > 0 ? updated[0] : null)
    }
    notify('Deleted transcript.')
  }

  const handleRunBenchmark = async () => {
    setRunningBenchmark(true)
    notify('Running offline English, Chinese, and VAD silence benchmarks...')
    try {
      const res = await fetch('/api/benchmark', { method: 'POST' })
      const data = (await res.json()) as { run?: BenchmarkRun; error?: string }
      if (!res.ok || !data.run) {
        notify(data.error || 'Benchmark failed.', true)
        return
      }
      setBenchmarkRun(data.run)
      notify('Offline benchmark run completed.')
    } finally {
      setRunningBenchmark(false)
    }
  }

  const visibleSegments = useMemo(() => {
    if (!activeJob) return []
    if (activeJob.status === 'completed') return activeJob.segments
    return liveSegments
  }, [activeJob, liveSegments])

  const seekToSegment = (startMs: number) => {
    if (!audioRef.current) return
    audioRef.current.currentTime = startMs / 1000
    void audioRef.current.play().catch(() => {})
  }

  return (
    <div className="studio-shell">
      <header className="studio-topbar">
        <div className="brand-group">
          <h1>Whisper Studio</h1>
          <span className="brand-meta">ggml-base-q5_1 · Silero VAD v6.2 · Offline CPU</span>
        </div>
        {health && (
          <div className={`health-pill ${health.ok ? 'ready' : 'degraded'}`}>
            {health.ok
              ? `Ready (${health.version || 'whisper.cpp'})`
              : `Engine unavailable${health.missingAssets.length ? `: missing ${health.missingAssets.join(', ')}` : ''}`}
          </div>
        )}
      </header>

      <div className="studio-grid">
        <aside className="left-rail" aria-label="Audio input and transcript history">
          <section className="panel-block">
            <h2 className="section-label">Audio Input</h2>
            <div
              className={`dropzone ${dragging ? 'dragging' : ''}`}
              onDragOver={(e) => {
                e.preventDefault()
                setDragging(true)
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={(e) => {
                e.preventDefault()
                setDragging(false)
                const dropped = e.dataTransfer.files?.[0]
                if (dropped) setSelectedFile(dropped)
              }}
            >
              <label htmlFor="asr-file-input" className="file-label">
                Choose or drop an audio file
                <span className="file-hint">{'WAV, MP3, FLAC, OGG, M4A, WebM · max 50\u00A0MiB'}</span>
              </label>
              <input
                id="asr-file-input"
                type="file"
                accept="audio/*,.wav,.mp3,.flac,.ogg,.m4a,.webm"
                className="sr-only-input"
                onChange={(e) => setSelectedFile(e.target.files?.[0] || null)}
              />
            </div>

            {selectedFile && <div className="selected-file">{selectedFile.name}</div>}

            <div className="field-row">
              <label htmlFor="asr-lang-select">Spoken Language</label>
              <select
                id="asr-lang-select"
                value={lang}
                onChange={(e) => setLang(e.target.value as AsrLang)}
              >
                <option value="auto">Auto-detect (Multilingual)</option>
                <option value="en">English (en)</option>
                <option value="zh">Chinese Mandarin (zh)</option>
              </select>
            </div>

            <label className="check-row" htmlFor="asr-vad-toggle">
              <input
                id="asr-vad-toggle"
                type="checkbox"
                checked={vadEnabled}
                onChange={(e) => setVadEnabled(e.target.checked)}
              />
              Silero Neural VAD (skip silence)
            </label>

            <label className="check-row" htmlFor="asr-translate-toggle">
              <input
                id="asr-translate-toggle"
                type="checkbox"
                checked={translateEn}
                onChange={(e) => setTranslateEn(e.target.checked)}
              />
              Translate speech into English
            </label>

            <button
              type="button"
              className="btn btn-primary"
              disabled={!selectedFile || submitting}
              onClick={handleTranscribeFile}
            >
              {submitting ? 'Starting...' : 'Transcribe Audio'}
            </button>
          </section>

          <section className="panel-block">
            <h2 className="section-label">Sample Clips</h2>
            <div className="fixture-list">
              {fixtures.map((fx) => (
                <button
                  key={fx.id}
                  type="button"
                  className="btn btn-sm fixture-btn"
                  disabled={submitting}
                  onClick={() => void handleRunFixture(fx)}
                >
                  {fx.label}
                </button>
              ))}
            </div>
          </section>

          <section className="panel-block">
            <h2 className="section-label">Saved Transcripts</h2>
            <label htmlFor="history-search-input" className="sr-only-input">
              Search saved transcripts
            </label>
            <input
              id="history-search-input"
              type="search"
              className="search-input"
              placeholder="Filter transcripts..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
            <div className="history-list" role="list">
              {jobs.length === 0 ? (
                <div className="brand-meta">No transcripts yet.</div>
              ) : (
                jobs.map((job) => (
                  <button
                    key={job.id}
                    type="button"
                    className={`history-item ${activeJob?.id === job.id ? 'active' : ''}`}
                    onClick={() => {
                      setTab('transcript')
                      void loadJob(job.id)
                      if (job.status === 'queued' || job.status === 'running') {
                        watchJobStream(job.id)
                      }
                    }}
                  >
                    <span className="history-title">{job.filename}</span>
                    <span className="history-meta">
                      <span>
                        {job.lang} · {job.status}
                      </span>
                      <span>{fmtSec(job.durationMs)}</span>
                    </span>
                  </button>
                ))
              )}
            </div>
          </section>
        </aside>

        <main className="workspace">
          <div className="tab-bar">
            <div className="tabs" role="tablist" aria-label="Workspace view">
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'transcript'}
                className={`tab-btn ${tab === 'transcript' ? 'active' : ''}`}
                onClick={() => setTab('transcript')}
              >
                Transcript & Subtitles
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'benchmark'}
                className={`tab-btn ${tab === 'benchmark' ? 'active' : ''}`}
                onClick={() => setTab('benchmark')}
              >
                Validation & Benchmark
              </button>
            </div>
          </div>

          {statusMsg && (
            <div className={`status-banner ${isErrorStatus ? 'error' : ''}`} role="status" aria-live="polite">
              {statusMsg}
            </div>
          )}

          {tab === 'transcript' ? (
            activeJob ? (
              <>
                <section className="card player-card">
                  <div className="job-summary-row">
                    <h2 className="job-name">{activeJob.filename}</h2>
                    <div className="stat-strip">
                      <span>
                        Language: <strong>{activeJob.detectedLang || activeJob.lang}</strong>
                      </span>
                      <span>
                        Duration: <strong>{fmtSec(activeJob.durationMs)}</strong>
                      </span>
                      <span>
                        Inference: <strong>{activeJob.inferenceMs ? `${activeJob.inferenceMs} ms` : '—'}</strong>
                      </span>
                      <span>
                        RTF: <strong>{activeJob.rtf ? `${activeJob.rtf}x` : '—'}</strong>
                      </span>
                      <span>
                        VAD: <strong>{activeJob.vadEnabled ? 'On' : 'Off'}</strong>
                      </span>
                    </div>
                  </div>

                  <audio
                    ref={audioRef}
                    key={activeJob.id}
                    className="audio-player"
                    controls
                    src={`/api/jobs/${encodeURIComponent(activeJob.id)}/audio`}
                    onTimeUpdate={(e) => setPlaybackMs(e.currentTarget.currentTime * 1000)}
                  />

                  {(activeJob.status === 'queued' || activeJob.status === 'running') && (
                    <div className="progress-wrap">
                      <div className="progress-head">
                        <span>Stage: {STAGE_LABELS[activeJob.stage] || activeJob.stage}</span>
                        <span>{activeJob.progressPct}%</span>
                      </div>
                      <progress className="progress-bar" max={100} value={activeJob.progressPct} />
                    </div>
                  )}

                  {activeJob.status === 'failed' && activeJob.errorMessage && (
                    <div className="status-banner error">{activeJob.errorMessage}</div>
                  )}

                  <div className="toolbar">
                    <div className="toolbar-group">
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={!activeJob.transcriptText}
                        onClick={() => void handleCopyPlain()}
                      >
                        Copy Plain Text
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={!activeJob.segments.length}
                        onClick={() => void handleCopyTimestamped()}
                      >
                        Copy Timestamped
                      </button>
                      {(['srt', 'vtt', 'txt'] as const).map((fmt) => {
                        const ready = activeJob.status === 'completed'
                        return (
                          <a
                            key={fmt}
                            className={`btn btn-sm ${ready ? '' : 'disabled'}`}
                            href={`/api/jobs/${encodeURIComponent(activeJob.id)}/export/${fmt}`}
                            download
                            aria-disabled={!ready}
                            tabIndex={ready ? undefined : -1}
                            onClick={(e) => {
                              if (!ready) e.preventDefault()
                            }}
                          >
                            Export {fmt.toUpperCase()}
                          </a>
                        )
                      })}
                    </div>
                    <button
                      type="button"
                      className="btn btn-sm btn-danger"
                      onClick={() => setDeleteTarget(activeJob)}
                    >
                      Delete
                    </button>
                  </div>
                </section>

                <section className="card cues-card" aria-label="Timestamped transcript segments">
                  <h3 className="section-label">
                    Timestamped Cues ({visibleSegments.length})
                  </h3>
                  {visibleSegments.length === 0 ? (
                    <div className="empty-state">
                      {activeJob.status === 'completed'
                        ? 'No speech segments detected in this recording.'
                        : 'Waiting for Whisper decoder output...'}
                    </div>
                  ) : (
                    <div className="cue-list">
                      {visibleSegments.map((seg) => {
                        const isPlaying = playbackMs >= seg.startMs && playbackMs <= seg.endMs
                        return (
                          <button
                            key={seg.id}
                            type="button"
                            className={`cue-row ${isPlaying ? 'playing' : ''}`}
                            onClick={() => seekToSegment(seg.startMs)}
                          >
                            <span className="cue-time">
                              {fmtShortStamp(seg.startMs)} → {fmtShortStamp(seg.endMs)}
                            </span>
                            <span className="cue-text">{seg.text}</span>
                            <span className="cue-conf">
                              {seg.meanProb !== null ? `${Math.round(seg.meanProb * 100)}%` : ''}
                            </span>
                          </button>
                        )
                      })}
                    </div>
                  )}
                </section>
              </>
            ) : (
              <div className="card empty-state">
                <p>Select an audio file or run a sample clip to transcribe speech offline with timestamps and SRT subtitles.</p>
              </div>
            )
          ) : (
            <section className="card">
              <div className="job-summary-row" style={{ marginBottom: 12 }}>
                <div>
                  <h2 className="job-name">Deterministic Offline ASR Benchmark</h2>
                  <p className="brand-meta" style={{ margin: '2px 0 0' }}>
                    Measures live WER, CER, latency, Real-Time Factor (RTF), SRT output validity, and Silero VAD silence suppression.
                  </p>
                </div>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={runningBenchmark}
                  onClick={() => void handleRunBenchmark()}
                >
                  {runningBenchmark ? 'Running Benchmark...' : 'Run ASR Benchmark'}
                </button>
              </div>

              {benchmarkRun ? (
                <>
                  <p className="brand-meta" style={{ marginBottom: 10 }}>
                    Engine: {benchmarkRun.engineVersion} · Run {benchmarkRun.id}
                  </p>
                  <table className="bench-table">
                    <thead>
                      <tr>
                        <th>Fixture</th>
                        <th>Lang</th>
                        <th>VAD</th>
                        <th>WER</th>
                        <th>CER</th>
                        <th>Segments</th>
                        <th>Latency</th>
                        <th>RTF</th>
                        <th>SRT</th>
                      </tr>
                    </thead>
                    <tbody>
                      {benchmarkRun.cases.map((c, idx) => (
                        <tr key={`${c.fixtureId}-${idx}`}>
                          <td>{c.fixtureId}</td>
                          <td>{c.lang}</td>
                          <td>{c.vadEnabled ? 'On' : 'Off'}</td>
                          <td>{c.wer !== null ? `${(c.wer * 100).toFixed(2)}%` : '—'}</td>
                          <td>{c.cer !== null ? `${(c.cer * 100).toFixed(2)}%` : '—'}</td>
                          <td>{c.segmentCount}</td>
                          <td>{c.inferenceMs} ms</td>
                          <td>{c.rtf ? `${c.rtf}x` : '—'}</td>
                          <td>{c.srtValid ? 'Valid' : 'Invalid'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </>
              ) : (
                <div className="empty-state">Click Run ASR Benchmark to measure real accuracy and speed on bundled clips.</div>
              )}
            </section>
          )}
        </main>
      </div>

      {deleteTarget && (
        <dialog open className="confirm-modal" aria-labelledby="delete-modal-title">
          <h3 id="delete-modal-title" style={{ margin: '0 0 8px' }}>
            Delete Transcript
          </h3>
          <p style={{ margin: 0, color: 'var(--muted)' }}>
            Remove <strong>{deleteTarget.filename}</strong> and its saved audio and SRT/VTT files from disk?
          </p>
          <div className="modal-actions">
            <button type="button" className="btn btn-sm" onClick={() => setDeleteTarget(null)}>
              Cancel
            </button>
            <button type="button" className="btn btn-sm btn-danger" onClick={() => void handleDeleteConfirm()}>
              Confirm Delete
            </button>
          </div>
        </dialog>
      )}
    </div>
  )
}
