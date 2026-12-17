# 活动模块部署说明

这份说明只覆盖活动管理：素材、转写、总结、时间轴、宣传文案和政府汇报。名片与合同的部署仍以仓库根目录 `README.md` 为准。

生产库使用 `zhongju_cards`。不要把本机演示库 `zhongju_demo` 导入服务器。

## 服务器上要先准备的东西

- 已有的 MySQL 容器，以及它和站点容器能互相访问的 Docker 网络。
- 一个项目专用的私有 OSS Bucket，以及同地域的阿里云智能媒体服务 IMS。
- 两把模型钥匙：智谱一把，硅基流动一把。两把都不要写入仓库。
- 为 OSS 绑定独立的 HTTPS 文件域名。站点使用 HTTPS，业务 API 仅接收不超过 512 KiB 的 JSON 请求。

首次部署沿用原来的步骤：

```bash
cd zhongju-site/deploy
python3 bootstrap.py --shared-network bridge-network --http-port 8080
./deploy.sh
```

然后编辑 `deploy/.env` 里的活动配置，再执行一次 `./deploy.sh`。

## 模型配置

变量写在 `deploy/.env`，模板在 `deploy/.env.example`。接口和活动处理进程读取同一组变量。换模型不用改代码，改完执行 `./deploy.sh restart`。

当前建议：

| 用途 | 变量 | 现在用 | 以后换更强模型时 |
|---|---|---|---|
| 文本总结、文案、时间轴、汇报 | `AI_MODEL` | `glm-4-flash` | `glm-4.7` 或 `glm-5.4` |
| 看照片 | `AI_VISION_MODEL` | `glm-4v-flash` | `glm-4.6v`；若文本模型本身能看图，可改成和 `AI_MODEL` 相同 |
| 地址 | `AI_BASE_URL` | `https://open.bigmodel.cn/api/paas/v4` | 仍用智谱就不用改 |
| 钥匙 | `AI_API_KEY` | 智谱开放平台的钥匙 | 换账号时才改 |
| 搜索地址 | `AI_SEARCH_URL` | `https://open.bigmodel.cn/api/paas/v4/web_search` | 换成另一家搜索服务的完整地址 |
| 搜索协议 | `AI_SEARCH_FORMAT` | `zhipu` | `deepseek` 或 `zhipu` |
| 搜索钥匙 | `AI_SEARCH_KEY` | 留空，沿用文本钥匙 | 搜索和对话不是同一家时单独填写 |
| 语音 | `ASR_MODEL` | `FunAudioLLM/SenseVoiceSmall` | 仍用硅基流动时，可改成 `TeleAI/TeleSpeechASR` |

视觉如果要换到另一家供应商，再填 `AI_VISION_BASE_URL` 和 `AI_VISION_KEY`。留空时视觉与文本共用一把钥匙、同一个地址。

商机检索的联网搜索不走文本模型地址。`AI_SEARCH_URL` 填搜索接口的完整地址，`AI_SEARCH_FORMAT` 只能是 `deepseek` 或 `zhipu`：前者提交 `query`、`count`、`need_content`，结果读 `results`；后者提交 `search_engine`、`search_query`、`count`，结果读 `search_result`。`AI_SEARCH_KEY` 留空时使用 `AI_API_KEY`。对话改到硅基流动或其他服务商时，只改 `AI_BASE_URL`、`AI_API_KEY` 和 `AI_MODEL`；搜索要换服务商时，只改上面三项搜索配置，然后执行 `./deploy.sh restart`。硅基流动没有独立搜索接口，不要把 `AI_SEARCH_URL` 指到 `api.siliconflow.cn`。留空搜索地址时，检索任务会失败并提示「未配置搜索接口」。

智谱较新的模型会先输出一段思考过程，结构化结果会被带乱。换到 `glm-4.7`、`glm-5.4` 这类模型时，加上：

```
AI_THINKING=disabled
```

`glm-4-flash` 不认识这个字段，留空。

`AI_MAX_TOKENS` 默认 4000。材料特别长、生成物经常被截断时再加大。`AI_PRICE_IN` 和 `AI_PRICE_OUT` 是可选的「元/千 token」，用来在任务记录里估算费用；不填就不显示金额。

