/**
 * Handle tests against a fake SDK sandbox. The cases that matter: an aborted
 * exec kills its whole process group, a spawned process's stream reconnects
 * without replaying output, and `kill()` escalates to SIGKILL only when the
 * process did not exit on the first signal.
 */
import { describe, expect, it } from 'vitest'
import {
  WbxHandle,
  apiSignal,
  parseLstatOutput,
  shellCommand,
} from '../src/handle.js'
import { events, fakeSandbox } from './fake.js'
import type { FakeSandbox } from './fake.js'
import type { ExecEvent, ProcessEvent } from 'wbxsandbox'

function handle(sb: FakeSandbox, env?: Record<string, string>) {
  return new WbxHandle({
    sandbox: sb as never,
    workdir: '/home/user/workspace',
    ...(env ? { env } : {}),
  })
}

async function collect(it: AsyncIterable<string>): Promise<string> {
  let s = ''
  for await (const chunk of it) s += chunk
  return s
}

describe('exec', () => {
  it('returns output and exit code, runs in the mapped cwd with merged env', async () => {
    const sb = fakeSandbox()
    sb.commands.stream.mockImplementation(() =>
      events<ExecEvent>([
        { type: 'start', pid: 7 },
        { type: 'stdout', data: 'a' },
        { type: 'stderr', data: 'b' },
        { type: 'stdout', data: 'c' },
        { type: 'exit', exit_code: 3, duration_ms: 1, timed_out: false },
      ]),
    )
    const h = handle(sb, { A: '1' })
    await h.env.set({ B: '2' })
    const r = await h.process.exec('echo hi', {
      cwd: '/workspace/app',
      env: { C: '3' },
    })
    expect(r).toEqual({ stdout: 'ac', stderr: 'b', exitCode: 3 })
    expect(sb.commands.stream).toHaveBeenCalledWith(shellCommand('echo hi'), {
      cwd: '/home/user/workspace/app',
      timeoutMs: 0,
      env: { A: '1', B: '2', C: '3' },
      signal: expect.any(AbortSignal),
    })
  })

  it('stops a command that prints more than maxOutputBytes and kills its group', async () => {
    const sb = fakeSandbox()
    let streamSignal: AbortSignal | undefined
    sb.commands.stream.mockImplementation(
      (_cmd: string, opts: { signal: AbortSignal }) => {
        streamSignal = opts.signal
        return events<ExecEvent>([
          { type: 'start', pid: 7 },
          { type: 'stdout', data: 'x'.repeat(6) },
          { type: 'stdout', data: 'x'.repeat(6) },
          { type: 'exit', exit_code: 0, duration_ms: 1, timed_out: false },
        ])
      },
    )
    const h = new WbxHandle({
      sandbox: sb as never,
      workdir: '/home/user/workspace',
      maxOutputBytes: 10,
    })
    await expect(h.process.exec('yes')).rejects.toThrow(/more than 10 bytes/)
    expect(streamSignal?.aborted).toBe(true)
    expect(sb.commands.run).toHaveBeenCalledWith(
      expect.stringContaining('kill -KILL -- -7'),
      { timeoutMs: 10_000 },
    )
  })

  it('kills the whole process group when the call aborts', async () => {
    const sb = fakeSandbox()
    const controller = new AbortController()
    sb.commands.stream.mockImplementation(() =>
      (async function* () {
        yield { type: 'start', pid: 7 } as ExecEvent
        controller.abort()
        throw Object.assign(new Error('aborted'), { name: 'AbortError' })
      })(),
    )
    await expect(
      handle(sb).process.exec('sleep 100 & wait', {
        signal: controller.signal,
      }),
    ).rejects.toThrow('aborted')
    expect(sb.commands.run).toHaveBeenCalledWith(
      expect.stringContaining('kill -KILL -- -7'),
      { timeoutMs: 10_000 },
    )
  })

  it('rejects a stream that ends without an exit code', async () => {
    const sb = fakeSandbox()
    sb.commands.stream.mockImplementation(() =>
      events<ExecEvent>([{ type: 'start', pid: 7 }]),
    )
    await expect(handle(sb).process.exec('true')).rejects.toThrow(
      /without an exit code/,
    )
  })
})

