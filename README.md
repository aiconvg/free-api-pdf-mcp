# free-api-pdf-mcp

把 [free-api.aiconvg.xin](https://www.free-api.aiconvg.xin) 工具广场里的 PDF 工具箱能力封装为独立 MCP 服务：**合并、拆分、压缩、旋转、转文本/RTF、转 Word/ODT、转图片、加文字水印、加密码/权限、移除密码/限制**，并附带只读额度查询。

- **独立包**：不修改 02 网站、现有 `mcp_server/`（13 个 TTS/ASR/OCR 工具）或计费/门卫链路；已发布 npm 包 `free-api-pdf-mcp`，同时提供托管 Streamable HTTP 端点 `https://www.free-api.aiconvg.xin/mcp/pdf`。
- **两种传输**：`stdio`（默认）与 Streamable HTTP（`POST /mcp`，默认仅回环 `127.0.0.1:8423`）。
- **复用账号额度**：使用 02 网站登录 Bearer JWT 识别用户，共享网页日额度与共享额度包；**默认不降级为游客**。
- **统一文件输入**：PDF 支持公网/OSS 签名 URL 或 Base64/Data URL；URL 拉取内置 SSRF 防护，非 PDF 在本地前置拦截。
- **统一产物**：二进制/文本结果统一进 TTL 产物存储（docx/odt 等以 ZIP 为容器的格式会根据上游 `Content-Disposition` 正确识别扩展名）；HTTP 返回 HMAC 签名下载链接，stdio 返回本地 `file_path`（小文件内联 Base64）。
- **一次调用一个 JSON**：`content[0].text` 为纯 JSON，同时返回匹配的 `structuredContent`；失败返回 `isError: true` 与 `[错误码] 消息`。

## 工具（11 个）

上游由 02 的 `/pdf/api/v1/*`（Stirling-PDF 3.6.2，经 02 门卫 `/api/pdf-gate/quota` 计次）提供。

| 工具 | 作用 | 上游端点 |
|---|---|---|
| `merge_pdfs` | 合并 2–10 个 PDF（总 ≤80MB），可选排序、去认证签名、书签、目录页 | `general/merge-pdfs` |
| `split_pdf` | 按 `page_numbers` 拆分，输出 PDF 或 ZIP | `general/split-pages` |
| `compress_pdf` | 压缩/优化：等级 1–9 或目标大小，可选灰度/线性化/规范化/线稿 | `misc/compress-pdf` |
| `rotate_pdf` | 所有页面顺时针旋转 0/90/180/270 度 | `general/rotate-pdf` |
| `convert_pdf_to_text` | 转 TXT/RTF；TXT ≤50 万字符时同时在 JSON `text` 返回文本 | `convert/pdf/text` |
| `convert_pdf_to_word` | 转 DOCX/ODT | `convert/pdf/word` |
| `convert_pdf_to_images` | 指定页转 PNG/JPEG/GIF/WebP，可选 DPI、颜色模式、批注、单图/多图 | `convert/pdf/img` |
| `watermark_pdf` | 添加文字水印（字体脚本、字号、角度、透明度、颜色、间距、转图片增强） | `security/add-watermark` |
| `protect_pdf` | 加打开密码/权限密码与打印、修改、复制等限制 | `security/add-password` |
| `unprotect_pdf` | 移除密码/权限限制；`remove_all` 默认 `true` | `security/remove-password` |
| `get_quota` | 只读查询 PDF 能力当日已用/剩余额度、共享额度包余额 | `GET /api/pdf-gate/quota` |

所有处理类工具计 1 次 PDF 工具箱日额度（与网页共享；登录用户日额度用尽后由 02 自动扣共享额度包）；`get_quota` 不计次。

### 通用输入

`file` / `files[]` 元素：

```json
{ "url": "https://example.com/a.pdf" }
{ "base64": "data:application/pdf;base64,JVBERi0xLjQK..." }
{ "base64": "JVBERi0xLjQK...", "filename": "report.pdf" }
```

`url` 与 `base64` 必须且只能二选一；单 PDF ≤60MB；合并总大小 ≤80MB 且 2–10 个文件。文件头必须含 `%PDF-`。

### 关键参数

| 工具 | 主要参数（未写默认值时按上游/工具默认） |
|---|---|
| `merge_pdfs` | `files`（2–10）、`sort_type`（`orderProvided` 默认 / `byFileName` / `byDateModified` / `byDateCreated` / `byPDFTitle`）、`remove_cert_sign`（默认 `true`）、`generate_bookmarks`、`generate_toc_page` |
| `split_pdf` | `file`、`page_numbers`（默认 `all`；如 `2,5`、`1-3,5`） |
| `compress_pdf` | `file`、`optimize_level`（1–9，默认 5）、`expected_output_size`（如 `200KB`/`1MB`）、`grayscale`、`linearize`、`normalize`、`line_art`、`line_art_threshold`、`line_art_edge_level` |
| `rotate_pdf` | `file`、`angle`（0/90/180/270，默认 90） |
| `convert_pdf_to_text` | `file`、`output_format`（`txt` 默认 / `rtf`） |
| `convert_pdf_to_word` | `file`、`output_format`（`docx` 默认 / `odt`） |
| `convert_pdf_to_images` | `file`、`image_format`（`png` 默认 / `jpeg` / `jpg` / `gif` / `webp`）、`dpi`（50–600，默认 150）、`single_or_multiple`（`multiple` 默认 / `single`）、`page_numbers`（默认 `all`）、`color_type`（`color`/`greyscale`/`blackwhite`）、`include_annotations` |
| `watermark_pdf` | `file`、`text`（必填，≤200）、`alphabet`（省略时中文自动 `chinese`、其他 `roman`）、`font_size`（默认 24）、`rotation`（默认 45）、`opacity`（默认 0.5）、`color`（`#RRGGBB`，默认 `#d3d3d3`）、`convert_pdf_to_image`、`width_spacer`、`height_spacer` |
| `protect_pdf` | `file`、`password`、`owner_password`（至少一个）、`key_length`（40/128/256，默认 256）、`prevent_printing` / `prevent_printing_faithful` / `prevent_modify` / `prevent_modify_annotations` / `prevent_extract_content` / `prevent_extract_for_accessibility` / `prevent_fill_in_form` / `prevent_assembly` |
| `unprotect_pdf` | `file`、`password`、`owner_password`、`remove_all`（默认 `true`；设为 `false` 时须提供密码） |

`protect_pdf` / `unprotect_pdf` 的返回结果、日志与错误消息不回显密码；若上游错误消息意外回显本次提交的密码，会被替换为 `[REDACTED]`。

## 鉴权与额度

1. 令牌是 **02 网站登录后的 Bearer JWT**（浏览器登录 `https://www.free-api.aiconvg.xin` 后的登录令牌），不是单独的 API Key，也不是页面 Cookie。
2. 传递方式：
   - stdio：环境变量 `FREE_API_TOKEN`。
   - HTTP：请求头 `Authorization: Bearer <jwt>` 或 `X-Free-Api-Token: <jwt>`。
3. 每次工具调用前先只读请求 `GET /api/pdf-gate/quota`，只有返回 `identity === "u"` 才继续；没有令牌返回 `AUTH_REQUIRED`，令牌无效/过期返回 `AUTH_INVALID`，**不会静默降级成游客**。PDF 门卫本身对无效 Bearer 会按游客处理，因此这个预检是必要的 fail-closed 保护。
4. 仅本机自用且明确接受“所有调用共用出口 IP 游客额度”时，才可设置 `MCP_ALLOW_GUEST=1` 开启显式游客模式。
5. 与网页共享同一份日额度与共享额度包（当前参考：游客 10/登录 50/付费 200）。PDF 门卫在请求入口计次，**Stirling 处理失败/上游 5xx 通常不返还次数**；本地参数校验、非 PDF 拦截、SSRF 拦截在请求上游前发生，不消耗额度。
6. 令牌只存在当前请求/进程内存，不写日志、不落盘、不出现在工具返回值中。PDF 密码同理不落日志；生产调用应走 HTTPS。

## 文件输入与安全边界

- `file.url`：仅 `http`/`https`，禁止内嵌账号密码；拒绝 `localhost`、`.local`、`.internal` 等主机名；DNS 解析全部地址并拒绝私网/回环/链路本地/保留/组播/云元数据地址；连接固定到已校验 IP 防 DNS rebinding；重定向逐跳复验，最多 3 跳；拉取超时 30 秒、单文件 ≤60MB。公网 URL 与带签名的 OSS URL 均可使用。
- `file.base64`：标准 Base64 或 `data:<mime>;base64,...`；解码后 ≤60MB。
- 输入必须是 PDF（前 1024 字节内含 `%PDF-`）；否则返回 `INVALID_PARAM`，不请求上游、不扣额度。
- 文件名会清洗路径分隔符、控制字符和非法字符，限制长度。
- HTTP 服务默认只绑定 `127.0.0.1`；可选 `MCP_ALLOWED_ORIGINS` 做 Origin 白名单；请求令牌不写 access log。

## 产物与 TTL

- 默认产物 TTL `3600` 秒，可用 `MCP_ARTIFACT_TTL_SEC` 调整；过期后访问即拒绝并由定时器兜底删除文件。
- HTTP 模式：返回 `artifact_id`、`filename`、`mime`、`bytes`、`sha256`、`created_at`、`expires_at`、`download_url`（`GET /artifacts/:id/:filename?exp=<ms>&sig=<hmac>`；篡改签名 403，过期/不存在 404）。
- stdio 模式：返回 `file_path`；产物 ≤`MCP_INLINE_MAX_BYTES`（默认 262144 字节）时同时返回 `base64`。
- 产物目录：`MCP_ARTIFACT_DIR`，默认系统临时目录下 `free-api-mcp-artifacts/pdf`，目录权限 0700、文件权限 0600。产物为临时文件，不承诺长期保存。
- 上游响应扩展名优先根据内容类型与 `Content-Disposition` 文件名推断（例如 Stirling 的 DOCX 响应是 `application/octet-stream` + `filename="x.docx"`，不会被误判为 `.zip`）；多页图片与拆分结果通常为 ZIP。

## 快速开始

### 方式 A：stdio（推荐）

```bash
cd pdf_mcp
npm install
npm run verify

FREE_API_TOKEN='<02 网站登录 Bearer JWT>' node src/index.js
```

MCP 客户端配置示例：

```json
{
  "mcpServers": {
    "free-api-pdf": {
      "command": "npx",
      "args": ["-y", "free-api-pdf-mcp"],
      "env": {
        "MCP_TRANSPORT": "stdio",
        "FREE_API_TOKEN": "<02 网站登录 Bearer JWT>",
        "LOG_LEVEL": "error"
      }
    }
  }
}
```

> 已在 npm 发布为 `free-api-pdf-mcp@0.1.0`，可直接用 `npx -y free-api-pdf-mcp@0.1.0` 启动；本地开发也可用 `node src/index.js`。

### 方式 B：Streamable HTTP

```bash
cd pdf_mcp
MCP_TRANSPORT=http MCP_HTTP_HOST=127.0.0.1 MCP_HTTP_PORT=8423 \
  FREE_API_BASE_URL=https://www.free-api.aiconvg.xin node src/index.js

curl -s http://127.0.0.1:8423/healthz
```

HTTP 端点：托管地址 `https://www.free-api.aiconvg.xin/mcp/pdf`；本地为 `POST /mcp`（Streamable HTTP，JSON 响应）、`GET /healthz`、`GET /version`、`GET /artifacts/:id/:filename`。`GET /mcp` 返回 405 + `Allow: POST`；`/sse` 返回 404。自托管对外暴露必须放在 HTTPS 反向代理后；本包源码不改生产 nginx。

## 环境变量

见 `.env.example`。关键项：

| 变量 | 默认 | 说明 |
|---|---|---|
| `MCP_TRANSPORT` | `stdio` | `stdio` 或 `http` |
| `FREE_API_TOKEN` | 空 | stdio 模式令牌；空则默认拒绝 |
| `FREE_API_BASE_URL` | `https://www.free-api.aiconvg.xin` | 上游基地址（本地调试可指向 mock） |
| `MCP_ALLOW_GUEST` | 关闭 | 设为 `1` 显式允许本机游客模式 |
| `MCP_HTTP_HOST` / `MCP_HTTP_PORT` | `127.0.0.1` / `8423` | HTTP 监听地址与端口 |
| `MCP_PUBLIC_BASE_URL` | 自动取请求 Host | 反代下应设为外部可达根地址，供产物下载链接拼接 |
| `MCP_ARTIFACT_TTL_SEC` | `3600` | 产物有效期（秒） |
| `MCP_ARTIFACT_DIR` | 系统临时目录 | 产物落盘目录 |
| `MCP_INLINE_MAX_BYTES` | stdio `262144` / http `0` | stdio 内联 Base64 上限 |
| `MCP_JSON_LIMIT` | `32mb` | HTTP JSON 请求体上限（Base64 输入用） |
| `MCP_ALLOWED_ORIGINS` | 空（不校验） | 可选 Origin 白名单，支持 `https://*.example.com` |
| `LOG_LEVEL` | `info` | `debug`/`info`/`warn`/`error`/`silent`；日志只走 stderr |

## 错误码

| 错误码 | 含义 |
|---|---|
| `AUTH_REQUIRED` | 未提供令牌且未显式开启游客模式 |
| `AUTH_INVALID` | 令牌无效/过期，或产物下载签名无效 |
| `QUOTA_EXCEEDED` | 上游 429：日额度与共享额度包已用尽 |
| `PAYLOAD_TOO_LARGE` | 输入文件/请求体超过上限或上游 413 |
| `INVALID_PARAM` | 入参校验失败、非 PDF、密码校验失败、产物不存在或已过期 |
| `URL_NOT_ALLOWED` | URL 协议/主机名/解析地址被 SSRF 策略拒绝 |
| `FILE_FETCH_FAILED` | 公网文件下载失败、重定向过多或 DNS 解析失败 |
| `SERVICE_UNAVAILABLE` | 上游超时/网络不可达/503 |
| `UPSTREAM_ERROR` | 上游 5xx 或响应格式异常 |
| `CONFIG_ERROR` | `FREE_API_BASE_URL` 配置不合法 |

## 边界与未包含能力

- **`ocr_pdf` 暂不提供**：按规划后续异步接入 02 vision/OCR，当前版本不调用 OCR 端点。
- **`images_to_pdf` 不在本包重复实现**：小文件、纯本地的图片转 PDF 请用 `free-api-local-tools-mcp` 的 `images_to_pdf`（A4 自动或适应，输出 Base64）；Stirling 服务端版后续如有需要再单列，并会明确与本地工具的边界。
- **同步接口边界**：所有 PDF 处理为同步调用（超时 300 秒、内存缓冲响应）；超大文件/超长页数可能超时或内存占用高，网页版与生产部署场景需另行限制/排队，本包不改生产 nginx/计费。
- **不代持页面 Cookie**：只接受登录 Bearer JWT；Stirling 页面 iframe 使用的 `/api/pdf-gate/session` Cookie 握手不适用于本包。
- **不改生产**：源码不修改 02 门卫/nginx/计费、不修改现有 `mcp_server/`；托管实例由项目方维护。

## 配套 Skill

`skill/free-api-pdf/SKILL.md`：面向 Agent 的工具选择、鉴权前提与调用示例。

## 验证

```bash
npm run verify
```

离线执行 4 步：语法检查 → PDF 单测（50 项，mock 上游：multipart 字段契约、10 个工具输出、docx/odt 扩展名识别、SSRF 含 IPv4-mapped/NAT64/6to4/Teredo、非 PDF 拦截、鉴权 fail-closed、错误映射、密码脱敏、TTL 签名下载）→ stdio MCP 冒烟 → Streamable HTTP 冒烟。结果写入 `verify-results/latest.json`（已 gitignore）。

另对 Stirling 3.6.2 真实端点（本机测试隧道）核对过 `convert/pdf/text`、`convert/pdf/word`、`convert/pdf/img`、`misc/compress-pdf`、`security/add-watermark`、`security/add-password`、`general/split-pages` 的字段与响应头/文件名行为。

## License

MIT
