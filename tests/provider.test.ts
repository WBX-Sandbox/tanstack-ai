/**
 * Provider tests against a mocked `wbxsandbox` client: what `create` sends,
 * that a failed setup deletes only a sandbox this call created, and that
 * `resume` wakes a parked sandbox and maps a deleted one to `null`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NotFoundError } from 'wbxsandbox'
import { INSTANCE_KEY_METADATA, sandboxName, wbxSandbox } from '../src/provider.js'
import { fakeSandbox } from './fake.js'

const { sandboxes, snapshots, ctorArgs } = vi.hoisted(() => ({
  sandboxes: { create: vi.fn(), get: vi.fn(), kill: vi.fn() },
  snapshots: { delete: vi.fn() },
  ctorArgs: [] as Array<unknown>,
}))

vi.mock('wbxsandbox', async (importOriginal) => {
  const actual = await importOriginal<typeof import('wbxsandbox')>()
  class WBX {
    sandboxes = sandboxes
    snapshots = snapshots
    constructor(opts: unknown) {
      ctorArgs.push(opts)
    }
  }
  return { ...actual, WBX }
})

function notFound() {
  return new NotFoundError({ status: 404, message: 'not found' })
}

beforeEach(() => {
  for (const fn of [
    sandboxes.create,
    sandboxes.get,
    sandboxes.kill,
    snapshots.delete,
  ])
    fn.mockReset()
  ctorArgs.length = 0
})

describe('create', () => {
  it('sends the name for the deterministic id, defaults and the workdir', async () => {
    const sb = fakeSandbox()
    sandboxes.create.mockResolvedValue(sb)
    const handle = await wbxSandbox({
      apiKey: 'k',
      baseUrl: 'https://api.example',
      template: 'base',
      metadata: { team: 'a' },
    }).create({ id: 'thread-1', env: { A: '1' } })
    expect(ctorArgs).toEqual([{ apiKey: 'k', baseURL: 'https://api.example' }])
    expect(sandboxes.create).toHaveBeenCalledWith(
      {
        template: 'base',
        name: 'tanstack-ai-thread-1',
        timeoutSeconds: 1800,
        onTimeout: 'pause',
        metadata: { team: 'a', [INSTANCE_KEY_METADATA]: 'thread-1' },
        env: { A: '1' },
      },
      undefined,
    )
    expect(sb.files.mkdir).toHaveBeenCalledWith('/home/user/workspace', {
      parents: true,
    })
    expect(handle.id).toBe('sb_1')
    expect(handle.workspaceRoot).toBe('/home/user/workspace')
  })

  it('maps a network deny policy onto no network at all', async () => {
    sandboxes.create.mockResolvedValue(fakeSandbox())
    await wbxSandbox({ network: { mode: 'full', ip: 'dual' } }).create({
      policy: { capabilities: { network: 'deny' } },
    })
    expect(sandboxes.create.mock.calls[0]?.[0].network).toEqual({
      mode: 'none',
      ip: 'dual',
    })
  })

  it('never opens more network than the provider option allows', async () => {
    const allowlist = { mode: 'allowlist' as const, allow: ['pypi.org'] }
    for (const network of ['allow', 'ask'] as const) {
      sandboxes.create.mockResolvedValueOnce(fakeSandbox())
      await wbxSandbox({ network: allowlist }).create({
        policy: { capabilities: { network } },
      })
    }
    sandboxes.create.mockResolvedValueOnce(fakeSandbox())
    await wbxSandbox({ network: { mode: 'none' } }).create({
      policy: { capabilities: { network: 'allow' } },
    })
    expect(sandboxes.create.mock.calls.map((c) => c[0].network)).toEqual([
      allowlist,
      allowlist,
      { mode: 'none' },
    ])
  })

  it('passes onTimeout and the idle timeout through', async () => {
    sandboxes.create.mockResolvedValueOnce(fakeSandbox())
    await wbxSandbox({ idleTimeoutSeconds: 300, keepDays: 3 }).create({})
    sandboxes.create.mockResolvedValueOnce(fakeSandbox())
    await wbxSandbox({ onTimeout: 'kill' }).create({})
    const [paused, killed] = sandboxes.create.mock.calls.map((c) => c[0])
    expect(paused).toMatchObject({
      onTimeout: 'pause',
      idleTimeoutSeconds: 300,
      keepDays: 3,
    })
    expect(killed.onTimeout).toBe('kill')
    expect(killed).not.toHaveProperty('idleTimeoutSeconds')
  })

  it('passes secrets by name, also when restoring a snapshot', async () => {
    sandboxes.create.mockResolvedValueOnce(fakeSandbox())
    await wbxSandbox({ secrets: ['GITHUB_TOKEN'] }).create({})
    sandboxes.create.mockResolvedValueOnce(fakeSandbox())
    await wbxSandbox({ secrets: ['GITHUB_TOKEN'] }).restoreSnapshot?.({
      snapshotId: 'snap_1',
    })
    sandboxes.create.mockResolvedValueOnce(fakeSandbox())
    await wbxSandbox({ secrets: [] }).create({})
    const [created, restored, none] = sandboxes.create.mock.calls.map(
      (c) => c[0],
    )
    expect(created.secrets).toEqual(['GITHUB_TOKEN'])
    expect(restored.secrets).toEqual(['GITHUB_TOKEN'])
    expect(none).not.toHaveProperty('secrets')
  })

  it('rejects an idle timeout with onTimeout kill before any request', () => {
    expect(() =>
      wbxSandbox({ onTimeout: 'kill', idleTimeoutSeconds: 300 }),
    ).toThrow("idleTimeoutSeconds needs onTimeout: 'pause'")
    expect(sandboxes.create).not.toHaveBeenCalled()
  })

  it('deletes a new sandbox when setup fails, but keeps an existing one', async () => {
    const fresh = fakeSandbox()
    fresh.files.mkdir.mockRejectedValue(new Error('disk full'))
    sandboxes.create.mockResolvedValueOnce(fresh)
    await expect(wbxSandbox().create({})).rejects.toThrow('disk full')
    expect(fresh.kill).toHaveBeenCalled()

    const existing = { ...fakeSandbox(), existing: true }
    existing.files.mkdir.mockRejectedValue(new Error('disk full'))
    sandboxes.create.mockResolvedValueOnce(existing)
    await expect(wbxSandbox().create({ id: 'x' })).rejects.toThrow('disk full')
    expect(existing.kill).not.toHaveBeenCalled()
  })

  it('logs the sandbox id when the cleanup delete fails', async () => {
    const sb = fakeSandbox({ id: 'sb_left' })
    sb.files.mkdir.mockRejectedValue(new Error('disk full'))
    sb.kill.mockRejectedValue(new Error('network down'))
    sandboxes.create.mockResolvedValue(sb)
    const warn = vi.fn()
    await expect(wbxSandbox({ logger: { warn } }).create({})).rejects.toThrow(
      'disk full',
    )
    expect(warn).toHaveBeenCalledWith(
      'wbx: could not delete a sandbox after a failed create',
      { sandboxId: 'sb_left', error: 'network down' },
    )
  })

  it('deletes the sandbox when the signal aborts during setup', async () => {
    const sb = fakeSandbox()
    const controller = new AbortController()
    sb.files.mkdir.mockImplementation(async () => {
      controller.abort(new Error('cancelled'))
      return {}
    })
    sandboxes.create.mockResolvedValue(sb)
    await expect(
      wbxSandbox().create({ signal: controller.signal }),
    ).rejects.toThrow('cancelled')
    expect(sb.kill).toHaveBeenCalled()
  })

  it('restores a snapshot without the template', async () => {
    sandboxes.create.mockResolvedValue(fakeSandbox())
    await wbxSandbox({ template: 'base' }).restoreSnapshot?.({
      snapshotId: 'snap_1',
    })
    const params = sandboxes.create.mock.calls[0]?.[0]
    expect(params.fromSnapshot).toBe('snap_1')
    expect(params.template).toBeUndefined()
  })
})

describe('resume, destroy, deleteSnapshot', () => {
  it('returns null for a sandbox that is gone', async () => {
    sandboxes.get.mockRejectedValue(notFound())
    expect(await wbxSandbox().resume({ id: 'sb_x' })).toBeNull()
  })

  it('surfaces other errors', async () => {
    sandboxes.get.mockRejectedValue(new Error('auth'))
    await expect(wbxSandbox().resume({ id: 'sb_x' })).rejects.toThrow('auth')
  })

  it('wakes a parked sandbox and leaves a running one alone', async () => {
    const sleeping = fakeSandbox({ state: 'sleeping' })
    sandboxes.get.mockResolvedValueOnce(sleeping)
    expect((await wbxSandbox().resume({ id: 'sb_1' }))?.id).toBe('sb_1')
    expect(sleeping.resume).toHaveBeenCalled()

    const running = fakeSandbox()
    sandboxes.get.mockResolvedValueOnce(running)
    await wbxSandbox().resume({ id: 'sb_1' })
    expect(running.resume).not.toHaveBeenCalled()
  })

  it('destroys by id and ignores a snapshot that is already gone', async () => {
    await wbxSandbox().destroy({ id: 'sb_1' })
    expect(sandboxes.kill).toHaveBeenCalledWith('sb_1', undefined)
    snapshots.delete.mockRejectedValue(notFound())
    await expect(
      wbxSandbox().deleteSnapshot?.({ snapshotId: 'snap_1' }),
    ).resolves.toBeUndefined()
  })
})

describe('sandboxName', () => {
  it('keeps a valid id and hashes anything else', () => {
    expect(sandboxName('abc-1')).toBe('tanstack-ai-abc-1')
    const hashed = sandboxName('Thread/ID with spaces')
    expect(hashed).toMatch(/^tanstack-ai-[0-9a-f]{40}$/)
    expect(sandboxName('Thread/ID with spaces')).toBe(hashed)
    expect(sandboxName('x'.repeat(60))).toMatch(/^tanstack-ai-[0-9a-f]{40}$/)
  })
})
