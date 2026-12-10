/**
 * 历史 blob 回源 — 官方会话继续的补偿路径
 *
 * Cursor 的 checkpoint 只保存 blobId, 消息正文在客户端/服务端的 KV store 里。
 * 本 server 生成的历史 blob 会同时写进 ~/.cursor-plus/cursor.db, 但官方会话
 * 的 blob 只会落在客户端本地 (agentKv:blob:)。当用户在一个官方会话里改用
 * BYOK 模型继续时, 这些 id 在本地缓存中查不到, 必须通过 getBlobArgs 向
 * 客户端取回, 否则历史会被静默丢弃。
 *
 * 取回策略:
 *   - 串行请求, 与 requestContextParts 保持同一套 getBlobResult 匹配规则
 *   - 单条 5 秒超时; 连续两次超时判定客户端不响应, 停止本轮
 *   - 整体 30 秒预算; 预算耗尽时已取回的部分照常落盘, 剩余留给重试
 *   - 32 字节内容寻址 id 校验 sha256, 不匹配的响应直接丢弃
 *   - 取回后写入内存缓存并异步落盘, 后续轮次不再依赖客户端
 *   - strict 模式下任何一条取不回都抛错, 不允许把不完整的历史交给模型
 */
import type { AgentServerMessage } from '../../gen/agent_v1_pb'
import type { ConnectError } from '@connectrpc/connect'
import { ErrorDetails_Error } from '../../gen/aiserver_v1_shared_pb'
import { logger } from '../../logger'
import { makeByokConnectError } from '../errors'
import { blobIdToBytes, verifyContentAddressedBlob } from './blob'
import { cacheBlob, getCachedBlob } from './blobStore'
import { extractBlobData } from './requestContextParts'
import type { AgentSession } from './session'
import { kvGetBlob } from './stream'
import { waitForMessageMatchingWithHeartbeat } from './wait'

/** 单条 blob 等待上限 — 客户端本地磁盘命中, 正常是毫秒级 */
const BLOB_FETCH_TIMEOUT_MS = 5_000
/** 整轮回源预算 — 长会话不能把 Agent 首帧拖住太久 */
const BLOB_RECOVERY_BUDGET_MS = 30_000
/** 连续超时次数上限 — 达到后说明客户端不回 getBlobResult, 继续等待没有意义 */
const BLOB_MAX_CONSECUTIVE_TIMEOUTS = 2

export interface BlobRecoveryParams {
  session: AgentSession | null
  /** 内部 blobId key (hex: 前缀或本 server 的 base64 文本) */
  blobIds: string[]
  /** 分配 getBlobArgs 的请求 id, 与调用方的 id 区间保持一致 */
  allocateRequestId: () => number
  /**
   * true 时任何一条 blob 取不回都抛 ConnectError。
   * 会话历史属于模型输入, 缺一条就意味着上下文不完整, 不能静默继续。
   */
  strict?: boolean
}

interface MissingHistoryDetails {
  /** 客户端返回了内容但不可用 (空数据 / 哈希不匹配), 重试不会改变结果 */
  contentErrorIds: string[]
  /** 客户端在超时时间内没有回应, 可能只是暂时忙 */
  timeoutIds: string[]
  /** 时间预算耗尽, 尚未尝试 */
  notAttemptedIds: string[]
  requested: number
}

function buildMissingHistoryError(details: MissingHistoryDetails): ConnectError {
  const { contentErrorIds, timeoutIds, notAttemptedIds, requested } = details
  // 内容错误重试不会改变结果; 超时和预算缺口可以通过再次发送消息继续推进。
  const retryable = contentErrorIds.length === 0 && (timeoutIds.length > 0 || notAttemptedIds.length > 0)
  const firstMissing = contentErrorIds[0] ?? timeoutIds[0] ?? notAttemptedIds[0] ?? 'unknown'
  const lines: string[] = []
  if (contentErrorIds.length > 0)
    lines.push(`Cannot restore ${contentErrorIds.length} of ${requested} history blobs from the Cursor client.`)
  if (timeoutIds.length > 0)
    lines.push(`Timed out while fetching ${timeoutIds.length} of ${requested} history blobs from the Cursor client.`)
  if (notAttemptedIds.length > 0)
    lines.push(`Time budget exhausted before fetching ${notAttemptedIds.length} of ${requested} history blobs.`)
  lines.push(`First missing blob: \`${firstMissing}\``)
  lines.push(
    retryable
      ? 'Retry to continue restoring the remaining history.'
      : 'Reopen this conversation in Cursor, then send your message again. If the client no longer holds these blobs, start a new chat.',
  )
  return makeByokConnectError({
    errorCode: ErrorDetails_Error.CUSTOM,
    title: 'Conversation history unavailable',
    detail: lines.join('\n\n'),
    isRetryable: retryable,
    additionalInfo: {
      contentErrorCount: String(contentErrorIds.length),
      timeoutCount: String(timeoutIds.length),
      notAttemptedCount: String(notAttemptedIds.length),
      requestedCount: String(requested),
      firstMissingBlobId: firstMissing,
    },
  })
}

