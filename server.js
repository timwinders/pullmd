#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import * as cheerio from "cheerio";
import TurndownService from "turndown";

// ── Config ──────────────────────────────────────────────────────────────────

const HEADERS = {
   "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
   "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
   "Accept-Language": "en-US,en;q=0.9",
};

// ── Cookie-based Auth ───────────────────────────────────────────────────────

const COOKIE_DOMAINS = {
  reddit: process.env.REDDIT_COOKIES || "",
  linkedin: process.env.LINKEDIN_COOKIES || "",
};

function getCookieHeader(domain) {
  const cookies = COOKIE_DOMAINS[domain];
  return cookies || "";
}

function getAuthHeaders(domain) {
  const headers = { ...HEADERS };
  const cookies = getCookieHeader(domain);
  if (cookies) {
    headers["Cookie"] = cookies;
  }
  return headers;
}

/**
 * Fetch a URL with cookie-based auth when available.
 * Falls back to unauthenticated fetch.
 */
async function fetchUrl(url, retries = 2) {
  let domain = "";
  try {
    const u = new URL(url);
    domain = u.hostname.replace("www.", "").replace("old.", "");
    // Map subdomains
    if (domain.startsWith("old.")) domain = domain.replace("old.", "");
  } catch { /* not a valid URL, fallback to unauthenticated */ }

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const headers = getAuthHeaders(domain);
      const resp = await fetch(url, { headers, redirect: "follow" });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const html = await resp.text();
      if (html.length < 500) throw new Error("Response too short, likely blocked");
      return { html, domain, authenticated: !!COOKIE_DOMAINS[domain] };
    } catch (err) {
      if (attempt === retries) throw err;
      await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
    }
  }
}

// ── Helpers ─────────────────────────────────────────────────────────────────

const turndown = new TurndownService({
  headingStyle: "atx",
  codeBlockStyle: "fenced",
  bulletListMarker: "-",
});

turndown.remove([
  "script", "style", "nav", "footer", "header", "aside",
  "noscript", "iframe", "form", "button",
]);

turndown.addRule("stripAttrs", {
  filter: (node) => node.nodeType === 1 && (node.hasAttribute("class") || node.hasAttribute("id") || node.hasAttribute("style")),
  replacement: (content, node) => node.textContent,
});

function extractMainContent(html) {
  const $ = cheerio.load(html);
  const selectors = [
    "article", "main", "[role='main']",
    ".post-content, .article-content, .entry-content",
    "#content, #main, .main-content",
    ".post, .article, .thread",
  ];

  let $content = null;
  for (const sel of selectors) {
    try {
      const found = $(sel);
      if (found.length > 0 && found.text().trim().length > 200) {
        $content = found;
        break;
      }
    } catch { /* selector may be invalid, try next */ }
  }

  if (!$content || $content.text().trim().length < 200) {
    $content = $("body");
  }

  $content.find("script, style, noscript").remove();
  const htmlStr = $content.html();
  return htmlStr;
}

function htmlToMarkdown(html) {
  try {
    return turndown.turndown(html);
  } catch {
    return html.replace(/<[^>]*>/g, "").replace(/\n{3,}/g, "\n\n").trim();
  }
}

async function processUrl(url) {
  const result = await fetchUrl(url);
  const contentHtml = extractMainContent(result.html);
  const markdown = htmlToMarkdown(contentHtml);
  return { url, markdown, success: true, authenticated: result.authenticated };
}

// ── Reddit Helpers ──────────────────────────────────────────────────────────

/**
 * Reddit JSON API returns an array: [{ kind: "Listing", data: { children: [...] } }]
 * Normalize to just the `data` object so existing code works unchanged.
 */
function normalizeRedditData(raw) {
  if (Array.isArray(raw) && raw.length > 0 && raw[0].data) return raw[0].data;
  return raw;
}

