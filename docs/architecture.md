# 语雀桌面端 MCP 架构说明

> 版本 1.0.0 · 更新日期 2026-12-04 · 代码位置：以仓库实际解压目录为准（setup.ps1 会按当前路径生成配置）
> 一句话：不申请 API Token、不需要会员，复用语雀 PC 桌面端的登录会话，把语雀知识库接进 AI 客户端。

## 一、为什么不用官方 MCP

| 方案 | 认证 | 会员要求 | 结论 |
| --- | --- | --- | --- |
| 官方 `yuque/yuque-mcp-server`（`npx yuque-mcp`） | API Token | 个人 Token 属超级会员权益；专业会员可试用 MCP，50 次/天 | 要会员 |
| 客户端「MCP / CLI 接入指南」 | stdio + `utoo-proxy` + `serverCode` + OAuth | — | `utoo-proxy` 只发布在 `registry.antgroup-inc.cn`，属内部 MCP 中心链路，公开账号无入口 |
| 本项目：复用桌面端登录态 Cookie | `_yuque_session` | **不需要** | 采用 |

核心判断：语雀网页版本身就能用 Cookie 调内部接口，其权限与登录账号一致，因此**绕开开放平台 Token 即可绕开会员限制**。

## 二、总体架构

```
┌──────────────────────┐   stdio / JSON-RPC   ┌────────────────────────────┐
│  MCP 客户端           │ ◄──────────────────► │  yuque-mcp 进程             │
│  DSH / Claude Desktop │                      │  McpServer + 9 个工具       │
│  Cursor / VS Code     │                      └─────────────┬──────────────┘
└──────────────────────┘                                    │ HTTPS + Cookie
                                                            ▼
                                              ┌────────────────────────────┐
                                              │ www.yuque.com 网页内部 API  │
                                              │ /api/mine/books, /api/docs… │
                                              └─────────────▲──────────────┘
                                                            │ 会话来源
                                              ┌─────────────┴──────────────┐
                                              │ 语雀桌面端（Electron）      │
                                              │ Cookies + Local State       │
                                              └────────────────────────────┘
```

三个关键决策：

1. **传输层用 stdio**：客户端拉起子进程，无端口、无鉴权、无跨域问题；stdout 只跑 JSON-RPC，日志一律走 stderr。
2. **认证层做本地解密**：不要求用户 F12 复制 Cookie，启动时自动从桌面端 Cookie 库还原会话。
3. **接口层对齐网页**：只调网页自己用的接口，权限天然与当前账号一致，不引入额外的权限面。

## 三、模块划分

| 模块 | 文件 | 职责 |
| --- | --- | --- |
| 配置 | `src/config.js` | 环境变量、站点地址、桌面端 profile 目录探测、写入开关与确认参数 |
| 认证 | `src/auth.js` | Cookie 自动提取：SQLite 读取 → DPAPI 解密密钥 → AES-256-GCM 解 Cookie；带进程内缓存与失效重置 |
| 接口客户端 | `src/yuque.js` | 内部 API 封装、分页、错误码归一化（401/403/404/422/429） |
| MCP 服务 | `src/server.js` | 工具注册、参数校验（zod）、结果格式化、两阶段写入拦截 |
| 写入确认 | `src/confirm.js` | 预览令牌：一次性、与参数绑定、带过期时间 |
| Lake 适配 | `src/lake.js` | Markdown → Lake 序列化；lake 文档文末追加 |
| 锚点插入 | `src/anchor.js` | 按 `anchor` 定位 top-level 段落，字符串拼接插入；检测“整篇回写当追加”并拒绝 |
| Sheet 适配 | `src/sheet.js` | lakesheet 的 zlib 解压 / 压缩、单元格与区域写入 |
| Table 适配 | `src/table.js` | laketable 字段映射、记录读取 / 追加 / 替换 |
| 入口 | `src/index.js` | stdio 启动、参数与环境检查 |
| 调试 CLI | `src/cli.js` | `check / books / docs / toc / doc / search / recent / cookie` |
| 冒烟测试 | `test/smoke.js` | 起真实 MCP server → 列工具 → 调真实账号 |
| DSH 集成 | `dsh-bundle/` | configuration-only bundle，插入 `@deepseek-ai/dsh-mcp-client` |

