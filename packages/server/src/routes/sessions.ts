import z from "zod"
import { zValidator } from "@hono/zod-validator"
import { Hono } from "hono"
//import { HTTPException } from "hono/http-exception"
import { db } from '@principia/database/client'
import type { Prisma } from "@principia/database"
import { modeSchema } from "@principia/shared"
import type { AuthenticatedEnv } from "../middleware/require-auth"
import { requireCreditsBalance } from "../middleware/require-credits-balance"
import { isSupportedChatModel } from "../lib/model"

const createSessionsSchema = z.object({
    title: z.string(),
    initialMessage: z.object({
        id: z.string().min(1),
        text: z.string().min(1),
        mode: modeSchema,
        model: z.string().refine(isSupportedChatModel, "Unsupported model"),
    }).optional(),
})

const createSessionValidator = zValidator('json', createSessionsSchema, (result, c) => {
    if (!result.success) {
        return c.json({
            error: 'Invalid request body'
        }, 400)
    }
})

const app = new Hono<AuthenticatedEnv>()
    .get('/', async (c) => {
        const userId = c.get('userId')

        const sessions = await db.session.findMany({
            where: { userId },
            orderBy: { createdAt: 'desc' },
            select: {
                id: true,
                title: true,
                createdAt: true
            }
        })

        return c.json(sessions)
    })
    .get('/:id', async (c) => {
        // await new Promise((r) => setTimeout(r, 5000))

        // throw new HTTPException(500, {
        //     message: 'Mock error: sessions loaded failed'
        // })

        const id = c.req.param('id')
        const userId = c.get('userId')

        const session = await db.session.findUnique({
            where: { id, userId }
        })

        if (!session) {
            return c.json({
                error: 'Session not found'
            }, 404)
        }

        return c.json(session)
    })
    .post('/', requireCreditsBalance, createSessionValidator, async (c) => {
        // await new Promise((r) => setTimeout(r, 5000))

        // throw new HTTPException(500, {
        //     message: 'Mock error: sessions loaded failed'
        // })

        const userId = c.get('userId')
        const { initialMessage, ...rest } = c.req.valid('json')

        const session = await db.session.create({
            data: {
                ...rest,
                userId,
                ...(initialMessage
                    ? {
                        messages: [
                            {
                                id: initialMessage.id,
                                role: "user",
                                parts: [{ type: "text", text: initialMessage.text }],
                                metadata: { mode: initialMessage.mode, model: initialMessage.model },
                            },
                        ] as unknown as Prisma.InputJsonValue,
                    }
                    : {}),
            }
        })

        return c.json(session, 201)
    })

export default app