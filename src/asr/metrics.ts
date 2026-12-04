function levenshtein<T>(a: T[], b: T[]): number {
  const m = a.length
  const n = b.length
  if (m === 0) return n
  if (n === 0) return m

  let prev = Array.from({ length: n + 1 }, (_, i) => i)
  let curr = new Array<number>(n + 1).fill(0)

  for (let i = 1; i <= m; i++) {
    curr[0] = i
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost)
    }
    const tmp = prev
    prev = curr
    curr = tmp
  }
  return prev[n]
}

function normalizeWords(text: string): string[] {
  const clean = text
    .toLowerCase()
    .replace(/[\p{P}\p{S}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return clean ? clean.split(' ') : []
}

function normalizeChars(text: string): string[] {
  const clean = text
    .toLowerCase()
    .replace(/[\p{P}\p{S}\s]+/gu, '')
  return Array.from(clean)
}

export function computeWer(reference: string, hypothesis: string): number {
  const ref = normalizeWords(reference)
  const hyp = normalizeWords(hypothesis)
  if (ref.length === 0) return hyp.length === 0 ? 0 : 1
  return Number((levenshtein(ref, hyp) / ref.length).toFixed(4))
}

export function computeCer(reference: string, hypothesis: string): number {
  const ref = normalizeChars(reference)
  const hyp = normalizeChars(hypothesis)
  if (ref.length === 0) return hyp.length === 0 ? 0 : 1
  return Number((levenshtein(ref, hyp) / ref.length).toFixed(4))
}

export function computeRtf(inferenceMs: number, durationMs: number): number {
  if (durationMs <= 0) return 0
  return Number((inferenceMs / durationMs).toFixed(3))
}