## 四、认证链路（本项目最关键的一段）

```
Local State (os_crypt.encrypted_key)
        │ base64 解码，去掉 "DPAPI" 前缀
        ▼
Windows DPAPI Unprotect（CurrentUser）
        │ 得到 32 字节 AES-256 主密钥
        ▼
Network/Cookies（SQLite，host LIKE %yuque%）
        │ encrypted_value = v10 | nonce(12) | ciphertext | tag(16)
        ▼
AES-256-GCM 解密 → 明文 Cookie
        │ 兼容 Chromium ≥130 的 SHA256(host_key) 前缀
        ▼
Cookie: _yuque_session=…  →  请求时附在 Header 上
```

实现细节：

- **为什么要 DPAPI**：Chromium 在 Windows 上把主密钥交给 DPAPI 保管，只有同一 Windows 用户的进程能解；这保证了“同一台机器、同一个登录用户”才能复用。
- **为什么用 `node:sqlite`**：桌面端运行时会锁库，实现里先复制 `Cookies(+ -wal/-shm)` 到临时目录再只读打开，避免干扰前台应用。
- **过期处理**：按 `expires_utc`（Chrome 时间戳，1601 纪元）过滤过期 Cookie；401 时清缓存并提示重新登录桌面端。
- **加密升级风险**：若桌面端切换到 App-Bound 加密（`v20`），自动解密会明确报错，此时回退到 `YUQUE_COOKIE` 手动传 Cookie。

## 五、接口映射

| MCP 工具 | 语雀接口 | 说明 |
| --- | --- | --- |
| `yuque_whoami` | `GET /api/mine` | 账号、会员字段、知识库数 |
| `yuque_list_books` | `GET /api/mine/books` | 分页拉全量，缓存 `book_id → book` |
| `yuque_list_docs` | `GET /api/books/{id}/docs` | 文档列表带 url，可直接拼链接 |
| `yuque_get_doc` | `GET /api/docs/{slug|id}?book_id=` | 取元信息；正文优先 `GET /{user}/{book}/{doc}/markdown`，失败回退 lake HTML |
| `yuque_get_toc` | `GET /api/books/{id}/toc` | 按 level 缩进渲染目录树 |
| `yuque_search` | `GET /api/zsearch?q=&type=doc|book` | 站内搜索索引，结果带 abstract |
| `yuque_list_recent` | `GET /api/mine/docs?type=recent_updated` | 也可 `recent_read` |
| `yuque_create_doc` | `POST /api/docs` | `{book_id,title,body,format:"markdown"}` |
| `yuque_update_doc` | `PUT /api/docs/{id}` | 先按 slug 查 id，再更新标题/正文 |

## 六、工具契约与错误语义

- **两级粒度**：工具层只做“取数据 / 写数据”，不内置业务逻辑；格式化在 `server.js` 完成，正文超 20 万字符截断（`YUQUE_MAX_DOC_CHARS`）。
- **两阶段写入**：`create/update` 首次调用只返回预览和一次性 `confirmation_id`，不会写入；必须由用户明确确认后，才可带令牌再次调用。令牌与参数绑定、10 分钟过期；`YUQUE_ALLOW_WRITE=0` 可完全禁用写入；**没有实现删除**。
- **类型/格式守卫**：写入前读取 `type` / `format` / `origin_format`，按类型路由到对应适配器：
  - `Doc + markdown`：`body` + `format=markdown`；
  - `Doc + lake`：`body_asl` / `body_draft_asl` → `PUT /api/docs/{id}/content` → `PUT /publish`；
  - `Sheet`：解压 `body.sheet` 后修改单元格，重新 zlib 压缩 → `PUT /api/docs/{id}` → `PUT /publish`；
  - `Table`：`GET/POST/DELETE /api/datasheets/records`，用 `docId + sheetId + viewId` 定位，记录内容为 `{fieldId: value}`；
  - `Board` / `Mind`：暂不支持写入。
