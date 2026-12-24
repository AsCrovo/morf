//! `morf-core` is the pure, headless engine behind Morf.
//!
//! It has zero Tauri, UI, or host-shell dependencies and is designed to be
//! reused by future hosts such as `crates/morf-mcp`. Every public DTO
//! serializes with `#[serde(rename_all = "camelCase")]` so the JSON contract
//! matches the TypeScript definitions in `apps/desktop/src/shared/channels.ts`
//! byte for byte.

pub mod atomic_replace;
pub mod config_store;
pub mod env;
pub mod guard;
pub mod media_scanner;
pub mod naming;
pub mod planner;
pub mod presets;
pub mod probe;
pub mod repair;
pub mod runner;
pub mod schema;
pub mod secret_store;

pub use presets::multi_range;
pub use presets::store as preset_store;
pub use schema::*;
