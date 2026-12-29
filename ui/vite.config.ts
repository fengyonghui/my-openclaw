import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * 后端地址解析：
 * 优先级：环境变量 VITE_BACKEND_PORT / BACKEND_PORT / PORT > 默认 3001
 * 与后端 backend/src/config/port.ts 的默认端口保持一致。
 */
const backendPort =
  process.env.VITE_BACKEND_PORT ||
  process.env.BACKEND_PORT ||
  process.env.PORT ||
  '3001';

const backendHost = process.env.VITE_BACKEND_HOST || 'localhost';
const backendTarget = `http://${backendHost}:${backendPort}`;

export default defineConfig({
  plugins: [react()],
  server: {
    port: Number(process.env.VITE_UI_PORT) || 5173,
    proxy: {
      '/api': {
        target: backendTarget,
        changeOrigin: true,
      },
      '/socket.io': {
        target: backendTarget,
        ws: true,
      },
    },
  },
});
