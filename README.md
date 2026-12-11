# 给 Caesar 搭一个自己的信令服务器

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https%3A%2F%2Fgithub.com%2FPIPIKAI%2Fcaesar-signaling-cloudflare)

想让不同网络里的两台设备通过 Caesar 连起来？这个项目会给它们一个碰头的地址。画面和声音不经过这个服务。你只需要 Cloudflare 和 GitHub 账号，不用先买域名或 VPS。

## 第一步：把服务跑起来

**最快：点上面的 Deploy to Cloudflare。** 登录 Cloudflare，按提示授权 GitHub，选自己的账号，然后点部署。向导会在你名下创建一份仓库，不会改这个原仓库。你可以把副本设成私有。根目录用 `/`，部署命令用 `npm run deploy`。预览构建和 Cloudflare Access 先关掉；Caesar 用自己的口令，不走 Cloudflare 的网页登录。

**如果按钮提示重装 GitHub App，可以改走手动导入：**

1. 在本页右上角点 **Fork**，把仓库复制到你自己的 GitHub 账号。
2. 打开 [Cloudflare 控制台](https://dash.cloudflare.com/)，进 **Workers & Pages → Create → Import a repository**，选你刚 Fork 的仓库。看不到就去 GitHub 的 [已安装应用](https://github.com/settings/installations)，给 **Cloudflare Workers and Pages** 开通这个 Fork 的访问权限。
3. Worker 名称先用 `caesar-signaling`，分支选 `main`，根目录填 `/`。构建命令留空，部署命令填 `npm run deploy`，然后部署。

如果导入也失败，先别卸载 GitHub App：它还可能负责其他项目的自动部署。可以用下方的命令行方式绕过 GitHub 授权，或按 [Cloudflare 官方步骤](https://developers.cloudflare.com/pages/configuration/git-integration/github-integration/#reinstall-the-cloudflare-github-app)重装。

## 第二步：给服务设两把「钥匙」

| Cloudflare 里的名字 | 填什么 | Caesar 哪一端用 |
| --- | --- | --- |
| `HOST_TOKEN` | 一串随机生成的密钥，例如用 `openssl rand -hex 32` 生成 | 被控端，也就是被远程操作的电脑 |
| `VIEWER_PASSWORD` | 另外设一个强口令，不要和上面一样，也不要用 Windows 登录密码 | 控制端，也就是发起远控的设备 |

向导里如果已经填了就不用再填。没提示的话，部署后进这个 Worker 的 **Settings → Variables and Secrets**，把两项都添加为 **Secret**。不要把真实值写进 Git、截图或分享链接。

## 第三步：把地址填进 Caesar

1. 打开 Cloudflare 给你的 `https://…workers.dev` 地址。首页会显示一条 `signaling_url`，复制其中以 `wss://` 开头、以 `/ws` 结尾的地址。
2. 在 Caesar 的**信令服务器**设置里，两端填同一个地址。被控端再填注册密钥，控制端再填访问口令。
3. 用不同网络的两台设备试连一次，例如电脑连家里的网、手机用流量。这样不会只测到局域网直连。

首页提示 `setup_required`，或者 `/health` 返回 503？先确认这两个 Secret 都加在**这个 Worker 的正式环境**里，不是只填在构建设置里。配置齐全后，`/health` 应返回 `status: ok`，且两个鉴权开关都是 `true`。

## 不连 GitHub，也能部署

需要 **Node.js 22.19.0 或更新版本**。把仓库克隆到本地，在仓库根目录运行：

```sh
npm ci
npx wrangler login
npm run deploy
npx wrangler secret put HOST_TOKEN
npx wrangler secret put VIEWER_PASSWORD
```

最后两条会分别提示你输入密钥和口令。这条路不会创建 GitHub 仓库，也不会自动跟踪 GitHub 更新。首次部署到两个 Secret 都设好之前，Worker 会拒绝连接。

## 能看到设备，但连不上画面？

先确认两端地址和口令填对了。如果你之前部署的是旧模板，而且 Windows 日志里显示 stuns=0 turns=0，把你部署用的仓库同步到这个新版，然后重新部署 Worker。已有的两个 Secret 不用换。如果已经能看到设备，但换到某些网络就是连不上，可能是两端无法直连。这时才需要 **TURN 中继**帮忙转发；部署这个 Worker 不会自动开通 TURN。可以另开 Cloudflare Realtime TURN，把 `CF_TURN_TOKEN_ID` 和 `CF_TURN_API_TOKEN` 作为 Secret 加到同一个 Worker。开通前先看用量和计费。

本地检查可以运行 `npm test` 和 `npm run check:build`，两条都不会上传 Worker。

## 许可证

本信令模板使用 [MIT 许可证](LICENSE)。
