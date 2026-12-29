#!/bin/bash
# ============================================
# my-openclaw - Linux/WSL 一键启动脚本
# 运行: chmod +x start-linux.sh && ./start-linux.sh
# ============================================

# 项目根目录 = 脚本所在目录的父目录
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

echo "============================================"
echo "  my-openclaw Startup Script (Linux/WSL)"
echo "============================================"
echo ""

# 检查 Node.js
if ! command -v node &> /dev/null; then
    echo "[ERROR] Node.js not found. Please install Node.js 18+ first."
    echo "        https://nodejs.org"
    read -p "Press Enter to exit"
    exit 1
fi

echo "[OK] Node.js version: $(node --version)"
echo ""

# 安装依赖（如果 node_modules 不存在）
if [ ! -d "$PROJECT_ROOT/backend/node_modules" ]; then
    echo "[INFO] Installing backend dependencies..."
    cd "$PROJECT_ROOT/backend"
    npm install --registry https://registry.npmjs.org/
    echo ""
fi

# 启动后端
# 可选端口：./start-linux.sh 4000   (默认 3001)
# 优先级：命令行参数 > PORT > OPENCLAW_PORT > 3001
APP_PORT="${1:-${PORT:-${OPENCLAW_PORT:-3001}}}"
echo "[INFO] Starting server on http://localhost:$APP_PORT"
echo "        Press Ctrl+C to stop"
echo ""
cd "$PROJECT_ROOT/backend"
PORT="$APP_PORT" OPENCLAW_PORT="$APP_PORT" npm start -- --port "$APP_PORT"
