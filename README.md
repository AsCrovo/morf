# Morf

Morf is a local-first AI media processing workbench built around a decoupled, headless core engine (`@morf/core`). It turns natural-language requests into safe, inspectable FFmpeg execution plans that run entirely on your machine.

## Architecture

- **`@morf/core`** (`packages/core`) — Pure TypeScript engine with zero UI or Electron dependencies.
  - **Media probing** — wraps `ffprobe` to summarize video, audio, and subtitle streams, including HDR, bit depth, and image-based subtitles.
  - **Environment & hardware discovery** — locates `ffmpeg` / `ffprobe` and smoke-tests hardware encoders (AMD AMF, NVIDIA NVENC, Intel QSV, Apple VideoToolbox, VAAPI).
  - **Planner** — combines media probe summaries, verified hardware capabilities, and user intent through an LLM provider to produce a structured `ExecutionPlan`.
  - **Safety guard** — validates every argument array before execution, blocks shell chaining and network protocols, and prevents overwriting source files.
  - **Runner & queue** — executes FFmpeg with `shell: false`, parses `-progress` output, verifies outputs, supports cancellation, and triggers bounded automatic repair on failure.
  - **Presets & repair** — portable built-in preset templates (`morf-preset-v1`) and diagnostic repair proposals for failed jobs.
- **`apps/desktop`** and **`packages/mcp`** are planned for later milestones and are not part of this initial package.

## Prerequisites

- **Node.js** >= 22
- **pnpm** (workspace manager)
- **FFmpeg** and **FFprobe** available on `PATH` (or configured explicitly / via a managed bin directory)

## Getting Started

```sh
pnpm install
pnpm -r typecheck
pnpm -r build
pnpm test
```

Additional test scripts:

```sh
pnpm test:unit          # unit tests only
pnpm test:integration   # real FFmpeg integration tests
```

## License

MIT — see [LICENSE](./LICENSE).