describe('spawn', () => {
  it('routes output, writes stdin and resolves with the exit code', async () => {
    const sb = fakeSandbox()
    sb.processes.stream.mockImplementation(() =>
      events<ProcessEvent>([
        { type: 'start', pid: 42, truncated: false },
        { type: 'stdout', data: 'out' },
        { type: 'stderr', data: 'err' },
        { type: 'exit', exit_code: 5 },
      ]),
    )
    const p = await handle(sb).process.spawn('cat')
    expect(p.pid).toBe(42)
    await p.stdin.write('x')
    await p.stdin.end()
    expect(await p.wait()).toBe(5)
    expect(await collect(p.stdout)).toBe('out')
    expect(await collect(p.stderr)).toBe('err')
    expect(sb.processes.start).toHaveBeenCalledWith(shellCommand('cat'), {
      cwd: '/home/user/workspace',
      stdin: true,
    })
    expect(sb.processes.sendStdin).toHaveBeenNthCalledWith(1, 42, 'x')
    expect(sb.processes.sendStdin).toHaveBeenNthCalledWith(2, 42, '', {
      eof: true,
    })
  })

  it('reopens a dropped stream without replay', async () => {
    const sb = fakeSandbox()
    sb.processes.stream
      .mockImplementationOnce(() =>
        events<ProcessEvent>([{ type: 'stdout', data: 'one' }]),
      )
      .mockImplementationOnce(() =>
        events<ProcessEvent>([
          { type: 'stdout', data: 'two' },
          { type: 'exit', exit_code: 0 },
        ]),
      )
    sb.processes.get.mockResolvedValueOnce({ running: true, exit_code: null })
    const p = await handle(sb).process.spawn('tail -f log')
    expect(await p.wait()).toBe(0)
    expect(await collect(p.stdout)).toBe('onetwo')
    expect(sb.processes.stream.mock.calls.map((c) => c[1])).toEqual([
      expect.objectContaining({ replay: true }),
      expect.objectContaining({ replay: false }),
    ])
  })

  it('takes the exit code from the process record when the stream drops after the exit', async () => {
    const sb = fakeSandbox()
    sb.processes.stream.mockImplementation(() => events<ProcessEvent>([]))
    sb.processes.get.mockResolvedValue({ running: false, exit_code: 9 })
    const p = await handle(sb).process.spawn('true')
    expect(await p.wait()).toBe(9)
  })

  it('signals the group, then SIGKILLs it when it does not exit', async () => {
    const sb = fakeSandbox()
    let finish: () => void = () => {}
    sb.processes.stream.mockImplementation(() =>
      (async function* () {
        await new Promise<void>((resolve) => (finish = resolve))
        yield { type: 'exit', exit_code: 137 } as ProcessEvent
      })(),
    )
    sb.processes.kill.mockImplementation(async () => finish())
    const p = await handle(sb).process.spawn('sleep 100')
    await p.kill('SIGINT')
    expect(sb.processes.signal).toHaveBeenCalledWith(42, 'SIGINT')
    expect(sb.processes.kill).toHaveBeenCalledWith(42)
    expect(await p.wait()).toBe(137)
    await p.kill()
    expect(sb.processes.signal).toHaveBeenCalledTimes(1)
  })

  it('kills the process when the spawn signal aborts', async () => {
    const sb = fakeSandbox()
    let finish: () => void = () => {}
    sb.processes.stream.mockImplementation(() =>
      (async function* () {
        await new Promise<void>((resolve) => (finish = resolve))
        yield { type: 'exit', exit_code: 143 } as ProcessEvent
      })(),
    )
    sb.processes.signal.mockImplementation(async () => finish())
    const controller = new AbortController()
    const p = await handle(sb).process.spawn('sleep 100', {
      signal: controller.signal,
    })
    controller.abort()
    expect(await p.wait()).toBe(143)
    expect(sb.processes.signal).toHaveBeenCalledWith(42, 'SIGTERM')
    expect(sb.processes.kill).not.toHaveBeenCalled()
  })
})

