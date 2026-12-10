import type { AgentServerMessage } from '../gen/agent_v1_pb'
import { createHash } from 'node:crypto'
import { unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { resetAgentDatabaseForTests } from '../database/sqlite'
import { blobIdToBytes, bytesToBlobId, HEX_BLOB_ID_PREFIX } from '../handlers/agent/blob'
import { recoverMissingHistoryBlobs } from '../handlers/agent/blobRecovery'
import { getCachedBlob, resetBlobCacheForTests } from '../handlers/agent/blobStore'
import { parseRunRequest } from '../handlers/agent/protocol'
import { createEphemeralSession, pushSessionMessage } from '../handlers/agent/session'

let tmpDbPath = ''

beforeEach(async () => {
  tmpDbPath = join(tmpdir(), `.tmp-blob-recovery-${Date.now()}-${Math.random().toString(36).slice(2)}.db`)
  process.env.BYOK_AGENT_DB_PATH = tmpDbPath
  await resetAgentDatabaseForTests()
  resetBlobCacheForTests()
})

afterEach(async () => {
  await resetAgentDatabaseForTests()
  resetBlobCacheForTests()
  delete process.env.BYOK_AGENT_DB_PATH
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      unlinkSync(`${tmpDbPath}${suffix}`)
    }
    catch {}
  }
})