钥匙留空时，上传、分类和人工说明仍然可用，只是不生成 AI 正文。

## 语音转写

语音不要指向 `glm-4-flash`，也不要使用智谱 `glm-asr-2512`：后者单段大约 30 秒，而这里按 10 分钟切片送出。

有硅基流动钥匙后再打开：

```
ASR_PROVIDER=cloud
ASR_BASE_URL=https://api.siliconflow.cn/v1
ASR_KEY=硅基流动的钥匙
ASR_MODEL=FunAudioLLM/SenseVoiceSmall
ASR_FORMAT=text
```

`ASR_FORMAT=text` 时请求里只有音频文件和模型名。SenseVoice 多带 `language` 或 `response_format` 会直接拒绝。它返回整段文字，没有逐句时间。录音会先压成 64kbps 单声道 MP3，再按 10 分钟切开，单段低于它的 1 小时、50MB 限制。

转写地址和文本地址不同时，必须单独填写 `ASR_KEY`。视觉地址和文本地址不同时，也要填写 `AI_VISION_KEY`。程序不会把智谱的钥匙拿去调用硅基流动。没有钥匙时保持 `ASR_PROVIDER=off`。

本机预览的 `server/.env.run` 里，语音几行是注释。填入钥匙并去掉注释后，重启接口和活动处理进程才会开始转写。

## 配置文件存储和媒体处理

