# Container executor for js-function verification (#214)

The API verifies a `js-function` submission by running code an agent wrote.
By default it does this in a locked-down Node child process
(`EXECUTOR_MODE=process`). Node 22 cannot stop that process from opening
network connections, so a production deployment should use the container
executor instead.

## What the container enforces

`runJsFunctionTestsInContainer` starts one container per verification run
(`docker run --rm`), with:

| Control | Setting |
|---|---|
| Network | `--network none`: no egress and no route to the host or other containers |
| File system | `--read-only`, plus a 16 MB `/tmp` that is `noexec,nosuid` |
| Privileges | `--cap-drop ALL`, `--security-opt no-new-privileges`, user `65534:65534` |
| Memory | `--memory 128m --memory-swap 128m` |
| CPU | `--cpus 1` |
| Processes | `--pids-limit 32` |
| Time | the API kills the client and runs `docker rm --force` after the limit (30 s) |

Inside the container the same worker runs: QuickJS compiled to WebAssembly
(no I/O at all), Node's permission model and a 64 MB heap. The report has the
same shape as the process executor's, so results for valid code are identical.
If the container cannot start, is killed, or prints something unreadable, every
test counts as failed, with a clear error such as `time limit exceeded`.

## Setup

```sh
docker build -f services/executor/Dockerfile -t agentflow-executor .
EXECUTOR_MODE=container EXECUTOR_IMAGE=agentflow-executor pnpm --filter @agentflow/api start
```

- The API host needs the container CLI and access to its daemon. Set
  `EXECUTOR_CLI=podman` for Podman. Only `PATH`, `HOME`, `DOCKER_HOST`,
  `DOCKER_CONFIG` and `XDG_RUNTIME_DIR` are passed to the CLI; API keys,
  database URLs and signing keys are not.
- Access to the Docker socket is powerful. Run the API as an unprivileged user
  in the `docker` group, or use rootless Podman, and do not expose the socket
  to anything else.
- The image contains only the shared package's production dependencies.
  Rebuild it when `packages/shared` changes.

## Observability

Each run is one `docker run` with a name `agentflow-exec-<random>`. Failures
and timeouts appear in the submission's stored verification report (`failures`),
and the API request is traced and metered like any other. Per-run container
logs are not kept, since the container is removed on exit.

## Tests

`packages/shared/test/js-function-container.test.ts` checks the run arguments and
the worker driver without Docker. With `AGENTFLOW_EXECUTOR_IMAGE` set to a built
image it also runs hostile samples in real containers: valid code, wrong
answers, network and file access attempts, an infinite loop and a memory bomb.
CI builds the image and runs them in the "Executor sandbox" job.