- **创建文档挂目录**：`POST /api/docs` 只创建文档，目录是独立的 catalog 结构；创建成功后调用 `PUT /api/catalog_nodes`（`action: "insert"` + `title`）把文档挂到目录。省略父节点时挂根部；指定父文档时同时传 `target_uuid`，挂到父节点下级。父节点必须已在目录中，创建前会先校验，避免产生游离文档。
- **移动文档**：`PUT /api/catalog_nodes/move`，传源 `book_id`、`node_uuid`、目标 `target_book_id`、目标父节点 `target_uuid`（省略为根目录）、`with_children`。同库移动前会沿父链检测循环；跨库移动后轮询源目录，确认源节点已被移除。
- **写后校验**：Doc 检查 `body_asl` / Markdown 回读；Sheet 解码后逐单元格对比；Table 用返回的 `uuid` 回查记录列表。
- **错误归一化**：401 → 提示重新登录桌面端并清缓存；403/404 → 资源不可见或 `book_id/slug` 不匹配；422 → 参数非法；429 → 限流重试。

## 七、运行与集成

```json
{
  "mcpServers": {
    "yuque": {
      "command": "<项目目录>\\runtime\\node\\node.exe",
      "args": ["<项目目录>\\src\\index.js"]
    }
  }
}
```

`setup.ps1` 会在仓库根目录生成 `mcp-config.json`，里面的两个绝对路径已按当前机器填好，可直接粘贴。仓库不再写死任何机器路径；没有 `runtime\node` 时用 `setup.ps1 -Portable` 生成。

DSH 侧是一个 configuration-only bundle（`dsh-bundle/cordis.patch.yml`）：

```yaml
- insert:
    - id: yuque-mcp
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: yuque
        transport: stdio
        command: '<项目目录>\runtime\node\node.exe'
        args: ['<项目目录>\src\index.js']
        failOnStartupError: true
```

工具在会话里显示为 `mcp__yuque__*`。

主要环境变量：`YUQUE_COOKIE` / `YUQUE_COOKIE_FILE`（手动兜底）、`YUQUE_BASE_URL`（私有部署）、`YUQUE_ALLOW_WRITE`（写入开关，默认开启）、`YUQUE_CONFIRM_TTL_MS`、`YUQUE_CONFIRM_PREVIEW_CHARS`、`YUQUE_TIMEOUT_MS`、`YUQUE_MAX_DOC_CHARS`。

## 八、安全与风险

- Cookie 等价于登录态：解密后的 Cookie 只在进程内存使用、不上传；读取时会把桌面端 `Cookies` 数据库（含 `-wal/-shm`）临时复制到系统临时目录，关闭后清理；诊断输出会脱敏。
- 权限即账号权限：能看到什么完全取决于网页版可见范围，不存在越权读取。
- 内部接口不是公开契约：语雀改版可能失效，属于已知维护成本。
- 建议：只在受信任的本机使用；不要把 Cookie 写进日志或提交到仓库。

## 九、已知限制

1. 仅 Windows 支持自动解密；macOS/Linux 需手动提供 Cookie。
2. 只覆盖知识库、文档、目录、搜索；附件、评论、成员与权限管理不支持。
3. 大知识库（数百篇）列文档需分页，目录树一次性返回可能较长。
4. 站内搜索命中数上限由语雀侧控制，`totalHits` 仅供参考。

## 十、演进方向

- 增加文档级缓存与 ETag，减少重复拉取；
- 支持 TOC 节点移动/排序（把文档挂到指定父节点）；
- 暴露 MCP resources（把知识库映射为可寻址资源）；
- 多账号 profile 切换（不同桌面端用户目录）。
