// オーディオブックのクリップ用 Supabase Edge Function
// action: books（Book Listの本一覧） / bookInfo・updateBook・uploadCover（本の情報を直す） / searchBooks（本を探す） / newBook（本を追加・あらすじ） / transcribe（文字起こし＋整える）
//         save（Pointsに追記） / questions・hint・draft・saveAnswers（感想文） / keywords（Keywordを足す）
// 使うシークレット: ALLOWED_EMAIL, OPENAI_API_KEY, ANTHROPIC_API_KEY, NOTION_API_KEY
// Book List のデータソースIDは秘密情報ではないので直接書いている（BOOK_DATA_SOURCE_ID で上書き可）

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const env = (...keys: string[]) => {
  for (const k of keys) {
    const v = Deno.env.get(k) ?? Deno.env.get(k.toLowerCase()) ?? Deno.env.get(k.toUpperCase());
    if (v) return v;
  }
  return "";
};
const BOOK_DS = () => env("BOOK_DATA_SOURCE_ID") || "d5aa5bed-c4a2-48c4-a8c4-c60f033f6914";

// ── 全アプリ共通の設定（app_settings テーブル）からモデル名を読む ──
let settingsCache: { at: number; map: Record<string, unknown> } | null = null;
async function setting(key: string, fallback: string): Promise<string> {
  if (!settingsCache || Date.now() - settingsCache.at > 60_000) {
    const map: Record<string, unknown> = {};
    try {
      const k = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
      const r = await fetch(`${Deno.env.get("SUPABASE_URL")}/rest/v1/app_settings?select=app,key,value&app=in.(global,book-clip)`, { headers: { apikey: k, Authorization: `Bearer ${k}` } });
      if (r.ok) for (const row of await r.json()) map[row.app === "global" ? `global.${row.key}` : row.key] = row.value;
    } catch (e) { console.error("app_settings", e); }
    settingsCache = { at: Date.now(), map };
  }
  const v = settingsCache.map[key];
  return typeof v === "string" && v.trim() ? v.trim() : fallback;
}

// ── 料金（共通設定の料金表 global.prices と為替 global.usd_jpy を使う。USD／100万トークン） ──
const PRICE_FALLBACK: Record<string, any> = {
  "gpt-4o-transcribe": { ain: 6, in: 2.5, out: 10 }, "gpt-4o-mini-transcribe": { ain: 3, in: 1.25, out: 5 },
  "claude-sonnet-5-5": { in: 2, out: 10 }, "claude-haiku-5-5": { in: 0.1, out: 0.5 }, "claude-opus-5-5": { in: 4, out: 20 },
};
type Cost = { usd: number };
async function priceOf(model: string) {
  await setting("_", "");
  const p = settingsCache?.map["global.prices"] as Record<string, any> | undefined;
  return { p: p?.[model] ?? PRICE_FALLBACK[model], perMin: p?.[`${model}_per_min`] };
}
async function addCost(cost: Cost | undefined, model: string, tin: number, tout: number, ain = 0, sec = 0) {
  if (!cost) return;
  const { p, perMin } = await priceOf(model);
  if (typeof perMin === "number" && sec) cost.usd += (sec / 60) * perMin;
  else if (p) cost.usd += (ain * (p.ain ?? p.in) + tin * p.in + tout * p.out) / 1e6;
}
async function toYen(usd: number) {
  await setting("_", "");
  const fx = Number(settingsCache?.map["global.usd_jpy"]) || 155;
  return Math.round(usd * fx * 100) / 100;
}

async function isAllowedUser(req: Request) {
  const token = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!token) return false;
  const r = await fetch(`${env("SUPABASE_URL")}/auth/v1/user`, { headers: { Authorization: `Bearer ${token}`, apikey: env("SUPABASE_ANON_KEY") } });
  if (!r.ok) return false;
  const u = await r.json();
  const allowed = env("ALLOWED_EMAIL").toLowerCase().split(",").map((x) => x.trim()).filter(Boolean);
  return !!u.email && allowed.includes(String(u.email).toLowerCase());
}
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "POSTのみ対応" }, 405);
  if (!(await isAllowedUser(req))) return json({ error: "ログインし直してください" }, 401);
  try {
    const ct = req.headers.get("content-type") ?? "";
    if (ct.includes("multipart/form-data")) {
      const form = await req.formData();
      if (form.get("action") === "transcribe") return json(await transcribe(form));
      if (form.get("action") === "uploadCover") return json(await uploadCover(form));
      return json({ error: "不明な処理" }, 400);
    }
    const body = await req.json();
    if (body.action === "books") return json(await books(body));
    if (body.action === "newBook") return json(await newBook(body));
    if (body.action === "tidy") return json({ text: await tidy(body.kind, body.text, body.book ?? "") });
    if (body.action === "save") return json(await save(body));
    if (body.action === "questions") return json(await questions(body));
    if (body.action === "hint") return json(await hint(body));
    if (body.action === "draft") return json(await draft(body));
    if (body.action === "saveAnswers") return json(await saveAnswers(body));
    if (body.action === "searchBooks") return json(await searchBooks(body));
    if (body.action === "keywords") return json(await keywords(body));
    if (body.action === "bookInfo") return json(await bookInfo(body));
    if (body.action === "updateBook") return json(await updateBook(body));
    return json({ error: "不明な処理" }, 400);
  } catch (e) {
    console.error(e);
    return json({ error: String((e as Error).message ?? e) }, 500);
  }
});

