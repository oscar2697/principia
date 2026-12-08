import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import sessions from './routes/sessions'
import chat from './routes/chat'
import auth from './routes/auth'
import billing from './routes/billing'
import { requireAuth } from './middleware/require-auth'

const app = new Hono()

app.onError((error, c) => {
    if (error instanceof HTTPException) {
        return c.json({
            error: error.message || 'Request failed'
        }, error.status)
    }

    console.error('Unhandled error', error)

    return c.json({
        error: 'Internal server error'
    }, 500)
})

app.use('/sessions/*', requireAuth)
app.use('/chat/*', requireAuth)
app.use('/billing/checkout', requireAuth)
app.use('/billing/portal', requireAuth)

const routes = app
    .route('/auth', auth)
    .route('/billing', billing)
    .route('/sessions', sessions)
    .route('/chat', chat)

export type Apptype = typeof routes
// idleTimeout must be high, otherwise LLM tool calls might not complete
export default {
    port: Number(process.env.PORT ?? 3000),
    fetch: app.fetch,
    idleTimeout: 255
};
