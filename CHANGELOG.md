# Changelog

## 0.3.0 (2026-12-11)

- New option `secrets`: names of secrets saved in the WBX Sandbox portal (e.g. `['GITHUB_TOKEN']`). Each becomes the environment variable `$NAME` in every sandbox the provider creates or restores from a snapshot. The value never passes through the agent and is shown as `[secret NAME]` in command output and files.
- Uses `wbxsandbox` ^0.5.0 (was ^0.3.0).

## 0.2.0 (2026-12-07)

- **Breaking:** `onTimeout` defaults to `'pause'` (was `'kill'`). When the lifetime ends, or after the idle timeout, the sandbox falls asleep with its files and memory, and a thread that comes back continues with its uncommitted edits. Set `onTimeout: 'kill'` to keep the old behavior.
- `idleTimeoutSeconds` with `onTimeout: 'kill'` now throws when the provider is created. Before, every create failed with an API error.
- README: new Lifetime and Network sections. When the lifetime starts, what `'pause'` and `'kill'` do to a running thread, and that a policy never opens more network than the provider option. The earlier text said a sandbox falls asleep after 10 idle minutes also with `'kill'`; that was wrong.

## 0.1.1 (2026-11-27)

- First release published from GitHub Actions with npm provenance. No code changes.

## 0.1.0 (2026-11-27)

- First release. `wbxSandbox()` returns a TanStack AI `SandboxProvider` backed by WBX Sandbox microVMs: files, `exec` with an output cap, background processes with a writable stdin, process-group kills, port URLs, disk snapshots, fork, resume and a `network: 'deny'` policy.
- Passes the TanStack AI journal conformance suite against the production API.
