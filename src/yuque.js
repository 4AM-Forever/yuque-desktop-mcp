import fs from "node:fs";
import path from "node:path";

import { config } from "./config.js";
import { getSession, resetSessionCache, YuqueAuthError } from "./auth.js";

export class YuqueApiError extends Error {
  constructor(message, { status, body } = {}) {
    super(message);
    this.name = "YuqueApiError";
    this.status = status;
    this.body = body;
  }
}

const textDecoder = new TextDecoder("utf-8");

/**
 * Minimal client for the Yuque web ("internal") API.
 *
 * These are the endpoints the Yuque web app itself calls with the session
 * cookie, so they work for any logged-in account - no API token, no membership.
 */
export class YuqueClient {
  constructor() {
    this.baseUrl = config.baseUrl;
    /** book_id -> book record (for building doc URLs) */
    this.bookCache = new Map();
  }

  async session() {
    return getSession();
  }

  async request(pathname, { method = "GET", query, body, expect = "json" } = {}) {
    const session = await this.session();
    const url = new URL(this.baseUrl + pathname);
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value === undefined || value === null || value === "") continue;
        url.searchParams.set(key, String(value));
      }
    }

    const headers = {
      cookie: session.cookie,
      "user-agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0 Safari/537.36",
      accept: expect === "text" ? "text/plain,*/*" : "application/json, text/plain, */*",
      referer: `${this.baseUrl}/`,
    };
    if (session.csrfToken) headers["x-csrf-token"] = session.csrfToken;
    if (body !== undefined) headers["content-type"] = "application/json";

    let response;
    try {
      response = await fetch(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(config.timeoutMs),
      });
    } catch (error) {
      throw new YuqueApiError(`请求语雀失败：${method} ${url.pathname} - ${error.message}`);
    }

    if (response.status === 401) {
      resetSessionCache();
      throw new YuqueAuthError(
        "语雀登录态已失效（401）。请打开语雀桌面端（或网页版）重新登录，然后重试；也可以设置 YUQUE_COOKIE 手动传入 Cookie。",
      );
    }

    const payload = textDecoder.decode(await response.arrayBuffer());

    if (!response.ok) {
      const message = describeError(response.status, payload);
      throw new YuqueApiError(message, { status: response.status, body: payload.slice(0, 500) });
    }

    if (expect === "text") return payload;
    if (!payload.trim()) return { data: null };

    try {
      return JSON.parse(payload);
    } catch {
      throw new YuqueApiError(
        `语雀返回了非 JSON 内容（可能被重定向到登录页）：${payload.slice(0, 200)}`,
        { status: response.status },
      );
    }
  }

  async whoami() {
    const { data } = await this.request("/api/mine");
    return data;
  }

  /** All books (知识库) the current account can see, personal ones first. */
  async listBooks({ limit = 100, offset = 0 } = {}) {
    const collected = [];
    let current = offset;
    const pageSize = Math.min(Math.max(limit, 1), 100);

    while (collected.length < limit) {
      const { data = [] } = await this.request("/api/mine/books", {
        query: { offset: current, limit: pageSize },
      });
      const page = Array.isArray(data) ? data : [];
      collected.push(...page);
      if (page.length < pageSize) break;
      current += page.length;
    }

    const books = collected.slice(0, limit);
    for (const book of books) this.bookCache.set(book.id, book);
    return books;
  }

  async getBook(bookId) {
    if (this.bookCache.has(bookId)) return this.bookCache.get(bookId);
    const books = await this.listBooks({ limit: 100 });
    return this.bookCache.get(bookId) || books.find((book) => String(book.id) === String(bookId)) || null;
  }

  /** Docs inside a book. */
  async listDocs(bookId, { offset = 0, limit = 50 } = {}) {
    const { data = [] } = await this.request(`/api/books/${encodeURIComponent(bookId)}/docs`, {
      query: { offset, limit: Math.min(Math.max(limit, 1), 100) },
    });
    return Array.isArray(data) ? data : [];
  }

  /** Table of contents of a book. */
  async getToc(bookId) {
    const { data } = await this.request(`/api/books/${encodeURIComponent(bookId)}/toc`);
    return data?.toc || [];
  }

  /** Raw doc record, including `content` (lake HTML) and abilities. */
  async getDoc(bookId, docRef) {
    const { data, meta } = await this.request(`/api/docs/${encodeURIComponent(docRef)}`, {
      query: { book_id: bookId },
    });
    return { doc: data, meta };
  }

  /**
   * Markdown source of a doc. The web app serves it at
   * /{user}/{book}/{doc}/markdown, so we need the doc URL path.
   */
  async getDocMarkdown(bookId, docRef) {
    let doc = null;
    let docUrl = "";

    try {
      const result = await this.getDoc(bookId, docRef);
      doc = result.doc;
    } catch (error) {
      if (!(error instanceof YuqueApiError)) throw error;
    }

    docUrl = await this.findDocUrl(bookId, doc?.slug || String(docRef));
    if (!docUrl) {
      if (doc?.content) return { markdown: null, doc, docUrl: "" };
      throw new YuqueApiError(`没有找到文档 ${docRef}（book_id=${bookId}）。请先确认知识库 id 和文档 slug。`);
    }

    try {
      const markdown = await this.request(`${docUrl}/markdown`, {
        query: { plain: "true", linebreak: "false" },
        expect: "text",
      });
      return { markdown, doc, docUrl };
    } catch {
      const result = doc ? { doc } : await this.getDoc(bookId, docRef);
      return { markdown: null, doc: result.doc, docUrl };
    }
  }

  async findDocUrl(bookId, slug) {
    let offset = 0;
    for (let page = 0; page < 10; page += 1) {
      const docs = await this.listDocs(bookId, { offset, limit: 100 });
      if (docs.length === 0) return "";
      const hit = docs.find((item) => item.slug === slug || String(item.id) === String(slug));
      if (hit?.url) return hit.url;
      offset += docs.length;
    }
    return "";
  }

  /** Full-text search across docs or books. */
  async search(query, { type = "doc", limit = 10, offset = 0 } = {}) {
    const { data } = await this.request("/api/zsearch", {
      query: { q: query, type, limit: Math.min(Math.max(limit, 1), 50), offset },
    });
    return data;
  }

  /** Recently updated docs of the current account. */
  async listRecentDocs({ limit = 20, type = "recent_updated" } = {}) {
    const { data = [] } = await this.request("/api/mine/docs", {
      query: { type, offset: 0, limit: Math.min(Math.max(limit, 1), 50) },
    });
    return Array.isArray(data) ? data : [];
  }

  async createDoc({ bookId, title, body, slug, public: isPublic }) {
    const payload = { book_id: bookId, title, body, format: "markdown" };
    if (slug) payload.slug = slug;
    if (typeof isPublic === "number") payload.public = isPublic;
    const { data } = await this.request("/api/docs", { method: "POST", body: payload });
    return data;
  }

  /**
   * Attach a document to the knowledge base TOC (目录).
   * Yuque's create-doc API only creates the document; the TOC is a separate
   * catalog structure. The web UI does both operations.
   */
  async resolveTocNode(bookId, ref) {
    const value = String(ref ?? "").trim();
    if (!value) return null;
    const { data: toc } = await this.request("/api/catalog_nodes", { query: { book_id: bookId } });
    const nodes = Array.isArray(toc) ? toc : [];
    const direct =
      nodes.find(
        (node) => node.uuid === value || String(node.doc_id) === value || String(node.url || "") === value,
      ) || null;
    if (direct) return direct;

    const byTitle = nodes.filter((node) => String(node.title || "").trim() === value);
    if (byTitle.length === 1) return byTitle[0];
    if (byTitle.length > 1) {
      const candidates = byTitle
        .map((node) => `${node.title}（${node.type}，uuid=${node.uuid}）`)
        .join("；");
      throw new Error(`目录中有多个同名节点「${value}」，请改用 uuid：${candidates}`);
    }

    // TOC nodes created via the API often have url=null. Resolve a doc slug/id
    // through the document endpoint and match the TOC node by doc_id.
    try {
      const { doc } = await this.getDoc(bookId, value);
      if (doc?.id) return nodes.find((node) => Number(node.doc_id) === Number(doc.id)) || null;
    } catch {
      // Not a document reference.
    }
    return null;
  }

  async ensureDocInToc(bookId, doc, { parentUuid } = {}) {
    const readToc = async () => {
      const { data } = await this.request("/api/catalog_nodes", { query: { book_id: bookId } });
      return Array.isArray(data) ? data : [];
    };

    let nodes = await readToc();
    let node = nodes.find((item) => Number(item.doc_id) === Number(doc.id));
    if (node) {
      // Older versions inserted doc nodes without url, which makes the TOC
      // link open a blank/broken page. Repair it by remove + insert with url.
      if (!node.url && doc.slug) {
        const parent = node.parent_uuid || "";
        try {
          await this.request("/api/catalog_nodes", {
            method: "PUT",
            body: { action: "remove", book_id: bookId, node_uuid: node.uuid },
          });
          const repairBody = { action: "insert", book_id: bookId, doc_id: doc.id, title: doc.title, url: doc.slug };
          if (parent) repairBody.target_uuid = parent;
          await this.request("/api/catalog_nodes", { method: "PUT", body: repairBody });
        } catch {
          // Fall through; the read below decides whether the node survived.
        }
        nodes = await readToc();
        node = nodes.find((item) => Number(item.doc_id) === Number(doc.id)) || null;
        if (!node) return { attached: false, created: false, node: null };
      }
      if (doc.title && node.title !== doc.title) {
        try {
          await this.request("/api/catalog_nodes", {
            method: "PUT",
            body: { action: "edit", book_id: bookId, node_uuid: node.uuid, title: doc.title, type: "DOC" },
          });
          nodes = await readToc();
          node = nodes.find((item) => Number(item.doc_id) === Number(doc.id)) || node;
        } catch {
          // Keep the existing node; a failed rename is non-fatal.
        }
      }
      return { attached: true, created: false, node };
    }

    const body = { action: "insert", book_id: bookId, doc_id: doc.id, title: doc.title };
    if (doc.slug) body.url = doc.slug;
    if (parentUuid) body.target_uuid = parentUuid;
    await this.request("/api/catalog_nodes", { method: "PUT", body });

    // The insert response usually does not include the new node; read the TOC.
    nodes = await readToc();
    node = nodes.find((item) => Number(item.doc_id) === Number(doc.id));

    if (node && doc.title && node.title !== doc.title) {
      try {
        await this.request("/api/catalog_nodes", {
          method: "PUT",
          body: { action: "edit", book_id: bookId, node_uuid: node.uuid, title: doc.title, type: "DOC" },
        });
        nodes = await readToc();
        node = nodes.find((item) => Number(item.doc_id) === Number(doc.id)) || node;
      } catch {
        // Keep the inserted node even if the title rename fails.
      }
    }

    return { attached: Boolean(node), created: true, node };
  }

  async listTocNodes(bookId) {
    const { data } = await this.request("/api/catalog_nodes", { query: { book_id: bookId } });
    return Array.isArray(data) ? data : [];
  }

  /** Move a TOC node within a book or to another book (optionally with children). */
  async moveTocNode({ sourceBookId, nodeUuid, targetBookId, targetUuid, withChildren = true }) {
    const body = {
      book_id: sourceBookId,
      node_uuid: nodeUuid,
      target_book_id: targetBookId,
      action: "appendChild",
      with_children: Boolean(withChildren),
      insert_to_catalog: true,
    };
    if (targetUuid) body.target_uuid = targetUuid;
    await this.request("/api/catalog_nodes/move", { method: "PUT", body });
  }

  async updateDoc(docId, { title, body, slug, public: isPublic }) {
    const payload = {};
    if (title !== undefined) payload.title = title;
    if (body !== undefined) {
      payload.body = body;
      payload.format = "markdown";
    }
    if (slug !== undefined) payload.slug = slug;
    if (isPublic !== undefined) payload.public = isPublic;
    const { data } = await this.request(`/api/docs/${encodeURIComponent(docId)}`, { method: "PUT", body: payload });
    return data;
  }

  /** Read a document in edit mode (returns body_asl / body / draft_version). */
  async getDocEdit(bookId, docRef) {
    const query = { mode: "edit" };
    if (bookId !== undefined && bookId !== null) query.book_id = bookId;
    const { data } = await this.request(`/api/docs/${encodeURIComponent(docRef)}`, { query });
    return data;
  }

  /**
   * Write a lake document through the web editor's content/publish path.
   * This is the path that keeps body_asl and body_draft_asl in sync.
   */
  async updateLakeDoc(docId, { bodyAsl, draftVersion }) {
    const id = Number(docId);
    await this.request(`/api/docs/${id}/content`, {
      method: "PUT",
      body: {
        id,
        body_asl: bodyAsl,
        body_draft_asl: bodyAsl,
        format: "lake",
        save_type: "user",
        draft_version: draftVersion,
      },
    });
    try {
      await this.request(`/api/docs/${id}/publish`, { method: "PUT", body: { id }, expect: "text" });
    } catch {
      // Some workspaces return an empty publish response. The content write
      // above is the source of truth and has already been applied.
    }
    return { id };
  }

  /** Write a lakesheet document by re-encoding its compressed sheet body. */
  async updateSheetDoc(docId, body) {
    const id = Number(docId);
    const { data } = await this.request(`/api/docs/${id}`, {
      method: "PUT",
      body: { body, format: "lakesheet" },
    });
    try {
      await this.request(`/api/docs/${id}/publish`, { method: "PUT", body: { id }, expect: "text" });
    } catch {
      // The draft was written; publish is best-effort for empty responses.
    }
    return data;
  }

  /** Read records from a Yuque data table (laketable). */
  async listTableRecords(docId, { sheetId, viewId, limit = 100 } = {}) {
    const { data } = await this.request("/api/datasheets/records", {
      query: { docId, sheetId, viewId, limit },
    });
    return Array.isArray(data) ? data : [];
  }

  /** Append records to a Yuque data table (laketable). */
  async addTableRecords(docId, { sheetId, viewId, rows }) {
    const { data } = await this.request("/api/datasheets/records", {
      method: "POST",
      body: { docId, sheetId, viewId, data: rows },
    });
    return Array.isArray(data) ? data : [];
  }

  /** Delete records from a Yuque data table by record UUID. */
  async deleteTableRecords(docId, { sheetId, ids }) {
    const { data } = await this.request("/api/datasheets/records", {
      method: "DELETE",
      body: { docId, sheetId, ids },
    });
    return data;
  }

  /** Upload a local file to the current user's Yuque attachment library. */
  async uploadAttach(filePath) {
    const absolutePath = path.resolve(String(filePath));
    const stat = fs.statSync(absolutePath);
    if (!stat.isFile()) throw new Error(`不是一个文件：${absolutePath}`);

    const fileName = path.basename(absolutePath);
    const contentType = guessContentType(fileName);
    const session = await this.session();
    const me = await this.whoami();
    const buffer = fs.readFileSync(absolutePath);

    const form = new FormData();
    form.append("file", new Blob([buffer], { type: contentType }), fileName);

    const query = new URLSearchParams({
      attachable_type: "User",
      attachable_id: String(me.id),
      type: contentType.startsWith("image/") ? "image" : "attachment",
      ctoken: session.csrfToken || "",
    });

    const response = await fetch(`${this.baseUrl}/api/upload/attach?${query}`, {
      method: "POST",
      headers: {
        cookie: session.cookie,
        "user-agent": "Mozilla/5.0",
        accept: "application/json",
        "x-csrf-token": session.csrfToken || "",
        "x-requested-with": "XMLHttpRequest",
        referer: `${this.baseUrl}/dashboard`,
      },
      body: form,
    });

    const text = await response.text();
    let payload = {};
    try {
      payload = text ? JSON.parse(text) : {};
    } catch {
      payload = {};
    }

    if (response.status === 401) {
      resetSessionCache();
      throw new YuqueAuthError("语雀登录态已失效（401）。请重新登录语雀桌面端。");
    }
    if (!response.ok) {
      throw new YuqueApiError(`上传附件失败：${response.status}`, {
        status: response.status,
        body: text.slice(0, 500),
      });
    }

    return {
      file: { name: fileName, size: stat.size, type: contentType },
      upload: payload.data || payload,
    };
  }
}

function guessContentType(fileName) {
  const ext = path.extname(String(fileName)).toLowerCase();
  const types = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".svg": "image/svg+xml",
    ".pdf": "application/pdf",
    ".zip": "application/zip",
    ".doc": "application/msword",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".xls": "application/vnd.ms-excel",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  };
  return types[ext] || "application/octet-stream";
}

function describeError(status, payload) {
  let detail = "";
  try {
    const parsed = JSON.parse(payload);
    detail = parsed.message || parsed.error || "";
    if (Array.isArray(parsed.detail) && parsed.detail.length) {
      detail += ` (${parsed.detail.map((item) => `${item.field}: ${item.message}`).join("; ")})`;
    }
  } catch {
    detail = payload.slice(0, 200);
  }

  const notes = {
    401: "登录态失效，请重新登录语雀桌面端。",
    403: "没有权限访问该资源（当前账号不可见）。",
    404: "资源不存在，或 book_id / slug 不匹配。",
    422: "参数不合法。",
    429: "请求过于频繁，请稍后重试。",
    500: "语雀服务端错误，请稍后重试。",
  };

  return [`语雀 API ${status}`, notes[status], detail].filter(Boolean).join("：");
}