// ---------- Notion ----------
async function notion(path: string, method: string, body?: unknown) {
  const r = await fetch(`https://api.notion.com/v1/${path}`, {
    method,
    headers: { Authorization: `Bearer ${env("NOTION_API_KEY", "NOTION_TOKEN")}`, "Notion-Version": "2025-09-03", "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const d = await r.json();
  if (!r.ok) {
    const msg = d.message ?? String(r.status);
    if (r.status === 404 || /Could not find/i.test(msg)) {
      throw new Error("NotionのBook Listが見えません。Book Listの「…」→「接続」から、このアプリで使っているインテグレーションを追加してください");
    }
    throw new Error(`Notion: ${msg}`);
  }
  return d;
}
const plain = (rt: any[] = []) => rt.map((t) => t.plain_text ?? t.text?.content ?? "").join("");
const rt = (s: string) => [{ type: "text", text: { content: s.slice(0, 1900) } }];

async function books(body: any) {
  const q = String(body.q ?? "").trim();
  // 並び順：edited（最後に編集した順）/ created（追加した順）/ finish・reading（読み終えた日の新しい順。reading は画面側で途中の本を上にする）
  const sort = String(body.sort ?? "edited");
  const sorts = sort === "created" ? [{ timestamp: "created_time", direction: "descending" }]
    : sort === "finish" || sort === "reading" ? [{ property: "Finish Day", direction: "descending" }, { timestamp: "last_edited_time", direction: "descending" }]
    : [{ timestamp: "last_edited_time", direction: "descending" }];
  const d = await notion(`data_sources/${BOOK_DS()}/query`, "POST", {
    page_size: 100,
    sorts,
    ...(q ? { filter: { property: "Title", title: { contains: q } } } : {}),
  });
  return {
    books: (d.results ?? []).map((p: any) => ({
      id: p.id,
      title: plain(p.properties?.Title?.title),
      app: p.properties?.["Book App"]?.select?.name ?? "",
      score: p.properties?.Score?.select?.name ?? "",
      finish: p.properties?.["Finish Day"]?.date?.start ?? "",
      url: p.url,
      edited: p.last_edited_time,
    })).filter((b: any) => b.title),
  };
}

// ---------- 本の情報（Book Listの項目）を読む・直す。AIは使わないので無料 ----------
const coverUrl = (f: any) => f?.type === "external" ? f.external?.url : f?.file?.url ?? "";
async function bookInfo(body: any) {
  const [p, ds] = await Promise.all([notion(`pages/${body.pageId}`, "GET"), notion(`data_sources/${BOOK_DS()}`, "GET")]);
  const pr = p.properties ?? {}, sc = ds.properties ?? {};
  // 以前このアプリが外部リンクで入れた表紙（ファイル表示になっている）を、画像としてアップロードし直す
  const f0 = pr.Cover?.files?.[0];
  if (f0?.type === "external" && pr.Cover.files.length === 1 && !/\.(jpe?g|png|gif|webp)(\?|$)/i.test(f0.external?.url ?? "")) {
    try {
      const np = await notion(`pages/${body.pageId}`, "PATCH", { properties: { Cover: { files: await coverFiles(f0.external.url) } } });
      pr.Cover = np.properties?.Cover ?? pr.Cover;
    } catch (e) { console.error("cover fix", e); }
  }
  const opts = (k: string) => (sc[k]?.select?.options ?? sc[k]?.multi_select?.options ?? []).map((o: any) => o.name);
  return {
    info: {
      title: plain(pr.Title?.title), author: plain(pr["著者"]?.rich_text), year: pr["出版年"]?.number ?? "",
      app: pr["Book App"]?.select?.name ?? "", score: pr.Score?.select?.name ?? "",
      categories: (pr.Category?.multi_select ?? []).map((o: any) => o.name),
      finish: pr["Finish Day"]?.date?.start?.slice(0, 10) ?? "", count: pr["回数"]?.number ?? "",
      pause: !!pr.pause?.checkbox, cover: coverUrl(pr.Cover?.files?.[0]), url: p.url,
    },
    options: { app: opts("Book App"), score: opts("Score"), category: opts("Category") },
  };
}
async function updateBook(body: any) {
  const v = body.info ?? {}, properties: any = {};
  if ("title" in v) { const t = String(v.title).trim(); if (!t) throw new Error("書名は空にできません"); properties.Title = { title: rt(t) }; }
  if ("author" in v) properties["著者"] = { rich_text: String(v.author).trim() ? rt(String(v.author).trim()) : [] };
  if ("year" in v) properties["出版年"] = { number: Number(v.year) || null };
  if ("count" in v) properties["回数"] = { number: v.count === "" || v.count == null ? null : Number(v.count) };
  if ("app" in v) properties["Book App"] = { select: v.app ? { name: String(v.app) } : null };
  if ("score" in v) properties.Score = { select: v.score ? { name: String(v.score) } : null };
  if ("categories" in v) properties.Category = { multi_select: (v.categories ?? []).map((n: string) => ({ name: String(n) })) };
  if ("finish" in v) properties["Finish Day"] = { date: /^\d{4}-\d{2}-\d{2}$/.test(String(v.finish)) ? { start: String(v.finish) } : null };
  if ("pause" in v) properties.pause = { checkbox: !!v.pause };
  if ("coverUrl" in v) properties.Cover = { files: /^https:\/\//.test(String(v.coverUrl)) ? await coverFiles(String(v.coverUrl)) : [] };
  if (!Object.keys(properties).length) return { ok: true };
  await notion(`pages/${body.pageId}`, "PATCH", { properties });
  return { ok: true };
}
// 画像を Notion にアップロードする（外部リンクのままだと Notion が画像と見なさず「cover.jpg」のファイル表示になるため）
async function uploadImage(file: Blob): Promise<string> {
  const type = file.type && file.type.startsWith("image/") ? file.type : "image/jpeg";
  const ext = type.includes("png") ? "png" : type.includes("webp") ? "webp" : type.includes("gif") ? "gif" : "jpg";
  const up = await notion("file_uploads", "POST", { filename: `cover.${ext}`, content_type: type });
  const fd = new FormData(); fd.append("file", new Blob([await file.arrayBuffer()], { type }), `cover.${ext}`);
  const r = await fetch(`https://api.notion.com/v1/file_uploads/${up.id}/send`, {
    method: "POST", headers: { Authorization: `Bearer ${env("NOTION_API_KEY", "NOTION_TOKEN")}`, "Notion-Version": "2025-09-03" }, body: fd,
  });
  if (!r.ok) throw new Error("Notion: 画像を送れませんでした（" + ((await r.json().catch(() => ({}))).message ?? r.status) + "）");
  return up.id;
}
// ネット上の表紙画像を取ってきて、Notion の Cover 用の値にする
async function coverFiles(url: string) {
  const r = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0 book-clip" } });
  const ct = r.headers.get("content-type") ?? "";
  if (!r.ok || !ct.startsWith("image/")) throw new Error("表紙画像を取ってこられませんでした");
  const blob = await r.blob();
  if (blob.size < 200) throw new Error("表紙画像が空でした");
  const id = await uploadImage(new Blob([await blob.arrayBuffer()], { type: ct }));
  return [{ type: "file_upload", file_upload: { id }, name: "cover." + (ct.includes("png") ? "png" : "jpg") }];
}
// iPhoneで選んだ写真を Notion にアップロードして Cover に入れる
async function uploadCover(form: FormData) {
  const pageId = String(form.get("pageId") ?? ""), file = form.get("file") as File | null;
  if (!pageId || !file) throw new Error("写真がありません");
  const id = await uploadImage(file);
  const p = await notion(`pages/${pageId}`, "PATCH", { properties: { Cover: { files: [{ type: "file_upload", file_upload: { id }, name: "cover.jpg" }] } } });
  return { cover: coverUrl(p.properties?.Cover?.files?.[0]) };
}

// ---------- 本を探す（Googleブックス → 国立国会図書館の順） ----------
async function searchBooks(body: any) {
  const q = String(body.q ?? "").trim();
  if (!q) throw new Error("書名を入れてください");
  let items: any[] = [];
  try {
    // キーなしだと共用の上限ですぐ止まるので、Google Cloud の APIキーを使う（GOOGLE_BOOKS_KEY → GOOGLE_PSI_KEY の順）
    const key = env("GOOGLE_BOOKS_KEY") || env("GOOGLE_PSI_KEY");
    const url = `https://www.googleapis.com/books/v1/volumes?q=${encodeURIComponent(q)}&maxResults=12&printType=books&langRestrict=ja`;
    let r = await fetch(key ? `${url}&key=${key}` : url);
    if (!r.ok && key) { console.error("google books (key)", r.status, (await r.text()).slice(0, 300)); r = await fetch(url); }
    if (r.ok) {
      const d = await r.json();
      items = (d.items ?? []).map((v: any) => {
        const i = v.volumeInfo ?? {};
        const isbn = (i.industryIdentifiers ?? []).find((x: any) => x.type === "ISBN_13")?.identifier ?? (i.industryIdentifiers ?? [])[0]?.identifier ?? "";
        const img = (i.imageLinks?.thumbnail ?? i.imageLinks?.smallThumbnail ?? "").replace(/^http:/, "https:").replace("&edge=curl", "");
        return {
          title: [i.title, i.subtitle].filter(Boolean).join(" "),
          author: (i.authors ?? []).join("、"),
          year: Number(String(i.publishedDate ?? "").slice(0, 4)) || null,
          publisher: i.publisher ?? "",
          description: i.description ?? "",
          cover: img, isbn,
        };
      });
    } else console.error("google books", r.status, (await r.text()).slice(0, 300));
  } catch (e) { console.error("google books", e); }

  if (items.length < 3) {
    // 国立国会図書館サーチ：書名で探し、なければ全体（any）で探す
    const unesc = (s: string) => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").trim();
    const tag = (s: string, t: string) => unesc((s.match(new RegExp(`<${t}(?:\\s[^>]*)?>([\\s\\S]*?)</${t}>`)) ?? [])[1] ?? "");
    for (const param of ["title", "any"]) {
      try {
        const r = await fetch(`https://ndlsearch.ndl.go.jp/api/opensearch?${param}=${encodeURIComponent(q)}&cnt=15`, { headers: { "User-Agent": "book-clip/1.0" } });
        const xml = await r.text();
        if (!r.ok) { console.error("ndl", param, r.status, xml.slice(0, 200)); continue; }
        const parts = xml.split(/<item(?:\s[^>]*)?>/).slice(1);
        console.log("ndl", param, "items", parts.length, parts.length ? "" : xml.slice(0, 400));
        for (const it of parts) {
          const isbn = (it.match(/<dc:identifier[^>]*ISBN[^>]*>([^<]+)</) ?? [])[1]?.replace(/-/g, "") ?? "";
          const author = (tag(it, "author") || tag(it, "dc:creator")).replace(/\s*\[?著\]?$/, "");
          items.push({
            title: tag(it, "dc:title") || tag(it, "title"),
            author,
            year: Number((tag(it, "dcterms:issued") || tag(it, "dc:date")).match(/\d{4}/)?.[0]) || null,
            publisher: tag(it, "dc:publisher"), description: "", // NDLの説明欄は紹介文ではないので使わない
            cover: isbn ? `https://ndlsearch.ndl.go.jp/thumbnail/${isbn}.jpg` : "", isbn,
          });
        }
        if (parts.length) break;
      } catch (e) { console.error("ndl", param, e); }
    }
  }
  // 同じ本の重複をまとめる
  const seen = new Set<string>();
  items = items.filter((b) => {
    if (!b.title) return false;
    const k = b.isbn || `${b.title}|${b.author}`;
    if (seen.has(k)) return false;
    seen.add(k); return true;
  }).slice(0, 12);
  return { items };
}

// 紹介文から2〜3文のあらすじを作る（紹介文がないときは作らない）
async function makeSummary(title: string, description: string) {
  const desc = description.replace(/<[^>]+>/g, "").trim();
  if (desc.length < 20) return "";
  return claude(`次は本『${title}』の出版社などによる紹介文です。これをもとに、この本のあらすじ・内容を日本語で2〜3文にまとめてください。
- 紹介文に書かれていることだけを使う。宣伝文句（「話題の」「必読」など）は省く
- 小説の場合、結末のネタバレはしない
- まとめた文章だけを出力する

---
${desc.slice(0, 4000)}`, 600);
}

// テンプレート（New Book）のブロックを作成用の形に写す
const TEMPLATE_ID = () => env("BOOK_TEMPLATE_ID") || "eee0a18a-852f-489f-87d5-5f10559bf510";
const copyRich = (r: any[] = []) => r.map((t) => ({ type: "text", text: { content: (t.plain_text ?? "").slice(0, 1900) }, annotations: t.annotations }));
async function copyBlocks(id: string, depth = 0): Promise<any[]> {
  const out: any[] = [];
  for (const b of await children(id)) {
    const t = b.type, v = b[t] ?? {};
    let blk: any = null;
    if (t === "divider") blk = { divider: {} };
    else if (/^heading_[123]$/.test(t)) blk = { [t]: { rich_text: copyRich(v.rich_text), color: v.color, is_toggleable: v.is_toggleable } };
    else if (["paragraph", "bulleted_list_item", "numbered_list_item", "quote", "toggle", "to_do"].includes(t)) blk = { [t]: { rich_text: copyRich(v.rich_text), color: v.color, ...(t === "to_do" ? { checked: false } : {}) } };
    else if (t === "callout") blk = { callout: { rich_text: copyRich(v.rich_text), color: v.color, ...(v.icon?.type === "emoji" ? { icon: v.icon } : {}) } };
    if (!blk) continue;
    if (b.has_children && depth < 1 && t !== "divider") blk[t].children = await copyBlocks(b.id, depth + 1);
    out.push({ object: "block", type: t, ...blk });
  }
  return out;
}

async function newBook(body: any) {
  const title = String(body.title ?? "").trim();
  if (!title) throw new Error("書名を入れてください");
  const properties: any = { Title: { title: rt(title) } };
  if (body.app) properties["Book App"] = { select: { name: String(body.app) } };
  if (body.author) properties["著者"] = { rich_text: rt(String(body.author)) };
  if (Number(body.year)) properties["出版年"] = { number: Number(body.year) };
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(body.finishDay ?? ""))) properties["Finish Day"] = { date: { start: String(body.finishDay) } };
  if (body.withCover && /^https:\/\//.test(body.cover ?? "")) {
    try { properties["Cover"] = { files: await coverFiles(String(body.cover)) }; } catch (e) { console.error("cover", e); }
  }
  const parent = { type: "data_source_id", data_source_id: BOOK_DS() };

  // あらすじ（紹介文があるときだけ）を Thoughts の前に置く
  let summary = "";
  try { summary = await makeSummary(title, String(body.description ?? "")); } catch (e) { console.error("summary", e); }
  const head = summary ? [
    { object: "block", type: "heading_1", heading_1: { rich_text: rt("あらすじ") } },
    ...summary.split(/\n+/).filter((s) => s.trim()).map((s) => ({ object: "block", type: "paragraph", paragraph: { rich_text: rt(s.trim()) } })),
    { object: "block", type: "divider", divider: {} },
  ] : [];

  let page: any;
  try {
    const blocks = [...head, ...(await copyBlocks(TEMPLATE_ID()))];
    page = await notion("pages", "POST", { parent, properties, children: blocks.slice(0, 100) });
    for (let i = 100; i < blocks.length; i += 100) await notion(`blocks/${page.id}/children`, "PATCH", { children: blocks.slice(i, i + 100) });
  } catch (e) {
    // テンプレートが読めないときは Notion のテンプレート機能に任せる（あらすじは最後に足す）
    console.error("copy template", e);
    try { page = await notion("pages", "POST", { parent, properties, template: { type: "default" } }); }
    catch { page = await notion("pages", "POST", { parent, properties }); }
    if (head.length) await notion(`blocks/${page.id}/children`, "PATCH", { children: head });
  }
  return { book: { id: page.id, title, app: body.app ?? "", url: page.url }, summary: !!summary };
}

async function children(id: string) {
  const out: any[] = [];
  let cursor = "";
  do {
    const r = await notion(`blocks/${id}/children?page_size=100${cursor ? `&start_cursor=${cursor}` : ""}`, "GET");
    out.push(...r.results);
    cursor = r.has_more ? r.next_cursor : "";
  } while (cursor);
  return out;
}
const headingText = (b: any) => (b.type?.startsWith("heading_") ? plain(b[b.type]?.rich_text).trim() : null);
const isEmptyItem = (b: any) => b.type === "bulleted_list_item" && !plain(b.bulleted_list_item?.rich_text).trim() && !b.has_children;

// 本のページの「Points」見出しの下（最後の項目のあと）にクリップを足す
async function save(body: any) {
  const pageId = String(body.pageId ?? "");
  const clips: { quote: string; points: string; note?: string }[] = body.clips ?? [];
  if (!pageId) throw new Error("本を選んでください");
  const items = clips.filter((c) => c.quote?.trim() || c.points?.trim());
  if (!items.length) throw new Error("保存する内容がありません");

  const blocks = items.map((c) => {
    const pts = String(c.points ?? "").split("\n").map((s) => s.replace(/^\s*[-・*•]\s*/, "").trim()).filter(Boolean);
    const quote = String(c.quote ?? "").trim() || "（本文なし）";
    const kids = [
      ...(c.note?.trim() ? [{ object: "block", type: "paragraph", paragraph: { rich_text: [{ type: "text", text: { content: c.note.trim().slice(0, 200) }, annotations: { color: "gray" } }] } }] : []),
      ...pts.map((p) => ({ object: "block", type: "bulleted_list_item", bulleted_list_item: { rich_text: [{ type: "text", text: { content: "💭 " + p.slice(0, 1900) } }] } })),
    ];
    return { object: "block", type: "bulleted_list_item", bulleted_list_item: { rich_text: rt(quote), ...(kids.length ? { children: kids } : {}) } };
  });

  // テンプレートの反映が遅れることがあるので、見出しが見つからなければ少し待つ
  let list: any[] = [], idx = -1;
  for (let i = 0; i < 3; i++) {
    list = await children(pageId);
    idx = list.findIndex((b) => /^points$/i.test(headingText(b) ?? ""));
    if (idx >= 0) break;
    await new Promise((r) => setTimeout(r, 1500));
  }

  if (idx < 0) {
    await notion(`blocks/${pageId}/children`, "PATCH", {
      children: [{ object: "block", type: "heading_1", heading_1: { rich_text: rt("Points") } }, ...blocks],
    });
    return { ok: true, added: blocks.length, note: "Points見出しがなかったので、ページの最後に作りました" };
  }

  // Points の範囲（次の区切り線か見出しまで）
  let end = idx + 1;
  while (end < list.length && list[end].type !== "divider" && headingText(list[end]) === null) end++;
  const section = list.slice(idx + 1, end);
  for (const b of section) if (isEmptyItem(b)) await notion(`blocks/${b.id}`, "DELETE");
  const kept = section.filter((b) => !isEmptyItem(b));
  const after = kept.length ? kept[kept.length - 1].id : list[idx].id;
  await notion(`blocks/${pageId}/children`, "PATCH", { children: blocks, after });
  return { ok: true, added: blocks.length };
}

// ---------- 文字起こし ----------
async function transcribe(form: FormData) {
  const file = form.get("file") as File;
  const kind = String(form.get("kind") ?? "clip"); // clip（本の音声） / point（自分の感想）
  const book = String(form.get("book") ?? "");
  const q = String(form.get("q") ?? "");
  if (!file) throw new Error("音声がありません");
  const fd = new FormData();
  fd.append("file", file, file.name || "audio.m4a");
  const tm = await setting("transcribe_model", "gpt-4o-transcribe");
  const cost: Cost = { usd: 0 };
  fd.append("model", tm);
  fd.append("language", "ja");
  fd.append("response_format", "json");
  if (book) fd.append("prompt", `書名: ${book}`);
  const r = await fetch("https://api.openai.com/v1/audio/transcriptions", {
    method: "POST",
    headers: { Authorization: `Bearer ${env("OPENAI_API_KEY")}` },
    body: fd,
  });
  const d = await r.json();
  if (!r.ok) throw new Error(`文字起こし: ${d.error?.message ?? r.status}`);
  const u = d.usage ?? {};
  if (u.input_tokens != null) await addCost(cost, tm, u.input_token_details?.text_tokens ?? 0, u.output_tokens ?? 0, u.input_token_details?.audio_tokens ?? u.input_tokens);
  else await addCost(cost, tm, 0, 0, 0, u.seconds ?? Number(form.get("seconds") ?? 0));
  const raw = String(d.text ?? "").trim();
  if (!raw) return { raw, text: "", usd: cost.usd, yen: await toYen(cost.usd) };
  let text = raw;
  try { text = await tidy(kind, raw, book, q, cost); } catch (e) { console.error("tidy", e); }
  return { raw, text, usd: cost.usd, yen: await toYen(cost.usd) };
}

const CLIP_PROMPT = (book: string) => `以下はオーディオブック${book ? `『${book}』` : ""}の一部を、スピーカーの音をマイクで拾って文字起こししたものです。
次の点だけ直して、本文だけを出力してください（前置き・説明・引用符は付けない）。
- 聞き間違いと思われる語を、文脈と書名から自然な言葉に直す
- 最初と最後で途中から／途中までしか入っていない言葉の切れ端を取り除く
- 適切に句読点を打ち、意味のまとまりで改行する
- 言い回しや語順は変えない。要約しない。書かれていない内容を足さない`;

const POINT_PROMPT = (book: string) => `以下は、本${book ? `『${book}』` : ""}の一節を聞いたあとに、本人が感想や気づきを話した音声の文字起こしです。
話し言葉を、本人の言葉づかいを生かした短い箇条書き（1〜3個）に整えてください。
- 「えー」「なんか」などの言いよどみは取る
- 話していない内容や解釈は足さない
- 各行を「- 」で始め、箇条書きだけを出力する`;

const ANSWER_PROMPT = (book: string, q: string) => `以下は、本${book ? `『${book}』` : ""}の感想文の設問「${q}」に、本人が声で答えた文字起こしです。
話し言葉を、本人が書いたような自然な文章に整えてください。
- 「えー」「なんか」などの言いよどみや言い直しは取る
- 本人の言葉づかい・考えをそのまま生かす。話していない内容・解釈・きれいな結論は足さない
- です・ます調にはせず、本人の口調に近い常体（〜だ、〜と思った）で書く
- 整えた文章だけを出力する（前置きや見出しは付けない）`;

async function claude(prompt: string, maxTokens = 2000, cost?: Cost) {
  const model = await setting("tidy_model", "claude-sonnet-5-5");
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": env("ANTHROPIC_API_KEY"), "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model, max_tokens: maxTokens, messages: [{ role: "user", content: prompt }] }),
  });
  const d = await r.json();
  if (!r.ok) throw new Error(`Claude: ${d.error?.message ?? r.status}`);
  await addCost(cost, model, d.usage?.input_tokens ?? 0, d.usage?.output_tokens ?? 0);
  return (d.content ?? []).map((c: any) => c.text ?? "").join("").trim();
}

