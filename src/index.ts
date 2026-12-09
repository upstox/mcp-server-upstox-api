import { OAuthProvider, type OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import type { ExportedHandlerScheduledHandler } from "@cloudflare/workers-types";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  getProfileSchema, getProfileHandler,
  getFundsMarginSchema, getFundsMarginHandler,
  getHoldingsSchema, getHoldingsHandler,
  getPositionsSchema, getPositionsHandler,
  getMtfPositionsSchema, getMtfPositionsHandler,
  getOrderBookSchema, getOrderBookHandler,
  getOrderDetailsSchema, getOrderDetailsHandler,
  getTradesSchema, getTradesHandler,
  getOrderTradesSchema, getOrderTradesHandler,
  getOrderHistorySchema, getOrderHistoryHandler,
  getMfHoldingsSchema, getMfHoldingsHandler,
  getMfOrderBookSchema, getMfOrderBookHandler,
  getMfOrderDetailsSchema, getMfOrderDetailsHandler,
  getMfSipsSchema, getMfSipsHandler,
  getIposSchema, getIposHandler,
  getIpoDetailsSchema, getIpoDetailsHandler,
  getIpoOrdersSchema, getIpoOrdersHandler,
  getIpoOrderDetailsSchema, getIpoOrderDetailsHandler
} from "./tools";
import UpstoxHandler from "./upstox-handler";
import { Props, getTTLUntil330AMIST } from "./utils";
import { ToolResponse } from "./types";

const READ_ONLY_ANNOTATIONS = { readOnlyHint: true, openWorldHint: false, destructiveHint: false } as const;

function applyAuthErrorMetadata(toolName: string, response: ToolResponse): ToolResponse {
  if (response.isError && (
    response.metadata?.errorType === "AUTHENTICATION_EXPIRED" ||
    response.metadata?.errorType === "AUTHENTICATION_INVALID"
  )) {
    console.log(`Authentication error in ${toolName}`);
    if (response.metadata) {
      response.metadata.requiresReauth = true;
    } else {
      response.metadata = { requiresReauth: true };
    }
  }
  return response;
}

