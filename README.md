# Whisper Studio (`whisper.cpp` for Dopame OS)

An offline Speech-to-Text and subtitling studio powered by **`ggml-org/whisper.cpp` v1.9.6** (`whisper-cli`), bundled with multilingual **`ggml-base-q5_1.bin`** (`56.94 MB`) and **`ggml-silero-v6.2.0.bin`** (`0.84 MB`) neural Voice Activity Detection, `bun:sqlite` persistence, and a desktop React workspace.

## Upstream

- **Repository:** `https://github.com/ggml-org/whisper.cpp`
- **Pinned Version:** `v1.9.6` (`upstream/` git submodule)
- **License:** MIT License (`LICENSE`; see `THIRD_PARTY_NOTICES.md` and `models/LICENSE`)

## Changes

- Added `src/` Bun backend (`src/server.ts`, `src/asr/`, `src/audio/`, `src/db/sqlite.ts`, `src/config/paths.ts`) running native `whisper-cli` with `-pp` SSE progress streaming, HTTP `Range` (`206 Partial Content`) audio scrubbing, `.srt`/`.vtt`/`.txt`/`.json` generation, and `bun:sqlite` persistence in `$ACDE_APP_DATA`.
- Added `web/` accessible studio SPA (`dist/web/`) with synchronized audio cue playback, one-click plain & timestamped copy, subtitle exports, searchable transcript history, browser `AudioContext` pre-conversion for `.m4a`/`.webm` recordings, and `acde:actions` support.
- Bundled `models/ggml-base-q5_1.bin` and `models/ggml-silero-v6.2.0.bin` for 100% offline multilingual (`en`, `zh`, `auto`, translate-to-EN) CPU inference and VAD silence gating.
- Added reproducible Linux x86_64 build & offline validation tooling (`scripts/build-whisper-linux.sh`, `scripts/validate-ml.ts`, `.github/workflows/build-linux-whisper.yml`, `.github/workflows/check.yml`).

## Services

- **Shipped Native Binary:** `whisper-cli` v1.9.6 (`vendor/linux-x86_64/bin/whisper-cli` on Linux), invoked per job by `src/server.ts` with a single-slot CPU queue (`-t min(4, cpus)`). Built with `miniaudio` + `stb_vorbis` so WAV, MP3, FLAC, and OGG decode directly without requiring FFmpeg.
- **Installed on site:** None. Runs 100% offline.

## Checking the Core Features

1. **English Transcription with Live Progress:** Choose an English audio file (or click `jfk_en.wav`), confirm language `English (en)` or `Auto-detect`, click **Transcribe Audio**, and watch the live `0% → 100%` progress bar stream until completion.
2. **Timestamped Cues & Copy:** Inspect the timestamped segment list alongside the audio player, click any cue row to jump playback to that timestamp, and use **Copy Plain Text** or **Copy Timestamped**.
3. **Export SRT Subtitles:** Click **Export SRT** (or **Export VTT** / **Export TXT**) to download the generated `.srt` subtitle file.
4. **Chinese Transcription (`zh`):** Switch **Spoken Language** to `Chinese Mandarin (zh)`, upload a Mandarin recording (or click `zh_sample.wav`), and verify the Simplified Chinese transcript and timestamps.
5. **Persistence Across Restart:** Relaunch the app and confirm all recordings, transcripts, and `.srt`/`.vtt` exports remain in **Saved Transcripts** (`$ACDE_APP_DATA`).

## New Features

1. **Silero Neural VAD Pre-Filtering (`ggml-silero-v6.2.0.bin`):** Toggleable Voice Activity Detection (`--vad`) skips silence gaps and suppresses repetition hallucinations.
2. **Synchronized Audio Scrubber, Token Confidence & Translation Mode:** Clickable cue rows track active playback via HTTP `206` byte-range streaming, display decoder token confidence percentages (`-ojf`), and optionally translate speech to English (`-tr`).
3. **Searchable Persistent Transcript Library:** Saved recordings, cue JSON, and exports live in `bun:sqlite` with instant keyword filtering across sessions.
4. **In-App Deterministic WER/CER & RTF Benchmark Suite:** Open **Validation & Benchmark** and click **Run ASR Benchmark** (`POST /api/benchmark`) to measure live English WER, Chinese CER, latency, Real-Time Factor, and Silero VAD silence suppression.

## Manager AI

- **Operable (`+10`):** Semantic HTML inputs (`<label>`, `<select>`, `<input>`, `<button>`), `role="status"` live updates, and accessible `<dialog open>` delete confirmation.
- **Callable (`+15`):** Declares `transcribe_audio`, `export_subtitles`, `list_transcripts`, and `run_asr_benchmark` in `acde.config.jsonc` (`web/src/acdeActions.ts`).

## Known Limitations

- CPU-only inference (`ggml-base-q5_1.bin` ~74M quantized parameters); single active transcription job queued sequentially to keep UI responsive.
- Native CLI directly decodes WAV, MP3, FLAC, and OGG; `.m4a` and `.webm` uploads are converted client-side via Web Audio `AudioContext` to 16 kHz mono WAV before upload.

## Linux x86_64 Validation Results (Run `47265282222`, `ubuntu-24.04`)

Verified on compiled `whisper.cpp version: 1.9.6-dev` (`ggml-base-q5_1.bin` + `ggml-silero-v6.2.0.bin`):

| Fixture | Language | VAD | Segments | Error Rate | Inference Latency | RTF | Output Check |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| `jfk_en.wav` (`11.0 s`) | `en` | Off | `1` | `0.00%` WER (`cliParityCer`/`Wer: 0`) | `1,430 ms` | `0.13x` | Exact CLI parity; valid `.srt` (`143 B`); HTTP `206` Range |
| `jfk_en.wav` (`11.0 s`) | `en` | On (`v6.2.0`) | `2` | `0.00%` WER | `1,432 ms` (warm p50 `1,467 ms`) | `0.13x` | SSE progress `[2, 98, 100]` |
| `zh_sample.wav` (`4.28 s`) | `zh` | On (`v6.2.0`) | `1` | `50.0%` raw CER (Traditional/Simplified script & `base-q5_1` phonetic variance on fast speech) | `1,269 ms` | `0.296x` | Valid `.srt` |
| `silence_only.wav` (`3.0 s`) | `auto` | On (`v6.2.0`) | `0` | `0.00%` | `85 ms` | `0.028x` | Zero hallucinated speech (`status: completed`) |

- Corrupt non-audio uploads return HTTP `422 INVALID_AUDIO`; jobs persist across backend stop & restart (`persistedAfterRestart: true`); Bun backend process RSS observed at `51.3 MiB`.

## AI Tools Used

- Built with assistance from Antigravity for architecture, Dopame OS packaging (`acdev 1.2.3`), TypeScript/React implementation, and validation scripts.
