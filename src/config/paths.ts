import { existsSync, mkdirSync } from 'node:fs'
import path from 'node:path'

export interface AppPaths {
  bundleRoot: string
  webDistDir: string
  modelsDir: string
  vendorLinuxDir: string
  fixturesDir: string
  dataRoot: string
  dbDir: string
  dbFile: string
  uploadsDir: string
  outputsDir: string
  tmpDir: string
}

function resolveBundleRoot(): string {
  const candidates = [
    path.resolve(import.meta.dir, '..'),
    path.resolve(import.meta.dir, '../..'),
    import.meta.dir,
    process.cwd(),
  ]
  for (const dir of candidates) {
    if (existsSync(path.join(dir, 'models', 'ggml-base-q5_1.bin'))) {
      return dir
    }
  }
  return path.resolve(import.meta.dir, '../..')
}

let cachedPaths: AppPaths | null = null
let cachedDataRoot = ''

/**
 * Resolves read-only bundled asset directories relative to import.meta.dir and
 * writable persistence directories inside ACDE_APP_DATA.
 */
export function getAppPaths(): AppPaths {
  const dataRoot = path.resolve(process.env.ACDE_APP_DATA || process.cwd())
  if (cachedPaths && cachedDataRoot === dataRoot) return cachedPaths

  const bundleRoot = resolveBundleRoot()
  const dbDir = path.join(dataRoot, 'db')
  const uploadsDir = path.join(dataRoot, 'uploads')
  const outputsDir = path.join(dataRoot, 'outputs')
  const tmpDir = path.join(dataRoot, 'tmp')

  for (const dir of [dataRoot, dbDir, uploadsDir, outputsDir, tmpDir]) {
    mkdirSync(dir, { recursive: true })
  }

  cachedDataRoot = dataRoot
  cachedPaths = {
    bundleRoot,
    webDistDir: path.join(bundleRoot, 'dist', 'web'),
    modelsDir: path.join(bundleRoot, 'models'),
    vendorLinuxDir: path.join(bundleRoot, 'vendor', 'linux-x86_64'),
    fixturesDir: path.join(bundleRoot, 'fixtures'),
    dataRoot,
    dbDir,
    dbFile: path.join(dbDir, 'whispercpp.sqlite'),
    uploadsDir,
    outputsDir,
    tmpDir,
  }
  return cachedPaths
}