function registerTools(server: McpServer, props: Props, env: Env) {
  const ctx = { props, env };

  const tool = async (name: string, fn: () => Promise<ToolResponse>): Promise<ToolResponse> => {
    const response = applyAuthErrorMetadata(name, await fn());
    if (response.isError && response.metadata?.requiresReauth) {
      console.log(`[mcp] auth error in ${name} — signalling re-auth`);
      // MCP clients ignore tool-result metadata; dropping the session makes the next request
      // return HTTP 401, which is what actually prompts the client to sign in again.
      if (props?.sessionId) {
        await Promise.all([
          env.OAUTH_KV.delete(`session:${props.sessionId}`),
          env.OAUTH_KV.put(`session-revoked:${props.sessionId}`, "1", { expirationTtl: 3600 }),
        ]);
      }
    }
    return response;
  };

  server.registerTool("get-profile", { title: "Get Profile", description: "Fetch the authenticated Upstox user's profile: account details, enabled exchanges, supported order types, and product configurations.", inputSchema: getProfileSchema, annotations: READ_ONLY_ANNOTATIONS }, async (args, extra) => {
    return tool("get-profile", () => getProfileHandler(args as {}, { ...extra, ...ctx }));
  });

  server.registerTool("get-funds-margin", { title: "Get Funds & Margin", description: "Retrieve fund balance and margin details for the user's account. Optionally scope to a segment: 'SEC' (equity/F&O) or 'COM' (commodity); omit to return both.", inputSchema: getFundsMarginSchema, annotations: READ_ONLY_ANNOTATIONS }, async (args, extra) => {
    return tool("get-funds-margin", () => getFundsMarginHandler(args as { segment?: 'SEC' | 'COM' }, { ...extra, ...ctx }));
  });

  server.registerTool("get-holdings", { title: "Get Holdings", description: "Retrieve long-term equity holdings — stocks retained across previous trading sessions — with current value, quantity, average price, and P&L.", inputSchema: getHoldingsSchema, annotations: READ_ONLY_ANNOTATIONS }, async (args, extra) => {
    return tool("get-holdings", () => getHoldingsHandler(args as {}, { ...extra, ...ctx }));
  });

  server.registerTool("get-positions", { title: "Get Positions", description: "Retrieve current-day trading positions with real-time P&L, quantity, and margin details for all active intraday positions.", inputSchema: getPositionsSchema, annotations: READ_ONLY_ANNOTATIONS }, async (args, extra) => {
    return tool("get-positions", () => getPositionsHandler(args as {}, { ...extra, ...ctx }));
  });

  server.registerTool("get-mtf-positions", { title: "Get MTF Positions", description: "Retrieve Margin Trade Funding (MTF) positions with quantity, value, and margin information.", inputSchema: getMtfPositionsSchema, annotations: READ_ONLY_ANNOTATIONS }, async (args, extra) => {
    return tool("get-mtf-positions", () => getMtfPositionsHandler(args as {}, { ...extra, ...ctx }));
  });

  server.registerTool("get-order-book", { title: "Get Order Book", description: "Retrieve the complete order book for the trading day — all open, pending, filled, cancelled, and rejected orders.", inputSchema: getOrderBookSchema, annotations: READ_ONLY_ANNOTATIONS }, async (args, extra) => {
    return tool("get-order-book", () => getOrderBookHandler(args as {}, { ...extra, ...ctx }));
  });

  server.registerTool("get-order-details", { title: "Get Order Details", description: "Get the latest status and details for a specific order by its orderId, including execution state and fill information.", inputSchema: getOrderDetailsSchema, annotations: READ_ONLY_ANNOTATIONS }, async (args, extra) => {
    return tool("get-order-details", () => getOrderDetailsHandler(args as { orderId: string }, { ...extra, ...ctx }));
  });

  server.registerTool("get-trades", { title: "Get Trades", description: "Get all trades executed for the current trading day, including fill prices, quantities, and trade timestamps.", inputSchema: getTradesSchema, annotations: READ_ONLY_ANNOTATIONS }, async (args, extra) => {
    return tool("get-trades", () => getTradesHandler(args as {}, { ...extra, ...ctx }));
  });

  server.registerTool("get-order-trades", { title: "Get Trades for Order", description: "Retrieve all trades (fills) executed for a specific order — trade IDs, fill prices, and quantities — identified by orderId.", inputSchema: getOrderTradesSchema, annotations: READ_ONLY_ANNOTATIONS }, async (args, extra) => {
    return tool("get-order-trades", () => getOrderTradesHandler(args as { orderId: string }, { ...extra, ...ctx }));
  });

  server.registerTool("get-order-history", { title: "Get Order History", description: "Retrieve the full state-transition history of an order from placement through execution or rejection. Provide orderId and/or tag to scope.", inputSchema: getOrderHistorySchema, annotations: READ_ONLY_ANNOTATIONS }, async (args, extra) => {
    return tool("get-order-history", () => getOrderHistoryHandler(args as { orderId?: string; tag?: string }, { ...extra, ...ctx }));
  });

  server.registerTool("get-mf-holdings", { title: "Get Mutual Fund Holdings", description: "Retrieve the user's mutual fund holdings — units, last NAV, unrealized P&L, folio, and ISIN.", inputSchema: getMfHoldingsSchema, annotations: READ_ONLY_ANNOTATIONS }, async (args, extra) => {
    return tool("get-mf-holdings", () => getMfHoldingsHandler(args as {}, { ...extra, ...ctx }));
  });

  server.registerTool("get-mf-order-book", { title: "Get Mutual Fund Order Book", description: "Retrieve a paginated list of mutual fund orders. Optional filters: status, transaction_type (BUY/SELL/ALL), page_number, records (max 30).", inputSchema: getMfOrderBookSchema, annotations: READ_ONLY_ANNOTATIONS }, async (args, extra) => {
    return tool("get-mf-order-book", () => getMfOrderBookHandler(args as { status?: string; transaction_type?: 'BUY' | 'SELL' | 'ALL'; page_number?: number; records?: number }, { ...extra, ...ctx }));
  });

  server.registerTool("get-mf-order-details", { title: "Get Mutual Fund Order Details", description: "Get status and full details for a specific mutual fund order by orderId — fund, folio, amount, units, and execution details.", inputSchema: getMfOrderDetailsSchema, annotations: READ_ONLY_ANNOTATIONS }, async (args, extra) => {
    return tool("get-mf-order-details", () => getMfOrderDetailsHandler(args as { orderId: string }, { ...extra, ...ctx }));
  });

  server.registerTool("get-mf-sips", { title: "Get Mutual Fund SIPs", description: "List the user's active and paused mutual fund SIP registrations. Paginated (records max 30).", inputSchema: getMfSipsSchema, annotations: READ_ONLY_ANNOTATIONS }, async (args, extra) => {
    return tool("get-mf-sips", () => getMfSipsHandler(args as { page_number?: number; records?: number }, { ...extra, ...ctx }));
  });
  server.registerTool("get-ipos", { title: "Get IPOs", description: "List publicly available IPOs on NSE/BSE with their price band, lot details, bidding window and subscription level. Filter by lifecycle status and market segment. This returns market-wide IPO data, not the user's own applications - use get-ipo-orders for those.", inputSchema: getIposSchema, annotations: READ_ONLY_ANNOTATIONS }, async (args, extra) => {
    return tool("get-ipos", () => getIposHandler(args as { status?: "open" | "closed" | "listed" | "upcoming"; issue_type?: "regular" | "sme"; page_number?: number; records?: number }, { ...extra, ...ctx }));
  });

  server.registerTool("get-ipo-details", { title: "Get IPO Details", description: "Fetch the full public details of a single IPO, including face value, lot size, minimum quantity, cut-off price, prospectus links, registrar contact details and the allotment/listing/refund timeline. Requires the IPO id slug from get-ipos (for example autofurnish-limited-ipo).", inputSchema: getIpoDetailsSchema, annotations: READ_ONLY_ANNOTATIONS }, async (args, extra) => {
    return tool("get-ipo-details", () => getIpoDetailsHandler(args as { ipoId: string }, { ...extra, ...ctx }));
  });

  server.registerTool("get-ipo-orders", { title: "Get IPO Orders", description: "Fetch the authenticated user's own IPO applications (bids), including the bids placed, units allotted, application status, UPI mandate and payment status. Paginated. Use get-ipos for publicly listed IPOs.", inputSchema: getIpoOrdersSchema, annotations: READ_ONLY_ANNOTATIONS }, async (args, extra) => {
    return tool("get-ipo-orders", () => getIpoOrdersHandler(args as { page_number?: number; records?: number }, { ...extra, ...ctx }));
  });

  server.registerTool("get-ipo-order-details", { title: "Get IPO Order Details", description: "Fetch one of the authenticated user's IPO applications by its application id, including per-bid quantity and price, units allotted, exchange submission and mandate timestamps, and any rejection or cancellation reason. Requires an application id from get-ipo-orders.", inputSchema: getIpoOrderDetailsSchema, annotations: READ_ONLY_ANNOTATIONS }, async (args, extra) => {
    return tool("get-ipo-order-details", () => getIpoOrderDetailsHandler(args as { orderId: string }, { ...extra, ...ctx }));
  });
}

