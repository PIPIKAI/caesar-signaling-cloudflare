# Caesar 信令服务器 · Cloudflare 一键部署

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https%3A%2F%2Fgithub.com%2FPIPIKAI%2Fcaesar-signaling-cloudflare)

这是 Caesar 的独立信令 Worker。它负责设备注册、鉴权和连接协商，不托管桌面画面，也不自动开通 TURN。

## 部署

1. 点上方按钮，登录 Cloudflare 并授权 GitHub，在自己的账号下创建 Worker。默认使用 `workers.dev`，不需要先买域名或 VPS。
2. 设置两个独立凭据：`HOST_TOKEN` 是被控端注册密钥（可用 `openssl rand -hex 32` 生成）；`VIEWER_PASSWORD` 是控制端访问口令。若部署向导没提示，在该 Worker 的 **Settings → Variables and Secrets** 中添加两项，类型选 **Secret**。不要复用 Windows 登录密码，也不要把真实值提交到 Git。
3. 打开 Worker 的 HTTPS 首页，复制返回的 `signaling_url`（`wss://你的 Worker 地址/ws`）。在 Caesar 中，被控端填该地址和 `HOST_TOKEN`，控制端填同一地址和 `VIEWER_PASSWORD`。不要把密钥加进分享链接。
4. 检查 `/health` 返回 200 且两个鉴权开关为 `true`。没配齐密钥时，首页、`/health`、`/ws` 会返回 503。然后用不在同一局域网的两台设备跑一次实际连接。

## TURN（可选）

默认只配置 STUN，Worker 本身不转发视频。若 P2P 直连失败，可单独创建 Cloudflare Realtime TURN 密钥，将 `CF_TURN_TOKEN_ID` 和 `CF_TURN_API_TOKEN` 写入 Worker Secrets；或自行配置 TURN 服务和相应环境变量。添加 TURN 前请查看你的套餐和用量限制。

## 本地测试

需要 Node.js 22+。运行 `npm ci`、`npm test`、`npm run check:build`。测试只在本机启动 Worker，不会发布到 Cloudflare。
