/**
 * Anchor-based insertion helpers.
 *
 * Core rule: when the user only wants to add content, never rebuild the whole
 * document. Locate the anchor and splice the new text in, leaving every other
 * byte untouched so the original formatting survives.
 */

const VOID_TAGS = new Set([
  "br",
  "hr",
  "img",
  "input",
  "meta",
  "link",
  "source",
  "col",
  "area",
  "base",
  "embed",
  "param",
  "track",
  "wbr",
]);

/** Strip tags/entities and collapse whitespace, for anchor matching only. */
export function normalizeForMatch(value) {
  return String(value ?? "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Return the top-level element spans of a lake body (body_asl is a flat
 * HTML string, e.g. `<p>..</p><h2>..</h2><ul>..</ul>`).
 */
export function topLevelLakeBlocks(html) {
  const source = String(html ?? "");
  const tagRe = /<\/?([a-zA-Z][\w:-]*)([^>]*?)(\/?)>/g;
  const spans = [];
  let depth = 0;
  let blockStart = -1;
  let match;

  while ((match = tagRe.exec(source))) {
    const closing = match[0].startsWith("</");
    const name = match[1].toLowerCase();
    const selfClosing = match[3] === "/" || VOID_TAGS.has(name);

    if (closing) {
      if (depth > 0) depth--;
      if (depth === 0 && blockStart >= 0) {
        spans.push({
          start: blockStart,
          end: tagRe.lastIndex,
          html: source.slice(blockStart, tagRe.lastIndex),
        });
        blockStart = -1;
      }
    } else if (selfClosing) {
      if (depth === 0) {
        spans.push({ start: match.index, end: tagRe.lastIndex, html: match[0] });
      }
    } else {
      if (depth === 0) blockStart = match.index;
      depth++;
    }
  }

  return spans;
}

function locateLakeAnchor(html, anchor) {
  // Compare with all whitespace removed: lake splits one sentence across
  // <span>s, so the rendered text has no space where the HTML does.
  const needle = normalizeForMatch(anchor).replace(/\s+/g, "");
  if (!needle) return { error: "锚点不能为空。" };

  const blocks = topLevelLakeBlocks(html);
  const hits = blocks.filter((block) =>
    normalizeForMatch(block.html).replace(/\s+/g, "").includes(needle),
  );

  if (hits.length === 1) return { block: hits[0] };

  const describe = (block) => normalizeForMatch(block.html).slice(0, 60);
  if (hits.length === 0) {
    const preview = blocks
      .map((block) => ({ text: describe(block), block }))
      .filter((item) => item.text)
      .slice(0, 15)
      .map((item) => `- ${item.text}`)
      .join("\n");
    return {
      error: `没有找到包含「${anchor}」的段落。请从下面的原文中复制一段作为 anchor：\n${preview}`,
    };
  }

  const preview = hits
    .slice(0, 5)
    .map((block) => `- ${describe(block)}`)
    .join("\n");
  return {
    error: `锚点「${anchor}」匹配到 ${hits.length} 个段落，请改用更长、更独特的原文：\n${preview}`,
  };
}

/**
 * Insert lake HTML blocks before/after the top-level block containing `anchor`.
 * Everything outside the splice point is copied verbatim.
 */
export function insertBlocksIntoLake(html, blocks, anchor, position = "after") {
  const source = String(html ?? "");
  const located = locateLakeAnchor(source, anchor);
  if (located.error) return { error: located.error };

  const at = position === "before" ? located.block.start : located.block.end;
  return { html: source.slice(0, at) + blocks + source.slice(at) };
}

function findWithoutWhitespace(source, needle) {
  const key = needle.replace(/\s+/g, "");
  if (!key) return -1;
  let offset = 0;
  for (const line of source.split("\n")) {
    if (line.replace(/\s+/g, "").includes(key)) {
      const direct = line.indexOf(needle);
      return offset + (direct >= 0 ? direct : 0);
    }
    offset += line.length + 1;
  }
  return -1;
}

/**
 * Insert Markdown before/after the paragraph that contains `anchor`.
 * Only the new snippet is added; the rest of the document is untouched.
 */
export function insertMarkdownAtAnchor(text, markdown, anchor, position = "after") {
  const source = String(text ?? "");
  const needle = String(anchor ?? "").trim();
  if (!needle) return { error: "锚点不能为空。" };

  let first = source.indexOf(needle);
  if (first < 0) first = findWithoutWhitespace(source, needle);
  if (first < 0) {
    const lines = source
      .split("\n")
      .slice(0, 20)
      .map((line) => `- ${line.trim()}`)
      .join("\n");
    return {
      error: `没有找到包含「${needle}」的行。请从下面的原文中复制一行作为 anchor：\n${lines}`,
    };
  }

  const second = source.indexOf(needle, first + needle.length);
  if (second >= 0) {
    const lineNo = (index) => source.slice(0, index).split("\n").length;
    return {
      error: `锚点「${needle}」出现多次（第 ${lineNo(first)} 行和第 ${lineNo(second)} 行），请改用更长的原文。`,
    };
  }

  const lineStart = source.lastIndexOf("\n", first) + 1;
  let lineEnd = source.indexOf("\n", first);
  if (lineEnd < 0) lineEnd = source.length;

  const line = source.slice(lineStart, lineEnd).trim();
  const isSingleLineBlock = /^(#{1,6}\s|[-+*]\s|\d+\.\s|>|\|)/.test(line);

  let insertAt;
  if (position === "before") {
    insertAt = lineStart;
  } else if (isSingleLineBlock) {
    insertAt = lineEnd;
  } else {
    // Extend to the end of the paragraph: consume plain continuation lines.
    let cursor = lineEnd;
    while (cursor < source.length) {
      const nextStart = cursor + 1;
      let nextEnd = source.indexOf("\n", nextStart);
      if (nextEnd < 0) nextEnd = source.length;
      const nextLine = source.slice(nextStart, nextEnd);
      if (!nextLine.trim()) break;
      if (/^(#{1,6}\s|[-+*]\s|\d+\.\s|>|\||```)/.test(nextLine.trim())) break;
      cursor = nextEnd;
      if (cursor >= source.length) break;
    }
    insertAt = cursor;
  }

  const before = source.slice(0, insertAt).replace(/\s+$/, "");
  const after = source.slice(insertAt).replace(/^\s+/, "");
  const parts = [before, String(markdown).trim()];
  if (after) parts.push(after);
  return { text: parts.join("\n\n") };
}

/**
 * Heuristic: does `next` look like `existing` plus extra content?
 * That pattern means the caller rebuilt the whole document instead of
 * inserting a snippet — the exact behaviour that destroys formatting.
 */
export function looksLikeFullRewrite(existing, next) {
  const source = String(existing ?? "");
  const value = String(next ?? "");
  if (source.length < 80 || !value) return false;

  const squashedSource = source.replace(/\s+/g, " ").trim();
  const squashedValue = value.replace(/\s+/g, " ").trim();
  if (!squashedSource) return false;

  if (squashedValue.startsWith(squashedSource) || squashedValue.includes(squashedSource)) return true;

  // Lake bodies are one-line HTML: compare the visible text so a markdown
  // rewrite of the same document is still recognised as a full rebuild.
  const plainSource = normalizeForMatch(source);
  if (plainSource.length >= 12 && squashedValue.includes(plainSource)) return true;

  const chunks = source
    .split(/\n{2,}/)
    .map((chunk) => chunk.replace(/\s+/g, " ").trim())
    .filter((chunk) => chunk.length >= 20);
  if (chunks.length >= 3) {
    const kept = chunks.filter((chunk) => squashedValue.includes(chunk)).length;
    if (kept / chunks.length >= 0.7) return true;
  }

  const plainChunks = plainSource
    .split(/(?<=[。！？!?])/)
    .map((chunk) => chunk.trim())
    .filter((chunk) => chunk.length >= 15);
  if (plainChunks.length >= 4) {
    const kept = plainChunks.filter((chunk) => squashedValue.includes(chunk)).length;
    if (kept / plainChunks.length >= 0.7) return true;
  }

  return false;
}
