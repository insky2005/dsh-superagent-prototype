/** Minimal typing for qrcode-terminal, whose package ships none. */
declare module 'qrcode-terminal' {
  export function generate(text: string, options: { small?: boolean }, callback: (output: string) => void): void
}
