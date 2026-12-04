import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { config } from "./config.js";
import { YuqueClient, YuqueApiError } from "./yuque.js";
import { YuqueAuthError, getSession } from "./auth.js";
import { markdownToLake, appendMarkdownToLake, markdownToLakeBlocks } from "./lake.js";
import { insertBlocksIntoLake, insertMarkdownAtAnchor, looksLikeFullRewrite } from "./anchor.js";
import { decodeSheetBody, encodeSheetBody, setCells, replaceSheetData, getCellValue } from "./sheet.js";
import { parseTableDoc, mapRows, parseRecord, recordToObject, summarizeColumns } from "./table.js";
import {
  issueWriteConfirmation,
  consumeWriteConfirmation,
  describeConfirmationFailure,
  formatConfirmationRequest,
} from "./confirm.js";

const client = new YuqueClient();

const asText = (text) => ({ content: [{ type: "text", text }] });
const asError = (text) => ({ content: [{ type: "text", text }], isError: true });

function formatDate(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(
    date.getMinutes(),
  )}`;
}

function describeBook(book) {
  const docs = book.items_count === undefined ? "?" : book.items_count;
  return `${book.id}\t${book.name}\t${docs} docs\t${book.slug}\ttype=${book.type || "Book"}`;
}

function truncateDoc(text) {
  if (text.length <= config.maxDocChars) return text;
  return `${text.slice(0, config.maxDocChars)}\n\n…（内容过长已截断，共 ${text.length} 字符；可用 YUQUE_MAX_DOC_CHARS 调整上限）`;
}

function writeDisabled() {
  return asError(
    [
      "写入能力已被禁用（YUQUE_ALLOW_WRITE=0）。",
      "如需写入，删除该环境变量或设为 1。",
      "注意：即使开启写入，每次写入也需要用户在对话中明确确认，AI 不能自行确认。",
    ].join("\n"),
  );
}

function docTypeOf(record) {
  return record?.type || "Doc";
}

function docFormatOf(record) {
  return record?.format || record?.origin_format || "unknown";
}

/**
 * Only text documents stored as markdown can be updated safely.
 * Writing markdown into a lake document produces an inconsistent
 * body/content pair and breaks Yuque's editor save path.
 */
function writableDocError(record) {
  const type = docTypeOf(record);
  const format = docFormatOf(record);
  const origin = record?.origin_format || "unknown";

  if (type !== "Doc") {
    return [
      `写入已取消：该资源类型是 ${type}，不是文本文档（Doc）。`,
      "当前 MCP 只支持更新 Doc 类型；表格、画板、思维导图等请用网页端编辑。",
    ].join("\n");
  }

  if (format !== "markdown") {
    return [
      `写入已取消：该文档格式是 ${format}（origin_format=${origin}），当前 MCP 只能安全更新 markdown 文档。`,
      "直接写 lake 富文本会破坏语雀的保存格式，因此这里主动拒绝。",
      "请用语雀网页端编辑，或新建 Markdown 文档后再用 MCP 更新。",
    ].join("\n");
  }

  return null;
}

function tocWouldCycle(nodes, sourceUuid, targetUuid) {
  const byUuid = new Map(nodes.map((node) => [node.uuid, node]));
  let cursor = byUuid.get(targetUuid);
  const seen = new Set();
  while (cursor && !seen.has(cursor.uuid)) {
    seen.add(cursor.uuid);
    if (cursor.uuid === sourceUuid) return true;
    cursor = cursor.parent_uuid ? byUuid.get(cursor.parent_uuid) : null;
  }
  return false;
}

function hashText(text) {
  return crypto.createHash("sha256").update(String(text ?? "")).digest("hex");
}

function appendBodyError(baseText, incoming) {
  if (!looksLikeFullRewrite(baseText, incoming)) return null;
  return [
    "追加已取消：传入的 body 看起来包含了文档原有全文。",
    "追加工具只接收新增片段；把旧内容一起传进来会导致重复，并让整篇文档按 Markdown 重排。",
    "请只传新增内容；如果要插到中间，传 anchor=\"原文片段\" 定位插入点。",
  ].join("\n");
}

function fullRewriteGuard(existing, next) {
  if (!looksLikeFullRewrite(existing, next)) return null;
  return [
    "写入已取消：新正文包含了文档原有全文，看起来是在用整篇覆盖实现追加/插入。",
    "整篇覆盖会按 Markdown 重新渲染，lake 文档原有的颜色、字号、背景等格式会被改写。",
    "请改用 yuque_append_doc（可传 anchor 指定插入段落，其余内容逐字节保留）。",
  ].join("\n");
}

function docKindError(record, expected) {
  const type = docTypeOf(record);
  if (type !== expected) return `该资源类型是 ${type}，当前工具只支持 ${expected}。`;
  return null;
}

function docFormatIn(record, allowed) {
  const format = docFormatOf(record);
  if (!allowed.includes(format)) {
    return `该文档格式是 ${format}（origin_format=${record?.origin_format || "unknown"}），当前工具只支持 ${allowed.join(
      " / ",
    )}。`;
  }
  return null;
}

function errorText(error) {
  if (error instanceof YuqueAuthError) return error.message;
  if (error instanceof YuqueApiError) return `${error.message}${error.body ? `\n${error.body}` : ""}`;
  return `发生错误：${error?.message || String(error)}`;
}

export function createServer() {
  const server = new McpServer(
    { name: "yuque-desktop", version: config.version },
    {
      instructions:
        "通过语雀桌面端已登录的会话访问语雀（无需 API Token / 会员）。先用 yuque_list_books 找到 book_id，再用 yuque_list_docs / yuque_get_doc 阅读内容。写入工具是两阶段的：首次调用只返回预览和 confirmation_id，不会写入；必须把预览交给用户确认，用户明确确认后才能带 confirmation_id 再次调用。禁止自动确认。只要求追加或插入内容时，必须用 yuque_append_doc（可带 anchor 插入到指定段落前/后）；禁止先读全文再用 yuque_update_doc 回写，那会按 Markdown 重排整篇文档、破坏原有格式。语雀自带历史版本，不需要在本地备份正文。",
    },
  );

  server.registerTool(
    "yuque_whoami",
    {
      title: "当前语雀账号",
      description: "查看当前登录的语雀账号、会员状态、知识库数量，并验证登录态是否有效。",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async () => {
      try {
        const me = await client.whoami();
        const session = await getSession();
        return asText(
          [
            `账号：${me.name}（${me.login}）`,
            `主页：${config.baseUrl}/${me.login}`,
            `会员：${me.memberLevelName || "无"}${me.isPaid ? "" : "（未付费）"}`,
            `知识库：${me.books_count ?? "?"} 个 · 关注者：${me.followers_count ?? 0}`,
            `凭据来源：${session.source}`,
          ].join("\n"),
        );
      } catch (error) {
        return asError(errorText(error));
      }
    },
  );

  server.registerTool(
    "yuque_list_books",
    {
      title: "列出知识库",
      description: "列出当前账号可见的全部知识库（含 id、名称、文档数、slug）。返回的 id 就是其他工具需要的 book_id。",
      inputSchema: {
        limit: z.number().int().min(1).max(100).default(50).describe("最多返回多少个知识库"),
        offset: z.number().int().min(0).default(0).describe("分页偏移"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ limit, offset }) => {
      try {
        const books = await client.listBooks({ limit, offset });
        if (books.length === 0) return asText("没有找到知识库。");
        return asText(
          [`共 ${books.length} 个知识库（id / 名称 / 文档数 / slug / 类型）：`, ...books.map(describeBook)].join("\n"),
        );
      } catch (error) {
        return asError(errorText(error));
      }
    },
  );

  server.registerTool(
    "yuque_list_docs",
    {
      title: "列出知识库中的文档",
      description: "列出某个知识库（book_id）里的文档，返回文档 id、标题、slug、链接和更新时间。",
      inputSchema: {
        book_id: z.number().int().describe("知识库 id，来自 yuque_list_books"),
        limit: z.number().int().min(1).max(100).default(50),
        offset: z.number().int().min(0).default(0),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ book_id, limit, offset }) => {
      try {
        const docs = await client.listDocs(book_id, { limit, offset });
        if (docs.length === 0) return asText(`知识库 ${book_id} 中没有文档（或 offset 超出范围）。`);
        const lines = docs.map((doc) => {
          const path = doc.url ? `${config.baseUrl}${doc.url}` : "";
          return `${doc.id}\t${doc.slug}\t${formatDate(doc.updated_at || doc.content_updated_at)}\t${doc.title}${
            path ? `\n    ${path}` : ""
          }`;
        });
        return asText([`知识库 ${book_id} 的文档（id / slug / 更新时间 / 标题）：`, ...lines].join("\n"));
      } catch (error) {
        return asError(errorText(error));
      }
    },
  );

  server.registerTool(
    "yuque_get_doc",
    {
      title: "读取文档内容",
      description:
        "读取一篇语雀文档的 Markdown 正文与元信息。doc 可以是文档 slug 或文档 id；也可以直接传语雀文档链接。",
      inputSchema: {
        book_id: z.number().int().optional().describe("知识库 id；doc 传完整链接时可省略"),
        doc: z
          .union([z.string(), z.number()])
          .describe("文档 slug、文档 id，或形如 https://www.yuque.com/user/book/doc 的链接"),
        format: z
          .enum(["markdown", "lake"])
          .default("markdown")
          .describe("markdown：优先返回 Markdown 源文；lake：返回语雀富文本 HTML"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ book_id, doc, format }) => {
      try {
        const ref = String(doc).trim();

        // 传链接时直接按 URL 取 Markdown，不需要 book_id。
        if (/^https?:\/\//i.test(ref)) {
          const url = new URL(ref);
          if (!url.pathname.includes("/markdown")) {
            const markdown = await client.request(`${url.pathname.replace(/\/$/, "")}/markdown`, {
              query: { plain: "true", linebreak: "false" },
              expect: "text",
            });
            return asText([`链接：${ref}`, "", truncateDoc(markdown)].join("\n"));
          }
        }

        if (book_id === undefined) {
          return asError("按 slug/id 读取时请提供 book_id（可先用 yuque_list_books 查询）。");
        }

        if (format === "lake") {
          const { doc: record } = await client.getDoc(book_id, ref);
          const body = record.content || "";
          return asText(
            [
              `# ${record.title}`,
              `slug: ${record.slug} · 文档 id: ${record.id} · 更新: ${formatDate(record.content_updated_at)}`,
              `格式: ${docFormatOf(record)} · 类型: ${docTypeOf(record)}`,
              "",
              body ? truncateDoc(body) : "（该文档没有内容）",
            ].join("\n"),
          );
        }

        const { markdown, doc: record, docUrl } = await client.getDocMarkdown(book_id, ref);
        const title = record?.title || ref;
        const header = [
          `# ${title}`,
          `slug: ${record?.slug || ref} · 文档 id: ${record?.id || "?"} · 更新时间: ${formatDate(
            record?.content_updated_at || record?.updated_at,
          )}`,
          `格式: ${docFormatOf(record)} · 类型: ${docTypeOf(record)}`,
          docUrl ? `链接: ${config.baseUrl}${docUrl}` : "",
        ]
          .filter(Boolean)
          .join("\n");

        if (markdown) {
          return asText([header, "", truncateDoc(markdown)].join("\n"));
        }

        const body = record?.content || "";
        return asText(
          [
            header,
            "",
            "（未能取得 Markdown 源文，下面返回语雀富文本 HTML）",
            "",
            body ? truncateDoc(body) : "（该文档没有内容）",
          ].join("\n"),
        );
      } catch (error) {
        return asError(errorText(error));
      }
    },
  );

  server.registerTool(
    "yuque_get_toc",
    {
      title: "读取知识库目录",
      description:
        "读取知识库的目录树（标题层级、DOC/TITLE 节点 uuid、文档 id），便于按结构浏览；uuid 可作为 yuque_create_doc 的 parent 或 yuque_move_doc 的 target。",

      inputSchema: {
        book_id: z.number().int().describe("知识库 id"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ book_id }) => {
      try {
        const toc = await client.getToc(book_id);
        if (toc.length === 0) return asText(`知识库 ${book_id} 的目录为空。`);
        const lines = toc.map(
          (node) =>
            `${"  ".repeat(node.level || 0)}- [${node.type}] ${node.title} · uuid=${node.uuid}${
              node.doc_id ? ` · doc_id=${node.doc_id}` : ""
            }`,
        );
        return asText([`知识库 ${book_id} 的目录：`, ...lines].join("\n"));
      } catch (error) {
        return asError(errorText(error));
      }
    },
  );

  server.registerTool(
    "yuque_search",
    {
      title: "搜索语雀",
      description: "全文搜索文档或知识库（复用语雀站内搜索索引）。",
      inputSchema: {
        query: z.string().min(1).describe("搜索关键词"),
        type: z.enum(["doc", "book"]).default("doc"),
        limit: z.number().int().min(1).max(50).default(10),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ query, type, limit }) => {
      try {
        const result = await client.search(query, { type, limit });
        const hits = result?.hits || [];
        if (hits.length === 0) return asText(`没有搜索到与「${query}」相关的${type === "doc" ? "文档" : "知识库"}。`);
        const lines = hits.map((hit) => {
          const url = hit.url ? `${config.baseUrl}${hit.url}` : "";
          const meta = [hit.book_name && `知识库: ${hit.book_name}`, hit.group_name && `空间: ${hit.group_name}`]
            .filter(Boolean)
            .join(" · ");
          const abstract = String(hit.abstract || "")
            .replace(/<[^>]+>/g, "")
            .trim();
          return [
            `- ${hit.title}${meta ? `（${meta}）` : ""}`,
            url ? `  ${url}` : "",
            abstract ? `  ${abstract.slice(0, 160)}` : "",
          ]
            .filter(Boolean)
            .join("\n");
        });
        return asText([`搜索「${query}」，返回 ${hits.length} 条（总命中 ${result?.totalHits ?? "?"}）：`, ...lines].join("\n"));
      } catch (error) {
        return asError(errorText(error));
      }
    },
  );

  server.registerTool(
    "yuque_list_recent",
    {
      title: "最近更新的文档",
      description: "列出当前账号最近更新（或最近阅读）的文档。",
      inputSchema: {
        limit: z.number().int().min(1).max(50).default(20),
        scope: z.enum(["recent_updated", "recent_read"]).default("recent_updated"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ limit, scope }) => {
      try {
        const docs = await client.listRecentDocs({ limit, type: scope });
        if (docs.length === 0) return asText("没有最近文档。");
        const lines = docs.map(
          (doc) =>
            `${doc.id}\tbook_id=${doc.book_id}\t${formatDate(doc.updated_at || doc.content_updated_at)}\t${doc.title}`,
        );
        return asText([`最近${scope === "recent_read" ? "阅读" : "更新"}的文档：`, ...lines].join("\n"));
      } catch (error) {
        return asError(errorText(error));
      }
    },
  );

  server.registerTool(
    "yuque_create_doc",
    {
      title: "新建文档（两阶段确认）",
      description:
        "两阶段写入：首次调用（不带 confirmation_id）只返回预览和 confirmation_id，不会写入；必须把预览交给用户确认，用户明确确认后才能带 confirmation_id 再次调用。禁止自动确认。仅支持 Doc 类型；创建后会自动加入知识库目录，可用 parent 指定父文档/父节点；若语雀保存为 lake 格式，后续更新会被拒绝。",
      inputSchema: {
        book_id: z.number().int().describe("目标知识库 id"),
        title: z.string().min(1).describe("文档标题"),
        body: z.string().describe("Markdown 正文"),
        slug: z.string().optional().describe("自定义 slug（可选）"),
        parent: z
          .string()
          .optional()
          .describe("父文档 slug/id 或 TOC 节点 uuid；省略则挂到知识库目录根部。父节点必须已在目录中。"),
        confirmation_id: z
          .string()
          .optional()
          .describe("首次调用返回的确认令牌；仅在用户明确确认后传入"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (args) => {
      if (!config.allowWrite) return writeDisabled();

      const payload = {
        book_id: args.book_id,
        title: args.title,
        body: args.body,
        slug: args.slug ?? null,
        parent: args.parent ?? null,
      };

      if (!args.confirmation_id) {
        let parentNode = null;
        if (args.parent) {
          parentNode = await client.resolveTocNode(args.book_id, args.parent);
          if (!parentNode) {
            return asError(
              `父节点不在知识库目录中：${args.parent}。请先调用 yuque_get_toc 查看节点 uuid（DOC/TITLE 都有 uuid），再传 uuid；也可以直接传已在目录中的文档 slug/id。`,
            );
          }
        }
        const { token, expiresAt } = issueWriteConfirmation("create", payload);
        return asText(
          formatConfirmationRequest({
            actionLabel: "新建文档",
            target: `知识库 ${args.book_id}`,
            titleLine: args.title,
            body: args.body,
            token,
            expiresAt,
            extraLines: [
              ...(args.slug ? [`slug：${args.slug}`] : []),
              parentNode
                ? `挂载位置：父节点《${parentNode.title}》（${parentNode.uuid}）`
                : "挂载位置：知识库目录根部",
              "创建后会自动加入知识库目录（失败会提示手动处理）",
            ],
          }),
        );
      }

      const check = consumeWriteConfirmation(args.confirmation_id, "create", payload);
      if (!check.ok) {
        return asError(`写入未执行：${describeConfirmationFailure(check.reason)}`);
      }

      try {
        let parentNode = null;
        if (args.parent) {
          parentNode = await client.resolveTocNode(args.book_id, args.parent);
          if (!parentNode) {
            return asError(
              `父节点不在知识库目录中：${args.parent}。请先调用 yuque_get_toc 查看节点 uuid（DOC/TITLE 都有 uuid），再传 uuid；也可以直接传已在目录中的文档 slug/id。`,
            );
          }
        }

        const doc = await client.createDoc({ bookId: args.book_id, title: args.title, body: args.body, slug: args.slug });
        const format = doc?.format;
        const warning =
          format && format !== "markdown"
            ? `\n\n注意：语雀将该文档保存为 ${format} 格式，后续 MCP 不支持更新它；如需可写，请在语雀中新建 Markdown 文档。`
            : "";

        let tocLine = "";
        let tocWarning = "";
        try {
          const toc = await client.ensureDocInToc(args.book_id, doc, { parentUuid: parentNode?.uuid });
          tocLine = toc.attached
            ? `\n目录: 已加入${parentNode ? `（父节点: ${parentNode.title}）` : ""}${
                toc.node ? `（节点 ${toc.node.uuid}）` : ""
              }`
            : "";
          if (!toc.attached) {
            tocWarning = "\n\n注意：文档已创建，但未能自动加入知识库目录，请在语雀里手动拖入。";
          }
        } catch (error) {
          tocWarning = `\n\n注意：文档已创建，但自动加入目录失败：${errorText(error)}`;
        }

        return asText(
          `已创建文档《${doc.title}》\nid: ${doc.id}\nslug: ${doc.slug}${format ? `\nformat: ${format}` : ""}${tocLine}${warning}${tocWarning}`,
        );
      } catch (error) {
        return asError(errorText(error));
      }
    },
  );

  server.registerTool(
    "yuque_update_doc",
    {
      title: "更新文档（两阶段确认）",
      description:
        "两阶段写入：首次调用（不带 confirmation_id）只返回预览和 confirmation_id，不会写入；必须把预览交给用户确认，用户明确确认后才能带 confirmation_id 再次调用。禁止自动确认。仅支持 Doc + markdown；lake 富文本、表格、画板等会被拒绝。注意：本工具是整篇覆盖，会按 Markdown 重新渲染，可能改变原有格式；只要求追加/插入时请用 yuque_append_doc。",
      inputSchema: {
        book_id: z.number().int().describe("文档所在知识库 id"),
        doc: z.union([z.string(), z.number()]).describe("文档 slug 或 id"),
        title: z.string().optional().describe("新标题"),
        body: z.string().optional().describe("新的 Markdown 正文"),
        confirmation_id: z
          .string()
          .optional()
          .describe("首次调用返回的确认令牌；仅在用户明确确认后传入"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    async (args) => {
      if (!config.allowWrite) return writeDisabled();

      const payload = {
        book_id: args.book_id,
        doc: args.doc,
        title: args.title ?? null,
        body: args.body ?? null,
      };

      if (!args.confirmation_id) {
        try {
          const record = await client.getDocEdit(args.book_id, args.doc);
          const blocked = writableDocError(record);
          if (blocked) return asError(blocked);
          if (args.body !== undefined) {
            const guard = fullRewriteGuard(record.body || "", args.body);
            if (guard) return asError(guard);
          }
          const { token, expiresAt } = issueWriteConfirmation("update", payload);
          return asText(
            formatConfirmationRequest({
              actionLabel: "更新文档",
              target: `知识库 ${args.book_id} · 《${record.title}》（id=${record.id}，slug=${record.slug}）`,
              titleLine: args.title ? `改为《${args.title}》` : `保持《${record.title}》`,
              body: args.body ?? "",
              token,
              expiresAt,
              extraLines: [
                `格式: ${docFormatOf(record)} · 类型: ${docTypeOf(record)}`,
                ...(args.body === undefined ? ["正文：不修改"] : []),
              ],
            }),
          );
        } catch (error) {
          return asError(errorText(error));
        }
      }

      const check = consumeWriteConfirmation(args.confirmation_id, "update", payload);
      if (!check.ok) {
        return asError(`写入未执行：${describeConfirmationFailure(check.reason)}`);
      }

      try {
        const record = await client.getDocEdit(args.book_id, args.doc);
        const blocked = writableDocError(record);
        if (blocked) return asError(blocked);
        if (args.body !== undefined) {
          const guard = fullRewriteGuard(record.body || "", args.body);
          if (guard) return asError(guard);
        }
        const updated = await client.updateDoc(record.id, { title: args.title, body: args.body });
        return asText(`已更新文档《${updated.title}》\nid: ${updated.id}\nslug: ${updated.slug}`);
      } catch (error) {
        return asError(errorText(error));
      }
    },
  );

  server.registerTool(
    "yuque_append_doc",
    {
      title: "追加/插入文档内容（两阶段确认）",
      description:
        "在 Doc 文档中追加或插入 Markdown 内容。只写新增片段，绝不重建全文：不传 anchor 时追加到文末；传 anchor（文档中已有的一段原文）时插入到该段落之后（或之前），其余内容逐字节原样保留，不会重排已有格式。支持 format=markdown 和 format=lake；Sheet/Table 请用对应工具。语雀自带历史版本，不需要本地备份。两阶段写入：首次调用只返回预览和 confirmation_id，不会写入；用户明确确认后才能带 confirmation_id 再次调用。禁止自动确认。",
      inputSchema: {
        book_id: z.number().int().describe("文档所在知识库 id"),
        doc: z.union([z.string(), z.number()]).describe("文档 slug 或 id"),
        body: z.string().min(1).describe("要新增的 Markdown 片段；不要包含文档原有全文"),
        anchor: z
          .string()
          .optional()
          .describe("可选锚点：文档中已有的一段原文。提供后插入到它所在段落的前/后，只改这一处"),
        position: z.enum(["after", "before"]).default("after").describe("相对 anchor 的位置，默认之后"),
        confirmation_id: z.string().optional().describe("首次调用返回的确认令牌；仅在用户明确确认后传入"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (args) => {
      if (!config.allowWrite) return writeDisabled();
      const payload = {
        book_id: args.book_id,
        doc: args.doc,
        body: args.body,
        anchor: args.anchor ?? null,
        position: args.position ?? "after",
      };

      if (!args.confirmation_id) {
        try {
          const record = await client.getDocEdit(args.book_id, args.doc);
          const typeError = docKindError(record, "Doc");
          if (typeError) return asError(`${typeError}\n追加只支持 Doc；表格请用 yuque_update_sheet。`);
          const formatError = docFormatIn(record, ["markdown", "lake"]);
          if (formatError) return asError(formatError);
          const format = docFormatOf(record);
          const baseText = format === "markdown" ? record.body || "" : record.body_asl || record.body || "";

          const reuseError = appendBodyError(baseText, args.body);
          if (reuseError) return asError(reuseError);

          let locationLine = "文末";
          if (args.anchor) {
            const probe =
              format === "markdown"
                ? insertMarkdownAtAnchor(baseText, args.body, args.anchor, payload.position)
                : insertBlocksIntoLake(baseText, markdownToLakeBlocks(args.body), args.anchor, payload.position);
            if (probe.error) return asError(probe.error);
            locationLine = `锚点「${args.anchor}」${payload.position === "before" ? "之前" : "之后"}`;
          }

          const { token, expiresAt } = issueWriteConfirmation("append-doc", payload, {
            baseHash: hashText(baseText),
            format,
          });

          return asText(
            formatConfirmationRequest({
              actionLabel: `追加内容（${format}）`,
              target: `知识库 ${args.book_id} · 《${record.title}》（id=${record.id}）`,
              titleLine: `在${locationLine}写入 ${args.body.length} 字符`,
              body: args.body,
              token,
              expiresAt,
              extraLines: [`格式：${format} · 类型：${docTypeOf(record)}`, "预览后文档若被修改，本次令牌会失效"],
            }),
          );
        } catch (error) {
          return asError(errorText(error));
        }
      }

      const check = consumeWriteConfirmation(args.confirmation_id, "append-doc", payload);
      if (!check.ok) return asError(`写入未执行：${describeConfirmationFailure(check.reason)}`);

      try {
        const record = await client.getDocEdit(args.book_id, args.doc);
        const typeError = docKindError(record, "Doc");
        if (typeError) return asError(typeError);
        const formatError = docFormatIn(record, ["markdown", "lake"]);
        if (formatError) return asError(formatError);
        const format = docFormatOf(record);
        if (format !== check.meta.format) return asError("文档格式在预览后发生变化，请重新预览确认。");

        const baseText = format === "markdown" ? record.body || "" : record.body_asl || record.body || "";
        if (hashText(baseText) !== check.meta.baseHash) {
          return asError("文档在预览后发生变化，请重新预览确认。");
        }

        const reuseError = appendBodyError(baseText, args.body);
        if (reuseError) return asError(reuseError);

        let location = "文末";
        if (format === "markdown") {
          let nextBody;
          if (args.anchor) {
            const inserted = insertMarkdownAtAnchor(baseText, args.body, args.anchor, payload.position);
            if (inserted.error) return asError(inserted.error);
            nextBody = inserted.text;
            location = `锚点「${args.anchor}」${payload.position === "before" ? "之前" : "之后"}`;
          } else {
            nextBody = `${baseText.replace(/\s+$/, "")}\n\n${args.body}`;
          }
          await client.updateDoc(record.id, { body: nextBody });
        } else {
          let bodyAsl;
          if (args.anchor) {
            const inserted = insertBlocksIntoLake(baseText, markdownToLakeBlocks(args.body), args.anchor, payload.position);
            if (inserted.error) return asError(inserted.error);
            bodyAsl = inserted.html;
            location = `锚点「${args.anchor}」${payload.position === "before" ? "之前" : "之后"}`;
          } else {
            bodyAsl = appendMarkdownToLake(baseText, args.body);
          }
          await client.updateLakeDoc(record.id, {
            bodyAsl,
            draftVersion: record.draft_version,
          });
        }

        return asText(
          `已写入《${record.title}》\nid: ${record.id}\n格式: ${format}\n位置: ${location}\n新增字符: ${args.body.length}`,
        );
      } catch (error) {
        return asError(errorText(error));
      }
    },
  );

  server.registerTool(
    "yuque_replace_doc",
    {
      title: "替换文档内容（两阶段确认）",
      description:
        "用 Markdown 替换整篇 Doc 文档。支持 format=markdown 和 format=lake（自动转 Lake）。⚠️ 整篇替换会重新渲染：lake 文档原有的颜色、字号、背景、行距等富文本样式会丢失；只在用户明确要求整篇重写时使用，追加/插入请用 yuque_append_doc。两阶段写入：首次调用只返回预览和 confirmation_id，不会写入；用户明确确认后才能带 confirmation_id 再次调用。禁止自动确认。",
      inputSchema: {
        book_id: z.number().int().describe("文档所在知识库 id"),
        doc: z.union([z.string(), z.number()]).describe("文档 slug 或 id"),
        body: z.string().describe("新的 Markdown 全文"),
        confirmation_id: z.string().optional().describe("首次调用返回的确认令牌；仅在用户明确确认后传入"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    async (args) => {
      if (!config.allowWrite) return writeDisabled();
      const payload = { book_id: args.book_id, doc: args.doc, body: args.body };

      if (!args.confirmation_id) {
        try {
          const record = await client.getDocEdit(args.book_id, args.doc);
          const typeError = docKindError(record, "Doc");
          if (typeError) return asError(typeError);
          const formatError = docFormatIn(record, ["markdown", "lake"]);
          if (formatError) return asError(formatError);
          const format = docFormatOf(record);
          const baseText = format === "markdown" ? record.body || "" : record.body_asl || record.body || "";

          const guard = fullRewriteGuard(baseText, args.body);
          if (guard) return asError(guard);

          const { token, expiresAt } = issueWriteConfirmation("replace-doc", payload, {
            baseHash: hashText(baseText),
            format,
          });

          return asText(
            formatConfirmationRequest({
              actionLabel: `替换整篇文档（${format}）`,
              target: `知识库 ${args.book_id} · 《${record.title}》（id=${record.id}）`,
              titleLine: `将用 ${args.body.length} 字符替换整篇文档`,
              body: args.body,
              token,
              expiresAt,
              extraLines: [
                `格式：${format} · 类型：${docTypeOf(record)}`,
                "警告：这是整篇替换；语雀历史版本仍可恢复",
              ],
            }),
          );
        } catch (error) {
          return asError(errorText(error));
        }
      }

      const check = consumeWriteConfirmation(args.confirmation_id, "replace-doc", payload);
      if (!check.ok) return asError(`写入未执行：${describeConfirmationFailure(check.reason)}`);

      try {
        const record = await client.getDocEdit(args.book_id, args.doc);
        const typeError = docKindError(record, "Doc");
        if (typeError) return asError(typeError);
        const formatError = docFormatIn(record, ["markdown", "lake"]);
        if (formatError) return asError(formatError);
        const format = docFormatOf(record);
        if (format !== check.meta.format) return asError("文档格式在预览后发生变化，请重新预览确认。");

        const baseText = format === "markdown" ? record.body || "" : record.body_asl || record.body || "";
        if (hashText(baseText) !== check.meta.baseHash) {
          return asError("文档在预览后发生变化，请重新预览确认。");
        }

        const guard = fullRewriteGuard(baseText, args.body);
        if (guard) return asError(guard);

        if (format === "markdown") {
          await client.updateDoc(record.id, { body: args.body });
        } else {
          await client.updateLakeDoc(record.id, {
            bodyAsl: markdownToLake(args.body),
            draftVersion: record.draft_version,
          });
        }

        return asText(`已替换文档《${record.title}》\nid: ${record.id}\n格式: ${format}`);
      } catch (error) {
        return asError(errorText(error));
      }
    },
  );

  server.registerTool(
    "yuque_update_sheet",
    {
      title: "更新 Sheet 表格（两阶段确认）",
      description:
        "更新 type=Sheet / format=lakesheet 的表格。mode=cells 写指定区域；mode=replace 清空数据后写入二维数组。两阶段写入：首次调用只返回预览和 confirmation_id，不会写入；用户明确确认后才能带 confirmation_id 再次调用。禁止自动确认。",
      inputSchema: {
        book_id: z.number().int().describe("文档所在知识库 id"),
        doc: z.union([z.string(), z.number()]).describe("表格文档 slug 或 id"),
        sheet: z.union([z.string(), z.number()]).optional().describe("工作表名称或索引，默认第一个"),
        mode: z.enum(["cells", "replace"]).default("cells").describe("cells：写区域；replace：清空数据后写入"),
        range: z.string().default("A1").describe("起始区域，例如 A1 或 A1:C3"),
        values: z
          .array(z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])))
          .describe("二维数组，例如 [[\"A1\",\"B1\"],[\"A2\",\"B2\"]]"),
        confirmation_id: z.string().optional().describe("首次调用返回的确认令牌；仅在用户明确确认后传入"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    async (args) => {
      if (!config.allowWrite) return writeDisabled();
      const payload = {
        book_id: args.book_id,
        doc: args.doc,
        sheet: args.sheet ?? null,
        mode: args.mode,
        range: args.range,
        values: args.values,
      };

      if (!args.confirmation_id) {
        try {
          const record = await client.getDocEdit(args.book_id, args.doc);
          const typeError = docKindError(record, "Sheet");
          if (typeError) return asError(typeError);
          const formatError = docFormatIn(record, ["lakesheet"]);
          if (formatError) return asError(formatError);
          const body = record.body_draft || record.body || "";
          const { sheets } = decodeSheetBody(body);
          const clone = JSON.parse(JSON.stringify(sheets));
          const result =
            args.mode === "replace"
              ? replaceSheetData(clone, args.sheet, args.values)
              : setCells(clone, args.sheet, args.range, args.values);
          if (!result.changes.length) return asError("没有可写入的单元格。");

          const { token, expiresAt } = issueWriteConfirmation("update-sheet", payload, {
            baseHash: hashText(body),
            format: "lakesheet",
          });

          return asText(
            formatConfirmationRequest({
              actionLabel: args.mode === "replace" ? "替换表格数据（lakesheet）" : "更新表格单元格（lakesheet）",
              target: `知识库 ${args.book_id} · 《${record.title}》（id=${record.id}）`,
              titleLine: `工作表：${result.sheet} · 区域：${result.range}`,
              body: JSON.stringify(result.changes.slice(0, 30), null, 2),
              token,
              expiresAt,
              extraLines: [`格式：lakesheet · 类型：Sheet`, `变更单元格：${result.changes.length}`],
            }),
          );
        } catch (error) {
          return asError(errorText(error));
        }
      }

      const check = consumeWriteConfirmation(args.confirmation_id, "update-sheet", payload);
      if (!check.ok) return asError(`写入未执行：${describeConfirmationFailure(check.reason)}`);

      try {
        const record = await client.getDocEdit(args.book_id, args.doc);
        const typeError = docKindError(record, "Sheet");
        if (typeError) return asError(typeError);
        const formatError = docFormatIn(record, ["lakesheet"]);
        if (formatError) return asError(formatError);
        const body = record.body_draft || record.body || "";
        if (hashText(body) !== check.meta.baseHash) {
          return asError("表格在预览后发生变化，请重新预览确认。");
        }

        const { outer, sheets } = decodeSheetBody(body);
        const result =
          args.mode === "replace"
            ? replaceSheetData(sheets, args.sheet, args.values)
            : setCells(sheets, args.sheet, args.range, args.values);
        await client.updateSheetDoc(record.id, encodeSheetBody(outer, sheets));

        const after = await client.getDocEdit(args.book_id, args.doc);
        const { sheets: afterSheets } = decodeSheetBody(after.body_draft || after.body || "");
        const sheetAfter = afterSheets.find((item) => item.name === result.sheet) || afterSheets[0];
        const mismatches = result.changes.filter(
          (change) => String(getCellValue(sheetAfter, change.cell)) !== String(change.after),
        );
        if (mismatches.length) {
          return asError(`写入后校验失败：${mismatches.length} 个单元格未生效（${mismatches[0].cell}）。`);
        }

        return asText(
          `已更新表格《${record.title}》\nid: ${record.id}\n工作表: ${result.sheet}\n区域: ${result.range}\n变更单元格: ${result.changes.length}`,
        );
      } catch (error) {
        return asError(errorText(error));
      }
    },
  );

  server.registerTool(
    "yuque_upload_attachment",
    {
      title: "上传附件到语雀（两阶段确认）",
      description:
        "把本机文件上传到当前账号的语雀附件库（支持 .docx / .xlsx / .pdf / 图片等）。两阶段确认：首次调用只返回文件信息和 confirmation_id，不实际上传；用户明确确认后才上传。注意：只上传附件，不会自动插入文档。",
      inputSchema: {
        file_path: z.string().min(1).describe("本机文件的绝对路径"),
        confirmation_id: z.string().optional().describe("首次调用返回的确认令牌；仅在用户明确确认后传入"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (args) => {
      if (!config.allowWrite) return writeDisabled();
      const absolutePath = path.resolve(args.file_path);
      let stat;
      try {
        stat = fs.statSync(absolutePath);
      } catch {
        return asError(`文件不存在或不可读：${absolutePath}`);
      }
      if (!stat.isFile()) return asError(`不是一个文件：${absolutePath}`);

      const payload = { file_path: absolutePath };

      if (!args.confirmation_id) {
        const { token, expiresAt } = issueWriteConfirmation("upload-attachment", payload);
        return asText(
          formatConfirmationRequest({
            actionLabel: "上传附件",
            target: "当前账号的语雀附件库",
            titleLine: path.basename(absolutePath),
            body: `文件：${path.basename(absolutePath)}\n大小：${stat.size} 字节\n路径：${absolutePath}`,
            token,
            expiresAt,
            extraLines: ["只会上传到附件库，不会自动插入文档"],
          }),
        );
      }

      const check = consumeWriteConfirmation(args.confirmation_id, "upload-attachment", payload);
      if (!check.ok) return asError(`上传未执行：${describeConfirmationFailure(check.reason)}`);

      try {
        const result = await client.uploadAttach(absolutePath);
        return asText(
          `已上传附件：${result.file.name}\n大小：${result.file.size}\n${JSON.stringify(result.upload, null, 2)}`,
        );
      } catch (error) {
        return asError(errorText(error));
      }
    },
  );

  server.registerTool(
    "yuque_list_table_records",
    {
      title: "读取数据表记录",
      description: "读取 type=Table / format=laketable 数据表的字段和记录。",
      inputSchema: {
        book_id: z.number().int().describe("文档所在知识库 id"),
        doc: z.union([z.string(), z.number()]).describe("数据表文档 slug 或 id"),
        limit: z.number().int().min(1).max(200).default(50),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ book_id, doc, limit }) => {
      try {
        const record = await client.getDocEdit(book_id, doc);
        const typeError = docKindError(record, "Table");
        if (typeError) return asError(typeError);
        const formatError = docFormatIn(record, ["laketable"]);
        if (formatError) return asError(formatError);
        const table = parseTableDoc(record.body || "");
        const records = await client.listTableRecords(record.id, {
          sheetId: table.sheetId,
          viewId: table.viewId,
          limit,
        });
        const parsed = records.map((item) => recordToObject(parseRecord(item), table.columns));
        return asText(
          [
            `# ${record.title}`,
            `id: ${record.id} · sheetId: ${table.sheetId} · viewId: ${table.viewId}`,
            `字段: ${summarizeColumns(table.columns).join(" | ")}`,
            `记录数: ${parsed.length}`,
            JSON.stringify(parsed, null, 2),
          ].join("\n"),
        );
      } catch (error) {
        return asError(errorText(error));
      }
    },
  );

  server.registerTool(
    "yuque_update_table",
    {
      title: "更新数据表记录（两阶段确认）",
      description:
        "更新 type=Table / format=laketable 的数据表。mode=append 追加记录；mode=replace 删除现有记录后写入。rows 是对象数组，键可用字段名或字段 id。两阶段写入：首次调用只返回预览和 confirmation_id，不会写入；用户明确确认后才能带 confirmation_id 再次调用。禁止自动确认。",
      inputSchema: {
        book_id: z.number().int().describe("文档所在知识库 id"),
        doc: z.union([z.string(), z.number()]).describe("数据表文档 slug 或 id"),
        mode: z.enum(["append", "replace"]).default("append").describe("append：追加；replace：清空后写入"),
        rows: z
          .array(z.record(z.any()))
          .min(1)
          .describe('记录数组，例如 [{"文本":"内容","单选":"待开始"}]'),
        confirmation_id: z.string().optional().describe("首次调用返回的确认令牌；仅在用户明确确认后传入"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    async (args) => {
      if (!config.allowWrite) return writeDisabled();
      const payload = { book_id: args.book_id, doc: args.doc, mode: args.mode, rows: args.rows };

      if (!args.confirmation_id) {
        try {
          const record = await client.getDocEdit(args.book_id, args.doc);
          const typeError = docKindError(record, "Table");
          if (typeError) return asError(typeError);
          const formatError = docFormatIn(record, ["laketable"]);
          if (formatError) return asError(formatError);
          const table = parseTableDoc(record.body || "");
          mapRows(args.rows, table.columns);
          const existing = await client.listTableRecords(record.id, {
            sheetId: table.sheetId,
            viewId: table.viewId,
            limit: 200,
          });
          const baseHash = hashText(JSON.stringify(existing.map(parseRecord)));

          const { token, expiresAt } = issueWriteConfirmation("update-table", payload, {
            baseHash,
            sheetId: table.sheetId,
            viewId: table.viewId,
          });

          return asText(
            formatConfirmationRequest({
              actionLabel: args.mode === "replace" ? "替换数据表记录（laketable）" : "追加数据表记录（laketable）",
              target: `知识库 ${args.book_id} · 《${record.title}》（id=${record.id}）`,
              titleLine:
                args.mode === "replace"
                  ? `将删除 ${existing.length} 条现有记录，写入 ${args.rows.length} 条`
                  : `追加 ${args.rows.length} 条记录`,
              body: JSON.stringify(args.rows, null, 2),
              token,
              expiresAt,
              extraLines: [`字段：${summarizeColumns(table.columns).join(" | ")}`, `现有记录：${existing.length}`],
            }),
          );
        } catch (error) {
          return asError(errorText(error));
        }
      }

      const check = consumeWriteConfirmation(args.confirmation_id, "update-table", payload);
      if (!check.ok) return asError(`写入未执行：${describeConfirmationFailure(check.reason)}`);

      try {
        const record = await client.getDocEdit(args.book_id, args.doc);
        const typeError = docKindError(record, "Table");
        if (typeError) return asError(typeError);
        const formatError = docFormatIn(record, ["laketable"]);
        if (formatError) return asError(formatError);
        const table = parseTableDoc(record.body || "");
        const mapped = mapRows(args.rows, table.columns);
        const existing = await client.listTableRecords(record.id, {
          sheetId: table.sheetId,
          viewId: table.viewId,
          limit: 500,
        });

        let deleted = [];
        if (args.mode === "replace") {
          if (hashText(JSON.stringify(existing.map(parseRecord))) !== check.meta.baseHash) {
            return asError("数据表在预览后发生变化，请重新预览确认。");
          }
          deleted = existing;
          if (existing.length) {
            await client.deleteTableRecords(record.id, {
              sheetId: table.sheetId,
              ids: existing.map((item) => item.uuid),
            });
          }
        }

        let added;
        try {
          added = await client.addTableRecords(record.id, {
            sheetId: table.sheetId,
            viewId: table.viewId,
            rows: mapped,
          });
        } catch (error) {
          if (deleted.length) {
            try {
              await client.addTableRecords(record.id, {
                sheetId: table.sheetId,
                viewId: table.viewId,
                rows: deleted.map((item) => ({ data: parseRecord(item).data })),
              });
            } catch {
              // Best effort restore; the original error is returned below.
            }
          }
          throw error;
        }

        const after = await client.listTableRecords(record.id, {
          sheetId: table.sheetId,
          viewId: table.viewId,
          limit: 500,
        });
        const addedIds = new Set(added.map((item) => item.uuid));
        const verified = added.every((item) => after.some((candidate) => candidate.uuid === item.uuid));
        if (!verified) return asError("写入后校验失败：新增记录未出现在数据表列表中。");

        return asText(
          `已${args.mode === "replace" ? "替换" : "追加"}数据表记录\n文档: 《${record.title}》\nid: ${record.id}\n新增: ${added.length}\n当前记录: ${after.length}`,
        );
      } catch (error) {
        return asError(errorText(error));
      }
    },
  );

  server.registerTool(
    "yuque_move_doc",
    {
      title: "移动文档（两阶段确认）",
      description:
        "把文档（及可选子文档）移动到同一知识库的其他层级，或其他知识库。target 为父文档 slug/id 或 TOC 节点 uuid；省略则移动到目标知识库根目录。移动同样需要两阶段确认：首次只返回预览和 confirmation_id，用户明确确认后才执行。",
      inputSchema: {
        book_id: z.number().int().describe("源知识库 id"),
        doc: z.union([z.string(), z.number()]).describe("源文档 slug 或 id"),
        target_book_id: z.number().int().optional().describe("目标知识库 id；省略则同库移动"),
        target: z
          .union([z.string(), z.number()])
          .optional()
          .describe("目标父文档 slug/id 或 TOC 节点 uuid；省略则目标库根目录"),
        with_children: z.boolean().default(true).describe("是否连同子文档整棵移动，默认 true"),
        confirmation_id: z.string().optional().describe("首次调用返回的确认令牌；仅在用户明确确认后传入"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    async (args) => {
      if (!config.allowWrite) return writeDisabled();
      const sourceBookId = args.book_id;
      const targetBookId = args.target_book_id ?? sourceBookId;
      const payload = {
        book_id: sourceBookId,
        doc: args.doc,
        target_book_id: targetBookId,
        target: args.target ?? null,
        with_children: args.with_children,
      };

      const resolve = async () => {
        const record = await client.getDocEdit(sourceBookId, args.doc);
        const sourceNodes = await client.listTocNodes(sourceBookId);
        const sourceNode = sourceNodes.find((node) => Number(node.doc_id) === Number(record.id));
        if (!sourceNode) {
          throw new Error("源文档不在知识库目录中，无法移动；请先把文档加入目录。");
        }

        let targetNode = null;
        if (args.target) {
          targetNode = await client.resolveTocNode(targetBookId, args.target);
          if (!targetNode) {
            throw new Error(`目标父节点不在目标知识库目录中：${args.target}。请先调用 yuque_get_toc 查看 TOC 节点 uuid（DOC/TITLE 都有 uuid）。`);
          }
        }
        if (
          targetNode &&
          targetBookId === sourceBookId &&
          tocWouldCycle(sourceNodes, sourceNode.uuid, targetNode.uuid)
        ) {
          throw new Error("不能把文档移动到它自己或它的子文档下面（会形成循环）。");
        }

        return { record, sourceNode, targetNode };
      };

      if (!args.confirmation_id) {
        try {
          const { record, sourceNode, targetNode } = await resolve();
          const sourceBook = await client.getBook(sourceBookId);
          const targetBook = targetBookId === sourceBookId ? sourceBook : await client.getBook(targetBookId);
          const targetLabel = targetNode ? `《${targetNode.title}》` : "根目录";
          const { token, expiresAt } = issueWriteConfirmation("move-doc", payload, {
            sourceNodeUuid: sourceNode.uuid,
            sourceParentUuid: sourceNode.parent_uuid || "",
            targetNodeUuid: targetNode?.uuid || "",
            sourceBookId,
            targetBookId,
          });

          return asText(
            formatConfirmationRequest({
              actionLabel: targetBookId === sourceBookId ? "移动文档（同库）" : "移动文档（跨知识库）",
              target: `《${record.title}》\n源知识库：${sourceBook?.name || sourceBookId}\n目标知识库：${targetBook?.name || targetBookId}\n目标位置：${targetLabel}`,
              titleLine: args.with_children ? "移动整棵子树（含子文档）" : "仅移动当前文档",
              body: `文档 id: ${record.id}\n源目录节点: ${sourceNode.uuid}\n目标父节点: ${targetNode?.uuid || "（根目录）"}`,
              token,
              expiresAt,
              extraLines: ["移动会改变文档在目录中的位置；跨库会改变文档归属知识库"],
            }),
          );
        } catch (error) {
          return asError(errorText(error));
        }
      }

      const check = consumeWriteConfirmation(args.confirmation_id, "move-doc", payload);
      if (!check.ok) return asError(`移动未执行：${describeConfirmationFailure(check.reason)}`);

      try {
        const { record, sourceNode, targetNode } = await resolve();
        const meta = check.meta || {};
        if (
          meta.sourceNodeUuid !== sourceNode.uuid ||
          (meta.sourceParentUuid || "") !== (sourceNode.parent_uuid || "") ||
          (meta.targetNodeUuid || "") !== (targetNode?.uuid || "") ||
          Number(meta.sourceBookId) !== sourceBookId ||
          Number(meta.targetBookId) !== targetBookId
        ) {
          return asError("目录结构在预览后发生变化，请重新预览确认。");
        }

        await client.moveTocNode({
          sourceBookId,
          nodeUuid: sourceNode.uuid,
          targetBookId,
          targetUuid: targetNode?.uuid,
          withChildren: args.with_children,
        });

        let moved = null;
        for (let i = 0; i < 10 && !moved; i++) {
          await new Promise((resolve) => setTimeout(resolve, 300));
          const nodes = await client.listTocNodes(targetBookId);
          moved = nodes.find((node) => Number(node.doc_id) === Number(record.id)) || null;
        }
        if (!moved) return asError("移动后未在目标知识库目录中找到该文档，请刷新语雀确认。");
        if ((moved.parent_uuid || "") !== (targetNode?.uuid || "")) {
          return asError(
            `移动后父节点校验失败：期望 ${targetNode?.uuid || "根目录"}，实际 ${moved.parent_uuid || "根目录"}。`,
          );
        }

        const movedDoc = await client.getDocEdit(targetBookId, record.id);
        if (Number(movedDoc.book_id) !== targetBookId) {
          return asError(`移动后文档归属知识库校验失败：期望 ${targetBookId}，实际 ${movedDoc.book_id}。`);
        }

        let sourceWarning = "";
        if (targetBookId !== sourceBookId) {
          let sourceStillThere = true;
          for (let i = 0; i < 10 && sourceStillThere; i++) {
            await new Promise((resolve) => setTimeout(resolve, 300));
            const nodes = await client.listTocNodes(sourceBookId);
            sourceStillThere = nodes.some((node) => Number(node.doc_id) === Number(record.id));
          }
          if (sourceStillThere) {
            sourceWarning = "\n注意：源知识库目录中仍能看到该文档，请刷新确认；如仍存在请手动移除。";
          }
        }

        return asText(
          `已移动文档《${record.title}》\nid: ${record.id}\n源知识库: ${sourceBookId}\n目标知识库: ${targetBookId}\n目标位置: ${
            targetNode ? `《${targetNode.title}》` : "根目录"
          }\n节点: ${moved.uuid}（level ${moved.level}）${sourceWarning}`,
        );
      } catch (error) {
        return asError(errorText(error));
      }
    },
  );

  return server;
}
