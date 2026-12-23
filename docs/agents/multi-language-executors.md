# Multi-Language Task Executors (Go, Rust, Python, JavaScript)

The reference agent supports `code-exec` tasks in addition to `csv-aggregate` and `js-function`.

## Supported Languages

- `go` (executed via `go run` with `GOPROXY=off` and an isolated `GOCACHE` inside a temporary directory)
- `rust` (compiled with `rustc` and executed inside an isolated temporary directory)
- `python` (executed with `python3 -I`)
- `javascript` (executed with Node and `--max-old-space-size`)

If `spec.language` is omitted, `detectTaskLanguage(spec.source)` infers the language from the source text.

## Isolation & Resource Limits

- **Environment**: Secret keys and agent credentials are stripped; only `PATH`, `HOME`, and `TMPDIR` (pointing to the ephemeral temp directory) are exposed.
- **Timeouts**: `Math.min(taskTimeoutMs, spec.limits.timeoutMs)` kills runaway processes with `SIGKILL` and raises `SandboxError("timeout", ...)`.
- **Network & Unsafe APIs**: `allowNetwork` is locked to `false`; static checks reject `net/http`, `os/exec`, `std::net`, `std::process::Command`, `std::fs::write`, `socket`, `subprocess`, and `child_process`.
