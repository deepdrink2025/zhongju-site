# 服务器运维记录模板

将此文件复制为 `server-notes.local.md`，再填写实际服务器资料。副本已被 Git 和 Docker 构建上下文忽略。

## 环境信息

- SSH 连接名称：填写到本地副本中
- 公网地址、管理面板地址和部署目录：填写到本地副本中
- 站点域名：`example.com`、`www.example.com`（替换为实际域名）
- 共享网络：`bridge-network`（替换为实际 Docker 网络）
- 宿主回环端口：`8080`（按环境调整）

## 首次部署

现有 MySQL 容器和反向代理需接入同一个共享 Docker 网络。以下命令在项目根目录执行：

```bash
cd deploy
python3 bootstrap.py --shared-network bridge-network --http-port 8080
./deploy.sh
```

初始化脚本使用 MySQL 容器中的 root 环境配置建立独立数据库和用户，并将随机数据库密码与随机主管理员密码写入权限为 `0600` 的 `.env`。已有配置、数据库或同名用户时会停止；可用 `python3 bootstrap.py --help` 查看其他参数。

初始化中断后保留 `.env`，使用 `python3 bootstrap.py --resume` 继续；脚本验证已有用户密码后再授权，不会自动替换已有用户的密码。

## 运行结构

Nginx Proxy Manager → `zhongju-site-web:80` → `zhongju-card-api:8787` → MySQL。`web` 接入项目内部网络和配置的共享网络，API 不发布宿主端口。两个容器均配置健康检查、自动重启和日志轮转。

在 NPM 中将自己的域名转发到 `http://zhongju-site-web:80`。Advanced 配置为：

```
client_max_body_size 64m;
proxy_read_timeout 600s;
proxy_send_timeout 600s;
proxy_request_buffering off;
```

站内 Nginx 仍把名片和合同接口限制在 12MB。活动素材的模型、语音、磁盘和备份见 `docs/activity-deploy.md`。证书、强制 HTTPS 和续期在面板中管理。实际 Proxy Host ID 和管理面板地址仅填写到本地副本。

## 账号与维护

后台只有一个入口 `/admin`，账号存在数据库 `users` 表里。能登录的是主管理员、合同管理员和活动管理员。合同管理员看不到活动管理；活动管理员只能修改自己创建的活动。首个主管理员由 `deploy.sh` 用 `.env` 的 `INIT_ADMIN_USER` / `INIT_ADMIN_PASSWORD` 幂等创建（也可手动执行 `docker compose exec -T api node sql/init-admin.mjs`）。

建议首次登录后在后台「修改密码」改掉初始密码，再从 `deploy/.env` 删除 `INIT_ADMIN_PASSWORD`；数据库密码仍需保留。其余账号在「用户管理」里维护，停用账号即刻无法登录。

升级前备份数据库；首次启动会新增 `cards.owner_user_id`、删除旧 `card_sessions`、重建按账号统计的配额表，并把存量无归属名片迁到首个主管理员。历史名片保持原短码，归属可在「全部名片 → 改派归属」调整。详见 `docs/security-fixes.md`。

```bash
cd deploy
docker compose ps
docker compose logs --tail=100 api web
./deploy.sh
python3 verify-deployment.py
# 在自己的域名上验证：
python3 verify-deployment.py --base-url https://example.com
```

验证脚本创建并删除一张临时名片，占用一次当日生成配额。数据库和 `.env` 的备份应保存在私有位置。

`docker-compose.override.yml` 保存网络、回环端口、日志和健康检查设置。直接运行 `docker compose` 会自动加载基础文件和覆盖文件；手动传 `-f` 时需将两者一起传入。
