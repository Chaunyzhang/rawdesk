// Vite 的 import.meta.glob（只用到 app/extensions.ts 这一处），不为它引整套 vite/client 类型
interface ImportMeta {
  glob(pattern: string, options?: { eager?: boolean }): Record<string, unknown>;
}