async function tidy(kind: string, text: string, book: string, q = "", cost?: Cost) {
  if (!text?.trim()) return "";
  const p = kind === "point" ? POINT_PROMPT(book) : kind === "answer" ? ANSWER_PROMPT(book, q) : CLIP_PROMPT(book);
  return claude(`${p}\n\n---\n${text}`, 4000, cost);
}

// ---------- 感想文（Thoughts の設問） ----------
const firstLine = (s: string) => s.split("\n").map((x) => x.trim()).find(Boolean) ?? "";

// 本のページから、Thoughts の設問（囲み）と今の答え、Points の中身を読む
async function questions(body: any) {
  const pageId = String(body.pageId ?? "");
  if (!pageId) throw new Error("本を選んでください");
  const r = await readThoughts(pageId);
  if (!r.questions.length) throw new Error("このページにThoughtsの設問（囲み）が見つかりませんでした");
  return { questions: r.questions, points: r.points };
}

// キーワード：Points と感想から AI が選び、Keyword の欄に足す（すでにある語は足さない）
async function keywords(body: any) {
  const pageId = String(body.pageId ?? "");
  if (!pageId) throw new Error("本を選んでください");
  const r = await readThoughts(pageId);
  const answers = r.questions.filter((q: any) => q.answer.trim()).map((q: any) => `Q. ${q.q}\nA. ${q.answer}`).join("\n");
  if (!r.points.trim() && !answers) throw new Error("PointsかThoughtsに何か書いてからにしてください");
  const ki = r.list.findIndex((b: any) => /^keywords?$/i.test(headingText(b) ?? ""));
  let end = ki + 1;
  while (ki >= 0 && end < r.list.length && r.list[end].type !== "divider" && headingText(r.list[end]) === null) end++;
  const section = ki >= 0 ? r.list.slice(ki + 1, end) : [];
  const existing = section.map((b: any) => plain(b[b.type]?.rich_text).trim()).filter(Boolean);

  const cost: Cost = { usd: 0 };
  const text = await claude(`本人の読書メモから、この本『${body.book || ""}』を後で思い出すためのキーワードを選んでください。
- 本人が大事だと感じたこと（Pointsの一節、💭の感想、Thoughtsの答え）を表す語を優先する
- 3〜6個。1つ2〜12字程度の名詞・短い言葉。一般的すぎる語（「本」「人生」だけ等）は避ける
- すでにある語（${existing.join("、") || "なし"}）と同じものは出さない
- 1行に1つ、キーワードだけを出力する

--- Points ---
${r.points || "（なし）"}
--- Thoughts ---
${answers || "（なし）"}`, 400, cost);
  const kws = [...new Set(text.split("\n").map((s) => s.replace(/^\s*(?:[-・*•]|\d+[.)．])\s*/, "").trim()).filter((s) => s && s.length <= 30))]
    .filter((k) => !existing.includes(k)).slice(0, 6);
  if (!kws.length) return { keywords: [], note: "新しいキーワードは見つかりませんでした", yen: await toYen(cost.usd) };
  const blocks = kws.map((k) => ({ object: "block", type: "bulleted_list_item", bulleted_list_item: { rich_text: rt(k) } }));
  if (ki < 0) {
    await notion(`blocks/${pageId}/children`, "PATCH", { children: [{ object: "block", type: "heading_1", heading_1: { rich_text: rt("Keyword") } }, ...blocks] });
  } else {
    for (const b of section) if (isEmptyItem(b)) await notion(`blocks/${b.id}`, "DELETE");
    const kept = section.filter((b: any) => !isEmptyItem(b));
    await notion(`blocks/${pageId}/children`, "PATCH", { children: blocks, after: kept.length ? kept[kept.length - 1].id : r.list[ki].id });
  }
  return { keywords: kws, yen: await toYen(cost.usd) };
}

