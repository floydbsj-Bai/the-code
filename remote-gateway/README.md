# The Code · 24h 云助手与手机同屏网关（V3.0 M3）

纯 Node.js（>= 24，原生 `node:sqlite`）零外部 npm 依赖，单进程轻量常驻。专为个人轻量 VPS 设计：

- **24h 云端轻助手（电脑关机也可用）**：SQLite WAL 持久化存储 `cloud_sessions`、`cloud_messages`、`cloud_events`、`cloud_schedules`、`pc_wait_queue` 与每日额度计数；默认安全云端模式（问答、公开网页只读检索、定时提醒），**严禁在 VPS 执行任意 Shell**。
- **电脑纯出站同屏**：桌面端通过 `wss://<你的域名>/ws/node` 主动连入，电脑不开公网端口；移除旧版内存隔离墙，手机可查看、追问并实时跟流电脑端所有常规会话（支持单调 `seq` 断线重连补发）。
- **远程安全红线锁死**：完全访问权限（`full`）会话与越出项目目录 / `localOnly` 高危审批仅限电脑屏幕前本机确认，远程接口一律 `403` 拦截；PC 与手机同时点击审批时具备原子单赢锁。
- **单主快照复制（绝不做双库自动合并）**：支持 `POST /api/sessions/:id/copy-snapshot` 在 `cloud ↔ pc` 间复制会话副本，每条会话始终唯一归属 `ownerHost: 'cloud' | 'pc'`。
- **离线防误放**：电脑离线时派发给电脑的写入任务持久化记入 `pc_wait_queue` 并明确返回 `waiting_for_pc`（不存原文与本机路径），上线后绝不自动重放。

## VPS 部署步骤

1. 上传本 `remote-gateway/` 目录到 VPS（例如 `/opt/thecode-gateway`），确保安装 Node.js >= 24。
2. 在 `/etc/thecode-gateway.env`（`chmod 600`）中配置双令牌及可选云端受限密钥：
   ```bash
   THECODE_GATEWAY_HOST=127.0.0.1
   THECODE_GATEWAY_PORT=8787
   THECODE_GATEWAY_DATA_DIR=/var/lib/thecode-gateway
   THECODE_GATEWAY_NODE_TOKEN=<32字节随机串>
   THECODE_GATEWAY_MOBILE_TOKEN=<32字节随机串>
   # 可选：启用 24h 云端助手直连模型（建议配置独立每日限额密钥）
   THECODE_CLOUD_BASE_URL=https://api.example.com/v1
   THECODE_CLOUD_API_KEY=<云端受限密钥>
   THECODE_CLOUD_MODEL=gpt-4o-mini
   THECODE_CLOUD_DAILY_LIMIT=60
   ```
3. 使用 Caddy / Nginx 反代 `https://<你的域名>` → `http://127.0.0.1:8787`（启用 WebSocket Upgrade 与 SSE `proxy_buffering off`），并用 `systemd` 启动 `node /opt/thecode-gateway/server.mjs`。
4. 桌面端「设置 → 本地接口 → 远程控制节点」填入 `wss://<你的域名>/ws/node` 与 `NODE_TOKEN` 开启连接；手机浏览器打开 `https://<你的域名>` 输入 `MOBILE_TOKEN` 即可使用。
