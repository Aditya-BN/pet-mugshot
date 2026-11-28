import FILES from "./static.generated.js";

const decoded = new Map();

export function serveStatic(pathname) {
  const f = FILES[pathname];
  if (!f) return null;
  if (!decoded.has(pathname)) decoded.set(pathname, Uint8Array.from(atob(f.b64), (c) => c.charCodeAt(0)));
  return new Response(decoded.get(pathname), {
    headers: { "content-type": f.type, "cache-control": f.cache, "x-content-type-options": "nosniff" },
  });
}