async function readThoughts(pageId: string) {
  const list = await children(pageId);
  const ti = list.findIndex((b) => /^thoughts$/i.test(headingText(b) ?? ""));
  const pi = list.findIndex((b) => /^points$/i.test(headingText(b) ?? ""));
  const sectionAfter = (i: number) => {
    if (i < 0) return [];
    let e = i + 1;
    while (e < list.length && headingText(list[e]) === null && !(list[e].type === "divider" && list[e + 1] && headingText(list[e + 1]) !== null)) e++;
    return list.slice(i + 1, e);
  };
  const qs: any[] = [];
  for (const b of sectionAfter(ti)) {
    if (b.type !== "callout") continue;
    const full = plain(b.callout?.rich_text);
    const q = firstLine(full);
    if (!q) continue;
    let answer = full.slice(full.indexOf(q) + q.length).trim();
    if (b.has_children) {
      const kids = await children(b.id);
      const t = kids.map((k) => plain(k[k.type]?.rich_text)).filter((x) => x.trim()).join("\n");
      answer = [answer, t].filter(Boolean).join("\n");
    }
    qs.push({ id: b.id, q, answer, icon: b.callout?.icon?.emoji ?? "" });
  }
  // Points：クリップ本文と 💭 の感想（子要素）を文章にする
  const pts: string[] = [];
  for (const b of sectionAfter(pi)) {
    if (b.type !== "bulleted_list_item") continue;
    const t = plain(b.bulleted_list_item?.rich_text).trim();
    if (!t && !b.has_children) continue;
    let line = t ? `・${t}` : "";
    if (b.has_children) {
      const kids = await children(b.id);
      const k = kids.map((x) => plain(x[x.type]?.rich_text).trim()).filter(Boolean);
      if (k.length) line += "\n" + k.map((x) => `  ${x}`).join("\n");
    }
    if (line) pts.push(line);
  }
  return { list, questions: qs, points: pts.join("\n").slice(0, 20000) };
}

