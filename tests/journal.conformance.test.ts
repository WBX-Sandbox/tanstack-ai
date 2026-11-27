/**
 * Journal conformance for the WBX Sandbox provider.
 *
 * NO `followUnsupported`: `killableProcesses` is `true`, so the follow cases
 * RUN with a key and name-skip without one.
 */
import { runJournalConformance } from '@tanstack/ai-sandbox/testkit'
import { wbxSandbox } from '../src/index.js'

// Auto-gate: these cases create real sandboxes on the key's account.
const apiKey = process.env.WBXSANDBOX_API_KEY

runJournalConformance({
  name: 'wbx',
  createHandle: async () => {
    const provider = wbxSandbox(apiKey !== undefined ? { apiKey } : {})
    const handle = await provider.create({})
    return { handle, dispose: () => handle.destroy() }
  },
  ...(apiKey
    ? {}
    : { unsupported: { reason: 'no WBXSANDBOX_API_KEY in the environment' } }),
})
