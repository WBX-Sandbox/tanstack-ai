/**
 * SandboxHandle backed by a WBX Sandbox Firecracker microVM
 * (https://sandbox.wbx.cz). Real isolation: fs/exec/git run inside the remote
 * VM; paths are real VM paths (default workdir `/home/user/workspace`).
 *
 * File data ops use the sandbox file API. Blocking commands run through the
 * streaming exec endpoint, which reports the command's pid first: every exec
 * leads its own process group in the VM, so an abort can kill the whole tree,
 * not only the shell. Background processes use the process API, which keeps a
 * process running between requests, takes stdin and signals the whole
 * process group.
 *
 * Snapshots and `fork()` copy the disk only. Memory and running processes are
 * not copied.
 */
import { createExecBackedGit } from '@tanstack/ai-sandbox'
import type {
  CloneParams,
  CloneResult,
  ExecEvent,
  PortURL,
  ProcessEvent,
  ProcessInfo,
  ProcessStartOptions,
  RunOptions,
  SandboxCreateParams,
  Signal,
  WriteResult,
  EntryInfo,
  RequestOptions,
  SandboxState,
} from 'wbxsandbox'
import type {
  ExecResult,
  ProcessOptions,
  SandboxCapabilities,
  SandboxChannel,
  SandboxFsStat,
  SandboxHandle,
  SnapshotRef,
  SpawnHandle,
} from '@tanstack/ai-sandbox'

export const WBX_CAPS: SandboxCapabilities = {
  fs: true,
  exec: true,
  env: true,
  ports: true,
  // A process started through the process API runs on its own until it exits
  // or is killed. It does not depend on any open connection.
  backgroundProcesses: true,
  // `processes.start({ stdin: true })` keeps stdin open; `sendStdin` writes to
  // it, and `eof: true` closes it.
  writableStdin: true,
  // `kill()` signals the process GROUP in the VM, then sends SIGKILL to the
  // group, so children started by the command go down with it.
  // `tests/journal.conformance.test.ts` runs the follow cases against a real
  // sandbox whenever `WBXSANDBOX_API_KEY` is present.
  killableProcesses: true,
  // A snapshot is a copy of the disk, restorable into a NEW sandbox after the
  // original is gone. It holds files only: no memory, no env.
  snapshots: true,
  // `policy.capabilities.network === 'deny'` creates the sandbox with no
  // network access at all (`network: { mode: 'none' }`). A policy never opens
  // more than the provider's `network` option allows.
  networkPolicy: true,
  // The disk is kept while the sandbox sleeps, pauses or is archived.
  durableFilesystem: true,
  // `clone()` copies the disk into a new sandbox on the same server.
  fork: true,
}

export const DEFAULT_WORKDIR = '/home/user/workspace'

/** Anything with a `warn(message, meta?)`; the `InternalLogger` adapters get works. */
export interface WbxLogger {
  warn: (message: string, meta?: Record<string, unknown>) => void
}