function parseRedditUrl(url) {
  const newMatch = url.match(/reddit\.com\/r\/([^/]+)\/comments\/([^/]+)/i);
  if (newMatch) {
    return { subreddit: newMatch[1], postId: newMatch[2] };
  }
  const oldMatch = url.match(/old\.reddit\.com\/r\/([^/]+)\/comments\/([^/]+)/i);
  if (oldMatch) {
    return { subreddit: oldMatch[1], postId: oldMatch[2] };
  }
  const permMatch = url.match(/reddit\.com\/r\/([^/]+)\/comments\/([^/]+)/i);
  if (permMatch) {
    return { subreddit: permMatch[1], postId: permMatch[2] };
  }
  return null;
}

async function fetchRedditPost(subreddit, postId) {
  // Priority 1: Reddit cookies (works with real session)
  if (COOKIE_DOMAINS.reddit) {
    const urls = [
      `https://www.reddit.com/r/${subreddit}/comments/${postId}/.json`,
      `https://oauth.reddit.com/r/${subreddit}/comments/${postId}.json`,
    ];
    for (const url of urls) {
      try {
        const resp = await fetch(url, {
          headers: { ...getAuthHeaders("reddit"), "Accept": "application/json" },
        });
        if (resp.ok) {
          const raw = await resp.json();
          const data = normalizeRedditData(raw);
          if (data?.children?.length > 0) {
            return { success: true, data, authenticated: true };
          }
        }
      } catch { /* try next URL */ }
    }
  }

  // Priority 2: Reddit API with client ID (unauthenticated)
  const clientId = process.env.REDDIT_CLIENT_ID || "pullmd";
  const auth = `Bearer ${clientId}`;
  const urls = [
    `https://oauth.reddit.com/r/${subreddit}/comments/${postId}.json`,
    `https://www.reddit.com/r/${subreddit}/comments/${postId}/.json`,
  ];

  for (const url of urls) {
    try {
      const resp = await fetch(url, {
        headers: { ...HEADERS, "Authorization": auth, "Accept": "application/json" },
      });
      if (resp.ok) {
        const data = normalizeRedditData(await resp.json());
        return { success: true, data };
      }
      if (resp.status === 403) {
        const resp2 = await fetch(url, {
          headers: { ...HEADERS, "Accept": "application/json" },
        });
        if (resp2.ok) {
          const data = normalizeRedditData(await resp2.json());
          return { success: true, data, unauthenticated: true };
        }
      }
    } catch { /* try next URL */ }
  }
  throw new Error("Reddit API request failed for post");
}

async function searchReddit(query, subreddit, maxResults = 5) {
  // Priority 1: Reddit cookies
  if (COOKIE_DOMAINS.reddit) {
    const rParam = subreddit ? `&sr=r/${subreddit}` : "";
    const url = `https://oauth.reddit.com/search.json?q=${encodeURIComponent(query)}&sort=relevance&limit=${Math.min(maxResults, 25)}${rParam}`;
    try {
      const resp = await fetch(url, {
        headers: { ...getAuthHeaders("reddit"), "Accept": "application/json" },
      });
      if (resp.ok) {
        const data = normalizeRedditData(await resp.json());
        if (data?.children?.length > 0) {
          return { success: true, data, authenticated: true };
        }
      }
    } catch { /* fall through to unauthenticated */ }
  }

  // Priority 2: Unauthenticated
  const auth = process.env.REDDIT_CLIENT_ID || "pullmd";
  const rParam = subreddit ? `&sr=r/${subreddit}` : "";
  const url = `https://oauth.reddit.com/search.json?q=${encodeURIComponent(query)}&sort=relevance&limit=${Math.min(maxResults, 25)}${rParam}`;

  try {
    const resp = await fetch(url, {
      headers: { ...HEADERS, "Authorization": `Bearer ${auth}`, "Accept": "application/json" },
    });
    if (resp.ok) {
      const data = normalizeRedditData(await resp.json());
      return { success: true, data };
    }
    if (resp.status === 403) {
      const resp2 = await fetch(url, { headers: { ...HEADERS, "Accept": "application/json" } });
      if (resp2.ok) {
        const data = await resp2.json();
        return { success: true, data, unauthenticated: true };
      }
    }
  } catch {
    return null;
  }
  return null;
}

