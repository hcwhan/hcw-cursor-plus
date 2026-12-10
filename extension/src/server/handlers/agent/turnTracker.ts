import { create, fromBinary, toBinary } from '@bufbuild/protobuf'
import type { ToolCall, UserMessage } from '../../gen/agent_v1_pb'
import {
  AgentMode,
  AssistantMessageSchema,
  ConversationStepSchema,
  ConversationTurnStructureSchema,
  SimulatedMsgReason,
  ThinkingMessageSchema,
  UserMessageSchema,
} from '../../gen/agent_v1_pb'
import type { ParsedRunRequest } from './protocol/types'
import { blobIdToBytes, bytesToBlobId, encodeBinaryBlob } from './blob'
import { getCachedBlob } from './blobStore'
import { logger } from '../../logger'

function resolveAgentMode(mode: string): AgentMode {
  const normalized = mode.replace('AGENT_MODE_', '').toLowerCase()
  switch (normalized) {
    case 'agent': return AgentMode.AGENT
    case 'ask': return AgentMode.ASK
    case 'plan': return AgentMode.PLAN
    case 'debug': return AgentMode.DEBUG
    case 'triage': return AgentMode.TRIAGE
    default: return AgentMode.AGENT
  }
}

export interface EncodedBlob {
  blobId: string
  blobData: string
}

export interface TurnBaseline {
  userMessageBlobId: string
  stepBlobIds: string[]
  requestId?: string
  dynamicToolCount?: number
}

export class ActiveTurnTracker {
  private readonly stepBlobIds: string[]

  constructor(
    readonly userMessageBlobId: string,
    stepBlobIds: string[] = [],
    readonly requestId?: string,
    private dynamicToolCount?: number,
  ) {
    this.stepBlobIds = [...stepBlobIds]
  }

  static fromTurnBlobId(turnBlobId: string): ActiveTurnTracker | null {
    const baseline = readTurnBaseline(turnBlobId)
    if (!baseline)
      return null
    return new ActiveTurnTracker(
      baseline.userMessageBlobId,
      baseline.stepBlobIds,
      baseline.requestId,
      baseline.dynamicToolCount,
    )
  }

  setDynamicToolCount(count: number): void {
    this.dynamicToolCount = count
  }

  addThinking(text: string, durationMs = 0): EncodedBlob | null {
    if (!text)
      return null
    const blob = encodeBinaryBlob(toBinary(ConversationStepSchema, create(ConversationStepSchema, {
      message: {
        case: 'thinkingMessage',
        value: create(ThinkingMessageSchema, {
          text,
          durationMs,
        }),
      },
    })))
    this.stepBlobIds.push(blob.blobId)
    return blob
  }

  addAssistantText(text: string): EncodedBlob | null {
    if (!text)
      return null
    const blob = encodeBinaryBlob(toBinary(ConversationStepSchema, create(ConversationStepSchema, {
      message: {
        case: 'assistantMessage',
        value: create(AssistantMessageSchema, {
          text,
        }),
      },
    })))
    this.stepBlobIds.push(blob.blobId)
    return blob
  }

  addCompletedToolCall(toolCall: ToolCall): EncodedBlob {
    const blob = encodeBinaryBlob(toBinary(ConversationStepSchema, create(ConversationStepSchema, {
      message: {
        case: 'toolCall',
        value: toolCall,
      },
    })))
    this.stepBlobIds.push(blob.blobId)
    return blob
  }

  materializeTurnBlob(): EncodedBlob {
    // userMessage / steps 是指向其它 blob 的引用 (blobId)。引用字节必须与写方
    // setBlobArgs.blobId 完全一致, fork (deepCloneComposer) 时 Client 才能从
    // 本地 KV store 命中。blobIdToBytes 同时覆盖本 server 的 base64 文本 id
    // 与官方会话的 32 字节 sha256 id。
    return encodeBinaryBlob(toBinary(ConversationTurnStructureSchema, create(ConversationTurnStructureSchema, {
      turn: {
        case: 'agentConversationTurn',
        value: {
          userMessage: blobIdToBytes(this.userMessageBlobId),
          steps: this.stepBlobIds.map(blobIdToBytes),
          ...(this.requestId ? { requestId: this.requestId } : {}),
          ...(this.dynamicToolCount !== undefined ? { dynamicToolCount: this.dynamicToolCount } : {}),
        },
      },
    })))
  }
}

export function createCurrentTurnUserMessageBlob(params: {
  parsed: ParsedRunRequest
  fallbackMessageId: string
}): { blob: EncodedBlob, messageId: string } {
  const raw = params.parsed.rawUserMessage
  const messageId = typeof raw?.messageId === 'string' && raw.messageId.length > 0
    ? raw.messageId
    : params.fallbackMessageId

  const init: Partial<UserMessage> & Record<string, unknown> = {
    text: params.parsed.userText,
    messageId,
    mode: resolveAgentMode(params.parsed.mode),
  }

  if (typeof raw?.richText === 'string' && raw.richText.length > 0)
    init.richText = raw.richText

  if (params.parsed.isBackgroundTaskCompletion) {
    init.isSimulatedMsg = true
    init.simulatedMsgReason = SimulatedMsgReason.BACKGROUND_TASK_COMPLETION
  }

  const blob = encodeBinaryBlob(toBinary(UserMessageSchema, create(UserMessageSchema, init as any)))
  return { blob, messageId }
}

export function readTurnBaseline(turnBlobId: string): TurnBaseline | null {
  const blobData = getCachedBlob(turnBlobId)
  if (!blobData)
    return null
  try {
    const turn = fromBinary(ConversationTurnStructureSchema, Buffer.from(blobData, 'base64'))
    if (turn.turn.case !== 'agentConversationTurn')
      return null
    const value = turn.turn.value
    // 本 server 写出的引用是 UTF-8 of blobId 文本; 官方 turn blob 里可能是
    // 32 字节 sha256, 统一走 bytesToBlobId 归一。
    return {
      userMessageBlobId: bytesToBlobId(value.userMessage),
      stepBlobIds: value.steps.map(step => bytesToBlobId(step)),
      requestId: value.requestId,
      dynamicToolCount: value.dynamicToolCount,
    }
  }
  catch (error) {
    logger.warn({ turnBlobId, error: (error as Error).message }, '[TURN] failed to decode turn baseline')
    return null
  }
}
