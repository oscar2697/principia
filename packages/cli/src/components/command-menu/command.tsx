import { SUPPORTED_CHAT_MODELS } from "@principia/shared"
import { ThemeDialogContent, SesssionsDialogContent, AgentsDialogContent, ModelsDialogContent } from "../dialogs"
import type { CommandType } from "./types"
import { performLogin } from "../../lib/oauth"
import { clearAuth } from "../../lib/auth"
import { openBillingPortal, openUpgradeCheckout } from "../../lib/upgrade"

export const COMMANDS: CommandType[] = [
    {
        name: 'new',
        description: 'Start a new conversation',
        value: '/new',
        action: (ctx) => {
            ctx.navigate('/')
        }
    },
    {
        name: 'agents',
        description: 'Switch agents',
        value: '/agents',
        action: (ctx) => {
            ctx.dialog.open({
                title: 'Select Agents',
                children: <AgentsDialogContent
                    currentMode={ctx.mode}
                    onSelectMode={ctx.setMode}
                />
            })
        }
    },
    {
        name: 'models',
        description: 'Select AI model to use',
        value: '/models',
        action: (ctx) => {
            ctx.dialog.open({
                title: 'Select Models',
                children: <ModelsDialogContent
                    models={SUPPORTED_CHAT_MODELS.map((model) => model.id)}
                    onSelectModel={ctx.setModel}
                />
            })
        }
    },
    {
        name: 'sessions',
        description: 'View your sessions',
        value: '/sessions',
        action: (ctx) => {
            ctx.dialog.open({
                title: 'Sessions',
                children: <SesssionsDialogContent />
            })
        }
    },
    {
        name: 'theme',
        description: 'Change the theme',
        value: '/theme',
        action: (ctx) => {
            ctx.dialog.open({
                title: 'Select Theme',
                children: <ThemeDialogContent />
            })
        }
    },
    {
        name: 'login',
        description: 'Login to your account',
        value: '/login',
        action: async (ctx) => {
            ctx.toast.show({ message: 'Opening browser for login...' })

            try {
                await performLogin()

                ctx.toast.show({
                    variant: 'success',
                    message: 'Signed in'
                })
            } catch (error) {
                const message = error instanceof Error ? error.message : 'Signed In failed or timed out'

                ctx.toast.show({ variant: 'error', message })
            }
        }
    },
    {
        name: 'logout',
        description: 'Logout from your account',
        value: '/logout',
        action: (ctx) => {
            clearAuth()
            ctx.toast.show({
                variant: 'success',
                message: 'Logged out successfully'
            })
        }
    },
    {
        name: 'upgrade',
        description: 'Upgrade your account',
        value: '/upgrade',
        action: async (ctx) => {
            ctx.toast.show({ message: 'Opening credits checkout...' })

            try {
                await openUpgradeCheckout()

                ctx.toast.show({
                    variant: 'success',
                    message: 'Checkout opened in browser.'
                })
            } catch (error) {
                const message = error instanceof Error ? error.message : 'Failed to open checkout'

                ctx.toast.show({
                    variant: 'error',
                    message
                })
            }
        }
    },
    {
        name: 'usage',
        description: 'View your usage',
        value: '/usage',
        action: async (ctx) => {
            ctx.toast.show({ message: 'Opening billing portal...' })

            try {
                await openBillingPortal()

                ctx.toast.show({
                    variant: 'success',
                    message: 'Billing portal opened in browser.'
                })
            } catch (error) {
                const message = error instanceof Error ? error.message : 'Failed to open billing portal.'

                ctx.toast.show({
                    variant: 'error',
                    message
                })
            }
        }
    },
    {
        name: 'exit',
        description: 'Quit the application',
        value: '/exit',
        action: (ctx) => {
            ctx.exit()
        }
    }
]