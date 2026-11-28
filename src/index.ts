/** Main plugin entry: mounts the Runtime and provides its restart callback for deployment account changes. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-settings'
import { TOOL_RUNTIME_SCHEDULER } from '@deepseek-ai/dsh-tools'
import { Runtime } from './app/runtime.ts'
import { Config, machineOf, type DeploymentConfig } from './deployment.ts'

export const name = 'dsh-superagent'
export const inject = ['agents', 'sessionController', 'sessionPersistence', 'workspaceRegistry', 'permissionPresets', 'tools', 'systemPrompt', 'skills', 'webServer', 'llm', 'subprocess']
export { Config }
export async function apply(ctx: Context, config: DeploymentConfig): Promise<void> {
  const machine = machineOf(config)
  // The management panel provides its own settings UI, so disable DSH's auto-generated settings page.
  ctx.inject(['settings'], child => { child.effect(() => child.settings.configure({ auto: false }, ctx.fiber)) })
  // Volatile limits update in place without a restart; account changes restart dsh-superagent. DSH's settings service stops
  // serving this entry while dsh-superagent restarts and rereads it only on a configuration write, so trigger `describe()`
  // after restart to keep open configuration forms editable without a page reload.
  // TODO: drop the read once DSH's settings service rereads an entry whose plugin becomes active again.
  const restart = (): void => {
    ctx.fiber.restart().then(() => { ctx.get('settings')?.describe() }).catch((error: unknown) => { ctx.logger.error('dsh-superagent restart failed: %s', String(error)) })
  }
  const runtime = new Runtime(ctx, machine, restart)
  ctx.effect(() => async () => { await runtime.stop() })
  await runtime.ready
  // TEMP tools-probe: agents failed in ctx.tools[TOOL_RUNTIME_SCHEDULER].prepare, so print what this process sees.
  {
    const tools = ctx.get('tools') as unknown as Record<PropertyKey, unknown> | undefined
    const symbols = tools === undefined ? [] : Object.getOwnPropertySymbols(tools).map(String)
    const line = '[tools-probe] present=' + String(tools !== undefined)
      + ' scheduler=' + String(tools !== undefined && tools[TOOL_RUNTIME_SCHEDULER] !== undefined)
      + ' symbol=' + TOOL_RUNTIME_SCHEDULER.toString()
      + ' symbols=[' + symbols.join(' ') + ']'
    process.stderr.write(line + '\n')
    try {
      const { appendFileSync } = await import('node:fs')
      appendFileSync(machine.stateDir + '/../../../tools-probe.txt', new Date().toISOString() + ' ' + line + '\n')
    } catch { /* The probe must never break startup. */ }
  }
  ctx.logger.info(runtime.configured() ? 'dsh-superagent ready; the Superagent sidebar entry opens the management panel' : `dsh-superagent is waiting for setup: ${runtime.setupProblem?.detail ?? ''}`)
}
export type { Deployment, DeploymentConfig } from './deployment.ts'
export * from './core/index.ts'
