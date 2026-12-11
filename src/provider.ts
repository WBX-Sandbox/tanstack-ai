import { createHash } from 'node:crypto'
import { NotFoundError, WBX } from 'wbxsandbox'
import { DEFAULT_WORKDIR, WBX_CAPS, WbxHandle } from './handle.js'
import type { WbxClientLike, WbxLogger, WbxSandboxLike } from './handle.js'
import type { NetworkOptions, SandboxCreateParams } from 'wbxsandbox'
import type {
  SandboxCapabilities,
  SandboxCreateInput,
  SandboxDeleteSnapshotInput,
  SandboxDestroyInput,
  SandboxHandle,
  SandboxPolicy,
  SandboxProvider,
  SandboxRestoreInput,
  SandboxResumeInput,
} from '@tanstack/ai-sandbox'

export interface WbxSandboxConfig {
  /** WBX Sandbox API key. Falls back to the `WBXSANDBOX_API_KEY` env var, read by the SDK. */
  apiKey?: string
  /** API address. Falls back to `WBXSANDBOX_URL`, then `https://sandbox.wbx.cz`. */
  baseUrl?: string
  /** Template (image) for new sandboxes, e.g. `base`. Defaults to the account default. */
  template?: string
  /**
   * Lifetime in seconds, counted from the moment the sandbox is created (and
   * again from each wake-up). Commands do not extend it. When it ends,
   * `onTimeout` decides what happens. Defaults to 1800 (30 minutes).
   */
  timeoutSeconds?: number
  /**
   * What happens when the lifetime ends:
   * - `pause` (the default) puts the sandbox to sleep with its files, memory
   *   and processes. The next command or `resume` wakes it and the agent
   *   continues where it stopped. With `pause`, a sandbox with no commands
   *   for `idleTimeoutSeconds` also falls asleep. A sleeping sandbox is
   *   deleted after `keepDays`; its disk is billed as storage meanwhile.
   * - `kill` deletes the sandbox with its files, even while a command runs.
   *   A thread that comes back later gets a new sandbox, restored from the
   *   last snapshot the framework took (usually the one after setup), so
   *   uncommitted edits made after that snapshot are lost.
   */
  onTimeout?: 'kill' | 'pause'
  /**
   * Seconds without commands before the sandbox falls asleep. Only with
   * `onTimeout: 'pause'`. Defaults to the plan's value (10 minutes).
   */
  idleTimeoutSeconds?: number
  /** Days a sleeping sandbox is kept before it is deleted with its files. Defaults to the plan's value. */
  keepDays?: number
  /**
   * Network of new sandboxes: `full` internet (the default), `allowlist`
   * (only `allow`), or `none`. This is the upper limit. A policy can only
   * narrow it: `policy.capabilities.network: 'deny'` always wins and creates
   * the sandbox with `mode: 'none'`; `allow` and `ask` keep this setting and
   * never open more than it allows.
   */
  network?: NetworkOptions
  /** Metadata stored on every sandbox this provider creates. */
  metadata?: Record<string, string>
  /**
   * Names of secrets saved in the WBX Sandbox portal, e.g. `['GITHUB_TOKEN']`.
   * Each becomes the environment variable `$NAME` in every sandbox this provider
   * creates; the value never passes through the agent and is shown as
   * `[secret NAME]` in command output and files. Needs the `secrets` feature.
   */
  secrets?: string[]
  /**
   * Working directory inside the VM. The `/workspace` virtual root maps here.
   * Defaults to `/home/user/workspace`.
   */
  workdir?: string
  /**
   * Most bytes of stdout plus stderr one `exec` keeps. A command that prints
   * more is stopped and the call rejects. Defaults to 16 MiB.
   */
  maxOutputBytes?: number
  /** Sink for non-fatal teardown diagnostics (a kill or a cleanup delete that failed). */
  logger?: WbxLogger
}

/** Metadata key carrying the deterministic id `ensure()` passes to `create`. */
export const INSTANCE_KEY_METADATA = 'tanstack-ai-key'

