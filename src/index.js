const META_PREFIX = "image:";
const ALLOWED_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif", "image/avif"]);

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", ...headers } });
}
function error(message, status = 400) { return json({ error: message }, status); }
function getToken(request) { return (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, ""); }
function authorized(request, env) { return !!env.ADMIN_TOKEN && getToken(request) === env.ADMIN_TOKEN; }
function safeName(name) { return (name || "image").normalize("NFKC").replace(/[\\/\0-\x1f]/g, "_").replace(/\s+/g, "-").slice(0, 100) || "image"; }
function publicImageUrl(env, requestUrl, meta) {
  const base = String(env.PUBLIC_IMAGE_BASE_URL || "").replace(/\/+$/, "");
  // R2 custom domain serves the object directly; only the management API stays behind the Worker.
  return base ? `${base}/${meta.key.split("/").map(encodeURIComponent).join("/")}` : `${new URL(requestUrl).origin}/i/${meta.id}`;
}
function extFor(type) { return ({ "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif", "image/avif": "avif" })[type] || "bin"; }
async function matchesImageSignature(file) {
  const b = new Uint8Array(await file.slice(0, 16).arrayBuffer());
  const ascii = (a, start, value) => value.split("").every((c, i) => a[start + i] === c.charCodeAt(0));
  if (file.type === "image/jpeg") return b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
  if (file.type === "image/png") return b[0] === 0x89 && ascii(b, 1, "PNG\r\n\x1a\n");
  if (file.type === "image/gif") return ascii(b, 0, "GIF87a") || ascii(b, 0, "GIF89a");
  if (file.type === "image/webp") return ascii(b, 0, "RIFF") && ascii(b, 8, "WEBP");
  if (file.type === "image/avif") return ascii(b, 4, "ftyp") && (ascii(b, 8, "avif") || ascii(b, 8, "avis"));
  return false;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/api/health" && request.method === "GET") return json({ ok: true, service: "image-manager" });
    if (path === "/api/login" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      if (!env.ADMIN_TOKEN || body.token !== env.ADMIN_TOKEN) return error("管理密码不正确", 401);
      return json({ ok: true });
    }

    // Public image delivery. The object itself is stored privately in R2 and streamed by this Worker.
    if (path.startsWith("/i/") && request.method === "GET") {
      const id = decodeURIComponent(path.slice(3));
      if (!/^[a-f0-9-]{36}$/i.test(id)) return error("图片不存在", 404);
      const raw = await env.IMAGE_META.get(META_PREFIX + id);
      if (!raw) return error("图片不存在", 404);
      const meta = JSON.parse(raw);
      const object = await env.IMAGES_BUCKET.get(meta.key);
      if (!object) return error("图片文件不存在", 404);
      const headers = new Headers();
      object.writeHttpMetadata(headers);
      headers.set("etag", object.httpEtag);
      headers.set("cache-control", "public, max-age=31536000, immutable");
      headers.set("x-content-type-options", "nosniff");
      return new Response(object.body, { headers });
    }

    // Public gallery API: no admin login required.
    if (path === "/api/public/images" && request.method === "GET") {
      const items = [];
      let cursor;

      do {
        const page = await env.IMAGE_META.list({
          prefix: META_PREFIX,
          limit: 1000,
          ...(cursor ? { cursor } : {})
        });

        const batch = await Promise.all(page.keys.map(async item => {
          const raw = await env.IMAGE_META.get(item.name);
          if (!raw) return null;

          const meta = JSON.parse(raw);

          return {
            id: meta.id,
            title: meta.title || meta.name || "未命名",
            name: meta.name,
            type: meta.type,
            size: meta.size,
            uploadedAt: meta.uploadedAt,
            tags: meta.tags || [],
            url: publicImageUrl(env, request.url, meta)
          };
        }));

        items.push(...batch.filter(Boolean));
        cursor = page.list_complete ? undefined : page.cursor;
      } while (cursor);

      items.sort((a, b) =>
        (b.uploadedAt || "").localeCompare(a.uploadedAt || "")
      );

      return json(items, 200, {
        "cache-control": "public, max-age=60"
      });
    }

    if (path.startsWith("/api/")) {
      if (!authorized(request, env)) return error("未授权，请重新登录", 401);

      if (path === "/api/upload" && request.method === "POST") {
        const form = await request.formData();
        const file = form.get("file");
        if (!(file instanceof File)) return error("请选择图片文件");
        if (!ALLOWED_TYPES.has(file.type)) return error("仅支持 JPG、PNG、WebP、GIF、AVIF 图片");
        if (!(await matchesImageSignature(file))) return error("文件内容与图片格式不匹配");
        const maxBytes = Number(env.MAX_IMAGE_MB || 20) * 1024 * 1024;
        if (file.size <= 0 || file.size > maxBytes) return error(`图片大小需在 1 字节至 ${env.MAX_IMAGE_MB || 20} MB 之间`);
        const id = crypto.randomUUID();
        const now = new Date();
        const key = `images/${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, "0")}/${id}.${extFor(file.type)}`;
        const title = String(form.get("title") || file.name).slice(0, 160);
        const tags = String(form.get("tags") || "").split(/[，,]/).map(s => s.trim()).filter(Boolean).slice(0, 10);
        await env.IMAGES_BUCKET.put(key, file.stream(), { httpMetadata: { contentType: file.type, contentDisposition: "inline", cacheControl: "public, max-age=31536000, immutable" }, customMetadata: { originalName: safeName(file.name) } });
        const meta = { id, key, name: file.name, title, type: file.type, size: file.size, uploadedAt: now.toISOString(), tags };
        await env.IMAGE_META.put(META_PREFIX + id, JSON.stringify(meta));
        return json({ ...meta, url: publicImageUrl(env, request.url, meta) }, 201);
      }

      if (path === "/api/images" && request.method === "GET") {
        const limit = Math.min(Math.max(Number(url.searchParams.get("limit") || 100), 1), 500);
        const cursor = url.searchParams.get("cursor") || undefined;
        const page = await env.IMAGE_META.list({ prefix: META_PREFIX, limit, cursor });
        const items = await Promise.all(page.keys.map(async item => {
          const raw = await env.IMAGE_META.get(item.name);
          if (!raw) return null;
          const meta = JSON.parse(raw);
          return { ...meta, url: publicImageUrl(env, request.url, meta) };
        }));
        items.sort((a, b) => (b?.uploadedAt || "").localeCompare(a?.uploadedAt || ""));
        return json({ items: items.filter(Boolean), cursor: page.list_complete ? null : page.cursor, complete: page.list_complete });
      }

      const deleteMatch = path.match(/^\/api\/images\/([a-f0-9-]{36})$/i);
      if (deleteMatch && request.method === "DELETE") {
        const id = deleteMatch[1];
        const raw = await env.IMAGE_META.get(META_PREFIX + id);
        if (!raw) return error("图片不存在", 404);
        const meta = JSON.parse(raw);
        await env.IMAGES_BUCKET.delete(meta.key);
        await env.IMAGE_META.delete(META_PREFIX + id);
        return json({ ok: true });
      }
      return error("接口不存在", 404);
    }

    if (env.ASSETS) return env.ASSETS.fetch(request);
    return new Response("Not found", { status: 404 });
  }
};