const ctx = (body: any) => `本: ${body.book || "（不明）"}
--- 本人が残したPoints（本の一節と、💭は本人の感想） ---
${body.points || "（まだありません）"}
--- ほかの設問への本人の答え ---
${(body.answers ?? []).filter((a: any) => a.text?.trim()).map((a: any) => `Q. ${a.q}\nA. ${a.text}`).join("\n") || "（まだありません）"}`;

// 答えを考えるきっかけになる問いかけを出す（答えそのものは書かない）
async function hint(body: any) {
  const cost: Cost = { usd: 0 };
  const text = await claude(`あなたは読書感想文を書く人のそばにいる、聞き上手な相棒です。
本人が設問「${body.q}」に答えるのを手伝います。答えを代わりに書くのではなく、本人が自分の言葉で話し出せるきっかけを作ってください。
- 本人のPointsや💭の感想の中から、この設問につながりそうなものを具体的に挙げて、問いかける
- 短い問いかけを2〜3個。各行を「- 」で始め、1行60字以内
- 本人が書いていない感想や結論を決めつけない
- 問いかけだけを出力する

${ctx(body)}${body.current?.trim() ? `\n--- この設問への今の答え（途中） ---\n${body.current}` : ""}`, 800, cost);
  return { yen: await toYen(cost.usd), hints: text.split("\n").map((s) => s.replace(/^\s*[-・*•]\s*/, "").trim()).filter(Boolean).slice(0, 4) };
}

