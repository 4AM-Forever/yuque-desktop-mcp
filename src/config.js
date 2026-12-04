import path from "node:path";
import os from "node:os";

const truthy = (value) => ["1", "true", "yes", "on"].includes(String(value ?? "").toLowerCase());

function normalizeBaseUrl(value) {
  return String(value || "https://www.yuque.com").replace(/\/+$/, "");
}

/**
 * Runtime configuration.
 *
 * Everything is optional: by default the server reads the login session that the
 * Yuque desktop client already stored on this machine.
 */
export const config = {
  /** Yuque site root, e.g. https://www.yuque.com or a private deployment. */
  baseUrl: normalizeBaseUrl(process.env.YUQUE_BASE_URL),

  /** Raw Cookie header. Takes precedence over the desktop session. */
  cookie: (process.env.YUQUE_COOKIE || "").trim(),

  /** File that contains the raw Cookie header (one line). */
  cookieFile: process.env.YUQUE_COOKIE_FILE ? path.resolve(process.env.YUQUE_COOKIE_FILE) : "",

  /** Override the desktop client profile directory (the one holding "Local State"). */
  userDataDir: process.env.YUQUE_USER_DATA_DIR ? path.resolve(process.env.YUQUE_USER_DATA_DIR) : "",

  /**
   * Writes are enabled by default, but every write still requires the user's
   * explicit confirmation (two-phase protocol). Set YUQUE_ALLOW_WRITE=0 to
   * disable writes entirely.
   */
  allowWrite:
    process.argv.includes("--allow-write") ||
    (process.env.YUQUE_ALLOW_WRITE === undefined ? true : truthy(process.env.YUQUE_ALLOW_WRITE)),

  /** How long a write preview / confirmation token stays valid. */
  confirmTtlMs: Number(process.env.YUQUE_CONFIRM_TTL_MS || 600_000),

  /** How many characters of the body to include in the preview. */
  confirmPreviewChars: Number(process.env.YUQUE_CONFIRM_PREVIEW_CHARS || 1200),

  /** Per-request timeout. */
  timeoutMs: Number(process.env.YUQUE_TIMEOUT_MS || 20_000),

  /** Hard cap for a single document body returned to the model. */
  maxDocChars: Number(process.env.YUQUE_MAX_DOC_CHARS || 200_000),

  version: "1.0.0",
};

/** Directories that may hold the Yuque desktop client profile, most likely first. */
export function desktopProfileCandidates() {
  if (config.userDataDir) return [config.userDataDir];

  if (process.platform === "win32") {
    const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
    return ["yuque-desktop", "Yuque", "语雀"].map((name) => path.join(appData, name));
  }
  if (process.platform === "darwin") {
    const support = path.join(os.homedir(), "Library", "Application Support");
    return ["yuque-desktop", "Yuque", "语雀"].map((name) => path.join(support, name));
  }
  const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return ["yuque-desktop", "Yuque", "语雀"].map((name) => path.join(xdg, name));
}
