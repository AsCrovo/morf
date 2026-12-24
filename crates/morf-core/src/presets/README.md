# Morf 预设系统开发指南

预设逻辑已集中收敛到前后端两个独立目录。**新增或修改预设时，只需阅读和改动以下目录**，无需扫描 `runner`、`guard`、`service.rs`、`TaskQueue.tsx` 等无关模块。

## 目录结构（唯一真源）

### Rust 引擎：`crates/morf-core/src/presets/`
- `mod.rs` — 对外门面（`builtin_presets`、`render_preset`、`render_preset_with_durations`、`render_preset_prompt`、`render_preset_plan`、`PresetStore` 等）
- `registry.rs` — 内置预设汇总清单、`PresetKind` 分发调度、执行方案摘要与警告文案
- `render.rs` — 参数校验、`{{param}}` 占位符替换、命令/提示词模板渲染、JSON 导入导出
- `multi_range.rs` — `multi-time-range-concat` 确定性多区间保留/删除与拼接任务链引擎
- `store.rs` — `presets.json` 持久化存储、内置预设保护、损坏备份与合并策略
- `builtin/` — 按领域拆分的内置预设定义：
  - `mod.rs` — 公共参数构建器（`param_string` / `param_number` / `param_select` / `args`）
  - `transcode.rs` — 转码、硬件压缩、倍速调整
  - `clip_range.rs` — 无损裁剪、去片、拼接、多区间拼接
  - `audio_subtitle.rs` — 音轨提取、字幕提取与烧录
  - `gif_image.rs` — 调色板 GIF 与图片批量转换

> 兼容性：`crates/morf-core/src/lib.rs` 通过 `pub use presets::multi_range;` 和 `pub use presets::store as preset_store;` 保留了原有模块路径。

### 前端 UI：`apps/desktop/src/renderer/src/presets/`
- `index.ts` — 统一导出门面（供 `App.tsx`、`PromptConsole.tsx`、`PlanReviewCard.tsx`、`useMorfStore.ts` 使用）
- `registry.ts` — 前端预设 UI 扩展注册表（快捷场景芯片、编辑器类型映射、提示词格式化、时长依赖标记、自定义草稿构建）
- `time-range.ts` — H:M:S 时间区间解析、校验、提示词生成与序列化
- `TimeRangeBuilder.tsx` — 交互式多区间 H:M:S 编辑组件
- `PresetEditorForm.tsx` — 自定义预设新建/编辑表单
- `PresetsDrawer.tsx` — 预设库抽屉容器与参数面板

## 新增 / 修改预设清单

### 1. 新增内置 FFmpeg 命令预设（`kind: Command`）
1. 在 `crates/morf-core/src/presets/builtin/<领域>.rs` 中新增构造函数（全部文案使用简体中文，`id` 全局唯一）。
2. 在 `crates/morf-core/src/presets/registry.rs` 的 `builtin_presets()` 中注册 1 行。
3. 无需修改前端代码，`PresetsDrawer` 会自动按 `parameters` 渲染表单。

### 2. 新增内置自然语言指令预设（`kind: Prompt`）
1. 在 `builtin/<领域>.rs` 中设置 `kind: Some(PresetKind::Prompt)`、`argv_template: vec![]`、`prompt_template: Some("...")`。
2. 在 `registry.rs` 的 `builtin_presets()` 中注册 1 行。
3. 如需隐藏快捷芯片或自定义 UI 行为，在 `apps/desktop/src/renderer/src/presets/registry.ts` 中登记该 `id` 即可。

### 3. 新增带自定义 UI 的确定性预设
1. **Rust**：在 `presets/` 下新增生成器模块，在 `PresetKind`（`schema.rs`）和 `registry.rs` 中接入分发分支，并在 `builtin/` 注册定义。
2. **前端**：在 `apps/desktop/src/renderer/src/presets/` 下新增编辑器组件，并在 `presets/registry.ts` 中映射其 `editor`、`formatPrompt`、`needsDurations` 等行为；`PresetsDrawer.tsx` 按注册表渲染。

## 验证命令
- Rust：`cargo test -p morf-core`（完整 CI：`cargo test --workspace`）
- 前端：`pnpm typecheck && pnpm test && pnpm build`
