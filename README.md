# Morf

Morf is a local-first AI media processing workbench. It turns natural-language requests into safe, inspectable FFmpeg execution plans that run entirely on your machine. The desktop app is a Tauri 2 shell over a pure Rust engine.

## Architecture

```
apps/desktop/          Tauri 2 desktop app
  src/renderer/        React + Tailwind UI (Vite)
  src/shared/          TypeScript IPC contract (IpcResult / camelCase DTOs)
  src-tauri/           Thin Tauri 2 host: commands, capabilities, config
crates/morf-core/      Headless Rust engine (no Tauri / UI dependencies)
```

### `crates/morf-core` — headless engine

- **`schema`** — Shared DTOs with camelCase serde matching the TypeScript contract (`IpcResult<T>`, `ExecutionPlan`, `JobSpec`, `QueueJobRecord`, …).
- **`probe`** — Runs `ffprobe` and summarizes video / audio / subtitle streams (HDR, bit depth, image-based subtitles), plus hardware encoder discovery with smoke tests (AMD AMF, NVIDIA NVENC, Intel QSV, Apple VideoToolbox, VAAPI).
- **`env`** — Resolves `ffmpeg` / `ffprobe` from an explicit path, a managed bin directory, or `PATH`, and gets managed FFmpeg downloads with SHA-256 verification and zip-slip-protected extraction.
- **`guard`** — Validates every FFmpeg argv before execution: rejects executables in `argv[0]`, shell chaining tokens (allowing legitimate `;` inside `-vf` / `-af` / `-filter_complex` filtergraphs), network / concat protocols, path traversal, and input overwrites; resolves conflicts with `rename` / `overwrite` / `skip`.
- **`planner`** — LLM provider clients (OpenAI-compatible, Ollama, Anthropic, Gemini), the media-engineering system prompt, robust JSON extraction, schema validation, and one automatic correction retry.
- **`repair`** — Cleans FFmpeg stderr noise and asks an LLM for a corrected argv, re-validated through the guard.
- **`runner`** — Zero-shell FFmpeg process execution with hidden console windows on Windows, `-progress pipe:1` parsing (chunk-safe, indeterminate durations), output verification, and a bounded-concurrency job queue (1..4) with pause / resume / cancel / retry / dispose and bounded auto-repair.
- **`presets`** — Self-contained preset subsystem (`crates/morf-core/src/presets/`): twelve portable built-in presets (`morf-preset-v1`) grouped by domain, unified `PresetKind` dispatch registry, multi-range deterministic generator, JSON export/import, and `presets.json` store. See [`crates/morf-core/src/presets/README.md`](./crates/morf-core/src/presets/README.md) (alongside frontend `apps/desktop/src/renderer/src/presets/`) as the single source of truth for adding or modifying presets.
- **`config_store`** — Persistent `config.json` with corrupt-file backup and recovery.
- **`secret_store`** — API keys stored only in the OS credential store (`keyring`, service `dev.morf.desktop`); masked previews only ever reach the UI.
- **`media_scanner`** — Recursive media directory expansion (depth cap 5, whitelist, dedupe).

### `apps/desktop/src-tauri` — thin host

Tauri 2 commands wrap `MorfService` (one `IpcResult<T>` envelope per call), forward queue and download events (`morf://queue-event`, `morf://queue-snapshot`, `morf://download-progress`), and shut down in-flight FFmpeg child processes on exit so no orphan processes survive.

## Prerequisites

- **Node.js** >= 22 and **pnpm** 12.5.1 (see `packageManager` in `package.json`)
- **Rust** >= 1.92 (Tauri 2.13 toolchain requirement)
- **FFmpeg** and **FFprobe** on `PATH`, configured explicitly in Settings, or installed via the managed download action
- **WebView2 Runtime** (preinstalled on current Windows 10/11)

## Development

```sh
pnpm install
pnpm typecheck        # TypeScript strict check (renderer + shared + tests)
pnpm build            # Vite production build of the renderer
pnpm test             # Vitest unit tests
pnpm tauri dev        # Tauri dev window (runs Vite on http://127.0.0.1:5173)
cargo test --workspace
```

## Building the Windows installer

CI builds the app on `windows-latest` via `.github/workflows/build-windows.yml`:

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm build`
- `cargo test --workspace`
- `pnpm --filter @morf/desktop tauri build --bundles nsis`
- Artifacts uploaded as `morf-windows-x64`:
  - `Morf-0.2.0-Portable-x64.exe` (standalone `morf.exe`)
  - `Morf-0.2.0-Setup-x64.exe` (NSIS installer per-user)

To build locally on Windows with Rust + MSVC installed:

```sh
pnpm install --frozen-lockfile
pnpm --filter @morf/desktop tauri build --bundles nsis
```

## License

MIT — see [LICENSE](./LICENSE).
