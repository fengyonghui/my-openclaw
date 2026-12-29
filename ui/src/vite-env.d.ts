/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** 可选：后端 API 的绝对地址前缀，例如 http://localhost:4001。留空则使用同源相对路径。 */
  readonly VITE_API_BASE?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
