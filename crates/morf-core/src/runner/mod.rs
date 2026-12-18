//! FFmpeg runner: progress parsing, process execution with cancellation,
//! output verification, and the bounded-concurrency job queue.

pub mod process;
pub mod progress;
pub mod queue;
pub mod verify;
