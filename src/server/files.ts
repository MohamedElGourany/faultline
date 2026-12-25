import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, join } from "node:path";
import { brotliCompressSync } from "node:zlib";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml", ".woff2": "font/woff2", ".map": "application/json",
};

/**
 * Everything the pages show was sent by strangers. React writes it as text. This is the second line of defence: even if
 * a script got into the page, the browser would not run it, and it could not send anything elsewhere.
 */
export const SECURITY_HEADERS = {
  "Content-Security-Policy": [
    "default-src 'none'", "script-src 'self'", "style-src 'self'", "font-src 'self'", "img-src 'self'", "connect-src 'self'",
    "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'", "require-trusted-types-for 'script'", "trusted-types 'none'",
  ].join("; "),
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Permissions-Policy": "camera=(), geolocation=(), microphone=()",
};

interface Entry {
  type: string;
  plain: Buffer;
  packed?: Buffer;
  tag: string;
  /** The build puts a hash of the content into the name. */
  permanent: boolean;
}

/** Serves the built web app from memory. All other addresses get the page, which finds out itself what to show. */
export class Files {
  readonly #entries = new Map<string, Entry>();

  constructor(folder: string) {
    if (!existsSync(folder)) return;
    for (const item of readdirSync(folder, { recursive: true, withFileTypes: true })) {
      if (!item.isFile()) continue;
      const path = join(item.parentPath, item.name);
      const plain = readFileSync(path);
      const type = TYPES[extname(path)];
      if (!type) continue;
      this.#entries.set(path.slice(folder.length).replaceAll("\\", "/"), {
        type,
        plain,
        ...(!path.endsWith(".woff2") && { packed: brotliCompressSync(plain) }),
        tag: `"${createHash("sha256").update(plain).digest("base64url").slice(0, 20)}"`,
        permanent: item.parentPath.endsWith("assets"),
      });
    }
  }

  handle(request: IncomingMessage, response: ServerResponse, url: URL): void {
    const entry = this.#entries.get(url.pathname) ?? (extname(url.pathname) === "" ? this.#entries.get("/index.html") : undefined);
    if (!entry || (request.method !== "GET" && request.method !== "HEAD")) {
      response.writeHead(entry ? 405 : 404, { "Content-Type": "text/plain; charset=utf-8", ...SECURITY_HEADERS });
      response.end(entry ? "Only GET is allowed here.\n" : this.#entries.size === 0 ? "The web app is not built. Run: npm run build\n" : "There is nothing here.\n");
      return;
    }
    const headers: Record<string, string> = {
      ...SECURITY_HEADERS, "Content-Type": entry.type, ETag: entry.tag, Vary: "Accept-Encoding",
      "Cache-Control": entry.permanent ? "public, max-age=31536000, immutable" : "no-cache",
    };
    if (request.headers["if-none-match"] === entry.tag) {
      response.writeHead(304, headers);
      response.end();
      return;
    }
    const packed = entry.packed && /\bbr\b/.test(String(request.headers["accept-encoding"] ?? "")) ? entry.packed : undefined;
    if (packed) headers["Content-Encoding"] = "br";
    const body = packed ?? entry.plain;
    headers["Content-Length"] = String(body.length);
    response.writeHead(200, headers);
    response.end(request.method === "HEAD" ? undefined : body);
  }
}
