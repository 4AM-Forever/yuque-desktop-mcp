#!/usr/bin/env node
/**
 * Debug CLI - useful to verify the session and to inspect data before wiring a
 * client. It prints results to stdout (it is NOT the MCP stdio server).
 */
import { config } from "./config.js";
import { YuqueClient } from "./yuque.js";
import { getSession, resetSessionCache } from "./auth.js";

const client = new YuqueClient();

function usage() {
  console.log(
    [
      "用法: node src/cli.js <command>",
      "",
      "  check                 验证登录态并打印账号概览",
      "  books                 列出知识库",
      "  docs <book_id>        列出知识库中的文档",
      "  toc <book_id>         打印知识库目录",
      "  doc <book_id> <slug>  读取文档 Markdown",
      "  search <关键词>       搜索文档",
      "  recent                最近更新的文档",
      "  cookie                只显示凭据来源与长度（不泄露内容）",
    ].join("\n"),
  );
}

const [command, ...args] = process.argv.slice(2);

function fmtDate(value) {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString("zh-CN", { hour12: false });
}

async function main() {
  switch (command) {
    case "check": {
      const me = await client.whoami();
      const books = await client.listBooks({ limit: 100 });
      const session = await getSession();
      console.log(`接口: ${config.baseUrl}`);
      console.log(`账号: ${me.name} (${me.login})`);
      console.log(`会员: ${me.memberLevelName || "无"}${me.isPaid ? "" : " / 未付费"}`);
      console.log(`凭据来源: ${session.source}`);
      console.log(`知识库: ${books.length} 个（接口 books_count=${me.books_count}）`);
      for (const book of books.slice(0, 10)) {
        console.log(`  - ${book.id}  ${book.name}  (${book.items_count} 篇)`);
      }
      if (books[0]) {
        const docs = await client.listDocs(books[0].id, { limit: 3 });
        console.log(`样例（知识库 ${books[0].name} 前 3 篇）:`);
        for (const doc of docs) console.log(`  - ${doc.id} ${doc.slug} ${doc.title}`);
        if (docs[0]) {
          const { markdown } = await client.getDocMarkdown(books[0].id, docs[0].slug);
          console.log(`Markdown 读取: ${markdown ? `${markdown.length} 字符` : "失败"}`);
        }
      }
      break;
    }
    case "books": {
      const books = await client.listBooks({ limit: 100 });
      for (const book of books) {
        console.log(`${book.id}\t${book.items_count}\t${book.slug}\t${book.name}`);
      }
      break;
    }
    case "docs": {
      const bookId = Number(args[0]);
      if (!bookId) throw new Error("缺少 book_id");
      const docs = await client.listDocs(bookId, { limit: 100 });
      for (const doc of docs) {
        console.log(`${doc.id}\t${doc.slug}\t${fmtDate(doc.updated_at)}\t${doc.title}`);
      }
      break;
    }
    case "toc": {
      const bookId = Number(args[0]);
      if (!bookId) throw new Error("缺少 book_id");
      const toc = await client.getToc(bookId);
      for (const node of toc) {
        console.log(`${"  ".repeat(node.level || 0)}${node.title} (doc_id=${node.doc_id ?? "-"})`);
      }
      break;
    }
    case "doc": {
      const bookId = Number(args[0]);
      const ref = args[1];
      if (!bookId || !ref) throw new Error("用法: doc <book_id> <slug>");
      const { markdown, doc } = await client.getDocMarkdown(bookId, ref);
      console.log(`# ${doc?.title || ref}  (${config.baseUrl})`);
      console.log(markdown || doc?.content || "(无内容)");
      break;
    }
    case "search": {
      const query = args.join(" ");
      if (!query) throw new Error("缺少搜索关键词");
      const result = await client.search(query, { limit: 10 });
      console.log(`命中 ${result?.totalHits} 条:`);
      for (const hit of result?.hits || []) {
        console.log(`- ${hit.title}  ${hit.url ? config.baseUrl + hit.url : ""}`);
      }
      break;
    }
    case "recent": {
      const docs = await client.listRecentDocs({ limit: 20 });
      for (const doc of docs) console.log(`${doc.id}\t${fmtDate(doc.updated_at)}\t${doc.title}`);
      break;
    }
    case "cookie": {
      const session = await getSession();
      console.log(`来源: ${session.source}`);
      console.log(`Cookie 长度: ${session.cookie.length}`);
      console.log(`包含 _yuque_session: ${session.cookie.includes("_yuque_session=")}`);
      break;
    }
    default:
      usage();
      if (command) process.exitCode = 1;
  }
}

main().catch((error) => {
  if (command === "check" && /401|失效/.test(error.message)) resetSessionCache();
  console.error(`错误: ${error.message}`);
  process.exitCode = 1;
});
