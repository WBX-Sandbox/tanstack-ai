/** A fake SDK `Sandbox` for unit tests. Every method is a `vi.fn()`. */
import { vi } from 'vitest'
import type { ExecEvent, ProcessEvent } from 'wbxsandbox'

export function events<T>(list: Array<T>): AsyncIterable<T> {
  return (async function* () {
    for (const ev of list) yield ev
  })()
}

function make(over: { id?: string; state?: string }): FakeSandbox {
  return {
    id: over.id ?? 'sb_1',
    state: over.state ?? 'running',
    existing: false,
    commands: {
      run: vi.fn(async () => ({ exitCode: 0, stdout: '', stderr: '' })),
      stream: vi.fn((_cmd: string, _opts?: unknown) =>
        events<ExecEvent>([
          { type: 'start', pid: 7 },
          { type: 'exit', exit_code: 0, duration_ms: 1, timed_out: false },
        ]),
      ),
    },
    files: {
      read: vi.fn(async () => new Uint8Array([104, 105])),
      readText: vi.fn(async () => 'hi'),
      write: vi.fn(async (path: string) => ({ path, size: 2 })),
      list: vi.fn(async () => [] as Array<{ name: string; type: string }>),
      exists: vi.fn(async () => true),
      mkdir: vi.fn(async () => ({})),
      move: vi.fn(async () => ({})),
      remove: vi.fn(async () => undefined),
    },
    processes: {
      start: vi.fn(async () => ({ pid: 42 })),
      get: vi.fn(
        async (): Promise<{ running: boolean; exit_code: number | null }> => ({
          running: false,
          exit_code: 0,
        }),
      ),
      stream: vi.fn((_pid: number, _opts?: unknown) =>
        events<ProcessEvent>([{ type: 'exit', exit_code: 0 }]),
      ),
      sendStdin: vi.fn(async () => undefined),
      signal: vi.fn(async (): Promise<void> => {}),
      kill: vi.fn(async (): Promise<void> => {}),
    },
    getUrl: vi.fn(async (port: number) => ({
      url: `https://${port}-sb1.example`,
      url_with_token: '',
      token: 'tok',
    })),
    snapshot: vi.fn(async () => ({ id: 'snap_1' })),
    clone: vi.fn(),
    resume: vi.fn(async () => undefined),
    kill: vi.fn(async () => undefined),
  }
}

type M = ReturnType<typeof vi.fn>

export interface FakeSandbox {
  id: string
  state: string
  existing: boolean
  commands: { run: M; stream: M }
  files: {
    read: M
    readText: M
    write: M
    list: M
    exists: M
    mkdir: M
    move: M
    remove: M
  }
  processes: {
    start: M
    get: M
    stream: M
    sendStdin: M
    signal: M
    kill: M
  }
  getUrl: M
  snapshot: M
  clone: M
  resume: M
  kill: M
}

export function fakeSandbox(
  over: { id?: string; state?: string } = {},
): FakeSandbox {
  return make(over)
}