const DEFAULT_TIMEOUT_SECONDS = 30 * 60
const NAME_PREFIX = 'tanstack-ai-'
/** Sandbox names: 1–63 characters of `[a-z0-9._-]`, starting with a letter or digit. */
const MAX_NAME = 63

/**
 * Sandbox name for a deterministic id. A create with a name returns your
 * existing sandbox of that name, so the same id always reaches the same
 * sandbox. An id that does not fit the name rules as-is is hashed.
 */
export function sandboxName(id: string): string {
  const slug = id.toLowerCase().replace(/[^a-z0-9._-]+/g, '-')
  if (slug === id && NAME_PREFIX.length + slug.length <= MAX_NAME)
    return `${NAME_PREFIX}${slug}`
  const hash = createHash('sha256').update(id).digest('hex').slice(0, 40)
  return `${NAME_PREFIX}${hash}`
}

/** Lifecycle states that need an explicit `resume()` before commands work. */
const PARKED = new Set(['paused', 'sleeping', 'archived'])

class WbxProvider implements SandboxProvider {
  readonly name = 'wbx'
  private readonly client: WbxClientLike

  constructor(private readonly config: WbxSandboxConfig) {
    // The API rejects an idle timeout without `pause` on every create. Say so
    // once, here, rather than on the first run.
    if (config.idleTimeoutSeconds !== undefined && config.onTimeout === 'kill')
      throw new Error(
        "wbxSandbox: idleTimeoutSeconds needs onTimeout: 'pause' (a sandbox with onTimeout: 'kill' never falls asleep)",
      )
    this.client = new WBX({
      ...(config.apiKey !== undefined ? { apiKey: config.apiKey } : {}),
      ...(config.baseUrl !== undefined ? { baseURL: config.baseUrl } : {}),
    })
  }

  capabilities(): SandboxCapabilities {
    return WBX_CAPS
  }

  private get workdir(): string {
    return this.config.workdir ?? DEFAULT_WORKDIR
  }

  private createParams(input: {
    id?: string
    env?: Record<string, string>
    policy?: SandboxPolicy
    fromSnapshot?: string
  }): SandboxCreateParams {
    const c = this.config
    const metadata: Record<string, string> = { ...c.metadata }
    if (input.id !== undefined) metadata[INSTANCE_KEY_METADATA] = input.id
    // The contract's network gate is coarse (allow/ask/deny): only an explicit
    // deny maps, onto "no network at all".
    const network: NetworkOptions | undefined =
      input.policy?.capabilities?.network === 'deny'
        ? { ...c.network, mode: 'none' }
        : c.network
    return {
      ...(c.template !== undefined && input.fromSnapshot === undefined
        ? { template: c.template }
        : {}),
      ...(input.fromSnapshot !== undefined
        ? { fromSnapshot: input.fromSnapshot }
        : {}),
      ...(input.id !== undefined ? { name: sandboxName(input.id) } : {}),
      timeoutSeconds: c.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS,
      onTimeout: c.onTimeout ?? 'pause',
      ...(c.idleTimeoutSeconds !== undefined
        ? { idleTimeoutSeconds: c.idleTimeoutSeconds }
        : {}),
      ...(c.keepDays !== undefined ? { keepDays: c.keepDays } : {}),
      ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
      ...(input.env !== undefined && Object.keys(input.env).length > 0
        ? { env: input.env }
        : {}),
      ...(network !== undefined ? { network } : {}),
      ...(c.secrets !== undefined && c.secrets.length > 0
        ? { secrets: [...c.secrets] }
        : {}),
    }
  }

  private handle(
    sandbox: WbxSandboxLike,
    env?: Record<string, string>,
  ): WbxHandle {
    return new WbxHandle({
      sandbox,
      workdir: this.workdir,
      ...(this.config.logger !== undefined
        ? { logger: this.config.logger }
        : {}),
      ...(env !== undefined ? { env } : {}),
      ...(this.config.maxOutputBytes !== undefined
        ? { maxOutputBytes: this.config.maxOutputBytes }
        : {}),
    })
  }

