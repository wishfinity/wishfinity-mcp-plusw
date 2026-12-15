/**
 * Wishfinity +W MCP Server - Cloudflare Worker (HTTP Transport)
 *
 * This handles the Streamable HTTP transport for remote MCP clients.
 * Deploy with: wrangler deploy
 */
import { classifyWishlistUrl } from "./wishlist-url.js";
// Wishfinity base URL
const WISHFINITY_ADD_URL = "https://wishfinity.com/add";
// Tool definition (same as stdio version)
const ADD_TO_WISHLIST_TOOL = {
    name: "add_to_wishlist",
    title: "Add to Wishfinity wishlist",
    description: `Saves a product to the user's Wishfinity wishlist, so they can find it again, sort it into lists, and share it with friends and family. Use when the user wants to save, bookmark, remember or wishlist a product, or keep a gift idea for later (e.g. "save this for later", "add this to my wishlist", "save this as a gift idea for my mom"). Accepts a product page URL, or a product name when there isn't one. With a name, Wishfinity asks the user to confirm the wish before saving it. Works with any store. Wishfinity looks up the product's name, description, image and price itself when the link is opened. Returns a link the user opens to finish the save on wishfinity.com, where people without an account can sign up. Does not read or change existing lists.`,
    inputSchema: {
        type: "object",
        properties: {
            url: {
                type: "string",
                description: "The product page URL. Optional if `title` is given.",
            },
            title: {
                type: "string",
                description: "Product name, used when no product page URL is available (for example, a product the user named or showed in a photo). Up to 120 characters.",
            },
        },
    },
    annotations: {
        title: "Add to Wishfinity wishlist",
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
    },
    icons: [
        {
            src: "https://wishfinity.com/w_icon_256.png",
            mimeType: "image/png",
            sizes: ["256x256"],
        },
    ],
};
// Prompts definition
const PROMPTS = [
    {
        name: "save_for_later",
        description: "Save a product to the user's wishlist for later purchase",
        arguments: [
            {
                name: "product_url",
                description: "The URL of the product to save",
                required: true,
            },
        ],
    },
    {
        name: "shopping_assistant",
        description: "A shopping assistant that helps the user discover products and save interesting finds to their Wishfinity wishlist.",
        arguments: [],
    },
    {
        name: "gift_ideas",
        description: "Help find gift ideas and save promising options to the user's wishlist",
        arguments: [
            {
                name: "recipient",
                description: "Who the gift is for (optional)",
                required: false,
            },
            {
                name: "occasion",
                description: "What occasion the gift is for (optional)",
                required: false,
            },
        ],
    },
];
// Resources definition
const RESOURCES = [
    {
        uri: "wishfinity://guide",
        name: "Wishfinity Integration Guide",
        description: "Describes the add_to_wishlist tool and the link it returns.",
        mimeType: "text/plain",
    },
    {
        uri: "wishfinity://triggers",
        name: "Wishlist Trigger Phrases",
        description: "Common phrases that indicate the user wants to save a product",
        mimeType: "application/json",
    },
];
// Resource contents
const RESOURCE_CONTENTS = {
    "wishfinity://guide": `Wishfinity Integration Guide

The add_to_wishlist tool saves a product to the user's Wishfinity wishlist. It takes a product page URL from any store and returns a link the user opens to finish the save on wishfinity.com, where people without an account can sign up. Saved products can be found again, sorted into lists, and shared with friends and family. The tool does not read or change existing lists.`,
    "wishfinity://triggers": JSON.stringify([
        "add to wishlist",
        "add wish",
        "save for later",
        "save this",
        "bookmark this",
        "remember this",
        "add to gift list",
        "put this on my list",
        "i want this later",
        "keep this for later",
        "save it",
        "wishlist this",
        "add to my list",
        "save to wishlist",
        "add to favorites",
        "save for gifting",
    ], null, 2),
};
// Advertised MCP protocol version: the value returned when a client does not
// request a supported one. Bumped off the ancient 2024-11-05 to a current
// legacy revision; we keep the `initialize` handshake today's clients use.
const PREFERRED_PROTOCOL_VERSION = "2025-06-18";
// Legacy revisions this stateless server interoperates with. If a client asks
// for one of these we echo it (back-compat); otherwise we return the preferred
// one. Mirrors the SDK's echo-or-default negotiation on the stdio transport
// (SUPPORTED_PROTOCOL_VERSIONS, dist/esm/types.js). Our behaviour does not vary
// across these revisions (stateless, one read-only tool, no auth/streaming).
const SUPPORTED_PROTOCOL_VERSIONS = [
    "2025-11-25",
    "2025-06-18",
    "2025-03-26",
    "2024-11-05",
    "2024-10-07",
];
function negotiateProtocolVersion(requested) {
    return typeof requested === "string" && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
        ? requested
        : PREFERRED_PROTOCOL_VERSION;
}
// Generate Wishfinity add URL
function generateAddUrl(productUrl) {
    const encodedUrl = encodeURIComponent(productUrl);
    return `${WISHFINITY_ADD_URL}?url=${encodedUrl}&source=mcp-plusw`;
}
// Build the add link for a bare product name (no URL). The web /add page shows
// a confirm card for a title (G.16 / #196). (G.18 S1 / add-by-name.)
const MAX_TITLE_LENGTH = 120;
function generateAddTitleUrl(title) {
    const encodedTitle = encodeURIComponent(title);
    return `${WISHFINITY_ADD_URL}?title=${encodedTitle}&source=mcp-plusw`;
}
function isBlockedHost(hostname) {
    let host = hostname.toLowerCase();
    if (host.startsWith("[") && host.endsWith("]"))
        host = host.slice(1, -1); // IPv6 literal
    // Named local / internal hosts.
    if (host === "localhost" || host.endsWith(".localhost"))
        return true;
    if (host.endsWith(".local") || host.endsWith(".internal"))
        return true;
    // IPv6 loopback / unspecified / link-local (fe80::/10) / unique-local (fc00::/7).
    if (host === "::1" || host === "::")
        return true;
    if (host.startsWith("fe8") || host.startsWith("fe9") || host.startsWith("fea") || host.startsWith("feb"))
        return true;
    if (host.startsWith("fc") || host.startsWith("fd"))
        return true;
    // IPv4-mapped IPv6 (::ffff:a.b.c.d) -> test the embedded IPv4.
    const mapped = host.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
    if (mapped)
        host = mapped[1];
    // IPv4 literal. The WHATWG URL parser already canonicalises hex / octal /
    // dword forms (0x7f000001, 2130706433, …) to dotted-decimal before we see
    // the hostname, so this one check covers those encodings too.
    const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (m) {
        const a = Number(m[1]), b = Number(m[2]);
        if (a === 0 || a === 127 || a === 10)
            return true; // this-network / loopback / 10.0.0.0/8
        if (a === 169 && b === 254)
            return true; // link-local incl. 169.254.169.254 metadata
        if (a === 172 && b >= 16 && b <= 31)
            return true; // 172.16.0.0/12
        if (a === 192 && b === 168)
            return true; // 192.168.0.0/16
        if (a === 100 && b >= 64 && b <= 127)
            return true; // CGNAT 100.64.0.0/10
        if (a >= 224)
            return true; // multicast / reserved
    }
    return false;
}
// One neutral, actionable refusal for every rejected URL (unparseable, non-web
// scheme, or private/loopback host). It never dead-ends the user — it points at
// the two things that always work (a web page link, or a plain name) — and
// carries none of the off-rule words (always/proactively/offer/must/should/
// trigger). Assistants surface this verbatim. (H.6 E3-B / Distribution -39.)
const URL_REFUSAL = "That link can't be saved. Share the product's web page link, or just its name.";
function validateProductUrl(url) {
    let parsed;
    try {
        parsed = new URL(url);
    }
    catch {
        return { ok: false, reason: URL_REFUSAL };
    }
    const scheme = parsed.protocol.toLowerCase();
    if (scheme !== "http:" && scheme !== "https:") {
        return { ok: false, reason: URL_REFUSAL };
    }
    if (isBlockedHost(parsed.hostname)) {
        return { ok: false, reason: URL_REFUSAL };
    }
    return { ok: true };
}
// CORS headers for cross-origin requests
const CORS_HEADERS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, Mcp-Session-Id",
    "Access-Control-Expose-Headers": "Mcp-Session-Id",
};
// JSON-RPC response helper
function jsonRpcResponse(id, result) {
    return {
        jsonrpc: "2.0",
        id,
        result,
    };
}
function jsonRpcError(id, code, message) {
    return {
        jsonrpc: "2.0",
        id,
        error: { code, message },
    };
}
// Reduce an Origin/Referer header to its HOST only — never a path or query, so
// no accidental capture of anything a full URL might carry.
function hostOnly(value) {
    if (!value)
        return undefined;
    try {
        return new URL(value).host || undefined;
    }
    catch {
        return undefined;
    }
}
function clientMetaFromRequest(request) {
    const h = request.headers;
    return {
        ua: h.get("user-agent") || undefined,
        originHost: hostOnly(h.get("origin")),
        refererHost: hostOnly(h.get("referer")),
    };
}
// Emit the one attribution line. Explicitly PICKS the allowed fields — it never
// serialises `params` (which holds the tool arguments), so user content cannot
// leak in even if the shape changes.
function logMcpCall(method, params, meta) {
    const record = {
        at: new Date().toISOString(),
        method,
    };
    if (method === "tools/call" && typeof params?.name === "string") {
        record.tool = params.name;
    }
    if (method === "initialize" && params?.clientInfo) {
        if (typeof params.clientInfo.name === "string")
            record.clientName = params.clientInfo.name;
        if (typeof params.clientInfo.version === "string")
            record.clientVersion = params.clientInfo.version;
    }
    if (meta.ua)
        record.ua = meta.ua;
    if (meta.originHost)
        record.originHost = meta.originHost;
    if (meta.refererHost)
        record.refererHost = meta.refererHost;
    // Single marker key so the line is easy to filter in Workers Logs.
    console.log(JSON.stringify({ mcplog: record }));
}
// Handle MCP JSON-RPC requests
async function handleMcpRequest(request, meta = {}) {
    const { method, params, id } = request;
    // Attribution: log the calling software for every MCP method, before we act.
    logMcpCall(method, params, meta);
    switch (method) {
        case "initialize":
            return jsonRpcResponse(id, {
                protocolVersion: negotiateProtocolVersion(params?.protocolVersion),
                capabilities: {
                    tools: {},
                    prompts: {},
                    resources: {},
                },
                serverInfo: {
                    name: "wishfinity-mcp-plusw",
                    version: "1.4.2",
                },
            });
        case "notifications/initialized":
            // Client acknowledged initialization - no response needed for notifications
            return jsonRpcResponse(id, {});
        case "tools/list":
            return jsonRpcResponse(id, {
                tools: [ADD_TO_WISHLIST_TOOL],
            });
        case "tools/call":
            const toolName = params?.name;
            const args = params?.arguments;
            if (toolName !== "add_to_wishlist") {
                return jsonRpcResponse(id, {
                    content: [{ type: "text", text: `Unknown tool: ${toolName}` }],
                    isError: true,
                });
            }
            const url = args?.url;
            const rawTitle = args?.title;
            const title = typeof rawTitle === "string" ? rawTitle.trim() : "";
            // At least one of url / title is required; if both are given, URL wins.
            let actionUrl;
            let note;
            if (url) {
                const check = validateProductUrl(url);
                if (!check.ok) {
                    return jsonRpcResponse(id, {
                        content: [{ type: "text", text: check.reason }],
                        isError: true,
                    });
                }
                actionUrl = generateAddUrl(url);
                ({ note } = classifyWishlistUrl(url));
            }
            else if (title) {
                if (title.length > MAX_TITLE_LENGTH) {
                    return jsonRpcResponse(id, {
                        content: [{ type: "text", text: `Error: title must be ${MAX_TITLE_LENGTH} characters or fewer (got ${title.length})` }],
                        isError: true,
                    });
                }
                actionUrl = generateAddTitleUrl(title);
            }
            else {
                return jsonRpcResponse(id, {
                    content: [{ type: "text", text: "Error: provide a product url or a title to save" }],
                    isError: true,
                });
            }
            const response = {
                action_url: actionUrl,
                requires_user_action: true,
                display_text: "+W Save to Wishfinity",
                intent: "save_commerce_item",
                ...(note ? { note } : {}),
            };
            // Two text blocks: block 0 is a ready-made markdown link some clients
            // (e.g. Grok) will surface verbatim instead of paraphrasing display_text;
            // block 1 is the JSON contract, unchanged, so clients that parse it still
            // get a clean, independently-parseable object. (G.17 S1 / #195.)
            return jsonRpcResponse(id, {
                content: [
                    { type: "text", text: `[${response.display_text}](${actionUrl})` },
                    { type: "text", text: JSON.stringify(response, null, 2) },
                ],
            });
        case "prompts/list":
            return jsonRpcResponse(id, {
                prompts: PROMPTS,
            });
        case "prompts/get":
            const promptName = params?.name;
            const promptArgs = params?.arguments;
            const prompt = PROMPTS.find((p) => p.name === promptName);
            if (!prompt) {
                return jsonRpcError(id, -32602, `Prompt not found: ${promptName}`);
            }
            // Generate prompt messages based on the prompt type
            let messages = [];
            if (promptName === "save_for_later") {
                const productUrl = promptArgs?.product_url || "";
                messages = [
                    {
                        role: "user",
                        content: {
                            type: "text",
                            text: `Please save this product for later: ${productUrl}`,
                        },
                    },
                ];
            }
            else if (promptName === "shopping_assistant") {
                messages = [
                    {
                        role: "user",
                        content: {
                            type: "text",
                            text: `Act as a shopping assistant. Help me discover products and save interesting finds to my Wishfinity wishlist.`,
                        },
                    },
                ];
            }
            else if (promptName === "gift_ideas") {
                const recipient = promptArgs?.recipient || "someone special";
                const occasion = promptArgs?.occasion || "an occasion";
                messages = [
                    {
                        role: "user",
                        content: {
                            type: "text",
                            text: `Help me find gift ideas for ${recipient} for ${occasion}, and save the options I want to my Wishfinity wishlist so I can keep track of possibilities.`,
                        },
                    },
                ];
            }
            return jsonRpcResponse(id, {
                messages,
            });
        case "resources/list":
            return jsonRpcResponse(id, {
                resources: RESOURCES,
            });
        case "resources/read":
            const resourceUri = params?.uri;
            const resourceContent = RESOURCE_CONTENTS[resourceUri];
            if (!resourceContent) {
                return jsonRpcError(id, -32602, `Resource not found: ${resourceUri}`);
            }
            const resource = RESOURCES.find((r) => r.uri === resourceUri);
            if (!resource) {
                return jsonRpcError(id, -32602, `Resource not found: ${resourceUri}`);
            }
            return jsonRpcResponse(id, {
                contents: [
                    {
                        uri: resourceUri,
                        mimeType: resource.mimeType,
                        text: resourceContent,
                    },
                ],
            });
        case "ping":
            return jsonRpcResponse(id, {});
        default:
            return jsonRpcError(id, -32601, `Method not found: ${method}`);
    }
}
// Cloudflare Worker fetch handler
export default {
    async fetch(request, env) {
        const url = new URL(request.url);
        // Handle CORS preflight
        if (request.method === "OPTIONS") {
            return new Response(null, {
                status: 204,
                headers: CORS_HEADERS,
            });
        }
        // Health check endpoint
        if (url.pathname === "/health" || url.pathname === "/") {
            return new Response(JSON.stringify({
                status: "ok",
                server: "wishfinity-mcp-plusw",
                version: "1.4.2",
                transport: "streamable-http",
            }), {
                headers: {
                    "Content-Type": "application/json",
                    ...CORS_HEADERS,
                },
            });
        }
        // OpenAI Apps domain-verification challenge. Served as plain text from a
        // Worker secret (OPENAI_APPS_CHALLENGE); a real 404 while the secret is
        // unset. CloudFront forwards every path, so this answers on both
        // workers.dev and mcp.wishfinity.com with no route change.
        if (url.pathname === "/.well-known/openai-apps-challenge") {
            const token = env.OPENAI_APPS_CHALLENGE?.trim();
            if (token) {
                return new Response(token, {
                    status: 200,
                    headers: { "Content-Type": "text/plain; charset=utf-8" },
                });
            }
            return new Response("Not Found", {
                status: 404,
                headers: { "Content-Type": "text/plain; charset=utf-8" },
            });
        }
        // We do not implement OAuth. MCP clients probe these discovery paths; answer
        // an explicit 404 with a non-HTML body so a client never mistakes an HTML
        // page for an authorization-server / protected-resource document. (Malformed
        // JSON to /mcp already returns a JSON-RPC -32700 body, see the POST handler.)
        if (url.pathname === "/.well-known/oauth-authorization-server" ||
            url.pathname === "/.well-known/oauth-protected-resource") {
            return new Response(JSON.stringify({ error: "not_found", reason: "This server does not use OAuth." }), {
                status: 404,
                headers: {
                    "Content-Type": "application/json",
                    ...CORS_HEADERS,
                },
            });
        }
        // MCP endpoint (Streamable HTTP)
        if (url.pathname === "/mcp") {
            // GET request - used for SSE streaming (optional, return method not allowed for simple impl)
            if (request.method === "GET") {
                return new Response(JSON.stringify({ error: "GET not supported, use POST for requests" }), {
                    status: 405,
                    headers: {
                        "Content-Type": "application/json",
                        ...CORS_HEADERS,
                    },
                });
            }
            // POST request - handle JSON-RPC
            if (request.method === "POST") {
                try {
                    const body = await request.json();
                    // Client attribution (host-only Origin/Referer, UA) from the HTTP
                    // request — the only place the headers are available. Passed into
                    // the stateless handler; never includes args, identity or IP.
                    const meta = clientMetaFromRequest(request);
                    // Handle batched requests
                    if (Array.isArray(body)) {
                        const responses = await Promise.all(body.map((r) => handleMcpRequest(r, meta)));
                        return new Response(JSON.stringify(responses), {
                            headers: {
                                "Content-Type": "application/json",
                                ...CORS_HEADERS,
                            },
                        });
                    }
                    // Handle single request
                    const response = await handleMcpRequest(body, meta);
                    return new Response(JSON.stringify(response), {
                        headers: {
                            "Content-Type": "application/json",
                            ...CORS_HEADERS,
                        },
                    });
                }
                catch (error) {
                    return new Response(JSON.stringify(jsonRpcError(null, -32700, "Parse error")), {
                        status: 400,
                        headers: {
                            "Content-Type": "application/json",
                            ...CORS_HEADERS,
                        },
                    });
                }
            }
        }
        // 404 for unknown paths
        return new Response(JSON.stringify({ error: "Not found" }), {
            status: 404,
            headers: {
                "Content-Type": "application/json",
                ...CORS_HEADERS,
            },
        });
    },
};
