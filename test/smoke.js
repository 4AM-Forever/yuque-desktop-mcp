/**
 * End-to-end smoke test: starts the MCP server over stdio, lists tools and
 * exercises the read-only tools against the real Yuque account behind the
 * desktop session.
 *
 * Run: node test/smoke.js
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const transport = new StdioClientTransport({
  command: process.execPath,
  args: ["src/index.js"],
  cwd: process.cwd(),
  stderr: "pipe",
});

const client = new Client({ name: "yuque-mcp-smoke", version: "0.0.0" });

function show(label, result) {
  const text = result?.content?.[0]?.text ?? "(no text)";
  const flag = result?.isError ? "ERROR" : "OK";
  console.log(`\n=== ${label} [${flag}] ===\n${text.slice(0, 600)}`);
}

try {
  await client.connect(transport);
  const { tools } = await client.listTools();
  console.log(
    `tools(${tools.length}): ${tools.map((tool) => tool.name).join(", ")}`,
  );

  show("yuque_whoami", await client.callTool({ name: "yuque_whoami", arguments: {} }));
  show("yuque_list_books", await client.callTool({ name: "yuque_list_books", arguments: { limit: 3 } }));

  const books = await client.callTool({ name: "yuque_list_books", arguments: { limit: 1 } });
  const bookId = Number(String(books.content[0].text).match(/\n(\d+)\t/)?.[1]);
  if (!bookId) throw new Error("无法从 yuque_list_books 结果中解析 book_id");

  const docs = await client.callTool({
    name: "yuque_list_docs",
    arguments: { book_id: bookId, limit: 2 },
  });
  show("yuque_list_docs", docs);

  const slug = String(docs.content[0].text).match(/\n(\d+)\t([a-z0-9]+)\t/)?.[2];
  if (slug) {
    show("yuque_get_doc", await client.callTool({ name: "yuque_get_doc", arguments: { book_id: bookId, doc: slug } }));
  }

  show("yuque_search", await client.callTool({ name: "yuque_search", arguments: { query: "工作", limit: 3 } }));
  show("yuque_get_toc", await client.callTool({ name: "yuque_get_toc", arguments: { book_id: bookId } }));

  console.log("\nsmoke test finished");
} catch (error) {
  console.error("smoke test failed:", error);
  process.exitCode = 1;
} finally {
  await client.close().catch(() => {});
}