/**
 * 把缓存缺失的 blob 从客户端取回并写入缓存。
 *
 * 调用方必须已经完成 warmupBlobsAsync (sqlite → 内存), 否则会把本可直接
 * 命中的 blob 也再向客户端要一遍。
 */
export async function* recoverMissingHistoryBlobs(
  params: BlobRecoveryParams,
): AsyncGenerator<AgentServerMessage, void, void> {
  if (params.blobIds.length === 0)
    return

  const uniqueIds = [...new Set(params.blobIds)]
  const missingIds = uniqueIds.filter(blobId => getCachedBlob(blobId) === undefined)
  if (missingIds.length === 0)
    return

  // 没有活跃 session 就无法向客户端索取; 严格模式下直接按缺失历史报错。
  if (!params.session) {
    if (params.strict)
      throw buildMissingHistoryError({
        contentErrorIds: [],
        timeoutIds: [],
        notAttemptedIds: missingIds,
        requested: uniqueIds.length,
      })
    return
  }

  logger.info({
    requested: uniqueIds.length,
    missing: missingIds.length,
  }, '[BLOB] recovering missing history blobs from client')

  const startedAt = Date.now()
  let recovered = 0
  let consecutiveTimeouts = 0
  const contentErrorIds: string[] = []
  const timeoutIds: string[] = []
  const notAttemptedIds: string[] = []

  for (let index = 0; index < missingIds.length; index++) {
    const blobId = missingIds[index]
    // 用户已经取消: 直接结束, 不能把取消伪装成"历史不可用"。
    if (params.session.cancelledReason !== undefined) {
      logger.info({ reason: params.session.cancelledReason }, '[BLOB] recovery stopped by client cancel')
      return
    }
    const elapsedMs = Date.now() - startedAt
    if (elapsedMs >= BLOB_RECOVERY_BUDGET_MS) {
      notAttemptedIds.push(...missingIds.slice(index))
      logger.warn({ elapsedMs, budgetMs: BLOB_RECOVERY_BUDGET_MS }, '[BLOB] recovery budget exhausted, remaining blobs stay missing')
      break
    }

    const requestId = params.allocateRequestId()
    yield kvGetBlob(requestId, blobIdToBytes(blobId))
    const msg = yield* waitForMessageMatchingWithHeartbeat(
      params.session,
      (message) => {
        const kv = message.kvClientMessage as Record<string, unknown> | undefined
        if (!kv?.getBlobResult)
          return false
        const id = kv.id
        return id === undefined || id === requestId
      },
      BLOB_FETCH_TIMEOUT_MS,
    )
    if (!msg) {
      // 等待被取消时返回 null, 与真正的超时区分开。
      if (params.session.cancelledReason !== undefined) {
        logger.info({ reason: params.session.cancelledReason }, '[BLOB] recovery stopped by client cancel')
        return
      }
      timeoutIds.push(blobId)
      consecutiveTimeouts++
      logger.debug({ blobId, requestId }, '[BLOB] client did not return blob in time')
      if (consecutiveTimeouts >= BLOB_MAX_CONSECUTIVE_TIMEOUTS) {
        notAttemptedIds.push(...missingIds.slice(index + 1))
        logger.warn({ consecutiveTimeouts }, '[BLOB] client stopped answering getBlobResult, aborting recovery')
        break
      }
      continue
    }
    consecutiveTimeouts = 0

    const data = extractBlobData(msg)
    if (!data) {
      contentErrorIds.push(blobId)
      continue
    }
    if (!verifyContentAddressedBlob(blobId, data)) {
      contentErrorIds.push(blobId)
      logger.warn({ blobId, bytes: data.length }, '[BLOB] recovered blob hash mismatch, discarded')
      continue
    }

    // 缓存值统一为 base64 文本: 下游 decodeBlob / fromBinary 都按 base64 读取。
    cacheBlob(blobId, Buffer.from(data).toString('base64'))
    recovered++
  }

  logger.info({
    requested: uniqueIds.length,
    missing: missingIds.length,
    recovered,
    timeouts: timeoutIds.length,
    contentErrors: contentErrorIds.length,
    notAttempted: notAttemptedIds.length,
    elapsedMs: Date.now() - startedAt,
  }, '[BLOB] history blob recovery finished')

  const failedCount = contentErrorIds.length + timeoutIds.length
  if ((failedCount > 0 || notAttemptedIds.length > 0) && params.strict) {
    throw buildMissingHistoryError({
      contentErrorIds,
      timeoutIds,
      notAttemptedIds,
      requested: uniqueIds.length,
    })
  }
}