/** The subset of the SDK `Sandbox` the handle uses. A `Sandbox` satisfies it. */
export interface WbxSandboxLike {
  readonly id: string
  readonly state: SandboxState
  readonly name?: string
  commands: {
    run: (
      cmd: string,
      options?: RunOptions,
    ) => Promise<{ exitCode: number; stdout: string; stderr: string }>
    stream: (cmd: string, options?: RunOptions) => AsyncIterable<ExecEvent>
  }
  files: {
    read: (path: string, options?: RequestOptions) => Promise<Uint8Array>
    readText: (path: string, options?: RequestOptions) => Promise<string>
    write: (
      path: string,
      data: string | Uint8Array,
      options?: RequestOptions,
    ) => Promise<WriteResult>
    list: (
      path: string,
      options?: RequestOptions & { depth?: number },
    ) => Promise<Array<EntryInfo>>
    exists: (path: string, options?: RequestOptions) => Promise<boolean>
    mkdir: (
      path: string,
      options?: RequestOptions & { parents?: boolean },
    ) => Promise<EntryInfo>
    move: (
      from: string,
      to: string,
      options?: RequestOptions & { overwrite?: boolean },
    ) => Promise<EntryInfo>
    remove: (
      path: string,
      options?: RequestOptions & { recursive?: boolean },
    ) => Promise<void>
  }
  processes: {
    start: (
      cmd: string,
      options?: ProcessStartOptions,
    ) => Promise<{ pid: number }>
    get: (pid: number, options?: RequestOptions) => Promise<ProcessInfo>
    stream: (
      pid: number,
      options?: { replay?: boolean; signal?: AbortSignal },
    ) => AsyncIterable<ProcessEvent>
    sendStdin: (
      pid: number,
      data: string | Uint8Array,
      options?: RequestOptions & { eof?: boolean },
    ) => Promise<void>
    signal: (
      pid: number,
      signal: Signal,
      options?: RequestOptions,
    ) => Promise<void>
    kill: (pid: number, options?: RequestOptions) => Promise<void>
  }
  getUrl: (port: number, options?: RequestOptions) => Promise<PortURL>
  snapshot: (
    params?: { name?: string },
    options?: RequestOptions,
  ) => Promise<{ id: string; name?: string }>
  clone: (
    params?: CloneParams,
    options?: RequestOptions,
  ) => Promise<
    Omit<CloneResult, 'sandboxes'> & { sandboxes: Array<WbxSandboxLike> }
  >
  resume: (options?: RequestOptions) => Promise<unknown>
  kill: (options?: RequestOptions) => Promise<void>
}

/** The subset of the SDK client the provider calls. `new WBX()` satisfies it. */
export interface WbxClientLike {
  sandboxes: {
    create: (
      params?: SandboxCreateParams,
      options?: RequestOptions,
    ) => Promise<WbxSandboxLike & { readonly existing?: boolean }>
    get: (id: string, options?: RequestOptions) => Promise<WbxSandboxLike>
    kill: (id: string, options?: RequestOptions) => Promise<void>
  }
  snapshots: {
    delete: (id: string, options?: RequestOptions) => Promise<void>
  }
}

export interface WbxHandleDeps {
  sandbox: WbxSandboxLike
  /** Working directory inside the VM; the `/workspace` virtual root maps here. */
  workdir: string
  logger?: WbxLogger
  /** Env vars to carry over (a fork inherits its parent's). */
  env?: Record<string, string>
  /** Most bytes of stdout plus stderr one `exec` keeps. Default {@link DEFAULT_MAX_OUTPUT_BYTES}. */
  maxOutputBytes?: number
}

/** Default cap of one `exec` output: 16 MiB, the same as the API's blocking exec. */
export const DEFAULT_MAX_OUTPUT_BYTES = 16 * 1024 * 1024

/** Grace period between the requested signal and the unconditional SIGKILL. */
const KILL_ESCALATION_DELAY_MS = 200
/** How often a process stream that broke is opened again before giving up. */
const STREAM_RECONNECTS = 5

const SIGNALS: ReadonlySet<string> = new Set([
  'SIGTERM',
  'SIGKILL',
  'SIGINT',
  'SIGHUP',
  'SIGQUIT',
  'SIGUSR1',
  'SIGUSR2',
  'SIGSTOP',
  'SIGCONT',
])
const SIGNAL_NUMBERS: Record<number, Signal> = {
  1: 'SIGHUP',
  2: 'SIGINT',
  3: 'SIGQUIT',
  9: 'SIGKILL',
  10: 'SIGUSR1',
  12: 'SIGUSR2',
  15: 'SIGTERM',
  18: 'SIGCONT',
  19: 'SIGSTOP',
}

/**
 * The API signal for a Node signal name or number. The process API accepts a
 * fixed list; anything else degrades to SIGTERM (the SIGKILL that follows
 * still ends the process).
 */