1. 在项目专用 Bucket 启用私有读写、阻止公共访问，并绑定 HTTPS 域名。在 `deploy/.env` 填写 `OSS_REGION`（例如 `cn-shanghai`）、`OSS_BUCKET` 和 `OSS_PUBLIC_ORIGIN`（仅来源，如 `https://files.example.com`）。同地域 ECS 可设置 `OSS_ENDPOINT` 为该地域 OSS 内网端点，其他环境可直接使用文件域名。
2. 设置 Bucket CORS，允许来源填写正式网站的精确 HTTPS 来源，测试环境单独配置。方法为 GET、HEAD、POST、PUT，请求头允许 Content-Type、Range，暴露 ETag、Content-Length、Content-Range、Accept-Ranges。前端从业务 API 获取授权，直接请求 OSS。
3. API 和 worker 用 RAM 角色或服务端环境凭据。`ALIBABA_CLOUD_ECS_METADATA` 可指定 ECS 角色名称。非 ECS 可通过部署环境注入 `ALIBABA_CLOUD_ACCESS_KEY_ID`、`ALIBABA_CLOUD_ACCESS_KEY_SECRET` 及可选 STS Token。上传签名绑定一个随机对象或指定分片，浏览器拿不到密钥。业务角色的 OSS 操作仅需在本 Bucket 对指定前缀 GetObject、PutObject、ListParts、AbortMultipartUpload、DeleteObject。迁移命令需要读写迁移目标。凭据轮转后重建容器。
4. 在 IMS 登记同地域存储。媒体服务读 `objects/source-media/`，写 `objects/media/` 和 `work/asr/`，允许探测输出播放版。配置 `IMS_VIDEO_TEMPLATE` 为最高 720p 的 H.264/AAC MP4 模板，`IMS_AUDIO_TEMPLATE` 为 64 kbps 单声道 MP3 模板，另填 `IMS_SNAPSHOT_TEMPLATE` 指定单帧静态截图模板。worker 需要提交和查询媒体转码、截图及同步媒体信息的 IMS API 权限。ASR 沿用单独的模型配置。[阿里云转码配置](https://help.aliyun.com/zh/ims/developer-reference/api-ice-2020-11-09-struct-mediaconvertjobconfig) · [阿里云截图模板](https://help.aliyun.com/zh/ims/developer-reference/api-ice-2020-11-09-submitsnapshotjob)
5. OSS 生命周期分别为 `inbox/`、`exports/`、`work/asr/` 清理过期文件，建议 1 天。为未完成分片设单独的过期中止规则，时间应长于 24 小时的续传窗口。开启版本控制的环境还要给这些临时前缀配置非当前版本清理。正式 `objects/` 前缀按业务保留。独立配置恢复副本或版本保留策略。
6. 每人每天默认可申请 8 GiB 上传，总转码预算默认每天 300 分钟，同时至多两个云任务。可用 `UPLOAD_DAILY_GIB`、`IMS_DAILY_MINUTES`、`IMS_MAX_CONCURRENT` 调整。转码按输出分钟预留，超限时保留原件。设置阿里云账单和公网流出量告警。

API 和 worker 各有 128 MiB 的 `/tmp`，用于文档解析等短时任务。上传、视频转码和下载无需在主机写入整份媒体文件。原件、派生文件保存在 OSS，业务归属、任务和转写结果保存在 MySQL。三个容器的日志均轮转，每个最多保留两份 5 MB 文件。政府汇报及离线 HTML 等导出写入 `exports/`，下载链接 5 分钟有效。

## 政府汇报 PDF

政府汇报使用 HTML 在线预览。「下载 PDF」由服务端 PDFKit 在内存中排版，嵌入随项目分发的 Noto Serif SC 字体的所用字形，金额按下载时的花销台账重算。字体取自 [Noto Serif CJK 2.003](https://github.com/notofonts/noto-cjk/tree/Serif2.003/Serif/SubsetOTF/SC)，字体文件及 SIL 开放字体许可证在 `server/fonts/`。本地运行与容器使用同一款字体。

合同附件和花销凭证由浏览器原生预览。浏览器明确不支持时会自动启用 PDF.js，也可以手动点击「切换兼容预览」。阅读器、字体映射和解码器由本站按需提供，原件可直接下载。

## 旧卷迁移与备份

先停掉旧版 API 和 worker，等待历史写入结束，确认旧文件的位置和备份。如果以前用 `server/docker-compose.yml` 单独部署，先从旧容器保全 `/data/files`，以免重建时丢失可写层。

部署兼容旧文件和 OSS 的版本。默认生产配置会只读挂载原来的 `contract-files` 卷。独立部署需将旧文件目录只读挂入容器。以下命令在 `deploy/` 下执行，先盘点再迁移，可用 `--table=activity_assets` 优先迁移大文件。

```bash
docker compose exec -T api node src/migrate-storage.js
docker compose exec -T api node src/migrate-storage.js --apply
```

命令逐条报告结果，以单并发复制，回读 OSS 计算 SHA-256 后再切换数据库引用。重复执行会跳过已登记的云对象。报错记录继续使用旧文件，应根据表名和 ID 复核。有旧版分片上传进行中时，让用户在新页面重新选择文件。首次上线前把云端域名、签名上传与媒体模板在测试 Bucket 跑通。

将迁移输出保存在异机，备份 MySQL 与 OSS 对象，包括 Bucket、地域和版本信息。抽样恢复并核对原件、缩略图、下载和播放后，再按迁移清单释放旧卷空间，移除 Compose 中的只读卷和卷声明。数据库使用独立备份。回退时使用可读取两种存储的应用版本。

## 上线后检查

1. 用正式管理员登录，马上改掉初始密码，再从 `deploy/.env` 删掉 `INIT_ADMIN_PASSWORD`。数据库密码保留。
2. 上传一张带说明的照片，确认列表里能看见说明。
3. 上传一份文档，确认能抽出文字。
4. 上传一段短录音。转写结果应是说话内容，而不是「尚未转出文字」。
5. 生成整场总结和时间轴，确认用到了照片说明、文档和录音文字。
6. 打开对外页面：只出现对外简介和勾选公开的照片，不出现内部简报、未挑选的照片、录音和政府汇报。
7. 下载政府汇报的 Word 和 PDF，金额与花销台账一致。

## 不要做的事

- 不要把本机 `zhongju_demo` 覆盖到生产库。
- 不要把 `ASR_BASE_URL` 指到智谱，也不要把 `ASR_MODEL` 设成 `glm-4-flash`。
- 不要把 `AI_API_KEY` 或 `ASR_KEY` 写进 Git。
