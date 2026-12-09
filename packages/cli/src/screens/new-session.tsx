import { useLocation, useNavigate } from "react-router"
import { useEffect, useMemo, useRef } from "react"
import { UserMessage } from "../components/messages"
import { SessionShell } from "../components/session-shell"
import z from "zod"
import { useToast } from "../providers/toast"
import { apiClient } from "../lib/api-client"
import { Mode, modeSchema } from "@principia/shared"
import { getErrorsMessage } from "../lib/http-errors"

const newSessionMessage = z.object({
    message: z.string(),
    mode: modeSchema,
    model: z.string()
})

export function NewSession() {
    const navigate = useNavigate()
    const location = useLocation()
    const toast = useToast()
    const hasStartedRef = useRef(false)

    const state = useMemo(() => {
        const parsed = newSessionMessage.safeParse(location.state)

        return parsed.success ? parsed.data : null
    }, [location.state])

    useEffect(() => {
        if (!state) {
            navigate('/', { replace: true })
        }
    }, [state, navigate])

    useEffect(() => {
        if (!state || hasStartedRef.current) return

        hasStartedRef.current = true

        let ignore = false
        const createSession = async () => {
            try {
                // Persist the full prompt as a message with a stable ID so it
                // survives reloads; generation later reuses this ID instead of
                // adding the prompt a second time.
                const messageId = crypto.randomUUID()

                const res = await apiClient.sessions.$post({
                    json: {
                        title: state.message.slice(0, 100),
                        initialMessage: {
                            id: messageId,
                            text: state.message,
                            mode: state.mode,
                            model: state.model,
                        },
                    }
                })

                if (ignore) return
                if (!res.ok) {
                    throw new Error(await getErrorsMessage(res))
                }

                const session = await res.json()

                navigate(`/sessions/${session.id}`, { replace: true, state: { session, initialPrompt: { ...state, id: messageId } } })
            } catch (error) {
                if (ignore) return

                toast.show({
                    variant: 'error',
                    message: error instanceof Error ? error.message : 'Failed to create session'
                })

                navigate('/', { replace: true })
            }
        }

        createSession()

        return () => {
            ignore = true
        }
    }, [state, navigate, toast])


    if (!state) return null

    return (
        <SessionShell
            onSubmit={() => { }}
            inputDisabled
            loading
        >
            <UserMessage
                message={state.message}
                mode={state.mode}
            />
        </SessionShell>
    )
}