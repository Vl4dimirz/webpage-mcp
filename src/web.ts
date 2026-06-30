import * as cheerio from "cheerio";

const UA =
  "Mozilla/5.0 (compatible; webpage-mcp/1.0; +https://github.com/Vl4dimirz/webpage-mcp)";

// Small in-memory cache so calling fetch_page then search_page on the same URL
// (the common flow) doesn't fetch twice. Short TTL — this is a live web tool.
const CACHE_TTL_MS = 5 * 60 * 1000;
const cache = new Map<string, { html: string; at: number }>();

async function getHtml(url: string): Promise<string> {
  if (!/^https?:\/\//i.test(url)) {
    throw new Error("URL must start with http:// or https://");
  }
  const hit = cache.get(url);
  // Date.now is fine here (runtime tool, not a replayable workflow).
  const now = Date.now();
  if (hit && now - hit.at < CACHE_TTL_MS) return hit.html;

  const res = await fetch(url, { headers: { "User-Agent": UA }, redirect: "follow" });
  if (!res.ok) throw new Error(`Could not fetch the page (HTTP ${res.status}).`);
  const ctype = res.headers.get("content-type") ?? "";
  if (ctype && !/html|xml|text\/plain/i.test(ctype)) {
    throw new Error(`Unsupported content type "${ctype}" — this tool reads HTML pages.`);
  }
  const html = await res.text();
  cache.set(url, { html, at: now });
  return html;
}

export type ReadablePage = { title: string; text: string };

/** Fetch a page and strip it down to its readable title + body text. */
export async function readPage(url: string): Promise<ReadablePage> {
  const $ = cheerio.load(await getHtml(url));
  $("script, style, nav, footer, header, noscript, svg, iframe, form, aside").remove();
  const title = ($("title").first().text() || url).trim();
  const text = $("body").text().replace(/\s+/g, " ").trim();
  return { title, text };
}

/** Split text into overlapping chunks for retrieval. */
export function chunkText(text: string, size = 900, overlap = 120): string[] {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return [];
  const chunks: string[] = [];
  for (let i = 0; i < clean.length; i += size - overlap) {
    const slice = clean.slice(i, i + size).trim();
    if (slice) chunks.push(slice);
    if (i + size >= clean.length) break;
  }
  return chunks;
}

const STOP = new Set(
  "the a an and or but of to in on for with at by from as is are was were be been being this that these those it its their his her our your my you we they i he she them us".split(
    " "
  )
);

function tokenize(s: string): string[] {
  return (s.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((t) => t.length > 1 && !STOP.has(t));
}

export type Hit = { text: string; score: number };

/**
 * Rank chunks against a query with BM25 — a dependency-free, API-key-free
 * retrieval that's plenty for "find the relevant part of this page". The AI
 * client does the reasoning; this just surfaces the right passages.
 */
export function searchChunks(chunks: string[], query: string, k: number): Hit[] {
  const terms = tokenize(query);
  if (terms.length === 0 || chunks.length === 0) return [];

  const docTokens = chunks.map(tokenize);
  const N = chunks.length;
  const avgLen = docTokens.reduce((s, d) => s + d.length, 0) / N || 1;

  const df = new Map<string, number>();
  for (const toks of docTokens) {
    for (const t of new Set(toks)) df.set(t, (df.get(t) ?? 0) + 1);
  }

  const k1 = 1.5;
  const b = 0.75;
  const scored = chunks.map((text, i) => {
    const toks = docTokens[i];
    const len = toks.length || 1;
    const tf = new Map<string, number>();
    for (const t of toks) tf.set(t, (tf.get(t) ?? 0) + 1);

    let score = 0;
    for (const term of terms) {
      const f = tf.get(term);
      if (!f) continue;
      const idf = Math.log(1 + (N - (df.get(term) ?? 0) + 0.5) / ((df.get(term) ?? 0) + 0.5));
      score += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * len) / avgLen)));
    }
    return { text, score };
  });

  return scored
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, k);
}

export type Link = { text: string; href: string };

/** Collect the on-page links, resolved to absolute URLs and de-duplicated. */
export async function pageLinks(url: string, filter?: string): Promise<Link[]> {
  const $ = cheerio.load(await getHtml(url));
  const seen = new Set<string>();
  const out: Link[] = [];
  const needle = filter?.toLowerCase();

  $("a[href]").each((_, el) => {
    const raw = $(el).attr("href")?.trim();
    if (!raw || raw.startsWith("#") || raw.startsWith("javascript:") || raw.startsWith("mailto:")) {
      return;
    }
    let href: string;
    try {
      href = new URL(raw, url).toString();
    } catch {
      return;
    }
    if (seen.has(href)) return;
    const text = $(el).text().replace(/\s+/g, " ").trim();
    if (needle && !`${text} ${href}`.toLowerCase().includes(needle)) return;
    seen.add(href);
    out.push({ text: text || href, href });
  });

  return out;
}
