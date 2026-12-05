#!/usr/bin/env node
/** One-command DingTalk setup: scan a QR to create the app, then write its credentials where the Source reads them. */
import { chmod, mkdir, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { credentialsPath } from './sources/dingtalk-api.ts'
import { beginRegistration, renderQr, waitForCredentials } from './sources/dingtalk-register.ts'

export interface SetupArgs { file: string; json: boolean; source: string | undefined; qr: boolean; help: boolean }
/** Reads `--file`, `--source`, `--json`, `--no-qr` and `--help`; unknown flags fail rather than being ignored. */
export function parseArgs(argv: readonly string[]): SetupArgs {
  const args: SetupArgs = { file: '', json: false, source: undefined, qr: true, help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!
    if (arg === '--json') args.json = true
    else if (arg === '--no-qr') args.qr = false
    else if (arg === '--help' || arg === '-h') args.help = true
    else if (arg === '--file' || arg === '--source') {
      const value = argv[index + 1]
      if (!value) throw new Error(`${arg} needs a value`)
      if (arg === '--file') args.file = value
      else args.source = value
      index += 1
    } else if (arg.startsWith('--file=')) args.file = arg.slice('--file='.length)
    else if (arg.startsWith('--source=')) args.source = arg.slice('--source='.length)
    else throw new Error(`Unknown option: ${arg}`)
  }
  return args
}
const usage = `Usage: dsh-superagent-dingtalk [--file <path>] [--source <name>] [--json] [--no-qr]

Creates a DingTalk internal app with a Stream robot by scanning a QR code, and writes
{ clientId, clientSecret } to the credentials file (default: $DSH_HOME/.dingtalk.json).

  --file <path>     Where to write the credentials (600).
  --source <name>   Registration source label (default DING_DSH).
  --json            Print one JSON document, and no QR.
  --no-qr           Print the verification URL instead of a QR.
  -h, --help        This text.`
async function main(): Promise<number> {
  let args: SetupArgs
  try { args = parseArgs(process.argv.slice(2)) } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n\n${usage}\n`)
    return 2
  }
  if (args.help) { process.stdout.write(`${usage}\n`); return 0 }
  const file = credentialsPath(args.file)
  try {
    const begin = await beginRegistration(args.source)
    if (!args.json) {
      process.stderr.write('在手机钉钉上扫码，确认创建应用和机器人。\n')
      if (args.qr) {
        const qr = await renderQr(begin.verificationUriComplete)
        if (qr) process.stdout.write(`${qr}\n`)
        else process.stderr.write('未安装 qrcode-terminal，改用下面的链接（可用手机打开）：\n')
      }
      process.stdout.write(`${begin.verificationUriComplete}\n`)
      if (begin.userCode) process.stderr.write(`也可以打开链接后输入代码：${begin.userCode}\n`)
      process.stderr.write('等待扫码…\n')
    }
    const credentials = await waitForCredentials(begin)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, `${JSON.stringify({ clientId: credentials.clientId, clientSecret: credentials.clientSecret }, null, 2)}\n`,
      { encoding: 'utf8', mode: 0o600 })
    await chmod(file, 0o600)
    if (args.json) {
      process.stdout.write(`${JSON.stringify({ credentialsFile: file, clientId: credentials.clientId })}\n`)
      return 0
    }
    process.stdout.write(`\n凭据已写入 ${file}（600）。\n`)
    process.stdout.write('下一步：在 profile 的 cordis.patch.yml 里启用 dsh-superagent-dingtalk，然后重启 dsh-superagent。\n')
    process.stdout.write('面板的钉钉卡片里凭据留空即可；群列表留空就是机器人所在的所有群。\n')
    return 0
  } catch (error) {
    process.stderr.write(`\n创建失败：${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
}
const invoked = process.argv[1] ? resolve(process.argv[1]) : ''
if (invoked && invoked === fileURLToPath(import.meta.url)) process.exitCode = await main()
