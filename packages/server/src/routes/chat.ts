import { Hono } from "hono"
import { zValidator } from "@hono/zod-validator"
import { z } from "zod"
import { convertToModelMessages, streamText, validateUIMessages, type InferUITools, type LanguageModelUsage, type UIMessage, } from "ai"
import { db } from "@principia/database/client"
import type { Prisma } from "@principia/database"
import { getToolContracts, modeSchema, type ModeType, type ToolContracts } from "@principia/shared"
import { buildSystemPrompt } from "../system-prompt"
import type { AuthenticatedEnv } from "../middleware/require-auth"
import { requireCreditsBalance } from "../middleware/require-credits-balance"
import { calculateCreditsForUsage } from "../lib/credits"
import { ingestAiUsage } from "../lib/polar"
import { isSupportedChatModel, resolveChatModel } from "../lib/model"

type ChatMessageMetadata = {
    mode?: ModeType
    model?: string
    durationMs?: number
    usage?: LanguageModelUsage
}

type principiaUIMessage = UIMessage<ChatMessageMetadata, never, InferUITools<ToolContracts>>

const submitSchema = z.object({
    id: z.string(),
    messages: z
        .array(
            z.custom<principiaUIMessage>((value) => {
                return value != null && typeof value === "object" && "id" in value && "parts" in value
            }),
        )
        .min(1),
    mode: modeSchema,
    model: z.string().refine(isSupportedChatModel, "Unsupported model"),
})

const submitValidator = zValidator("json", submitSchema, (result, c) => {
    if (!result.success) {
        return c.json({ error: "Invalid request body" }, 400)
    }
})

function hasPendingToolCalls(message: principiaUIMessage) {
    return message.parts.some((part) => {
        if (part.type === "dynamic-tool" || part.type.startsWith("tool-")) {
            const state = (part as { state?: string }).state
            
            return state !== "output-available" && state !== "output-error"
        }

        return false
    })
}

// Stable usage-event key, unique to each provider round. Several rounds can
// share one assistant message ID (tool continuations keep the existing ID),
// so the key includes this round's pending tool calls; the final text round
// keeps the plain message key.
export function buildUsageEventId(responseMessage: principiaUIMessage) {
    const pendingToolCallIds = responseMessage.parts
        .flatMap((part) => {
            if (part.type !== "dynamic-tool" && !part.type.startsWith("tool-")) return []

            const state = (part as { state?: string }).state

            // Only this round's still-pending calls: outputs from earlier
            // rounds live in the same message and must not join the key.
            if (state === "output-available" || state === "output-error") return []

            return [(part as { toolCallId?: string }).toolCallId]
        })
        .filter((id): id is string => typeof id === "string" && id.length > 0)
        .sort()

    if (pendingToolCallIds.length > 0) {
        return `chat-message:${responseMessage.id}:tools-${pendingToolCallIds.join(".")}`
    }

    if (hasPendingToolCalls(responseMessage)) {
        return `chat-message:${responseMessage.id}:tools-pending`
    }

    return `chat-message:${responseMessage.id}`
}

const MAX_TRANSCRIPT_WRITE_RETRIES = 5

function mergeMessagesById(current: principiaUIMessage[], incoming: principiaUIMessage[]) {
    const merged = [...current]

    for (const message of incoming) {
        const existingMessageIndex = merged.findIndex((m) => m.id === message.id)

        if (existingMessageIndex === -1) {
            merged.push(message)
        } else {
            merged[existingMessageIndex] = message
        }
    }

    return merged
}

// Merges incoming messages into the latest stored transcript using
// compare-and-swap on the full messages value, so concurrent turns cannot
// silently replace each other's entries. Same-ID messages (e.g. an assistant
// message updated by a tool continuation) replace in place.
async function persistMergedTranscript(sessionId: string, userId: string, incoming: principiaUIMessage[]) {
    for (let attempt = 0; attempt < MAX_TRANSCRIPT_WRITE_RETRIES; attempt++) {
        const session = await db.session.findUnique({
            where: { id: sessionId, userId },
        })

        if (!session) throw new Error("Session not found")

        const current = Array.isArray(session.messages) ? (session.messages as unknown as principiaUIMessage[]) : []
        const merged = mergeMessagesById(current, incoming)

        const result = await db.session.updateMany({
            where: { id: sessionId, userId, messages: { equals: current as unknown as Prisma.InputJsonValue } },
            data: {
                messages: merged as unknown as Prisma.InputJsonValue,
            },
        })

        if (result.count === 1) return merged
    }

    throw new Error("Session was updated concurrently; please retry")
}

