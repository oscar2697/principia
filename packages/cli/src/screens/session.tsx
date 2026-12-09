import type { InferResponseType } from "hono"
import { SessionShell } from "../components/session-shell"
import { apiClient } from "../lib/api-client"
import z from "zod"
import { BotMessage, ErrorMessage, UserMessage } from "../components/messages"
import { useLocation, useNavigate, useParams, type SessionData } from "react-router"
import { useToast } from "../providers/toast"
import { useEffect, useMemo, useState, useRef } from "react"
import { getErrorsMessage } from "../lib/http-errors"
import { type ModeType, type SupportedChatModelId } from "@principia/shared"
import { useChat, type Message } from "../hooks/use-chat"
import { useKeyboardLayer } from "../providers/keyboard-layer"
import { useKeyboard } from "@opentui/react"
import { usePromptConfig } from "../providers/prompt-config"

type Session = InferResponseType<(typeof apiClient.sessions)[':id']['$get'], 200>

const sessionLocationSchema = z.object({
    session: z.custom<Session>((val) => val != null && typeof val === 'object' && 'id' in val),
    initialPrompt: z
        .object({
            id: z.string(),
            message: z.string(),
            mode: z.custom<ModeType>(),
            model: z.custom<SupportedChatModelId>(),
        })
        .optional(),
})

function ChatMessage({ msg }: { msg: Message }) {
    if (msg.role === "user") {
        const text = msg.parts
            .filter((p) => p.type === "text")
            .map((p) => p.text)
            .join("")

        return <UserMessage message={text} mode={msg.metadata?.mode ?? "BUILD"} />
    }

    return (
        <BotMessage
            parts={msg.parts}
            model={msg.metadata?.model ?? "unknown"}
            mode={msg.metadata?.mode ?? "BUILD"}
            durationMs={msg.metadata?.durationMs}
            streaming={false}
        />
    )
}

function SessionChat({ session, initialPrompt }: { session: SessionData, initialPrompt?: { id: string; message: string; mode: ModeType; model: SupportedChatModelId } }) {
    const [initialMessages] = useState(() => session.messages as unknown as Message[])
    const { isTopLayer } = useKeyboardLayer()
    const { mode, model } = usePromptConfig()
    const { messages, status, submit, abort, interrupt, error } = useChat(session.id, initialMessages)
    const hasSubmittedInitialPromptRef = useRef(false)

    useEffect(() => {
        return () => {
            void abort()
        }
    }, [abort])

    useKeyboard((key) => {
        if (key.name === 'escape' && isTopLayer('base') && status === 'streaming') {
            key.preventDefault()
            interrupt()
        }
    })

    useEffect(() => {
        if (!initialPrompt || hasSubmittedInitialPromptRef.current) return

        hasSubmittedInitialPromptRef.current = true

        void submit({
            userText: initialPrompt.message,
            mode: initialPrompt.mode,
            model: initialPrompt.model,
            messageId: initialPrompt.id,
        })
    }, [initialPrompt, submit])

    return (
        <SessionShell
            onSubmit={(text) => submit({
                userText: text,
                mode,
                model
            })}
            loading={status === "submitted" || status === "streaming"}
            interruptible={status === "submitted" || status === "streaming"}
        >
            {messages.map((msg) => (
                <ChatMessage key={msg.id} msg={msg} />
            ))}

            {error && <ErrorMessage message={error.message} />}
        </SessionShell>
    )
}

export function Session() {
    const { id } = useParams()
    const location = useLocation()
    const navigate = useNavigate()
    const toast = useToast()

    const prefetched = useMemo(() => {
        const parsed = sessionLocationSchema.safeParse(location.state)

        return parsed.success ? parsed.data : null
    }, [location.state])

    const [session, setSession] = useState<SessionData | null>(prefetched?.session ?? null)

    useEffect(() => {
        if (prefetched?.session) return

        setSession(null)

        if (!id) return
        let ignore = false

        const fetchSession = async () => {
            try {
                const res = await apiClient.sessions[':id'].$get({ param: { id } })

                if (ignore) return
                if (!res.ok) throw new Error(await getErrorsMessage(res))
                const resolved = await res.json()
                setSession(resolved)
            } catch (error) {
                if (ignore) return

                toast.show({
                    variant: 'error',
                    message: error instanceof Error ? error.message : 'Failed to load the session',
                })

                navigate('/', { replace: true })
            }
        }

        fetchSession()

        return () => {
            ignore = true
        }
    }, [id, prefetched, toast, navigate])

    if (!session) {
        return (
            <SessionShell
                onSubmit={() => { }}
                inputDisabled
                loading
            />
        )
    }

    return (
        <SessionChat
            key={session.id}
            session={session}
            initialPrompt={prefetched?.initialPrompt}
        />
    )
}