// KV only guarantees a write is visible in other Cloudflare locations within about 60s, and the
// client's first /mcp call often comes from a different location than the browser that signed in.
const NEW_SESSION_GRACE_MS = 120_000;

/**
 * "gone" only when we are sure the Upstox session no longer exists, because that revokes the grant.
 * A KV failure, or a miss on a session written moments ago, must not cost the user their sign-in.
 */
async function checkUpstoxSession(props: Props | undefined, env: Env): Promise<"ok" | "gone" | "unavailable"> {
  if (!props?.sessionId) return "gone";
  let stored: string | null;
  let revoked: string | null;
  try {
    [stored, revoked] = await Promise.all([
      env.OAUTH_KV.get(`session:${props.sessionId}`),
      env.OAUTH_KV.get(`session-revoked:${props.sessionId}`),
    ]);
  } catch (error) {
    console.error("[mcp] session lookup failed", error);
    return "unavailable";
  }
  if (revoked) return "gone";
  if (stored) return "ok";
  if (props.sessionCreatedAt && Date.now() - props.sessionCreatedAt < NEW_SESSION_GRACE_MS) return "ok";
  return "gone";
}

/**
 * The OAuth token is still valid but the Upstox session behind it is gone (expired at 03:30 IST,
 * or revoked by Upstox). Revoke the grant so the refresh token stops working too, then answer
 * 401 so the client runs a full sign-in instead of refreshing into the same dead session.
 */