function redditDataToMarkdown(data, maxDepth = 2, maxComments = 20) {
  if (!data || !data.children || data.children.length === 0) {
    return "No post data found.";
  }

  const post = data.children[0].data;
  const comments = data.children.slice(1);
  let md = "";

  md += `# ${post.title || "Untitled"}\n\n`;

  const author = post.author || "unknown";
  const score = post.score ?? "N/A";
  const created = post.created_utc ? new Date(post.created_utc * 1000).toISOString() : "unknown date";
  md += `**Author:** u/${author} · **Score:** ${score} · **Date:** ${created}\n\n`;

  if (post.selftext) {
    md += `${post.selftext}\n\n`;
  }

  md += `---\n`;

  if (comments.length > 0) {
    md += `\n## Top Comments (up to ${maxComments})\n\n`;
    let count = 0;
    const flattenComments = (nodes, depth = 0) => {
      for (const node of nodes) {
        if (!node || !node.data) continue;
        if (count >= maxComments) return;
        const indent = "    ".repeat(Math.min(depth, maxDepth));
        const c = node.data;
        const cScore = c.score ?? 0;
        const cAuthor = c.author || "unknown";
        const cBody = c.body?.replace(/\n/g, "\n" + indent) || "";
        md += `${indent}- **u/${cAuthor}** (${cScore} points): ${cBody}\n\n`;
        count++;
        if (c.replies && typeof c.replies === "object" && count < maxComments) {
          flattenComments(c.replies.data?.children || [], depth + 1);
        }
      }
    };
    flattenComments(comments, 0);
  }

  return md;
}

// DuckDuckGo fallback: scrape a Reddit post via DuckDuckGo search
async function redditPostViaDuckDuckGo(subreddit, postId) {
  const searchUrl = `https://html.duckduckgo.com/html/?q=site%3Areddit.com+r%2F${subreddit}+${postId}`;
  try {
    const html = await fetchUrl(searchUrl);
    const $ = cheerio.load(html);
    const links = [];
    $("a.result__a").each((_, el) => {
      const href = $(el).attr("href");
      if (href && href.includes("reddit.com") && href.includes(postId)) links.push(href);
    });
    if (links.length === 0) return null;
    const parsed = parseRedditUrl(links[0]);
    if (!parsed || !parsed.subreddit || !parsed.postId) return null;
    const result = await fetchRedditPost(parsed.subreddit, parsed.postId);
    return redditDataToMarkdown(result.data, 1, 5);
  } catch {
    return null;
  }
}

// ── LinkedIn Helpers ────────────────────────────────────────────────────────

