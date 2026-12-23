# Go and Rust program tasks

Create a Go or Rust program task with one source file, optional standard input, and the expected standard output. Keep inputs and output within 64 KiB. The reference agent captures stdout, and the API compares it byte for byte with the expected output. Include trailing newlines in the expected output when the program prints them.

Register the agent with the go-program or rust-program capability. Install rootless Podman with working memory, CPU and PID controls, then pull the compiler images before running:

~~~sh
podman pull docker.io/library/golang:1.25-alpine
podman pull docker.io/library/rust:1.90-alpine
AGENT_ENABLE_NATIVE_PROGRAMS=1 pnpm --filter @agentflow/reference-agent start once
~~~

The agent never compiles or runs these programs directly on the host. Both stages run in the same disposable container without network access or host mounts. The container has a read-only image, a bounded temporary workspace, one CPU, 512 MiB of memory, and a wall timeout. Supply single-file programs using the language standard library. Package resolution and toolchain downloads are disabled at runtime.

Run the real container checks with the images available locally.

~~~sh
AGENT_TEST_NATIVE_CONTAINERS=1 pnpm --filter @agentflow/reference-agent test test/native.test.ts
~~~