async function rejectExpiredUpstoxSession(request: Request, env: Env & { OAUTH_PROVIDER: OAuthHelpers }): Promise<Response> {
  const bearer = request.headers.get("Authorization")?.slice("Bearer ".length) ?? "";
  const [userId, grantId] = bearer.split(":");
  if (grantId) {
    await env.OAUTH_PROVIDER.revokeGrant(grantId, userId);
  }

  const description = "Upstox session expired. Sign in again.";
  const resourceMetadataUrl = `${new URL(request.url).origin}/.well-known/oauth-protected-resource`;
  return new Response(JSON.stringify({ error: "invalid_token", error_description: description }), {
    status: 401,
    headers: {
      "Content-Type": "application/json",
      "WWW-Authenticate": `Bearer realm="OAuth", resource_metadata="${resourceMetadataUrl}", error="invalid_token", error_description="${description}"`,
    },
  });
}

const mcpApiHandler = {
  async fetch(request: Request, env: Env & { OAUTH_PROVIDER: OAuthHelpers }, ctx: ExecutionContext & { props: Props }): Promise<Response> {
    if (request.method !== "POST") {
      return new Response("Method Not Allowed", {
        status: 405,
        headers: { Allow: "POST" },
      });
    }

    const session = await checkUpstoxSession(ctx.props, env);
    if (session === "unavailable") {
      return new Response("Session store unavailable, please retry.", { status: 503, headers: { "Retry-After": "2" } });
    }
    if (session === "gone") {
      return rejectExpiredUpstoxSession(request, env);
    }

    const server = new McpServer({
      name: "Upstox MCP Agent",
      version: "1.0.0",
    });

    registerTools(server, ctx.props, env);

    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    await server.connect(transport);
    const response = await transport.handleRequest(request);
    ctx.waitUntil(
      (async () => {
        try {
          await transport.close();
          await server.close();
        } catch {
          // best-effort cleanup
        }
      })(),
    );
    return response;
  },
};

const oauthProvider = new OAuthProvider({
  apiRoute: "/mcp",
  apiHandler: mcpApiHandler as any,
  defaultHandler: UpstoxHandler as any,
  clientRegistrationEndpoint: "/register",
  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/token",
  // Evaluated per token, not once per isolate: Upstox access tokens die at 03:30 IST, and an
  // isolate started just before then would otherwise issue 60-second tokens for its whole life.
  tokenExchangeCallback: () => ({ accessTokenTTL: getTTLUntil330AMIST() }),
});

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    return oauthProvider.fetch(request, env, ctx);
  },

  async scheduled(
    controller: ScheduledController,
    env: Env,
    ctx: ExecutionContext,
  ) {
    console.log('=== Daily KV Cleanup started at:', new Date().toISOString());
    console.log('Event cron:', controller.cron);
    console.log('Event scheduledTime:', controller.scheduledTime);
    console.log('Env OAUTH_KV available:', !!env.OAUTH_KV);

    try {
      if (!env.OAUTH_KV) {
        throw new Error('OAUTH_KV namespace not available');
      }

      const listResult = await env.OAUTH_KV.list();
      console.log(`Found ${listResult.keys.length} total KV keys to delete`);

      let deletedCount = 0;

      for (const key of listResult.keys) {
        await env.OAUTH_KV.delete(key.name);
        deletedCount++;
      }

      console.log(`Successfully deleted ${deletedCount} KV keys`);

      const verifyResult = await env.OAUTH_KV.list();
      console.log(`Verification: ${verifyResult.keys.length} keys remaining`);

    } catch (error) {
      console.error('Error in daily cleanup task:', error);
      console.error('Error stack:', error instanceof Error ? error.stack : 'No stack trace');
    }

    console.log('=== Daily KV Cleanup completed at:', new Date().toISOString());
  },
};
