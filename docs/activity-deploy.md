# 活动模块部署说明

这份说明只覆盖活动管理：素材、转写、总结、时间轴、宣传文案和政府汇报。名片与合同的部署仍以仓库根目录 `README.md` 为准。

生产库使用 `zhongju_cards`。不要把本机演示库 `zhongju_demo` 导入服务器。

## 服务器上要先准备的东西

- 已有的 MySQL 容器，以及它和站点容器能互相访问的 Docker 网络。
- 一块数据盘。先给 **40GB** 即可。照片、录音和视频处理完后只保留更小的那一份，缩略图另外保留；文档和发票保持原件。视频特别多时再扩容，不必一开始买 200GB。
- 两把模型钥匙：智谱一把，硅基流动一把。两把都不要写入仓库。
- 外层 Nginx Proxy Manager 要把上传体积放到 64MB，读超时放到 600 秒。站内 Nginx 已经按这个配好；名片和合同接口仍限制在 12MB。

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
| 语音 | `ASR_MODEL` | `FunAudioLLM/SenseVoiceSmall` | 仍用硅基流动时，可改成 `TeleAI/TeleSpeechASR` |

视觉如果要换到另一家供应商，再填 `AI_VISION_BASE_URL` 和 `AI_VISION_KEY`。留空时视觉与文本共用一把钥匙、同一个地址。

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

## 磁盘上留什么

- 照片：宽 1600 像素的 JPEG，外加一张缩略图。展示图更小就删掉原图。
- 视频：720p。压缩版更小就删掉原片，播放和下载都用留下的那一份。
- 录音：64kbps 单声道 MP3。只有比原文件更小时才替换。
- 文档、发票：保持原件。
- 生成的网页存在数据库里。政府汇报的 PDF 是下载时现做的，不落盘。

删除某一条素材会删掉它的文件。删除整场活动只是标记删除，文件还在。磁盘紧张时要在后台逐条删素材，或按下面的备份方式先拷走再清理卷。

## 政府汇报 PDF

政府汇报使用 HTML 在线预览。「下载 PDF」由服务端 PDFKit 在内存中排版，嵌入随项目分发的 Noto Serif SC 字体的所用字形，金额按下载时的花销台账重算。字体取自 [Noto Serif CJK 2.003](https://github.com/notofonts/noto-cjk/tree/Serif2.003/Serif/SubsetOTF/SC)，字体文件及 SIL 开放字体许可证在 `server/fonts/`。本地运行与容器使用同一款字体。

合同附件和花销凭证由浏览器原生预览。浏览器明确不支持时会自动启用 PDF.js，也可以手动点击「切换兼容预览」。阅读器、字体映射和解码器由本站按需提供，原件可直接下载。

## 反向代理

Nginx Proxy Manager 的 Proxy Host 指向 `zhongju-site-web` 的 80 端口，Advanced 填：

```
client_max_body_size 64m;
proxy_read_timeout 600s;
proxy_send_timeout 600s;
proxy_request_buffering off;
```

活动视频按 5MB 一片上传。外层如果仍是 12MB，大文件会在代理处被拒绝，接口日志里看不到这次上传。

## 备份

每周做两份，放到服务器磁盘以外的地方：

```bash
# 库名按 deploy/.env 的 DB_NAME，生产是 zhongju_cards
docker exec mysql-common mysqldump -uzhongju -p zhongju_cards | gzip > zhongju_cards-$(date +%F).sql.gz

# 素材卷：照片、录音、视频、合同附件都在这里
docker run --rm -v zhongju-site_contract-files:/data -v "$PWD":/backup alpine \
  tar czf /backup/contract-files-$(date +%F).tgz -C /data .
```

卷名以 `docker volume ls` 为准。恢复时先停 `api` 和 `activity-worker`，再把压缩包解回该卷。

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
- 不要为了省事把数据盘一次买到 200GB。40GB 起步，不够再扩。
