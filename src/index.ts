#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { readPage, chunkText, searchChunks, pageLinks } from "./web.js";

// webpage-mcp — gives any MCP client (Claude Desktop, IDEs, agents) three
// tools to fetch, read, and search the live web. Zero config: no API key, no
// database. Retrieval is BM25 in-process; the client supplies the reasoning.
const server = new McpServer({ name: "webpage-mcp", version: "1.0.0" });

const FETCH_LIMIT = 12000; // keep a single page from flooding the client context

function text(t: string) {
  return { content: [{ type: "text" as const, text: t }] };
}
function fail(e: unknown) {
  const msg = e instanceof Error ? e.message : String(e);
  return { content: [{ type: "text" as const, text: `Error: ${msg}` }], isError: true };
}

server.registerTool(
  "fetch_page",
  {
    title: "Fetch page",
    description:
      "Fetch a webpage and return its readable text (scripts, nav, and chrome stripped). Use this to read a page end to end. For long pages, prefer search_page to pull only what's relevant.",
    inputSchema: { url: z.string().describe("The page URL, including http:// or https://") },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ url }) => {
    try {
      const { title, text: body } = await readPage(url);
      if (!body) return text(`"${title}" loaded, but no readable text was found on the page.`);
      const truncated = body.length > FETCH_LIMIT;
      const shown = truncated ? body.slice(0, FETCH_LIMIT) : body;
      const note = truncated
        ? `\n\n[Truncated at ${FETCH_LIMIT} characters — use search_page with a query to retrieve specific parts.]`
        : "";
      return text(`# ${title}\n${url}\n\n${shown}${note}`);
    } catch (e) {
      return fail(e);
    }
  }
);

server.registerTool(
  "search_page",
  {
    title: "Search within a page",
    description:
      "Fetch a webpage and return only the passages most relevant to a query (BM25 ranked). Use this for long pages or to answer a specific question grounded in the page.",
    inputSchema: {
      url: z.string().describe("The page URL, including http:// or https://"),
      query: z.string().describe("What to look for on the page."),
      top_k: z.number().int().min(1).max(10).optional().describe("How many passages to return (default 5)."),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ url, query, top_k }) => {
    try {
      const { title, text: body } = await readPage(url);
      const hits = searchChunks(chunkText(body), query, top_k ?? 5);
      if (hits.length === 0) {
        return text(`No passages matching "${query}" were found on "${title}".`);
      }
      const out = hits
        .map((h, i) => `[${i + 1}] (score ${h.score.toFixed(2)})\n${h.text}`)
        .join("\n\n");
      return text(`Top passages for "${query}" from "${title}":\n\n${out}`);
    } catch (e) {
      return fail(e);
    }
  }
);

server.registerTool(
  "extract_links",
  {
    title: "Extract links",
    description:
      "List the hyperlinks on a page as absolute URLs with their anchor text. Useful for navigating a site or finding a specific section. Optionally filter by a substring.",
    inputSchema: {
      url: z.string().describe("The page URL, including http:// or https://"),
      filter: z.string().optional().describe("Only return links whose text or URL contains this substring."),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ url, filter }) => {
    try {
      const links = await pageLinks(url, filter);
      if (links.length === 0) return text(filter ? `No links matching "${filter}".` : "No links found.");
      const capped = links.slice(0, 100);
      const out = capped.map((l) => `- ${l.text} → ${l.href}`).join("\n");
      const note = links.length > capped.length ? `\n\n[${links.length} links found, showing first 100.]` : "";
      return text(out + note);
    } catch (e) {
      return fail(e);
    }
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
// stderr is safe for logs over stdio (stdout carries the JSON-RPC protocol).
console.error("webpage-mcp running on stdio — tools: fetch_page, search_page, extract_links");