export function apiSignal(signal?: NodeJS.Signals | number): Signal {
  if (typeof signal === 'number') return SIGNAL_NUMBERS[signal] ?? 'SIGTERM'
  if (typeof signal === 'string') {
    const name = signal.startsWith('SIG') ? signal : `SIG${signal}`
    if (SIGNALS.has(name)) return name as Signal
  }
  return 'SIGTERM'
}

/**
 * Run `command` with bash when the image has it, else with `sh`. The API runs
 * commands with `/bin/sh -c`, which is dash on Debian images, and agent code
 * often uses bash syntax. `exec` keeps the pid the API reports as the leader
 * of the command's process group, so a group kill still reaches every child.
 */
export function shellCommand(command: string): string {
  return `if command -v bash >/dev/null 2>&1; then exec bash -c ${q(command)}; else exec sh -c ${q(command)}; fi`
}

/**
 * A single-reader async queue: `push` from the stream reader, iterate from the
 * consumer. Chunks are buffered until read, so a consumer that reads stdout
 * only never blocks the stderr side.
 */
class ChunkQueue implements AsyncIterable<string> {
  private readonly items: Array<string> = []
  private waiting: ((r: IteratorResult<string>) => void) | undefined
  private closed = false
  private failure: { error: unknown } | undefined
  private rejectWaiting: ((error: unknown) => void) | undefined

  push(chunk: string): void {
    if (this.closed || chunk === '') return
    if (this.waiting) {
      const resolve = this.waiting
      this.waiting = undefined
      this.rejectWaiting = undefined
      resolve({ value: chunk, done: false })
    } else {
      this.items.push(chunk)
    }
  }