function parseLinkedInUrl(url) {
  // Extract username from various LinkedIn URL formats
  // https://www.linkedin.com/in/username/
  // https://linkedin.com/in/username
  const match = url.match(/linkedin\.com\/in\/([^/?#]+)/i);
  if (match) {
    return { username: match[1] };
  }
  // https://www.linkedin.com/company/name/
  const companyMatch = url.match(/linkedin\.com\/company\/([^/?#]+)/i);
  if (companyMatch) {
    return { type: "company", name: companyMatch[1] };
  }
  return null;
}

async function fetchLinkedInProfile(username) {
  const url = `https://www.linkedin.com/in/${username}`;
  const result = await fetchUrl(url);
  const contentHtml = extractMainContent(result.html);
  const markdown = htmlToMarkdown(contentHtml);
  return { url, markdown, authenticated: result.authenticated };
}

async function fetchLinkedInCompany(companyName) {
  const url = `https://www.linkedin.com/company/${companyName}`;
  const result = await fetchUrl(url);
  const contentHtml = extractMainContent(result.html);
  const markdown = htmlToMarkdown(contentHtml);
  return { url, markdown, authenticated: result.authenticated };
}

// ── MCP Server ──────────────────────────────────────────────────────────────

const server = new McpServer({
  name: "pullmd",
  version: "1.0.0",
});

// Tool: pullmd_fetch — fetch a single URL
server.registerTool(
  "pullmd_fetch",
  {
    title: "PullMD Fetch",
    description: "Fetch a URL and return clean markdown. Handles Reddit, Substack, LinkedIn, and general web pages. Automatically extracts main content, strips noise, and converts to markdown. If cookies are configured (REDDIT_COOKIES or LINKEDIN_COOKIES), uses them for authenticated fetches.",
    inputSchema: z.object({
      url: z.string().describe("The full URL to fetch"),
      max_length: z.number().optional().default(20000).describe("Max markdown output length (characters). Default 20000."),
    }),
  },
  async ({ url, max_length }) => {
    try {
      const result = await processUrl(url);
      const content = result.markdown.slice(0, max_length);
      const authNote = result.authenticated
        ? "\n\n*Note: Using authenticated fetch with configured cookies.*"
        : "";
      return { content: [{ type: "text", text: content + authNote }] };
    } catch (err) {
      return {
        content: [{ type: "text", text: `Error fetching ${url}: ${err.message}` }],
        isError: true,
      };
    }
  }
);

// Tool: pullmd_fetch_multiple — batch fetch multiple URLs
server.registerTool(
  "pullmd_fetch_multiple",
  {
    title: "PullMD Batch Fetch",
    description: "Fetch multiple URLs in parallel and return clean markdown for each. Useful for pulling multiple articles or posts at once.",
    inputSchema: z.object({
      urls: z.array(z.string()).min(1).max(10).describe("List of URLs to fetch"),
      max_length: z.number().optional().default(15000).describe("Max markdown output length per URL (characters). Default 15000."),
    }),
  },
  async ({ urls, max_length }) => {
    try {
      const results = await Promise.all(urls.map(async (url) => {
        try {
          const result = await processUrl(url);
          return { url, markdown: result.markdown.slice(0, max_length), success: true, authenticated: result.authenticated };
        } catch (err) {
          return { url, markdown: `Error: ${err.message}`, success: false };
        }
      }));

      const output = results.map((r) => {
        const authNote = r.authenticated ? " (authenticated)" : "";
        return `---\nURL: ${r.url}\nStatus: ${r.success ? "OK" : "FAILED"}${authNote}\n---\n${r.markdown}\n`;
      }).join("\n");

      return { content: [{ type: "text", text: output }] };
    } catch (err) {
      return {
        content: [{ type: "text", text: `Batch fetch error: ${err.message}` }],
        isError: true,
      };
    }
  }
);

// Tool: pullmd_search — search and fetch top results
server.registerTool(
  "pullmd_search",
  {
    title: "PullMD Search",
    description: "Search a site and fetch the top results as markdown. Useful for finding and pulling content from Reddit, Substack, or any searchable site.",
    inputSchema: z.object({
      query: z.string().describe("Search query"),
      site: z.string().optional().describe("Optional site filter (e.g., 'reddit.com', 'substack.com')"),
      max_results: z.number().optional().default(3).describe("Number of results to fetch. Default 3, max 5."),
      max_length: z.number().optional().default(10000).describe("Max markdown per result (characters). Default 10000."),
    }),
  },
  async ({ query, site, max_results, max_length }) => {
    try {
      const siteParam = site ? `+site%3A${site}` : "";
      const searchUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}${siteParam}`;

      const html = await fetchUrl(searchUrl);
      const $ = cheerio.load(html);

      const links = [];
      $("a.result__a").each((_, el) => {
        const href = $(el).attr("href");
        if (href) links.push(href);
      });

      if (links.length === 0) {
        return { content: [{ type: "text", text: "No results found for this query." }] };
      }

      const toFetch = links.slice(0, max_results);
      const results = await Promise.all(toFetch.map(async (url) => {
        try {
          const result = await processUrl(url);
          return `---\nURL: ${url}\nStatus: OK\n---\n${result.markdown.slice(0, max_length)}`;
        } catch (err) {
          return `---\nURL: ${url}\nStatus: FAILED (${err.message})\n---\n`;
        }
      }));

      return { content: [{ type: "text", text: results.join("\n") }] };
    } catch (err) {
      return {
        content: [{ type: "text", text: `Search error: ${err.message}` }],
        isError: true,
      };
    }
  }
);

// Tool: pullmd_reddit — fetch a Reddit post or search Reddit
server.registerTool(
  "pullmd_reddit",
  {
    title: "PullMD Reddit",
    description: "Fetch a Reddit post with comments, or search Reddit. Uses configured REDDIT_COOKIES for authenticated access (preferred), falls back to DuckDuckGo scraping if no cookies are set. Handles both new and old Reddit URL formats.",
    inputSchema: z.object({
      url: z.string().optional().describe("Reddit post URL to fetch, e.g. https://reddit.com/r/macapps/comments/1svo4md/..."),
      search: z.string().optional().describe("Search query to run on Reddit"),
      subreddit: z.string().optional().describe("Optional subreddit filter for search (e.g., 'macapps')"),
      max_comments: z.number().optional().default(20).describe("Max comments to return. Default 20."),
      max_depth: z.number().optional().default(2).describe("Max comment thread depth. Default 2."),
      max_results: z.number().optional().default(5).describe("Max search results. Default 5."),
    }),
  },
  async ({ url, search, subreddit, max_comments, max_depth, max_results }) => {
    try {
      // Fetch post
      if (url) {
        const parsed = parseRedditUrl(url);
        if (!parsed || !parsed.subreddit || !parsed.postId) {
          return {
            content: [{ type: "text", text: "Could not parse Reddit URL. Expected format: https://reddit.com/r/{subreddit}/comments/{post_id}/{slug}" }],
            isError: true,
          };
        }

        const result = await fetchRedditPost(parsed.subreddit, parsed.postId);
        const markdown = redditDataToMarkdown(result.data, max_depth, max_comments);

        if (result.unauthenticated || !result.data?.children?.length) {
          const ddgFallback = await redditPostViaDuckDuckGo(parsed.subreddit, parsed.postId);
          if (ddgFallback) {
            return { content: [{ type: "text", text: ddgFallback }] };
          }
          return {
            content: [
              { type: "text", text: "*Reddit API unavailable (unauthenticated or rate-limited). DuckDuckGo fallback also failed.\n\n" },
              { type: "text", text: markdown || "No post data found." },
            ],
          };
        }
        return { content: [{ type: "text", text: markdown }] };
      }

      // Search Reddit
      if (search) {
        const apiResult = await searchReddit(search, subreddit, max_results);
        if (apiResult) {
          const markdown = redditSearchResultsToMarkdown(apiResult.data, max_results);
          if (apiResult.unauthenticated) {
            return {
              content: [
                { type: "text", text: "*Using unauthenticated Reddit API access.\n\n" },
                { type: "text", text: markdown },
              ],
            };
          }
          return { content: [{ type: "text", text: markdown }] };
        }
        // Fall back to DuckDuckGo
        const ddgResult = await searchRedditViaDuckDuckGo(search, subreddit, max_results);
        if (ddgResult) return ddgResult;
        return { content: [{ type: "text", text: `No results found for "${search}" on Reddit.` }] };
      }

      return {
        content: [{ type: "text", text: "Provide either a Reddit URL to fetch, or a search query to search Reddit." }],
        isError: true,
      };
    } catch (err) {
      return {
        content: [{ type: "text", text: `Reddit error: ${err.message}` }],
        isError: true,
      };
    }
  }
);

// Tool: pullmd_linkedin — fetch a LinkedIn profile or company page
server.registerTool(
  "pullmd_linkedin",
  {
    title: "PullMD LinkedIn",
    description: "Fetch a LinkedIn profile or company page as clean markdown. Requires LINKEDIN_COOKIES to be set in the MCP config for authenticated access. Public pages (like company pages with limited info) may work without cookies, but full profiles require authentication.",
    inputSchema: z.object({
      url: z.string().optional().describe("LinkedIn URL to fetch, e.g. https://www.linkedin.com/in/username/"),
      username: z.string().optional().describe("LinkedIn username (e.g., 'john-doe' for https://linkedin.com/in/john-doe)"),
      company: z.string().optional().describe("LinkedIn company name (e.g., 'google' for https://linkedin.com/company/google)"),
      max_length: z.number().optional().default(15000).describe("Max markdown output length (characters). Default 15000."),
    }),
  },
  async ({ url, username, company, max_length }) => {
    try {
      // Priority: URL > username > company
      if (url) {
        const parsed = parseLinkedInUrl(url);
        if (!parsed) {
          return {
            content: [{ type: "text", text: "Could not parse LinkedIn URL. Expected format: https://www.linkedin.com/in/username/" }],
            isError: true,
          };
        }
        if (parsed.type === "company") {
          const result = await fetchLinkedInCompany(parsed.name);
          return { content: [{ type: "text", text: result.markdown.slice(0, max_length) }] };
        }
        const result = await fetchLinkedInProfile(parsed.username);
        return { content: [{ type: "text", text: result.markdown.slice(0, max_length) }] };
      }
      if (username) {
        const result = await fetchLinkedInProfile(username);
        return { content: [{ type: "text", text: result.markdown.slice(0, max_length) }] };
      }
      if (company) {
        const result = await fetchLinkedInCompany(company);
        return { content: [{ type: "text", text: result.markdown.slice(0, max_length) }] };
      }

      return {
        content: [{ type: "text", text: "Provide a LinkedIn URL, username, or company name." }],
        isError: true,
      };
    } catch (err) {
      return {
        content: [{ type: "text", text: `LinkedIn fetch error: ${err.message}` }],
        isError: true,
      };
    }
  }
);

// Helper: convert Reddit search results to markdown
function redditSearchResultsToMarkdown(data, maxResults = 5) {
  if (!data || !data.children || data.children.length === 0) {
    return "No search results found.";
  }

  let md = "";
  const results = data.children.slice(0, maxResults);
  for (const child of results) {
    const post = child.data;
    md += `### ${post.title || "Untitled"}\n`;
    md += `**r/${post.subreddit}** · u/${post.author} · ${post.score ?? 0} points · ${post.num_comments ?? 0} comments\n\n`;
    if (post.selftext) {
      md += `${post.selftext.slice(0, 1000)}\n\n`;
    }
    md += `---\n`;
  }
  return md;
}

// DuckDuckGo search fallback for Reddit
async function searchRedditViaDuckDuckGo(query, subreddit, maxResults) {
  const siteParam = subreddit ? `+site%3Areddit.com+r%2F${subreddit}` : "+site%3Areddit.com";
  const searchUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}${siteParam}`;
  try {
    const html = await fetchUrl(searchUrl);
    const $ = cheerio.load(html);
    const links = [];
    $("a.result__a").each((_, el) => {
      const href = $(el).attr("href");
      if (href && href.includes("reddit.com")) links.push(href);
    });
    if (links.length === 0) return null;

    const toFetch = links.slice(0, maxResults);
    const results = await Promise.all(toFetch.map(async (url) => {
      try {
        const parsed = parseRedditUrl(url);
        if (parsed && parsed.subreddit && parsed.postId) {
          const result = await fetchRedditPost(parsed.subreddit, parsed.postId);
          const md = redditDataToMarkdown(result.data, 1, 5);
          return `---\nURL: ${url}\n---\n${md}`;
        }
        return `---\nURL: ${url}\nStatus: Could not parse Reddit post\n---\n`;
      } catch (err) {
        return `---\nURL: ${url}\nStatus: FAILED (${err.message})\n---\n`;
      }
    }));

    return { content: [{ type: "text", text: results.join("\n") }] };
  } catch {
    return null;
  }
}

// ── Start ───────────────────────────────────────────────────────────────────

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("PullMD MCP server running on stdio");
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
