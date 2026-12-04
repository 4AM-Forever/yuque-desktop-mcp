import crypto from "node:crypto";

import { config } from "./config.js";

/**
 * Two-phase write confirmation.
 *
 * The first write-tool call only creates a preview and a one-time token. The
 * model must show that preview to the user and wait for an explicit "yes"
 * before calling again with the token. The token is bound to the exact payload,
 * expires, and can be consumed only once.
 */
const pending = new Map();

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") {
    return Object.keys(value)
      .sort()
      .reduce((acc, key) => {
        acc[key] = stable(value[key]);
        return acc;
      }, {});
  }
  return value;
}

function fingerprint(action, payload) {
  const canonical = JSON.stringify(stable(payload));
  return crypto.createHash("sha256").update(`${action}\n${canonical}`).digest("hex");
}

function pruneExpired(now = Date.now()) {
  for (const [token, record] of pending) {
    if (record.expiresAt <= now) pending.delete(token);
  }
}

export function issueWriteConfirmation(action, payload, meta = {}) {
  pruneExpired();
  const token = crypto.randomUUID();
  const expiresAt = Date.now() + config.confirmTtlMs;
  pending.set(token, {
    action,
    fingerprint: fingerprint(action, payload),
    meta,
    expiresAt,
  });
  return { token, expiresAt };
}

export function consumeWriteConfirmation(token, action, payload) {
  pruneExpired();
  const record = pending.get(token);
  if (!record) return { ok: false, reason: "missing" };
  if (record.action !== action) return { ok: false, reason: "action" };
  if (record.fingerprint !== fingerprint(action, payload)) return { ok: false, reason: "payload" };
  pending.delete(token);
  return { ok: true, meta: record.meta || {} };
}

export function describeConfirmationFailure(reason) {
  if (reason === "payload") {
    return "confirmation_id 与本次参数不一致（标题 / 正文 / 目标可能被修改过）。请重新生成预览并再次征得用户确认。";
  }
  if (reason === "action") {
    return "confirmation_id 不是为当前操作签发的。请重新生成预览并再次征得用户确认。";
  }
  return "confirmation_id 无效或已过期。请重新生成预览并再次征得用户确认。";
}

export function formatConfirmationRequest({
  actionLabel,
  target,
  titleLine,
  body,
  token,
  expiresAt,
  extraLines = [],
}) {
  const text = String(body ?? "");
  const preview =
    text.length > config.confirmPreviewChars
      ? `${text.slice(0, config.confirmPreviewChars)}\n…（已截断，共 ${text.length} 字符）`
      : text;
  const expires = new Date(expiresAt).toLocaleString("zh-CN", { hour12: false });
  const extra = extraLines.length ? `${extraLines.join("\n")}\n` : "";

  return `⚠️ 尚未写入语雀。这是一次写入预览，必须由用户确认后才能执行。

操作：${actionLabel}
目标：${target}${titleLine ? `\n标题：${titleLine}` : ""}
正文长度：${text.length} 字符
${extra}
正文预览：
-----
${preview}
-----
提示：语雀自带历史版本，无需在本地备份正文；只要求追加/插入时，不要回写全文。

下一步（必须严格遵守）：
1. 把以上预览展示给用户，明确询问「是否确认写入？」
2. 只有用户明确回复确认后，才可再次调用本工具，并带上 confirmation_id。
3. 其他参数必须与本次预览完全一致；用户取消或未确认时不要再次调用。
4. 禁止在用户未确认前自动传入 confirmation_id。

confirmation_id: ${token}
有效期至：${expires}`;
}
