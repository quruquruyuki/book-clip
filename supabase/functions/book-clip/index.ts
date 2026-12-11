// オーディオブックのクリップ用 Supabase Edge Function
// action: books（Book Listの本一覧） / newBook（本を追加） / transcribe（文字起こし＋整える） / save（本のページのPointsに追記）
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
      const r = await fetch(`${Deno.env.get("SUPABASE_URL")}/rest/v1/app_settings?select=key,value&app=eq.book-clip`, { headers: { apikey: k, Authorization: `Bearer ${k}` } });
      if (r.ok) for (const row of await r.json()) map[row.key] = row.value;
    } catch (e) { console.error("app_settings", e); }
    settingsCache = { at: Date.now(), map };
  }
  const v = settingsCache.map[key];
  return typeof v === "string" && v.trim() ? v.trim() : fallback;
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
      return json({ error: "不明な処理" }, 400);
    }
    const body = await req.json();
    if (body.action === "books") return json(await books(body));
    if (body.action === "newBook") return json(await newBook(body));
    if (body.action === "tidy") return json({ text: await tidy(body.kind, body.text, body.book ?? "") });
    if (body.action === "save") return json(await save(body));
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
  const d = await notion(`data_sources/${BOOK_DS()}/query`, "POST", {
    page_size: 100,
    sorts: [{ timestamp: "last_edited_time", direction: "descending" }],
    ...(q ? { filter: { property: "Title", title: { contains: q } } } : {}),
  });
  return {
    books: (d.results ?? []).map((p: any) => ({
      id: p.id,
      title: plain(p.properties?.Title?.title),
      app: p.properties?.["Book App"]?.select?.name ?? "",
      score: p.properties?.Score?.select?.name ?? "",
      url: p.url,
      edited: p.last_edited_time,
    })).filter((b: any) => b.title),
  };
}

async function newBook(body: any) {
  const title = String(body.title ?? "").trim();
  if (!title) throw new Error("書名を入れてください");
  const properties: any = { Title: { title: rt(title) } };
  if (body.app) properties["Book App"] = { select: { name: String(body.app) } };
  const parent = { type: "data_source_id", data_source_id: BOOK_DS() };
  let page: any;
  try {
    // いつものテンプレート（Thoughts / Points / Keyword…）で作る
    page = await notion("pages", "POST", { parent, properties, template: { type: "default" } });
  } catch (e) {
    console.error("template", e);
    page = await notion("pages", "POST", {
      parent, properties,
      children: [
        { object: "block", type: "heading_1", heading_1: { rich_text: rt("Thoughts") } },
        { object: "block", type: "divider", divider: {} },
        { object: "block", type: "heading_1", heading_1: { rich_text: rt("Points") } },
        { object: "block", type: "divider", divider: {} },
        { object: "block", type: "heading_1", heading_1: { rich_text: rt("Keyword") } },
      ],
    });
  }
  return { book: { id: page.id, title, app: body.app ?? "", url: page.url } };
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
  if (!file) throw new Error("音声がありません");
  const fd = new FormData();
  fd.append("file", file, file.name || "audio.m4a");
  fd.append("model", await setting("transcribe_model", "gpt-4o-transcribe"));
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
  const raw = String(d.text ?? "").trim();
  if (!raw) return { raw, text: "" };
  let text = raw;
  try { text = await tidy(kind, raw, book); } catch (e) { console.error("tidy", e); }
  return { raw, text };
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

async function tidy(kind: string, text: string, book: string) {
  if (!text?.trim()) return "";
  const model = await setting("tidy_model", "claude-sonnet-5-5");
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": env("ANTHROPIC_API_KEY"), "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({
      model,
      max_tokens: 4000,
      messages: [{ role: "user", content: `${kind === "point" ? POINT_PROMPT(book) : CLIP_PROMPT(book)}\n\n---\n${text}` }],
    }),
  });
  const d = await r.json();
  if (!r.ok) throw new Error(`Claude: ${d.error?.message ?? r.status}`);
  return (d.content ?? []).map((c: any) => c.text ?? "").join("").trim();
}
