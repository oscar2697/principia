import z from "zod"
import { zValidator } from "@hono/zod-validator"
import { Hono } from "hono"
//import { HTTPException } from "hono/http-exception"
import { MessageStatus, Mode, Role } from "@principia/database/enums"
import { db } from '@principia/database/client'
import type { AuthenticatedEnv } from "../middleware/require-auth"
import { isSupportedChatModel } from "../lib/model"
import { requireCreditsBalance } from "../middleware/require-credits-balance"

const createSessionsSchema = z.object({
    title: z.string(),
    cwd: z.string().optional(),
    initialMessage: z.object({
        role: z.enum(Role),
        content: z.string(),
        mode: z.enum(Mode),
        model: z.string().refine(isSupportedChatModel, 'Unsupported Model')
    })
        .optional()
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
            where: { id, userId },
            include: {
                messages: {
                    orderBy: { createdAt: 'asc' }
                }
            }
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
        const { initialMessage, ...data } = c.req.valid('json')

        const session = await db.session.create({
            data: {
                ...data,
                userId,
                ...(initialMessage && {
                    messages: {
                        create: {
                            ...initialMessage,
                            status: MessageStatus.COMPLETE
                        }
                    }
                })
            },

            include: { messages: true }
        })

        return c.json(session, 201)
    })

export default app