/**
 * KV Blob Store 处理
 *
 * Agent 协议使用 KV Blob Store 传输大块数据:
 *   - Server → Client: kvServerMessage.setBlobArgs { blobId, blobData }
 *   - Client → Server: kvClientMessage.setBlobResult { id? }
 *
 * blobData 是 base64 编码的 JSON，解码后为标准 LLM 消息格式:
 *   { "role": "system", "content": "..." }
 *   { "role": "user", "content": "..." }
 *   { "role": "assistant", "content": [...] }
 */
import { createHash } from 'crypto';
import type { ConnectError } from '@connectrpc/connect';
import { ErrorDetails_Error } from '../../gen/aiserver_v1_shared_pb';
import { makeByokConnectError } from '../errors';

/**
 * 内容寻址 blobId 的内部字符串前缀。
 *
 * Cursor 官方 checkpoint 里的 blobId 是 32 字节原始 sha256, 不是文本。
 * 本 server 生成的 blobId 是 sha256 的 base64 文本 (44 字节 ASCII), 两者
 * 都要作为缓存 key 使用, 因此 32 字节 id 统一编码成 `hex:<64 位十六进制>`。
 */
export const HEX_BLOB_ID_PREFIX = 'hex:';

function invalidBlobIdError(blobId: string): ConnectError {
    return makeByokConnectError({
        errorCode: ErrorDetails_Error.CUSTOM,
        title: 'Invalid blob id',
        detail: `Blob id \`${blobId}\` is not a valid content-addressed id (expected 64 hex characters).`,
        isRetryable: false,
        additionalInfo: { blobId },
    });
}

function finalizeBlobData(blobData: string): { blobId: string; blobData: string } {
    const blobId = createHash('sha256').update(blobData).digest('base64');
    return { blobId, blobData };
}

/**
 * proto bytes 形式的 blobId → 内部字符串 key。
 *
 * 32 字节一律按内容寻址处理并用 hex 前缀; 其余按 UTF-8 还原, 保持本 server
 * 已有 blobId (base64 文本) 的缓存 key 不变。
 */
export function bytesToBlobId(bytes: Uint8Array): string {
    if (bytes.length === 32)
        return `${HEX_BLOB_ID_PREFIX}${Buffer.from(bytes).toString('hex')}`;
    return Buffer.from(bytes).toString('utf-8');
}

/** 内部字符串 key → 发回客户端的原始 blobId bytes (getBlobArgs 需要原始字节)。 */
export function blobIdToBytes(blobId: string): Uint8Array {
    if (blobId.startsWith(HEX_BLOB_ID_PREFIX)) {
        const hex = blobId.slice(HEX_BLOB_ID_PREFIX.length);
        if (!/^[0-9a-f]{64}$/i.test(hex))
            throw invalidBlobIdError(blobId);
        return new Uint8Array(Buffer.from(hex, 'hex'));
    }
    return new TextEncoder().encode(blobId);
}

/** 是否为 Cursor 官方的 32 字节 sha256 blobId。 */
export function isContentAddressedBlobId(blobId: string): boolean {
    return blobId.startsWith(HEX_BLOB_ID_PREFIX);
}

/**
 * 校验内容寻址 blob: sha256(data) 必须等于 blobId。
 *
 * 客户端本地 KV 里存的内容是写方按同样规则算出的, 回源时校验可以拦住
 * 过期/错位的 blob。本 server 自己生成的 blobId 不是内容寻址形态, 直接放行。
 */
export function verifyContentAddressedBlob(blobId: string, data: Uint8Array): boolean {
    if (!isContentAddressedBlobId(blobId))
        return true;
    const expectedHex = blobId.slice(HEX_BLOB_ID_PREFIX.length);
    const actualHex = createHash('sha256').update(data).digest('hex');
    return actualHex === expectedHex;
}

/** 将 JSON 对象编码为 blob (base64) 并计算 blobId (sha256) */
export function encodeBlob(data: unknown): { blobId: string; blobData: string } {
    const json = JSON.stringify(data);
    return finalizeBlobData(Buffer.from(json).toString('base64'));
}

/** 将 protobuf / binary 数据编码为 blob (base64) 并计算 blobId (sha256)。
 *  blobDataRaw 保留原始 bytes，供 kvMessage 直接发给客户端（fork 时客户端 fromBinary 需要 raw protobuf）。 */
export function encodeBinaryBlob(bytes: Uint8Array): { blobId: string; blobData: string; blobDataRaw: Uint8Array } {
    const { blobId, blobData } = finalizeBlobData(Buffer.from(bytes).toString('base64'));
    return { blobId, blobData, blobDataRaw: bytes };
}

/** 解码 blob base64 → JSON */
export function decodeBlob(blobData: string): unknown {
    const json = Buffer.from(blobData, 'base64').toString('utf-8');
    return JSON.parse(json);
}

/** 构造 system prompt blob */
export function buildSystemPromptBlob(modelId: string): { blobId: string; blobData: string } {
    return encodeBlob({
        role: 'system',
        content: `You are an AI coding assistant, powered by ${modelId}.\n\nYou operate in Cursor.\n\nYou are a coding agent that helps the USER with software engineering tasks.`,
    });
}

/** 构造 user message blob */
export function buildUserMessageBlob(
    text: string,
    env?: { osVersion?: string; shell?: string; workspacePaths?: string[] },
): { blobId: string; blobData: string } {
    let content = '';

    if (env) {
        content += '<user_info>\n';
        if (env.osVersion) content += `OS Version: ${env.osVersion}\n`;
        if (env.shell) content += `Shell: ${env.shell}\n`;
        if (env.workspacePaths?.length) content += `Workspace Path: ${env.workspacePaths[0]}\n`;
        content += '</user_info>\n\n';
    }

    content += `<user_query>\n${text}\n</user_query>`;

    return encodeBlob({ role: 'user', content });
}
