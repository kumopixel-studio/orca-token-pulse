// Minimal ambient declarations for Node/Bun built-in modules used by the trusted-worker.
// Keeps `tsc -p .` dependency-free without requiring node_modules/@types/node.

declare module 'node:fs' {
  export interface Dirent {
    name: string
    isFile(): boolean
    isDirectory(): boolean
    isSymbolicLink(): boolean
  }
  export interface Stats {
    size: number
    mtimeMs: number
    isFile(): boolean
    isDirectory(): boolean
  }
  export function existsSync(path: string): boolean
  export function statSync(path: string): Stats
  export function readdirSync(path: string, options: { withFileTypes: true }): Dirent[]
  export function readdirSync(path: string): string[]
  export function readFileSync(path: string, encoding: 'utf8'): string
  export function readFileSync(path: string): Uint8Array
  export function openSync(path: string, flags: 'r'): number
  export function readSync(
    fd: number,
    buffer: Uint8Array,
    offset: number,
    length: number,
    position: number | null
  ): number
  export function closeSync(fd: number): void
  export function mkdirSync(path: string, options?: { recursive?: boolean }): void
  export function writeFileSync(path: string, data: string | Uint8Array, encoding?: 'utf8'): void
  export function rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void
}

declare module 'node:path' {
  export const sep: string
  export function join(...paths: string[]): string
  export function resolve(...paths: string[]): string
  export function dirname(p: string): string
  export function basename(p: string, ext?: string): string
  export function extname(p: string): string
  export function normalize(p: string): string
}

declare module 'node:os' {
  export function homedir(): string
  export function platform(): 'win32' | 'darwin' | 'linux' | string
  export function tmpdir(): string
}

declare module 'node:child_process' {
  export function execFileSync(
    file: string,
    args: readonly string[],
    options?: { encoding?: 'utf8'; timeout?: number; windowsHide?: boolean }
  ): string
}

declare module 'node:module' {
  export function createRequire(filename: string): (id: string) => Record<string, unknown>
}

declare module 'node:sqlite' {
  export class DatabaseSync {
    constructor(location: string, options?: { readOnly?: boolean; open?: boolean })
    prepare(sql: string): {
      all(...params: unknown[]): Record<string, unknown>[]
      get(...params: unknown[]): Record<string, unknown> | undefined
      run(...params: unknown[]): void
    }
    exec(sql: string): void
    close(): void
  }
}

declare module 'node:zlib' {
  export function zstdDecompressSync(
    buffer: Uint8Array,
    options?: { maxOutputLength?: number }
  ): Uint8Array
  export function zstdCompressSync(buffer: Uint8Array): Uint8Array
}

declare var process: {
  readonly env: Record<string, string | undefined>
  readonly platform: string
  readonly version?: string
}