  close(error?: unknown): void {
    if (this.closed) return
    this.closed = true
    if (error !== undefined) this.failure = { error }
    if (this.waiting) {
      const resolve = this.waiting
      const reject = this.rejectWaiting
      this.waiting = undefined
      this.rejectWaiting = undefined
      if (this.failure && reject) reject(this.failure.error)
      else resolve({ value: undefined, done: true })
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<string> {
    return {
      next: () => {
        const item = this.items.shift()
        if (item !== undefined)
          return Promise.resolve({ value: item, done: false })
        if (this.closed) {
          if (this.failure) {
            const { error } = this.failure
            this.failure = undefined
            return Promise.reject(error)
          }
          return Promise.resolve({ value: undefined, done: true })
        }
        return new Promise((resolve, reject) => {
          this.waiting = resolve
          this.rejectWaiting = reject
        })
      },
      return: () => {
        this.items.length = 0
        return Promise.resolve({ value: undefined, done: true })
      },
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true
  return error instanceof Error && error.name === 'AbortError'
}

/** True for an API error with the given HTTP status (the SDK's `APIError.status`). */
function hasStatus(error: unknown, ...statuses: Array<number>): boolean {
  const status = (error as { status?: unknown } | null)?.status
  return typeof status === 'number' && statuses.includes(status)
}

export class WbxHandle implements SandboxHandle {
  readonly id: string
  readonly provider = 'wbx'
  readonly workspaceRoot: string
  readonly capabilities = WBX_CAPS
  readonly fs: SandboxHandle['fs']
  readonly git: SandboxHandle['git']
  readonly process: SandboxHandle['process']
  readonly ports: SandboxHandle['ports']
  readonly env: SandboxHandle['env']

  private readonly sandbox: WbxSandboxLike
  private readonly workdir: string
  private readonly logger: WbxLogger | undefined
  private readonly envVars: Record<string, string>
  private readonly maxOutputBytes: number

  constructor(private readonly deps: WbxHandleDeps) {
    this.sandbox = deps.sandbox
    this.id = deps.sandbox.id
    this.workdir = deps.workdir
    this.workspaceRoot = deps.workdir
    this.logger = deps.logger
    this.envVars = { ...deps.env }
    this.maxOutputBytes = deps.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES

    this.process = {
      exec: (command, opts) => this.exec(command, opts),
      spawn: (command, opts) => this.spawnProcess(command, opts),
    }

    const files = this.sandbox.files
    // The SDK takes an abort signal on every file call.
    this.fs = {
      read: (p, o) => files.readText(this.abs(p), sig(o?.signal)),
      readBytes: (p, o) => files.read(this.abs(p), sig(o?.signal)),
      // The file API creates missing parent directories.
      write: async (p, data, o) => {
        await files.write(this.abs(p), data, sig(o?.signal))
      },
      list: async (p, o) => {
        const entries = await files.list(this.abs(p), {
          depth: 1,
          ...sig(o?.signal),
        })
        const base = p.replace(/\/$/, '')
        return entries.map((entry) => ({
          name: entry.name,
          path: `${base}/${entry.name}`,
          type: entry.type === 'dir' ? ('dir' as const) : ('file' as const),
        }))
      },
      // Through `exec`, so the result carries the full POSIX mode with the
      // file-type bits, and a symlink is never followed.
      lstat: async (p, o) => {
        o?.signal?.throwIfAborted()
        return this.lstat(this.abs(p), o?.signal)
      },
      mkdir: async (p, o) => {
        await files.mkdir(this.abs(p), { parents: true, ...sig(o?.signal) })
      },
      // Like `rm -rf`: a path that is already gone is success.
      remove: async (p, o) => {
        try {
          await files.remove(this.abs(p), {
            recursive: true,
            ...sig(o?.signal),
          })
        } catch (error) {
          if (!hasStatus(error, 404)) throw error
        }
      },
      rename: async (from, to, o) => {
        await files.move(this.abs(from), this.abs(to), {
          overwrite: true,
          ...sig(o?.signal),
        })
      },
      exists: (p, o) => files.exists(this.abs(p), sig(o?.signal)),
    }

    this.git = createExecBackedGit(this.process, this.workdir)

    this.ports = {
      connect: (port, o) => this.connectPort(port, o?.signal),
    }

    this.env = {
      set: (vars) => {
        Object.assign(this.envVars, vars)
        return Promise.resolve()
      },
    }
  }

  /** Map the conventional `/workspace` virtual root to the VM workdir. */
  private abs(p: string): string {
    if (this.workdir === '/workspace') return p
    if (p === '/workspace') return this.workdir
    if (p.startsWith('/workspace/'))
      return `${this.workdir}/${p.slice('/workspace/'.length)}`
    return p
  }

  private async lstat(
    path: string,
    signal?: AbortSignal,
  ): Promise<SandboxFsStat | undefined> {
    const r = await this.exec(lstatCommand(path), {
      cwd: '/',
      ...(signal ? { signal } : {}),
    })
    if (r.exitCode === 0 && r.stdout.trim() === LSTAT_MISSING) return undefined
    if (r.exitCode !== 0) throw new Error(`lstat failed: ${errText(r)}`)
    return parseLstatOutput(r.stdout)
  }

  private mergedEnv(extra?: Record<string, string>): Record<string, string> {
    return { ...this.envVars, ...extra }
  }

  private cwd(opts?: ProcessOptions): string {
    return opts?.cwd ? this.abs(opts.cwd) : this.workdir
  }

  /**
   * One-shot exec over the streaming endpoint, with no time limit. The first
   * event carries the pid, which leads the command's own process group. On
   * abort the stream closes (the API then kills the shell) and the handle
   * also kills the whole group, so a `cmd &` child does not outlive the call.
   * Output past `maxOutputBytes` stops the command the same way and rejects.
   */
  private async exec(
    command: string,
    opts?: ProcessOptions,
  ): Promise<ExecResult> {
    const signal = opts?.signal
    signal?.throwIfAborted()
    const env = this.mergedEnv(opts?.env)
    const stdout: Array<string> = []
    const stderr: Array<string> = []
    let pid: number | undefined
    let exitCode: number | undefined
    let bytes = 0
    const tooLong = new AbortController()
    const streamSignal = signal
      ? AbortSignal.any([signal, tooLong.signal])
      : tooLong.signal
    try {
      for await (const ev of this.sandbox.commands.stream(
        shellCommand(command),
        {
          cwd: this.cwd(opts),
          timeoutMs: 0,
          ...(Object.keys(env).length > 0 ? { env } : {}),
          signal: streamSignal,
        },
      )) {
        if (ev.type === 'start') pid = ev.pid
        else if (ev.type === 'stdout' || ev.type === 'stderr') {
          bytes += Buffer.byteLength(ev.data)
          if (bytes > this.maxOutputBytes) {
            tooLong.abort(
              new Error(
                `wbx: the command printed more than ${this.maxOutputBytes} bytes; it was stopped`,
              ),
            )
            break
          }
          ;(ev.type === 'stdout' ? stdout : stderr).push(ev.data)
        } else exitCode = ev.exit_code
      }
    } catch (error) {
      if (pid !== undefined && isAbortError(error, streamSignal)) {
        await this.killGroup(pid)
      }
      throw error
    }
    if (tooLong.signal.aborted) {
      if (pid !== undefined) await this.killGroup(pid)
      throw tooLong.signal.reason
    }
    if (exitCode === undefined) {
      if (pid !== undefined) await this.killGroup(pid)
      signal?.throwIfAborted()
      throw new Error(
        'wbx: the command stream ended without an exit code (connection lost?)',
      )
    }
    return { stdout: stdout.join(''), stderr: stderr.join(''), exitCode }
  }

  /** SIGKILL a process group by its leader's pid. Never throws: teardown path. */
  private async killGroup(pid: number): Promise<void> {
    try {
      await this.sandbox.commands.run(
        `kill -KILL -- -${pid} 2>/dev/null; kill -KILL ${pid} 2>/dev/null; :`,
        { timeoutMs: 10_000 },
      )
    } catch (error) {
      this.logger?.warn('wbx: could not kill the aborted command', {
        pid,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  private async spawnProcess(
    command: string,
    opts?: ProcessOptions,
  ): Promise<SpawnHandle> {
    const signal = opts?.signal
    signal?.throwIfAborted()
    const env = this.mergedEnv(opts?.env)
    const processes = this.sandbox.processes
    const { pid } = await processes.start(shellCommand(command), {
      cwd: this.cwd(opts),
      stdin: true,
      ...(Object.keys(env).length > 0 ? { env } : {}),
    })

    const out = new ChunkQueue()
    const err = new ChunkQueue()
    const reader = new AbortController()
    const state: { exited: boolean; kill?: Promise<void> } = { exited: false }

    const exit = this.follow(pid, out, err, reader.signal).finally(() => {
      state.exited = true
      signal?.removeEventListener('abort', onAbort)
    })
    exit.catch(() => undefined)

    // ONE KILL PER PROCESS, and a no-op once it has exited on its own.
    const kill = (sigName?: NodeJS.Signals | number): Promise<void> => {
      if (state.exited) return Promise.resolve()
      state.kill ??= this.killProcess(pid, sigName, exit)
      return state.kill
    }
    const onAbort = (): void => {
      void kill()
    }
    if (signal?.aborted) onAbort()
    else signal?.addEventListener('abort', onAbort, { once: true })

    return {
      pid,
      stdout: out,
      stderr: err,
      stdin: {
        write: (data) => processes.sendStdin(pid, data),
        end: () => processes.sendStdin(pid, '', { eof: true }),
      },
      wait: () => exit,
      kill,
    }
  }

  /**
   * Read a process's output until its `exit` event. The first stream replays
   * what the process printed before the reader connected. A stream that ends
   * without `exit` (a dropped connection, a proxy time limit) is opened again
   * without replay; when the process has exited meanwhile, its exit code
   * comes from `processes.get`.
   */
  private async follow(
    pid: number,
    out: ChunkQueue,
    err: ChunkQueue,
    signal: AbortSignal,
  ): Promise<number> {
    let replay = true
    let failures = 0
    try {
      for (;;) {
        try {
          for await (const ev of this.sandbox.processes.stream(pid, {
            replay,
            signal,
          })) {
            failures = 0
            if (ev.type === 'stdout' || ev.type === 'pty') out.push(ev.data)
            else if (ev.type === 'stderr') err.push(ev.data)
            else if (ev.type === 'lagged') {
              this.logger?.warn('wbx: a slow reader skipped process output', {
                pid,
                skipped: ev.skipped,
              })
            } else if (ev.type === 'exit') {
              out.close()
              err.close()
              return ev.exit_code
            }
          }
        } catch (error) {
          if (signal.aborted || ++failures > STREAM_RECONNECTS) throw error
        }
        replay = false
        const info = await this.sandbox.processes.get(pid)
        if (!info.running) {
          out.close()
          err.close()
          return info.exit_code ?? -1
        }
        await sleep(Math.min(1000, 100 * 2 ** failures))
      }
    } catch (error) {
      out.close(error)
      err.close(error)
      throw error
    }
  }

  /**
   * Signal the process group, wait a moment, then SIGKILL the group and wait
   * for the exit. Never throws: this runs from teardown paths. A process that
   * already exited answers 404 or 409, which is success.
   */
  private async killProcess(
    pid: number,
    sigName: NodeJS.Signals | number | undefined,
    exit: Promise<number>,
  ): Promise<void> {
    const processes = this.sandbox.processes
    const wanted = apiSignal(sigName)
    try {
      await processes.signal(pid, wanted)
      if (wanted !== 'SIGKILL') {
        const done = await Promise.race([
          exit.then(
            () => true,
            () => true,
          ),
          sleep(KILL_ESCALATION_DELAY_MS).then(() => false),
        ])
        if (!done) await processes.kill(pid)
      }
    } catch (error) {
      if (!hasStatus(error, 404, 409)) {
        this.logger?.warn('wbx: could not kill the process', {
          pid,
          error: error instanceof Error ? error.message : String(error),
        })
        return
      }
    }
    await exit.catch(() => undefined)
  }

  /**
   * Every port gets its own HTTPS address. Requests need the token, sent as
   * the `X-WBX-Token` header (or put in a cookie by opening the address with
   * `?token=` in a browser).
   */
  private async connectPort(
    port: number,
    signal?: AbortSignal,
  ): Promise<SandboxChannel> {
    const r = await this.sandbox.getUrl(port, sig(signal))
    return { url: r.url, token: r.token, headers: { 'X-WBX-Token': r.token } }
  }

  /**
   * Save a copy of the disk as a snapshot. A running sandbox is paused only
   * for a moment and keeps running. Files only: no memory, no running
   * processes, no env. The returned `id` (`snap_…`) is what `restoreSnapshot`
   * and `deleteSnapshot` take.
   */
  snapshot = async (
    label?: string,
    options?: { signal?: AbortSignal },
  ): Promise<SnapshotRef> => {
    options?.signal?.throwIfAborted()
    const snap = await this.sandbox.snapshot(
      label !== undefined ? { name: label } : {},
      sig(options?.signal),
    )
    return { id: snap.id, ...(label !== undefined ? { label } : {}) }
  }

  /**
   * A new sandbox with a copy of this sandbox's disk, on the same server.
   * Memory and running processes are not copied. The copy keeps this
   * sandbox's lifetime and network settings.
   */
  fork = async (options?: { signal?: AbortSignal }): Promise<SandboxHandle> => {
    options?.signal?.throwIfAborted()
    const result = await this.sandbox.clone({}, sig(options?.signal))
    const copy = result.sandboxes[0]
    if (!copy) {
      throw new Error(
        `wbx: the fork was not created: ${result.errors[0]?.error ?? 'no sandbox returned'}`,
      )
    }
    if (options?.signal?.aborted) {
      // Nobody gets the copy, so nobody else could delete it.
      await copy.kill().catch((error: unknown) => {
        this.logger?.warn('wbx: could not delete the aborted fork', {
          sandboxId: copy.id,
          error: error instanceof Error ? error.message : String(error),
        })
      })
      options.signal.throwIfAborted()
    }
    return new WbxHandle({ ...this.deps, sandbox: copy, env: this.envVars })
  }

  /** Destroys the sandbox with its disk. A sandbox that is already gone is success. */
  async destroy(): Promise<void> {
    await this.sandbox.kill()
  }
}

/** `RequestOptions` carrying only `signal`, when there is one. */
function sig(signal?: AbortSignal): { signal?: AbortSignal } {
  return signal ? { signal } : {}
}

/** POSIX single-quote escape for embedding text in a shell command. */
export function q(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function errText(r: { stdout: string; stderr: string }): string {
  return r.stderr.trim() || r.stdout.trim() || '(no output)'
}

const LSTAT_MISSING = '__TANSTACK_LSTAT_MISSING__'

/** Verify a missing path by listing parent entries. `test -e` also fails for inaccessible parents. */
export function lstatCommand(path: string): string {
  return `tanstack_lstat_path=${q(path)}; tanstack_lstat_output=$(stat -c '%f:%s' -- "$tanstack_lstat_path" 2>&1); tanstack_lstat_status=$?; if [ "$tanstack_lstat_status" -eq 0 ]; then printf '%s\n' "$tanstack_lstat_output"; else tanstack_lstat_missing() { tanstack_missing_path=$1; case "$tanstack_missing_path" in /|.) return 1 ;; */*) tanstack_parent=${'$'}{tanstack_missing_path%/*}; tanstack_name=${'$'}{tanstack_missing_path##*/}; [ -n "$tanstack_parent" ] || tanstack_parent=/ ;; *) tanstack_parent=.; tanstack_name=$tanstack_missing_path ;; esac; tanstack_parent_mode=$(stat -L -c '%f' -- "$tanstack_parent" 2>/dev/null); tanstack_parent_status=$?; if [ "$tanstack_parent_status" -ne 0 ]; then tanstack_lstat_missing "$tanstack_parent"; else case "$tanstack_parent_mode" in 4[0-9a-fA-F][0-9a-fA-F][0-9a-fA-F]) case "$tanstack_parent" in /*) tanstack_find_parent=$tanstack_parent ;; *) tanstack_find_parent=./$tanstack_parent ;; esac; tanstack_match=$(find -H "$tanstack_find_parent" -mindepth 1 -maxdepth 1 -exec sh -c 'tanstack_target=$1; shift; for tanstack_candidate do [ "${'$'}{tanstack_candidate##*/}" = "$tanstack_target" ] && { printf 1; exit 0; }; done; exit 0' sh "$tanstack_name" '{}' + 2>/dev/null); tanstack_find_status=$?; [ "$tanstack_find_status" -eq 0 ] && [ -z "$tanstack_match" ] ;; *) return 1 ;; esac; fi; }; if tanstack_lstat_missing "$tanstack_lstat_path"; then printf '%s' '${LSTAT_MISSING}'; else printf '%s\n' "$tanstack_lstat_output" >&2; exit "$tanstack_lstat_status"; fi; fi`
}

export function parseLstatOutput(output: string): SandboxFsStat {
  const fields = /^(?<mode>[0-9a-fA-F]{4}):(?<size>\d+)\n?$/.exec(output)
  const mode = fields?.groups?.mode
  const size = fields?.groups?.size
  if (!mode || !size) throw new Error(`invalid lstat output: ${output}`)
  const parsedMode = Number.parseInt(mode, 16)
  const parsedSize = Number(size)
  if (
    !Number.isSafeInteger(parsedMode) ||
    !Number.isSafeInteger(parsedSize) ||
    parsedSize < 0
  )
    throw new Error(`invalid lstat output: ${output}`)
  const type = parsedMode & 0xf000
  if (type === 0x8000)
    return { type: 'file', mode: parsedMode, size: parsedSize }
  if (type === 0x4000) return { type: 'dir', mode: parsedMode }
  if (type === 0xa000) return { type: 'symlink', mode: parsedMode }
  return { type: 'other', mode: parsedMode }
}
