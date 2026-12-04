import { Database } from 'bun:sqlite'
import { readdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { getAppPaths } from '../config/paths'

export type AsrLang = 'auto' | 'en' | 'zh'
export type JobStatus = 'queued' | 'running' | 'completed' | 'failed'

export interface TranscriptSegment {
  id: number
  startMs: number
  endMs: number
  text: string
  meanProb: number | null
}

export interface TranscriptionJob {
  id: string
  filename: string
  mimeType: string
  audioBytes: number
  durationMs: number
  lang: AsrLang
  detectedLang: string
  vadEnabled: boolean
  translateEn: boolean
  status: JobStatus
  stage: string
  progressPct: number
  transcriptText: string
  segments: TranscriptSegment[]
  segmentCount: number
  inferenceMs: number
  rtf: number
  srtBytes: number
  audioPath: string
  srtPath: string | null
  vttPath: string | null
  txtPath: string | null
  jsonPath: string | null
  errorMessage: string | null
  createdAt: string
}

export interface AsrBenchmarkCase {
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

export interface AsrBenchmarkRun {
  id: string
  engineVersion: string
  createdAt: string
  cases: AsrBenchmarkCase[]
}

interface JobRow {
  id: string
  filename: string
  mime_type: string
  audio_bytes: number
  duration_ms: number
  lang: AsrLang
  detected_lang: string
  vad_enabled: number
  translate_en: number
  status: JobStatus
  stage: string
  progress_pct: number
  transcript_text: string
  segments_json: string
  segment_count: number
  inference_ms: number
  rtf: number
  srt_bytes: number
  audio_path: string
  srt_path: string | null
  vtt_path: string | null
  txt_path: string | null
  json_path: string | null
  error_message: string | null
  created_at: string
}

let dbInstance: Database | null = null
let activeDbFile = ''

function getDb(): Database {
  const paths = getAppPaths()
  if (dbInstance && activeDbFile === paths.dbFile) return dbInstance
  if (dbInstance) {
    dbInstance.close(false)
    dbInstance = null
  }

  const db = new Database(paths.dbFile, { create: true })
  db.exec('PRAGMA journal_mode = WAL;')
  db.exec(`
    CREATE TABLE IF NOT EXISTS transcription_jobs (
      id TEXT PRIMARY KEY,
      filename TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      audio_bytes INTEGER NOT NULL,
      duration_ms INTEGER DEFAULT 0,
      lang TEXT NOT NULL,
      detected_lang TEXT DEFAULT '',
      vad_enabled INTEGER NOT NULL DEFAULT 1,
      translate_en INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      stage TEXT NOT NULL,
      progress_pct INTEGER DEFAULT 0,
      transcript_text TEXT DEFAULT '',
      segments_json TEXT DEFAULT '[]',
      segment_count INTEGER DEFAULT 0,
      inference_ms INTEGER DEFAULT 0,
      rtf REAL DEFAULT 0,
      srt_bytes INTEGER DEFAULT 0,
      audio_path TEXT NOT NULL,
      srt_path TEXT,
      vtt_path TEXT,
      txt_path TEXT,
      json_path TEXT,
      error_message TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS asr_benchmark_runs (
      id TEXT PRIMARY KEY,
      engine_version TEXT NOT NULL,
      results_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `)

  // Sweep orphaned tmp dirs and mark interrupted jobs failed
  try {
    for (const entry of readdirSync(paths.tmpDir)) {
      rmSync(path.join(paths.tmpDir, entry), { recursive: true, force: true })
    }
  } catch {
    // Ignore tmp sweep error
  }
  db.prepare(
    `UPDATE transcription_jobs
     SET status = 'failed', stage = 'failed', error_message = 'Interrupted by app restart'
     WHERE status IN ('queued', 'running')`,
  ).run()

  dbInstance = db
  activeDbFile = paths.dbFile
  return db
}

export function closeDb(): void {
  if (dbInstance) {
    dbInstance.close(false)
    dbInstance = null
    activeDbFile = ''
  }
}

function rowToJob(row: JobRow): TranscriptionJob {
  let segments: TranscriptSegment[] = []
  try {
    segments = JSON.parse(row.segments_json || '[]') as TranscriptSegment[]
  } catch {
    segments = []
  }
  return {
    id: row.id,
    filename: row.filename,
    mimeType: row.mime_type,
    audioBytes: row.audio_bytes,
    durationMs: row.duration_ms,
    lang: row.lang,
    detectedLang: row.detected_lang,
    vadEnabled: row.vad_enabled === 1,
    translateEn: row.translate_en === 1,
    status: row.status,
    stage: row.stage,
    progressPct: row.progress_pct,
    transcriptText: row.transcript_text,
    segments,
    segmentCount: row.segment_count,
    inferenceMs: row.inference_ms,
    rtf: row.rtf,
    srtBytes: row.srt_bytes,
    audioPath: row.audio_path,
    srtPath: row.srt_path,
    vttPath: row.vtt_path,
    txtPath: row.txt_path,
    jsonPath: row.json_path,
    errorMessage: row.error_message,
    createdAt: row.created_at,
  }
}

export function insertJob(job: TranscriptionJob): void {
  const db = getDb()
  db.prepare(`
    INSERT INTO transcription_jobs (
      id, filename, mime_type, audio_bytes, duration_ms, lang, detected_lang,
      vad_enabled, translate_en, status, stage, progress_pct, transcript_text,
      segments_json, segment_count, inference_ms, rtf, srt_bytes, audio_path,
      srt_path, vtt_path, txt_path, json_path, error_message, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    job.id,
    job.filename,
    job.mimeType,
    job.audioBytes,
    job.durationMs,
    job.lang,
    job.detectedLang,
    job.vadEnabled ? 1 : 0,
    job.translateEn ? 1 : 0,
    job.status,
    job.stage,
    job.progressPct,
    job.transcriptText,
    JSON.stringify(job.segments),
    job.segmentCount,
    job.inferenceMs,
    job.rtf,
    job.srtBytes,
    job.audioPath,
    job.srtPath,
    job.vttPath,
    job.txtPath,
    job.jsonPath,
    job.errorMessage,
    job.createdAt,
  )
}

export function updateJobProgress(id: string, status: JobStatus, stage: string, progressPct: number): void {
  getDb()
    .prepare('UPDATE transcription_jobs SET status = ?, stage = ?, progress_pct = ? WHERE id = ?')
    .run(status, stage, progressPct, id)
}

export function updateJobCompleted(
  id: string,
  patch: {
    detectedLang: string
    durationMs: number
    transcriptText: string
    segments: TranscriptSegment[]
    inferenceMs: number
    rtf: number
    srtBytes: number
    srtPath: string | null
    vttPath: string | null
    txtPath: string | null
    jsonPath: string | null
  },
): void {
  getDb()
    .prepare(`
      UPDATE transcription_jobs
      SET status = 'completed', stage = 'completed', progress_pct = 100,
          detected_lang = ?, duration_ms = ?, transcript_text = ?,
          segments_json = ?, segment_count = ?, inference_ms = ?, rtf = ?,
          srt_bytes = ?, srt_path = ?, vtt_path = ?, txt_path = ?, json_path = ?,
          error_message = NULL
      WHERE id = ?
    `)
    .run(
      patch.detectedLang,
      patch.durationMs,
      patch.transcriptText,
      JSON.stringify(patch.segments),
      patch.segments.length,
      patch.inferenceMs,
      patch.rtf,
      patch.srtBytes,
      patch.srtPath,
      patch.vttPath,
      patch.txtPath,
      patch.jsonPath,
      id,
    )
}

export function updateJobFailed(id: string, errorMessage: string): void {
  getDb()
    .prepare(`UPDATE transcription_jobs SET status = 'failed', stage = 'failed', error_message = ? WHERE id = ?`)
    .run(errorMessage, id)
}

export function getJobById(id: string): TranscriptionJob | null {
  const row = getDb().prepare('SELECT * FROM transcription_jobs WHERE id = ?').get(id) as JobRow | null
  return row ? rowToJob(row) : null
}

export function listJobs(query?: string, lang?: string): TranscriptionJob[] {
  const clauses: string[] = []
  const params: string[] = []

  if (query && query.trim().length > 0) {
    clauses.push('(filename LIKE ? OR transcript_text LIKE ?)')
    const like = `%${query.trim()}%`
    params.push(like, like)
  }
  if (lang && lang !== 'all') {
    clauses.push('lang = ?')
    params.push(lang)
  }

  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
  const rows = getDb()
    .prepare(`SELECT * FROM transcription_jobs ${where} ORDER BY created_at DESC LIMIT 100`)
    .all(...params) as JobRow[]
  return rows.map(rowToJob)
}

export function deleteJobRecord(id: string): TranscriptionJob | null {
  const existing = getJobById(id)
  if (!existing) return null
  getDb().prepare('DELETE FROM transcription_jobs WHERE id = ?').run(id)
  return existing
}

export function insertBenchmarkRun(run: AsrBenchmarkRun): void {
  getDb()
    .prepare('INSERT INTO asr_benchmark_runs (id, engine_version, results_json, created_at) VALUES (?, ?, ?, ?)')
    .run(run.id, run.engineVersion, JSON.stringify(run.cases), run.createdAt)
}

export function getLatestBenchmarkRun(): AsrBenchmarkRun | null {
  const row = getDb()
    .prepare('SELECT * FROM asr_benchmark_runs ORDER BY created_at DESC LIMIT 1')
    .get() as { id: string; engine_version: string; results_json: string; created_at: string } | null
  if (!row) return null
  return {
    id: row.id,
    engineVersion: row.engine_version,
    createdAt: row.created_at,
    cases: JSON.parse(row.results_json) as AsrBenchmarkCase[],
  }
}
