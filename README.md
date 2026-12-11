# @wbx-sandbox/tanstack-ai

WBX Sandbox provider for [TanStack AI](https://tanstack.com/ai), maintained by
the WBX Sandbox team. Runs harness
adapters inside isolated [WBX Sandbox](https://sandbox.wbx.cz) Firecracker
microVMs through the uniform `SandboxHandle`: a real filesystem, a shell,
background processes with a writable stdin, an HTTPS URL per port, disk
snapshots, and forks.

## Install

```bash
npm install @tanstack/ai @tanstack/ai-sandbox @wbx-sandbox/tanstack-ai
```

## Usage

```ts
import {
  defineSandbox,
  defineWorkspace,
  withSandbox,
} from '@tanstack/ai-sandbox'
import { wbxSandbox } from '@wbx-sandbox/tanstack-ai'

const sandbox = defineSandbox({
  id: 'agent',
  provider: wbxSandbox({
    apiKey: process.env.WBXSANDBOX_API_KEY, // or set the env var and omit
    template: 'node',
  }),
  workspace: defineWorkspace({ source: { type: 'none' } }),
})

// Then pass `withSandbox(sandbox)` as chat() middleware.
```

### End-to-end example

Use the provider directly through the uniform `SandboxHandle`, with no
harness and no `chat()`:

```ts
import { wbxSandbox } from '@wbx-sandbox/tanstack-ai'

const provider = wbxSandbox()
const box = await provider.create({})
try {
  await box.fs.write('/workspace/hello.txt', 'hello from WBX Sandbox')
  console.log(await box.fs.read('/workspace/hello.txt'))

  const run = await box.process.exec('python3 --version')
  console.log(run.stdout.trim(), '(exit', run.exitCode, ')')

  await box.process.spawn('python3 -m http.server 8080 --bind 0.0.0.0')
  const channel = await box.ports.connect(8080)
  const res = await fetch(channel.url, { headers: channel.headers })
  console.log('port 8080:', res.status)
} finally {
  await box.destroy()
}
```

## Configuration

| Option               | Default                | Notes                                                                          |
| -------------------- | ---------------------- | ------------------------------------------------------------------------------ |
| `apiKey`             | `WBXSANDBOX_API_KEY`   | WBX Sandbox API key.                                                           |
| `baseUrl`            | `WBXSANDBOX_URL`       | API address. Defaults to `https://sandbox.wbx.cz`.                             |
| `template`           | `base`                 | Image of new sandboxes: `base`, `node`, `go`, `rust`, `browser`, and others.   |
| `timeoutSeconds`     | `1800`                 | Lifetime from create (and from each wake-up). See [Lifetime](#lifetime).       |
| `onTimeout`          | `'pause'`              | `'pause'` puts the sandbox to sleep. `'kill'` deletes it. See [Lifetime](#lifetime). |
| `idleTimeoutSeconds` | plan default (10 min)  | Seconds with no commands before the sandbox falls asleep. Only with `'pause'`. |
| `keepDays`           | plan default           | Days a sleeping sandbox is kept before it is deleted with its files.           |
| `network`            | full internet          | Upper limit: `{ mode: 'allowlist', allow: [...] }` or `{ mode: 'none' }`. See [Network](#network). |
| `metadata`           | none                   | Metadata stored on every sandbox the provider creates.                         |
| `secrets`            | none                   | Names of secrets saved in the WBX Sandbox portal, set as `$NAME` in every sandbox; the agent never sees the value. |
| `workdir`            | `/home/user/workspace` | Working directory in the VM. The `/workspace` virtual root maps here.          |
| `maxOutputBytes`     | 16 MiB                 | Most stdout plus stderr one `exec` keeps. More stops the command and rejects. |
| `logger`             | none                   | `{ warn(message, meta?) }`. Receives a kill or a cleanup delete that failed.  |

A create with a deterministic id makes a sandbox named `tanstack-ai-<id>`. The
same id always returns the same sandbox.

## Lifetime

The lifetime (`timeoutSeconds`) starts when the sandbox is created and starts
again each time a sleeping sandbox wakes up. Commands do not extend it.

- **`onTimeout: 'pause'` (default).** When the lifetime ends, or after
  `idleTimeoutSeconds` with no commands, the sandbox falls asleep with its
  files, memory and processes. The next command, or `resume()` when the thread
  comes back, wakes it in a few seconds and the agent continues with its
  uncommitted edits in place. A sleeping sandbox is deleted after `keepDays`
  (plan default). Its disk is billed as storage while it sleeps.
- **`onTimeout: 'kill'`.** When the lifetime ends, the sandbox is deleted with
  its files, also while a command is still running. It never falls asleep, so
  `idleTimeoutSeconds` is rejected with `'kill'`. A thread that comes back later
  gets a new sandbox, restored from the last snapshot the framework took
  (usually the one after setup). Edits made after that snapshot are lost. Use
  `'kill'` for short, stateless runs, or set a `timeoutSeconds` longer than the
  longest run.

## Network

The provider's `network` option is the upper limit for every sandbox it
creates. A policy can only narrow it:

| `policy.capabilities.network` | Sandbox network                                         |
| ----------------------------- | ------------------------------------------------------- |
| `'deny'`                      | None (`mode: 'none'`), whatever the provider option is. |
| `'allow'`, `'ask'`, not set   | The provider option, unchanged. Never more than it.     |

So `network: { mode: 'none' }` on the provider with an `'allow'` policy still
creates a sandbox without network. A snapshot restore uses the same rule.

## Capabilities

| Capability            | Supported | Notes                                                                                     |
| --------------------- | --------- | ----------------------------------------------------------------------------------------- |
| `fs`                  | yes       | Through the sandbox file API. `lstat` runs `stat` in the VM.                              |
| `exec`                | yes       | Separate `stdout` and `stderr`, real exit codes. No limit per command, but the sandbox lifetime applies. An abort kills the group. |
| `env`                 | yes       | Per-command env, merged over `env.set()`. The API key never enters the VM.                |
| `ports`               | yes       | `ports.connect(port)` returns an HTTPS URL and the `X-WBX-Token` header.                  |
| `snapshots`           | yes       | A copy of the disk (files only). `restoreSnapshot()` creates a new sandbox from it.       |
| `durableFilesystem`   | yes       | The disk stays while the sandbox sleeps, pauses, or is archived.                          |
| `backgroundProcesses` | yes       | `spawn()` uses the process API. A process does not depend on an open connection.          |
| `writableStdin`       | yes       | `stdin.write()` and `stdin.end()` map to the process stdin API.                           |
| `killableProcesses`   | yes       | Measured. `kill()` signals the process group, then sends `SIGKILL` to the group.          |
| `networkPolicy`       | yes       | A `network: 'deny'` policy creates the sandbox with no network. See [Network](#network).  |
| `fork`                | yes       | Copies the disk into a new sandbox on the same server. Memory and processes stay behind.  |

Snapshots count against your plan. The framework deletes a snapshot through
`provider.deleteSnapshot()` when a newer one replaces it or the sandbox is
destroyed. Delete other snapshots yourself with
`provider.deleteSnapshot({ snapshotId })`.

## Tests

```bash
npm test                                  # unit tests with a fake SDK
WBXSANDBOX_API_KEY=... npm run test:live  # TanStack journal conformance against the real API
```

## License

MIT
