import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";

import { config, desktopProfileCandidates } from "./config.js";

export class YuqueAuthError extends Error {
  constructor(message, { cause } = {}) {
    super(message, { cause });
    this.name = "YuqueAuthError";
  }
}

const CHROME_EPOCH_OFFSET_SECONDS = 11_644_473_600;

let cached = null;

/**
 * Returns the Cookie header used to talk to the Yuque web API.
 * Cached for the lifetime of the process.
 *
 * Source priority:
 *  1. YUQUE_COOKIE
 *  2. YUQUE_COOKIE_FILE
 *  3. the login session stored by the Yuque desktop client (auto decrypted)
 */
export async function getSession({ refresh = false } = {}) {
  if (cached && !refresh) return cached;

  if (config.cookie) {
    cached = { cookie: config.cookie, source: "env:YUQUE_COOKIE", csrfToken: extractCsrf(config.cookie) };
    return cached;
  }

  if (config.cookieFile) {
    if (!fs.existsSync(config.cookieFile)) {
      throw new YuqueAuthError(`YUQUE_COOKIE_FILE 指向的文件不存在：${config.cookieFile}`);
    }
    const cookie = fs.readFileSync(config.cookieFile, "utf8").trim();
    if (!cookie) throw new YuqueAuthError(`YUQUE_COOKIE_FILE 文件为空：${config.cookieFile}`);
    cached = { cookie, source: `file:${config.cookieFile}`, csrfToken: extractCsrf(cookie) };
    return cached;
  }

  const fromDesktop = await readDesktopSession();
  cached = { ...fromDesktop, source: `desktop:${fromDesktop.profileDir}` };
  return cached;
}

/** Drops the cached session so the next call re-reads the desktop cookie store. */
export function resetSessionCache() {
  cached = null;
}

function extractCsrf(cookieHeader) {
  for (const part of cookieHeader.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (["ctoken", "yuque_ctoken", "csrf_token"].includes(name)) return rest.join("=");
  }
  return "";
}

async function readDesktopSession() {
  const profileDir = desktopProfileCandidates().find((dir) => fs.existsSync(path.join(dir, "Local State")));
  if (!profileDir) {
    throw new YuqueAuthError(
      [
        "没有找到语雀桌面端的登录数据（Local State）。",
        "请确认：1) 已安装语雀桌面端并用同一账号登录；2) 或者设置 YUQUE_COOKIE 环境变量手动传入 Cookie。",
        `已尝试目录：${desktopProfileCandidates().join(" | ")}`,
      ].join("\n"),
    );
  }

  const cookiesPath = path.join(profileDir, "Network", "Cookies");
  if (!fs.existsSync(cookiesPath)) {
    throw new YuqueAuthError(`未找到 Cookie 数据库：${cookiesPath}。请先打开语雀桌面端并登录。`);
  }

  const osCryptKey = readOsCryptKey(profileDir);
  const rows = readCookieRows(cookiesPath);
  if (rows.length === 0) {
    throw new YuqueAuthError("桌面端 Cookie 数据库里没有语雀相关 Cookie，请打开语雀桌面端并保持登录。");
  }

  const now = Date.now() / 1000;
  const jar = new Map();
  for (const row of rows) {
    if (row.expires_utc && Number(row.expires_utc) > 0) {
      const expires = Number(row.expires_utc) / 1_000_000 - CHROME_EPOCH_OFFSET_SECONDS;
      if (expires < now) continue;
    }
    const value = decryptCookie(row, osCryptKey);
    if (value) jar.set(row.name, value);
  }

  if (!jar.has("_yuque_session")) {
    throw new YuqueAuthError(
      "桌面端里没有找到 _yuque_session（可能未登录或登录已失效）。请打开语雀桌面端重新登录后再试。",
    );
  }

  const cookie = [...jar.entries()].map(([name, value]) => `${name}=${value}`).join("; ");
  return { cookie, csrfToken: extractCsrf(cookie), profileDir };
}

function readOsCryptKey(profileDir) {
  const localStatePath = path.join(profileDir, "Local State");
  let localState;
  try {
    localState = JSON.parse(fs.readFileSync(localStatePath, "utf8"));
  } catch (error) {
    throw new YuqueAuthError(`无法解析 ${localStatePath}`, { cause: error });
  }

  const encryptedKeyB64 = localState?.os_crypt?.encrypted_key;
  if (!encryptedKeyB64) {
    throw new YuqueAuthError("Local State 中没有 os_crypt.encrypted_key，无法解密桌面端登录态。");
  }

  const encryptedKey = Buffer.from(encryptedKeyB64, "base64");
  const prefix = encryptedKey.subarray(0, 5).toString("ascii");

  if (prefix !== "DPAPI") {
    throw new YuqueAuthError(`暂不支持该加密前缀（${prefix}），请改用 YUQUE_COOKIE 手动传入 Cookie。`);
  }

  const key = dpapiUnprotect(encryptedKey.subarray(5));
  if (key.length !== 32) {
    throw new YuqueAuthError(`解密得到的 AES 密钥长度异常（${key.length} bytes）。`);
  }
  return key;
}

