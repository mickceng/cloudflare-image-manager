# Cloudflare 图片资产管理系统 V1.1

基于 Cloudflare Workers + R2 + KV。管理后台由 Worker 托管并通过 `ADMIN_TOKEN` 保护；图片文件通过 R2 自定义域名公开分发。无需自建服务器、无需 D1。

## 功能
- 多图上传、拖拽上传
- JPG / PNG / WebP / GIF / AVIF 格式校验
- 图片预览、名称、标签、大小、上传时间
- 搜索、复制图片外链、删除
- R2 对象通过自定义域名直接访问（图片外链公开）
- 管理 API 通过 Bearer 管理密码保护
- R2 存储桶不需要启用 `r2.dev` 公共开发 URL

## 1. 创建 Cloudflare 资源

在 Cloudflare 控制台创建一个 R2 bucket 和一个 KV namespace。也可以使用 Wrangler：

```bash
npx wrangler r2 bucket create your-image-bucket
npx wrangler kv namespace create IMAGE_META
```

本项目已将 R2 bucket 名称预填为 `blogimg`。KV 绑定需要填写 **Namespace ID**，不是 KV 空间名称；请在 Cloudflare Dashboard → Workers & Pages → KV → `blogimg` 中复制 Namespace ID，替换 `wrangler.toml` 里的 `REPLACE_WITH_BLOGIMG_KV_NAMESPACE_ID`。

## 2. 配置图片自定义域名（重要）

1. 准备一个已接入 Cloudflare DNS 的域名，例如 `img.example.com`。
2. 打开 Cloudflare Dashboard → R2 → 选择图片 bucket → Settings。
3. 在 **Custom Domains** 中添加 `img.example.com`，按控制台提示完成 DNS 配置和域名激活。
4. 确认该自定义域名已启用并可访问 R2 对象。R2 自定义域名用于公开读取图片；不要把管理后台或 Worker API 放在这个图片域名上。
5. 在 `wrangler.toml` 中设置：

```toml
[vars]
MAX_IMAGE_MB = "20"
PUBLIC_IMAGE_BASE_URL = "https://img.example.com"
```

`PUBLIC_IMAGE_BASE_URL` 必须是自定义域名的 HTTPS 根地址，不要在末尾添加 `/`，也不要填写 bucket 名称或对象路径。

**访问权限说明：** 本方案的“后台私有”指上传、列出、删除等管理 API 必须通过 `ADMIN_TOKEN` 验证；图片外链则按你的要求公开访问。R2 自定义域名是公开分发入口，任何拿到完整图片 URL 的人都可以查看图片。对象 key 使用随机 UUID，降低被猜中的可能，但这不等同于访问控制或保密存储。不要上传身份证件、合同、客户资料等敏感图片。

## 3. 设置管理员密码

在项目目录运行：

```bash
npx wrangler secret put ADMIN_TOKEN
```

输入一段足够长的随机密码。不要把密码写进前端或提交到 Git。

## 4. 本地预览与部署

```bash
npm install -D wrangler
npx wrangler dev
npx wrangler deploy
```

部署后访问 Worker 域名进入管理后台。管理后台域名和图片域名可以分开：例如 `admin.example.com` 指向 Worker，`img.example.com` 绑定 R2 bucket。

## 5. 图片链接格式

上传后系统返回类似下面的公开图片地址：

```text
https://img.example.com/images/2026/12/随机UUID.webp
```

图片列表和上传接口会优先使用 `PUBLIC_IMAGE_BASE_URL` 生成链接。如果未设置该变量，则回退到 Worker 的 `/i/<UUID>` 代理地址，便于本地测试或尚未配置自定义域名时使用。

## 6. 重要说明
- 默认单张图片最大 20 MB，可在 `wrangler.toml` 修改 `MAX_IMAGE_MB`。
- 图片原文件存入 R2，元数据存入 KV。KV 是最终一致性存储，列表在短时间内可能有轻微延迟。
- 删除图片会同时删除 R2 对象和 KV 元数据；由于 CDN 缓存，已缓存的公开图片可能不会立即从所有边缘节点消失。
- 当前是单管理员共享密钥方案，不包含多用户、审计日志、图片编辑和大文件分片上传。
- 当前禁用 SVG，并校验常见图片文件签名。
- 如果以后要支持真正的私密图片，请另做鉴权 Worker / 短时签名 URL，不要将私密文件放在公开 R2 自定义域名下。
