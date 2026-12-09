import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useChat as useAiChat } from "@ai-sdk/react"
import { DefaultChatTransport, type InferUITools, isToolUIPart, lastAssistantMessageIsCompleteWithToolCalls, type LanguageModelUsage, type UIMessage, } from "ai"
import { type ModeType, type SupportedChatModelId, type ToolContracts } from "@principia/shared"
import { apiClient } from "../lib/api-client"
import { getAuth } from "../lib/auth"
import { executeLocalTool } from "../lib/local-tools"

export type ChatMessageMetadata = {
    mode?: ModeType
    model?: SupportedChatModelId | string
    durationMs?: number
    usage?: LanguageModelUsage
}

type ChatTools = {
    [Name in keyof InferUITools<ToolContracts>]: {
        input: InferUITools<ToolContracts>[Name]["input"]
        output: unknown
    }
}

export type Message = UIMessage<ChatMessageMetadata, never, ChatTools>

const MAX_TOOL_ROUNDS_PER_TURN = 50

function countToolRounds(messages: Message[]): number {
    let lastUserIndex = -1

    for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i]?.role === "user") {
            lastUserIndex = i
            break
        }
    }

    let rounds = 0

    for (let i = lastUserIndex + 1; i < messages.length; i++) {
        const message = messages[i]

        if (!message || message.role !== "assistant") continue
        if (message.parts.some((part) => isToolUIPart(part))) rounds += 1
    }

    return rounds
}

export function useChat(sessionId: string, initialMessages: Message[]) {
    const turnControllerRef = useRef<AbortController | null>(null)
    const turnGenerationRef = useRef(0)
    const [toolRoundLimitError, setToolRoundLimitError] = useState<Error | null>(null)

    useEffect(() => {
        return () => {
            turnControllerRef.current?.abort()
            turnControllerRef.current = null
        }
    }, [])

    const cancelTurn = useCallback(() => {
        // Only an active turn is cancelled: bump the generation so late tool
        // results from it are discarded, and drop the controller so tools
        // started after the stop never run. A no-op when idle, so stray
        // calls (e.g. unmount cleanup) can never kill a live turn by
        // themselves — the stop below handles that explicitly.
        if (!turnControllerRef.current) return

        turnGenerationRef.current += 1
        turnControllerRef.current.abort()
        turnControllerRef.current = null
    }, [])
    const transport = useMemo(() => {
        return new DefaultChatTransport<Message>({
            api: apiClient.chat.$url().toString(),
            headers() {
                const auth = getAuth()
                return auth ? { Authorization: `Bearer ${auth.token}` } : new Headers()
            },
            prepareSendMessagesRequest({ messages }) {
                const message = messages[messages.length - 1]

                if (!message) throw new Error("No message to send")

                const metadata = messages.findLast((m) => m.metadata?.mode && m.metadata?.model,)?.metadata

                const previousMessage = messages[messages.length - 2]
                const requestMessages = message.role === "assistant" && previousMessage?.role === "user" ? [previousMessage, message] : [message]

                return {
                    body: {
                        id: sessionId,
                        messages: requestMessages,
                        mode: message.metadata?.mode ?? metadata?.mode,
                        model: message.metadata?.model ?? metadata?.model,
                    },
                }
            }
        })
    }, [sessionId])

    const chat = useAiChat<Message>({
        id: sessionId,
        messages: initialMessages,
        transport,
        onToolCall({ toolCall }) {
            const controller = turnControllerRef.current

            if (!controller) return

            const generation = turnGenerationRef.current
            const signal = controller.signal
            const mode = chat.messages.at(-1)?.metadata?.mode ?? "BUILD"

            void executeLocalTool(toolCall.toolName, toolCall.input, mode, { signal })
                .then((output) => {
                    if (signal.aborted || turnGenerationRef.current !== generation) return

                    return chat.addToolOutput({
                        tool: toolCall.toolName as keyof ChatTools,
                        toolCallId: toolCall.toolCallId,
                        output,
                    })
                })
                .catch((error) => {
                    if (signal.aborted || turnGenerationRef.current !== generation) return

                    return chat.addToolOutput({
                        tool: toolCall.toolName as keyof ChatTools,
                        toolCallId: toolCall.toolCallId,
                        state: "output-error",
                        errorText: error instanceof Error ? error.message : String(error),
                    })
                })
        },

        sendAutomaticallyWhen: ({ messages }) => {
            if (countToolRounds(messages) >= MAX_TOOL_ROUNDS_PER_TURN) {
                setToolRoundLimitError((prev) => prev ?? new Error(`Tool round limit (${MAX_TOOL_ROUNDS_PER_TURN}) reached for this turn. Send a new message to continue.`))

                return false
            }

            return lastAssistantMessageIsCompleteWithToolCalls({ messages })
        }
    })

    // Stable identities: session.tsx runs abort() in an effect cleanup keyed
    // on it, so a new function identity per render would abort the live turn
    // on every render. Mirror the latest chat actions through a ref instead
    // of closing over the per-render chat object.
    const chatRef = useRef(chat)
    chatRef.current = chat

    const submit = useCallback((params: { userText: string, mode: ModeType, model: SupportedChatModelId, messageId?: string }) => {
        cancelTurn()
        setToolRoundLimitError(null)
        turnControllerRef.current = new AbortController()

        return chatRef.current.sendMessage({
            text: params.userText,
            metadata: {
                mode: params.mode,
                model: params.model,
            },
            ...(params.messageId ? { messageId: params.messageId } : {}),
        })
    }, [cancelTurn])

    const abort = useCallback(() => {
        cancelTurn()
        void chatRef.current.stop()
    }, [cancelTurn])

    const interrupt = useCallback(() => {
        cancelTurn()
        void chatRef.current.stop()
    }, [cancelTurn])

    return {
        messages: chat.messages,
        status: chat.status,
        error: chat.error ?? toolRoundLimitError,
        submit,
        abort,
        interrupt,
    }
}