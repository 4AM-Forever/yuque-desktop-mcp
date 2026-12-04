# 语雀桌面端 MCP（免 Token / 免会员）

复用**语雀 PC 桌面端已登录会话**的 MCP Server：不用申请 API Token，不用超级会员，直接读写你语雀里的知识库、文档和搜索。

- **认证**：读取桌面端 `_yuque_session`（DPAPI + AES-256-GCM 自动解密）
- **权限**：与网页版登录账号一致，能看到的才能读到
- **能力**：读取知识库、文档、目录，支持全文搜索、Markdown 正文、新建 / 更新文档
- **写入需确认**：两阶段协议，AI 必须先给出预览，用户明确确认后才真正写入

> 官方 `yuque-mcp` 需要 API Token（超级会员权益）；客户端「MCP / CLI 接入指南」走内部 `utoo-proxy`，公开账号没有入口。本仓库直接复用桌面端登录态，绕开这两者。

> **不想装环境？** 直接下载 Windows 便携版：[yuque-desktop-mcp-v1.0.0-win-x64.zip](https://github.com/4AM-Forever/yuque-desktop-mcp/releases/download/v1.0.0/yuque-desktop-mcp-v1.0.0-win-x64.zip)（约 38 MB，已内置 Node 运行时，解压后运行 `setup.cmd`）。

---

## 快速开始

要求：

- Windows（自动解密依赖 DPAPI；macOS / Linux 用手动 Cookie，见 FAQ）
- 语雀**桌面端**已安装并登录（网页版登录不算）
- 不需要预装 Node.js —— `setup.cmd` 会自动准备兼容运行时（Node ≥ 22.5）

两种方式任选：

**方式一：便携版（推荐，免装 Node）**

下载 [yuque-desktop-mcp-v1.0.0-win-x64.zip](https://github.com/4AM-Forever/yuque-desktop-mcp/releases/download/v1.0.0/yuque-desktop-mcp-v1.0.0-win-x64.zip)，解压后运行：

```powershell
.\setup.cmd
```

**方式二：从源码**

```powershell
git clone https://github.com/4AM-Forever/yuque-desktop-mcp.git
cd yuque-desktop-mcp
.\setup.cmd
```

`setup.cmd` 会依次完成：

1. 定位兼容的 Node；没有就下载便携版到 `runtime\node`
2. 安装依赖
3. 生成当前机器可用的 `mcp-config.json`
4. 读取语雀登录态自检

首次运行需要联网（Node 约 30 MB + 依赖约 14 MB）。常用参数：

| 参数 | 作用 |
| --- | --- |
| `-Portable` | 生成可整体拷走的便携运行时 |
| `-DownloadNode` | 忽略本机 Node，强制下载官方版 |
| `-NoDownload` | 离线：找不到兼容 Node 就报错 |
| `-SkipCheck` | 跳过登录态自检 |
| `-Force` | 强制重装依赖 |

手动方式（已有 Node ≥ 22.5）：

```powershell
npm install
.\bin\yuque-cli.cmd check
```

`check` 能打印账号、凭据来源和知识库数量，就说明打通了。

## 接入 MCP 客户端

`setup.cmd` 生成的 `mcp-config.json` 可直接粘贴：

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

> `command` 不要写 `"node"`：PATH 里的 Node 可能是 14/16，会启动失败。

| 客户端 | 配置位置 | 顶层键 |
| --- | --- | --- |
| Claude Desktop | `%APPDATA%\Claude\claude_desktop_config.json` | `mcpServers` |
| Cursor | `~/.cursor/mcp.json` 或 Settings → MCP | `mcpServers` |
| VS Code / Copilot | `.vscode/mcp.json` | `servers` |
| Codex | `~/.codex/config.toml` | `[mcp_servers.yuque]` |
| CodeBuddy | `~/.codebuddy/mcp.json` | `mcpServers` |
| Qoder | `~/.qoder/shared_client/mcp.json` | `mcpServers` |
| ZCode | `~/.zcode/cli/config.json` | `mcp.servers` |
| Trae | 设置 → MCP | 以界面为准 |
| DeepSeek Harness | `dsh-bundle/` | bundle patch |

路径以各工具版本为准。判断标准：**宿主读 MCP 配置就直接粘，只有认插件 / bundle 的才需要适配层**。

### DSH 为什么需要 bundle

DSH 支持 MCP，但扩展单位是插件 / bundle，不读取通用 `mcpServers` JSON。`@deepseek-ai/dsh-mcp-client` 负责连接，每个服务还需要一个 configuration-only bundle 声明 `serverName / transport / command / args / env`，才能在插件管理器里安装、启停、显示说明。

`dsh-bundle/` 只是 DSH 适配器，不含语雀逻辑；语雀 MCP 本体仍是 `src/`。安装：把 `<项目目录>/dsh-bundle` 以 link 方式加入 `desktop` profile，并把 `cordis.patch.yml` 里的 `command` / `args` 换成 `mcp-config.json` 中的两个值。

- 写入默认开启两阶段确认；如需完全禁用，把 `cordis.patch.yml` 里的 `YUQUE_ALLOW_WRITE` 改成 `'0'`。

## 工具

| 工具 | 作用 |
| --- | --- |
| `yuque_whoami` | 账号、会员状态、知识库数量，验证登录态 |
| `yuque_list_books` | 列出知识库，返回 `book_id` |
| `yuque_list_docs` | 列出某知识库的文档（id / slug / 链接 / 更新时间） |
| `yuque_get_doc` | 读取文档 Markdown；支持 slug、doc id 或文档链接 |
| `yuque_get_toc` | 读取知识库目录树 |
| `yuque_search` | 站内全文搜索 |
| `yuque_list_recent` | 最近更新 / 最近阅读 |
| `yuque_create_doc` | 新建文档（两阶段确认，自动加入知识库目录） |
| `yuque_update_doc` | 更新标题 / 正文（两阶段确认，仅 `Doc + markdown`；整篇覆盖） |
| `yuque_append_doc` | 追加 / 插入内容：默认文末，传 `anchor` 可插入指定段落前/后；只写新增片段，已有内容原样保留（两阶段确认） |
| `yuque_replace_doc` | 替换整篇 Doc（`markdown` / `lake`，两阶段确认） |
| `yuque_update_sheet` | 更新 Sheet 表格：单元格 / 区域 / 整表（两阶段确认） |
| `yuque_list_table_records` | 读取 Table 数据表的字段和记录 |
| `yuque_update_table` | 追加记录 / 整表替换（两阶段确认） |
| `yuque_move_doc` | 移动文档：同库跨层级 / 跨知识库 / 带子文档（两阶段确认） |
| `yuque_upload_attachment` | 上传本机附件到语雀附件库（`.docx` / `.xlsx` / `.pdf` / 图片，两阶段确认） |

### 写入确认（两阶段）

写入默认开启，但**不会在第一次调用时执行**：

1. 智能体调用写入工具（不带 `confirmation_id`）→ 只返回预览和一次性 `confirmation_id`，不写入。
2. 智能体必须把预览展示给您，并等待您明确确认。
3. 您确认后，智能体带 `confirmation_id` 再次调用 → 才真正写入。

令牌 10 分钟有效、一次性、与本次参数绑定；修改标题 / 正文 / 目标后令牌失效，必须重新预览确认。

### 只追加，不重建

用户只要求“追加/插入”时，用 `yuque_append_doc`，不要先读全文再用 `yuque_update_doc` 回写：

- 不传 `anchor`：新内容接在文末；
- 传 `anchor`（文档里已有的一段原文）：新内容插到该段落之后（`position=before` 则之前）；
- 插入是字符串拼接：锚点以外的内容逐字节保留，lake 文档的颜色、字号、背景、行距不会被重排。

`yuque_update_doc` / `yuque_replace_doc` 会按 Markdown 重新渲染整篇文档；如果检测到新正文里包含原文全文（典型的“整篇回写当追加”），会直接拒绝并提示改用 `yuque_append_doc`。

语雀自带历史版本，**不需要**在本地备份正文；MCP 也不会写本地备份文件。

如需完全禁用写入：设置 `YUQUE_ALLOW_WRITE=0`。

### 文档类型支持

写入前会先读取文档的 `type` / `format` / `origin_format`，再决定是否允许写入：

| 类型 / 格式 | 读取 | 写入 |
| --- | --- | --- |
| `Doc` + `markdown` | ✅ | ✅ 追加 / 替换 |
| `Doc` + `lake`（富文本） | ✅ | ✅ 追加 / 替换（Markdown → Lake） |
| `Sheet` + `lakesheet`（Excel 型表格） | ✅ | ✅ 单元格 / 区域 / 整表 |
| `Table` + `laketable`（数据表） | ✅ 字段 + 记录 | ✅ 追加记录 / 整表替换 |
| `Board` / `Mind` | 视接口支持 | ❌ 暂不支持 |
| 上传的 `.docx` / `.xlsx` | ✅ | ✅ 上传到附件库（不会自动插入文档） |

写入统一走两阶段确认；写前记录文档格式与内容指纹，预览后文档若被修改，令牌会失效。`Table` 的写入要求文档类型是原生 `Table`（不是标题叫 Table 的普通 Doc）。

> 语雀不保留“源附件”：`.docx` / `.xlsx` 导入后会解析并转成在线文档（Doc / Sheet / Table）。`yuque_upload_attachment` 只负责把文件上传到附件库并返回 filekey / URL，不会自动导入或插入文档。

> 新建文档时，MCP 会在创建成功后调用 `/api/catalog_nodes` 的 `insert` 动作，把文档挂到知识库目录；如果挂载失败，文档本身仍然创建成功，结果里会提示手动拖入目录。

> `yuque_create_doc` 支持 `parent`：传父文档 slug / id 或 TOC 节点 uuid，新文档会挂到该父节点下级；省略则挂目录根部。父节点必须已经在目录中。

> `yuque_move_doc` 支持同库跨层级、跨知识库、带子文档整棵移动；`target` 省略表示目标知识库根目录；会检测循环并拒绝非法移动，移动同样需要二次确认。

## 更新

便携版目录里双击 `update.cmd`：

- 检查 GitHub 最新 Release；
- 有新版本会询问 `Y/N`，确认后只覆盖 `src\`、`bin\`、`docs\`、`setup.*`、`package*.json` 等应用文件；
- **保留** `runtime\`、`node_modules\`、`mcp-config.json`，不需要重新下载完整便携包；
- 更新完成后会重新生成配置，重启 MCP 客户端即可。

命令行可用：

```powershell
.\update.cmd -CheckOnly   # 只检查，不更新
.\update.cmd -Force       # 强制重新应用最新 Release
```

> 如果某个版本包含依赖变更，仍建议下载完整便携包。

## 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `YUQUE_COOKIE` | 空 | 直接传 Cookie（优先级最高，跨平台兜底） |
| `YUQUE_COOKIE_FILE` | 空 | 从文件读 Cookie |
| `YUQUE_USER_DATA_DIR` | 自动探测 | 桌面端 profile 目录（含 `Local State`） |
| `YUQUE_BASE_URL` | `https://www.yuque.com` | 私有部署改成自己的域名 |
| `YUQUE_ALLOW_WRITE` | 开启 | 设为 `0` 完全禁用写入 |
| `YUQUE_CONFIRM_TTL_MS` | `600000` | 写入确认令牌有效期（毫秒） |
| `YUQUE_CONFIRM_PREVIEW_CHARS` | `1200` | 预览中展示的正文字符数 |
| `YUQUE_TIMEOUT_MS` | `20000` | 单次请求超时 |
| `YUQUE_MAX_DOC_CHARS` | `200000` | 单篇文档返回上限 |

## 原理与安全

原理：

- 桌面端是 Electron，登录态在 `%APPDATA%\yuque-desktop\Network\Cookies`
- `_yuque_session` 由 Chromium `v10` 方案加密：DPAPI 保管的 AES-256-GCM 密钥 + 密文
- 启动时读 `Local State` → DPAPI 解密钥 → 解密 Cookie → 调语雀网页内部 API
- 不经过开放平台 Token，能读到的范围与网页版账号一致；接口明细见 [`docs/architecture.md`](docs/architecture.md)

安全：

- 解密后的 Cookie 只在进程内存使用，不上传；读取时会把桌面端 Cookies 数据库临时复制到系统临时目录并清理
- `_yuque_session` 等价于登录态，不要把它写进日志或发给别人
- 写入默认开启，但每次写入都需要用户在对话中明确确认；本项目没有实现删除
- 桌面端退出登录后，重新登录即可，下次启动自动读到新会话

## 常见问题

**401 / 登录态失效**：确认桌面端仍登录，再跑 `.\bin\yuque-cli.cmd check`。Cookie 一般能维持数周。

**v20 / App-Bound 加密**：自动解密失效时，浏览器登录语雀 → F12 → Network → 复制 Cookie，设置 `YUQUE_COOKIE`。

**macOS / Linux / 没装桌面端**：同样手动复制 Cookie，用 `YUQUE_COOKIE` 或 `YUQUE_COOKIE_FILE`；接口逻辑一致。

**企业私有部署**：设置 `YUQUE_BASE_URL`，Cookie 也要用该域名下的会话。

**做不到的**：团队空间管理、附件上传、评论、权限管理 —— 这些只有开放平台 Token 才有。

## 换一台电脑 / 分发

源机器：

```powershell
.\setup.cmd -Portable
```

把整个目录（至少 `src\`、`bin\`、`runtime\`、`node_modules\`、`package.json`）拷走。目标机器解压后：

```powershell
.\setup.cmd -SkipCheck
```

它会复用 `runtime\node`，补装缺失依赖，并按新路径重新生成 `mcp-config.json`。

- 目标机器不需要装 Node.js
- Cookie 与机器绑定（DPAPI），不用带凭据；在新机器登录桌面端即可
- `runtime\` 不进仓库，分发时单独打包

## 目录与调试

```
src/            MCP 本体（index / server / yuque / auth / config / cli）
bin/            MCP 与 CLI 启动器（自动定位兼容 Node）
runtime/        setup.cmd -Portable 生成的便携 Node（不进仓库）
dsh-bundle/     DSH 适配器（不含语雀逻辑）
setup.cmd       一键安装入口
setup.ps1       安装逻辑
update.cmd      双击检查更新（只覆盖应用文件）
update.ps1      增量更新逻辑
mcp-config.json 按当前机器生成（不进仓库）
test/smoke.js   端到端冒烟测试
```

```powershell
.\bin\yuque-cli.cmd check
.\bin\yuque-cli.cmd books
.\bin\yuque-cli.cmd docs <book_id>
.\bin\yuque-cli.cmd doc <book_id> <slug>
.\bin\yuque-cli.cmd search 工作
```
