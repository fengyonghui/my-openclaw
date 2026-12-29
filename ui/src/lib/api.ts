/**
 * 前端 API 地址解析
 *
 * 目标：后端端口可配置（默认 3001）后，前端不再硬编码 `http://localhost:3001`。
 *
 * 规则：
 * 1. 生产环境：后端同时托管前端静态资源 → 使用同源相对路径 `/api/...`，天然跟随后端端口。
 * 2. 开发环境：Vite dev server 通过 proxy 把 `/api` 转发到后端（目标端口由 env 指定）。
 * 3. 若前端被单独部署，可用 `VITE_API_BASE=http://host:port` 指定绝对地址前缀。
 */

const rawBase = (import.meta.env?.VITE_API_BASE ?? '').trim();

/** API 基础前缀（末尾无斜杠），默认空字符串 = 同源 */
export const API_BASE = rawBase.replace(/\/+$/, '');

/**
 * 拼接 API 完整地址
 * @param path 以 / 开头的接口路径，例如 `/api/v1/models`
 */
export function apiUrl(path: string): string {
  const p = path.startsWith('/') ? path : `/${path}`;
  return `${API_BASE}${p}`;
}

export default apiUrl;
