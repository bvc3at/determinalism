// Serves the built site like GitHub Pages: below the name of the repository, and with 404.html for the rest.
import { readFile, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const BASE = "/determinalism/";
const dist = fileURLToPath(new URL("../dist", import.meta.url));
const types: Record<string, string> = {
  ".css": "text/css",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".json": "application/json",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
  ".woff2": "font/woff2",
  ".xml": "application/xml",
};

createServer(async ({ url = "/" }, response) => {
  const { pathname } = new URL(url, "http://localhost");
  let file = join(dist, normalize(decodeURIComponent(pathname.slice(BASE.length - 1))));
  if (pathname.endsWith("/")) file = join(file, "index.html");
  const found = pathname.startsWith(BASE) && (await stat(file).catch(() => undefined))?.isFile();
  if (!found) file = join(dist, "404.html");
  response.writeHead(found ? 200 : 404, {
    "Content-Type": types[extname(file)] ?? "application/octet-stream",
  });
  response.end(await readFile(file));
}).listen(Number(process.argv[2]), "127.0.0.1");