function dpapiUnprotect(blob) {
  if (process.platform !== "win32") {
    throw new YuqueAuthError("DPAPI 只在 Windows 上可用。");
  }

  const b64 = blob.toString("base64");
  const script = [
    "Add-Type -AssemblyName System.Security",
    `$bytes=[Convert]::FromBase64String('${b64}')`,
    "$out=[System.Security.Cryptography.ProtectedData]::Unprotect($bytes,$null,'CurrentUser')",
    "[Convert]::ToBase64String($out)",
  ].join("; ");

  const shells = ["powershell.exe", "pwsh.exe"];
  let lastError = "";
  for (const shell of shells) {
    const result = spawnSync(shell, ["-NoProfile", "-NonInteractive", "-Command", script], {
      encoding: "utf8",
      timeout: 20_000,
      windowsHide: true,
    });
    if (result.error) {
      lastError = result.error.message;
      continue;
    }
    if (result.status === 0) {
      const text = String(result.stdout || "").trim();
      if (text) return Buffer.from(text, "base64");
      lastError = "PowerShell 没有输出";
      continue;
    }
    lastError = String(result.stderr || result.stdout || "").trim();
  }

  throw new YuqueAuthError(
    `调用 Windows DPAPI 解密桌面端密钥失败：${lastError || "未知错误"}。可以改用 YUQUE_COOKIE 手动传入 Cookie。`,
  );
}

function readCookieRows(cookiesPath) {
  // node:sqlite is available from Node 22.5; it is loaded lazily so that the
  // pure YUQUE_COOKIE mode still works on older runtimes.
  let DatabaseSync;
  try {
    const require = createRequire(import.meta.url);
    ({ DatabaseSync } = require("node:sqlite"));
  } catch (error) {
    throw new YuqueAuthError(
      "当前 Node 版本不支持 node:sqlite（需要 >= 22.5），无法自动读取桌面端 Cookie。请改用 YUQUE_COOKIE 环境变量。",
      { cause: error },
    );
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "yuque-mcp-cookie-"));
  const copyPath = path.join(tempDir, "Cookies");
  try {
    // Chromium keeps the live DB locked; copy the DB (plus WAL/SHM) and read that.
    for (const suffix of ["", "-wal", "-shm"]) {
      const source = cookiesPath + suffix;
      if (fs.existsSync(source)) fs.copyFileSync(source, copyPath + suffix);
    }

    const db = new DatabaseSync(copyPath, { readOnly: true });
    try {
      return db
        .prepare(
          "SELECT host_key, name, value, encrypted_value, CAST(expires_utc AS TEXT) AS expires_utc FROM cookies WHERE host_key LIKE '%yuque%' OR host_key LIKE '%nlark%'",
        )
        .all();
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function decryptCookie(row, key) {
  const encrypted = row.encrypted_value ? Buffer.from(row.encrypted_value) : Buffer.alloc(0);
  if (encrypted.length === 0) return String(row.value || "");

  const version = encrypted.subarray(0, 3).toString("ascii");
  if (version !== "v10" && version !== "v11") {
    throw new YuqueAuthError(
      `桌面端 Cookie 使用了 ${version} 加密（Chromium App-Bound 加密），无法自动解密。请改用 YUQUE_COOKIE 环境变量手动传入 Cookie。`,
    );
  }

  const nonce = encrypted.subarray(3, 15);
  const tag = encrypted.subarray(encrypted.length - 16);
  const ciphertext = encrypted.subarray(15, encrypted.length - 16);

  let plain;
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, nonce);
    decipher.setAuthTag(tag);
    plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch (error) {
    throw new YuqueAuthError("解密桌面端 Cookie 失败（密钥不匹配）。请重新登录语雀桌面端后重试。", { cause: error });
  }

  // Chromium >= 130 (cookie DB version 24) prefixes the value with SHA256(host_key).
  if (plain.length > 32) {
    const digest = crypto.createHash("sha256").update(String(row.host_key)).digest();
    if (plain.subarray(0, 32).equals(digest)) return plain.subarray(32).toString("utf8");
    const head = plain.subarray(0, 32);
    const printable = head.every((byte) => byte >= 0x20 && byte < 0x7f);
    if (!printable) return plain.subarray(32).toString("utf8");
  }
  return plain.toString("utf8");
}