describe('fs, ports, snapshots', () => {
  it('maps /workspace, lists entries and treats a missing path as removed', async () => {
    const sb = fakeSandbox()
    sb.files.list.mockResolvedValue([
      { name: 'src', type: 'dir' },
      { name: 'a.txt', type: 'file' },
      { name: 'link', type: 'symlink' },
    ])
    sb.files.remove.mockRejectedValue(
      Object.assign(new Error('not found'), { status: 404 }),
    )
    const h = handle(sb)
    expect(await h.fs.list('/workspace')).toEqual([
      { name: 'src', path: '/workspace/src', type: 'dir' },
      { name: 'a.txt', path: '/workspace/a.txt', type: 'file' },
      { name: 'link', path: '/workspace/link', type: 'file' },
    ])
    expect(sb.files.list).toHaveBeenCalledWith('/home/user/workspace', {
      depth: 1,
    })
    await expect(h.fs.remove('/workspace/gone')).resolves.toBeUndefined()
    await h.fs.write('/workspace/x', 'y')
    expect(sb.files.write).toHaveBeenCalledWith(
      '/home/user/workspace/x',
      'y',
      {},
    )
  })

  it('surfaces other remove errors', async () => {
    const sb = fakeSandbox()
    sb.files.remove.mockRejectedValue(
      Object.assign(new Error('denied'), { status: 403 }),
    )
    await expect(handle(sb).fs.remove('/etc')).rejects.toThrow('denied')
  })

  it('returns the port URL with the token header', async () => {
    const h = handle(fakeSandbox())
    expect(await h.ports.connect(3000)).toEqual({
      url: 'https://3000-sb1.example',
      token: 'tok',
      headers: { 'X-WBX-Token': 'tok' },
    })
  })

  it('snapshots by label and forks into a new handle', async () => {
    const sb = fakeSandbox()
    const copy = fakeSandbox({ id: 'sb_2' })
    sb.clone.mockResolvedValue({
      sandboxes: [copy],
      errors: [],
      snapshotId: undefined,
      snapshotKept: false,
    })
    const h = handle(sb, { A: '1' })
    expect(await h.snapshot?.('setup')).toEqual({
      id: 'snap_1',
      label: 'setup',
    })
    expect(sb.snapshot).toHaveBeenCalledWith({ name: 'setup' }, {})
    const forked = await h.fork?.()
    expect(forked?.id).toBe('sb_2')
    await forked?.process.exec('true')
    expect(copy.commands.stream).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ env: { A: '1' } }),
    )
  })
})

describe('helpers', () => {
  it('parses lstat output with the file-type bits', () => {
    expect(parseLstatOutput('81a4:12\n')).toEqual({
      type: 'file',
      mode: 0o100644,
      size: 12,
    })
    expect(parseLstatOutput('41ed:4096')).toEqual({
      type: 'dir',
      mode: 0o40755,
    })
    expect(parseLstatOutput('a1ff:7')).toEqual({
      type: 'symlink',
      mode: 0o120777,
    })
    expect(() => parseLstatOutput('nope')).toThrow(/invalid lstat/)
  })

  it('maps Node signals onto the API list', () => {
    expect(apiSignal()).toBe('SIGTERM')
    expect(apiSignal('SIGINT')).toBe('SIGINT')
    expect(apiSignal(9)).toBe('SIGKILL')
    expect(apiSignal('SIGWINCH')).toBe('SIGTERM')
  })

  it('quotes the command for bash and sh', () => {
    expect(shellCommand(`echo 'x'`)).toBe(
      `if command -v bash >/dev/null 2>&1; then exec bash -c 'echo '\\''x'\\'''; else exec sh -c 'echo '\\''x'\\'''; fi`,
    )
  })
})