// どうしても浮かばないときの下書き（本人の Points と感想だけを材料にする）
async function draft(body: any) {
  const cost: Cost = { usd: 0 };
  const text = await claude(`本人の読書メモをもとに、感想文の設問「${body.q}」への答えの下書きを書いてください。
- 材料は下の本人のPoints・💭の感想・ほかの答えだけ。そこにない感想や体験を作らない
- 本人の口調に近い常体（〜だ、〜と思った）で、2〜4文
- 材料が足りないときは、書けた範囲で短く書く
- 下書きの文章だけを出力する

${ctx(body)}`, 1000, cost);
  return { text, yen: await toYen(cost.usd) };
}

// 設問の囲みの中に答えを入れる（前の答えは置き換える）
async function saveAnswers(body: any) {
  const answers = (body.answers ?? []).filter((a: any) => a.id && a.text?.trim());
  if (!answers.length) throw new Error("保存する答えがありません");
  for (const a of answers) {
    const blk = await notion(`blocks/${a.id}`, "GET");
    if (blk.type !== "callout") continue;
    const q = firstLine(plain(blk.callout?.rich_text));
    // 囲みの1行目（設問）だけを残し、中の答えは入れ替える
    await notion(`blocks/${a.id}`, "PATCH", { callout: { rich_text: rt(q) } });
    if (blk.has_children) for (const k of await children(a.id)) await notion(`blocks/${k.id}`, "DELETE");
    const paras = String(a.text).split(/\n+/).map((s: string) => s.trim()).filter(Boolean)
      .map((s: string) => ({ object: "block", type: "paragraph", paragraph: { rich_text: rt(s) } }));
    await notion(`blocks/${a.id}/children`, "PATCH", { children: paras });
  }
  return { ok: true, saved: answers.length };
}