const app = new Hono<AuthenticatedEnv>()
    .post(
        "/",
        requireCreditsBalance,
        submitValidator,
        async (c) => {
            const userId = c.get("userId")
            const { id, messages, mode, model } = c.req.valid("json")

            const session = await db.session.findUnique({
                where: { id, userId },
            })

            if (!session) {
                return c.json({ error: "Session not found" }, 404)
            }

            const startTime = Date.now()
            const tools = getToolContracts(mode)
            const resolvedModel = resolveChatModel(model)
            const previousMessages = Array.isArray(session.messages) ? (session.messages as unknown as principiaUIMessage[]) : []
            const incomingMessages = messages.map((message) => ({
                ...message,
                metadata: { ...message.metadata, mode, model },
            }) satisfies principiaUIMessage)
            const mergedMessages = mergeMessagesById(previousMessages, incomingMessages)

            const nextMessages = await validateUIMessages<principiaUIMessage>({
                messages: mergedMessages,
                tools,
            })

            // Persist accepted user messages before streaming so an abort
            // cannot skip saving the prompt. Unfinished assistant output is
            // still only saved by onFinish for completed responses.
            const previousIds = new Set(previousMessages.map((m) => m.id))
            const hasNewUserMessage = nextMessages.some((m) => m.role === "user" && !previousIds.has(m.id))

            if (hasNewUserMessage) {
                await persistMergedTranscript(id, userId, nextMessages)
            }

            const modelMessages = await convertToModelMessages(nextMessages, { tools })
            let completedUsage: LanguageModelUsage | null = null

            const result = streamText({
                model: resolvedModel.model,
                system: buildSystemPrompt({ mode }),
                messages: modelMessages,
                tools,
                providerOptions: resolvedModel.providerOptions,
                onFinish(event) {
                    completedUsage = event.totalUsage
                },
            })

            return result.toUIMessageStreamResponse<principiaUIMessage>({
                originalMessages: nextMessages,
                // New assistant replies get server-generated IDs. When the
                // last original message is an assistant message (tool
                // continuation), the SDK keeps that existing ID instead of
                // calling this generator.
                generateMessageId: () => crypto.randomUUID(),
                messageMetadata({ part }) {
                    if (part.type === "start") {
                        return { mode, model }
                    }

                    if (part.type !== "finish") return undefined

                    return {
                        mode,
                        model,
                        durationMs: Date.now() - startTime,
                        ...(completedUsage ? { usage: completedUsage } : {}),
                    }
                },

                async onFinish(event) {
                    if (event.isAborted) return

                    // Transcript finalization still waits for a completed
                    // response, but each completed provider call is billed
                    // independently below — including rounds that end by
                    // requesting a client tool.
                    const pendingTools = hasPendingToolCalls(event.responseMessage)

                    if (!pendingTools) {
                        await persistMergedTranscript(id, userId, event.messages as unknown as principiaUIMessage[])
                    }

                    if (!completedUsage) return

                    try {
                        const billableUsage = calculateCreditsForUsage({
                            provider: resolvedModel.provider,
                            model: resolvedModel.modelId,
                            usage: completedUsage,
                        })

                        await ingestAiUsage({
                            externalCustomerId: userId,
                            eventId: buildUsageEventId(event.responseMessage),
                            credits: billableUsage.credits,
                        })
                    } catch (error) {
                        console.error("Failed to ingest Polar AI usage for chat message", {
                            error,
                            sessionId: id,
                            messageId: event.responseMessage.id,
                            userId,
                        })
                    }
                },
                onError(error) {
                    return error instanceof Error ? error.message : String(error)
                },
            })
        },
    )

export default app