function sha256Hex(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

function contentAddressedBlobId(data: Uint8Array): string {
  return `${HEX_BLOB_ID_PREFIX}${sha256Hex(data)}`
}

function getBlobArgsRequestId(frame: AgentServerMessage): number {
  const kv = frame.message
  if (kv?.case !== 'kvServerMessage')
    throw new Error('expected kvServerMessage frame')
  expect(kv.value.message?.case).toBe('getBlobArgs')
  return kv.value.id
}

async function recoverOne(params: {
  blobId: string
  responseData?: Uint8Array
  strict?: boolean
}): Promise<void> {
  const session = createEphemeralSession('test-run')
  const generator = recoverMissingHistoryBlobs({
    session,
    blobIds: [params.blobId],
    allocateRequestId: () => 42,
    strict: params.strict,
  })

  const first = await generator.next()
  expect(first.done).toBe(false)
  const requestId = getBlobArgsRequestId(first.value as AgentServerMessage)

  if (params.responseData) {
    pushSessionMessage(session, {
      kvClientMessage: {
        id: requestId,
        getBlobResult: {
          blobData: Buffer.from(params.responseData).toString('base64'),
        },
      },
    })
  }

  await generator.next()
}

it('encodes 32-byte content-addressed ids as hex and round-trips them', () => {
  const raw = createHash('sha256').update('hello').digest()
  const blobId = bytesToBlobId(raw)

  expect(blobId).toBe(`${HEX_BLOB_ID_PREFIX}${raw.toString('hex')}`)
  expect(blobIdToBytes(blobId)).toEqual(new Uint8Array(raw))
})

it('keeps the server base64 blob id as text', () => {
  const textBlobId = createHash('sha256').update('payload').digest('base64')
  const raw = new TextEncoder().encode(textBlobId)

  expect(bytesToBlobId(raw)).toBe(textBlobId)
  expect(blobIdToBytes(textBlobId)).toEqual(raw)
})

it('rejects a malformed content-addressed id', () => {
  expect(() => blobIdToBytes(`${HEX_BLOB_ID_PREFIX}not-hex`)).toThrow('Invalid blob id')
})

it('decodes official 32-byte checkpoint ids without corrupting them', () => {
  const raw = createHash('sha256').update('official').digest()
  const parsed = parseRunRequest({
    runRequest: {
      conversationId: 'c-official',
      modelDetails: { modelId: 'm' },
      conversationState: {
        rootPromptMessagesJson: [raw.toString('base64')],
      },
    },
  })

  expect(parsed.historyBlobIds).toEqual([`${HEX_BLOB_ID_PREFIX}${raw.toString('hex')}`])
})

it('drops empty blob ids from checkpoint history', () => {
  const raw = createHash('sha256').update('official-empty').digest()
  const parsed = parseRunRequest({
    runRequest: {
      conversationId: 'c-empty',
      modelDetails: { modelId: 'm' },
      conversationState: {
        rootPromptMessagesJson: [raw.toString('base64'), ''],
      },
    },
  })

  expect(parsed.historyBlobIds).toEqual([`${HEX_BLOB_ID_PREFIX}${raw.toString('hex')}`])
})

it('recovers a missing content-addressed blob from the client and caches it', async () => {
  const data = new TextEncoder().encode('{"role":"user","content":"hello"}')
  const blobId = contentAddressedBlobId(data)

  await recoverOne({ blobId, responseData: data })

  expect(getCachedBlob(blobId)).toBe(Buffer.from(data).toString('base64'))
})

it('discards a recovered blob whose hash does not match the id', async () => {
  const expected = new TextEncoder().encode('{"role":"user","content":"expected"}')
  const blobId = contentAddressedBlobId(expected)
  const mismatched = new TextEncoder().encode('{"role":"user","content":"other"}')

  await recoverOne({ blobId, responseData: mismatched })

  expect(getCachedBlob(blobId)).toBeUndefined()
})

it('throws in strict mode when a required history blob cannot be recovered', async () => {
  const expected = new TextEncoder().encode('{"role":"user","content":"strict-expected"}')
  const blobId = contentAddressedBlobId(expected)
  const mismatched = new TextEncoder().encode('{"role":"user","content":"strict-other"}')
  const session = createEphemeralSession('strict-run')
  const generator = recoverMissingHistoryBlobs({
    session,
    blobIds: [blobId],
    allocateRequestId: () => 7,
    strict: true,
  })

  const first = await generator.next()
  expect(first.done).toBe(false)
  const requestId = getBlobArgsRequestId(first.value as AgentServerMessage)
  pushSessionMessage(session, {
    kvClientMessage: {
      id: requestId,
      getBlobResult: {
        blobData: Buffer.from(mismatched).toString('base64'),
      },
    },
  })

  await expect(generator.next()).rejects.toThrow('Conversation history unavailable')
})

it('does not throw in strict mode when every blob is recovered', async () => {
  const data = new TextEncoder().encode('{"role":"assistant","content":"all-good"}')
  const blobId = contentAddressedBlobId(data)

  await recoverOne({ blobId, responseData: data, strict: true })

  expect(getCachedBlob(blobId)).toBe(Buffer.from(data).toString('base64'))
})

it('ends without error when the client cancels during recovery', async () => {
  const data = new TextEncoder().encode('{"role":"user","content":"cancel"}')
  const blobId = contentAddressedBlobId(data)
  const session = createEphemeralSession('cancel-run')
  const generator = recoverMissingHistoryBlobs({
    session,
    blobIds: [blobId],
    allocateRequestId: () => 9,
    strict: true,
  })

  const first = await generator.next()
  expect(first.done).toBe(false)
  session.cancelledReason = 'user_stopped_generation'
  pushSessionMessage(session, { clientHeartbeat: {} })

  const result = await generator.next()
  expect(result.done).toBe(true)
})

it('throws in strict mode when no session is available to ask', async () => {
  const data = new TextEncoder().encode('{"role":"user","content":"no-session"}')
  const blobId = contentAddressedBlobId(data)
  const generator = recoverMissingHistoryBlobs({
    session: null,
    blobIds: [blobId],
    allocateRequestId: () => 1,
    strict: true,
  })

  await expect(generator.next()).rejects.toThrow('Conversation history unavailable')
})

it('caches a recovered server-style blob without hash checking', async () => {
  const textBlobId = createHash('sha256').update('server-payload').digest('base64')
  const data = new TextEncoder().encode('{"role":"assistant","content":"ok"}')

  await recoverOne({ blobId: textBlobId, responseData: data })

  expect(getCachedBlob(textBlobId)).toBe(Buffer.from(data).toString('base64'))
})