  /**
   * Make the workdir and wrap the sandbox. On any failure, including an abort
   * that landed meanwhile, a sandbox this call created is deleted rather than
   * left running with no one holding its id.
   */
  private async adopt(
    sandbox: WbxSandboxLike & { readonly existing?: boolean },
    input: { env?: Record<string, string>; signal?: AbortSignal },
  ): Promise<SandboxHandle> {
    try {
      input.signal?.throwIfAborted()
      await sandbox.files.mkdir(this.workdir, { parents: true })
      input.signal?.throwIfAborted()
      return this.handle(sandbox, input.env)
    } catch (error) {
      // An existing sandbox (same deterministic id) belongs to an earlier run.
      if (sandbox.existing !== true) {
        await sandbox.kill().catch((cleanup: unknown) => {
          // The sandbox may still exist: say which one, so it can be found.
          this.config.logger?.warn(
            'wbx: could not delete a sandbox after a failed create',
            {
              sandboxId: sandbox.id,
              error:
                cleanup instanceof Error ? cleanup.message : String(cleanup),
            },
          )
        })
      }
      throw error
    }
  }

  async create(input: SandboxCreateInput): Promise<SandboxHandle> {
    input.signal?.throwIfAborted()
    // Honor the deterministic id ensure() supplies (see SandboxCreateInput.id):
    // a create with a name returns the existing sandbox of that name, so an
    // out-of-band reconnect lands on the sandbox the agent is editing.
    const sandbox = await this.client.sandboxes.create(
      this.createParams(input),
      input.signal ? { signal: input.signal } : undefined,
    )
    return this.adopt(sandbox, input)
  }

  async resume(input: SandboxResumeInput): Promise<SandboxHandle | null> {
    input.signal?.throwIfAborted()
    const opts = input.signal ? { signal: input.signal } : undefined
    let sandbox: WbxSandboxLike
    try {
      sandbox = await this.client.sandboxes.get(input.id, opts)
    } catch (error) {
      // Killed or expired sandboxes are gone; anything else (auth, transport)
      // must surface so `ensure()` does not silently create a duplicate.
      if (error instanceof NotFoundError) return null
      throw error
    }
    // A sleeping sandbox also wakes on its next command; waking it here keeps
    // the first command fast and turns a sandbox that cannot wake into an
    // error now, not in the middle of a run.
    if (PARKED.has(sandbox.state)) await sandbox.resume(opts)
    return this.handle(sandbox)
  }

  async restoreSnapshot(input: SandboxRestoreInput): Promise<SandboxHandle> {
    input.signal?.throwIfAborted()
    // `SandboxRestoreInput` carries a policy too. Dropping it would restore a
    // snapshot taken under `network: 'deny'` into a sandbox with open egress.
    const sandbox = await this.client.sandboxes.create(
      this.createParams({
        fromSnapshot: input.snapshotId,
        ...(input.env !== undefined ? { env: input.env } : {}),
        ...(input.policy !== undefined ? { policy: input.policy } : {}),
      }),
      input.signal ? { signal: input.signal } : undefined,
    )
    return this.adopt(sandbox, input)
  }

  async deleteSnapshot(input: SandboxDeleteSnapshotInput): Promise<void> {
    input.signal?.throwIfAborted()
    try {
      await this.client.snapshots.delete(
        input.snapshotId,
        input.signal ? { signal: input.signal } : undefined,
      )
    } catch (error) {
      if (!(error instanceof NotFoundError)) throw error
    }
  }

  async destroy(input: SandboxDestroyInput): Promise<void> {
    input.signal?.throwIfAborted()
    // Already gone is success (the SDK treats 404 as done).
    await this.client.sandboxes.kill(
      input.id,
      input.signal ? { signal: input.signal } : undefined,
    )
  }
}

/**
 * WBX Sandbox provider: runs harness adapters inside isolated WBX Firecracker
 * microVMs through the uniform `SandboxHandle`. Needs a WBX Sandbox API key
 * (`config.apiKey` or the `WBXSANDBOX_API_KEY` env var).
 */
export function wbxSandbox(config: WbxSandboxConfig = {}): SandboxProvider {
  return new WbxProvider(config)
}
