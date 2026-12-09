import { env } from "cloudflare:workers";
import type { AuthRequest, OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { Hono } from "hono";
import { getUpstreamAuthorizeUrl, fetchUpstreamAuthToken, Props, getTTLUntil330AMIST } from "./utils";
import { getProfileHandler } from "./tools";

const app = new Hono<{ Bindings: Env & { OAUTH_PROVIDER: OAuthHelpers } }>();

app.get("/authorize", async (c) => {
    const rawRequest = c.req.raw;
    const rawClone = rawRequest.clone();
    let oauthRequestInfo: AuthRequest;
    try {
        oauthRequestInfo = await c.env.OAUTH_PROVIDER.parseAuthRequest(rawRequest);
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (message.includes("Invalid client") || message.includes("clientId provided does not match")) {
            const clientId = c.req.query("client_id");
            const redirectUri = c.req.query("redirect_uri");
            if (clientId && redirectUri) {
                // Library's createClient() generates a new clientId; we must register the
                // client's ID so lookupClient finds it. Write the same shape to KV.
                const newClient = {
                    clientId,
                    redirectUris: [redirectUri],
                    grantTypes: ["authorization_code", "refresh_token"],
                    responseTypes: ["code"],
                    registrationDate: Math.floor(Date.now() / 1000),
                    tokenEndpointAuthMethod: "none",
                };
                await c.env.OAUTH_KV.put(
                    `client:${clientId}`,
                    JSON.stringify(newClient)
                );
                oauthRequestInfo = await c.env.OAUTH_PROVIDER.parseAuthRequest(rawClone);
            } else {
                throw err;
            }
        } else if (message.includes("Invalid redirect URI")) {
            return c.text(message, 400);
        } else {
            throw err;
        }
    }
    const { clientId } = oauthRequestInfo;
    if (!clientId) {
        return c.text("Invalid request", 400);
    }

    // Client can optionally provide their session ID, otherwise generate one
    const clientSessionId = c.req.query("session_id") || crypto.randomUUID();

    // Include the session ID in the state along with OAuth request info
    const stateData = {
        ...oauthRequestInfo,
        clientSessionId: clientSessionId
    };

    return new Response(null, {
        headers: {
            location: getUpstreamAuthorizeUrl({
                redirect_uri: new URL("/callback", c.req.raw.url).href,
                state: btoa(JSON.stringify(stateData)),
                upstream_url: "https://api.upstox.com/v2/login/authorization/dialog",
                client_id: env.UPSTOX_CLIENT_ID,
            })
        },
        status: 302,
    });
});

// KV's minimum TTL. The entry only has to outlive a duplicate load of the same callback URL.
const CALLBACK_RESULT_TTL_SECONDS = 60;
const DUPLICATE_WAIT_MS = 10_000;
const DUPLICATE_POLL_MS = 500;

async function callbackResultKey(code: string, state: string): Promise<string> {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${code}\n${state}`));
    const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
    return `callback:${hex}`;
}

function parseState(raw: string | undefined): (AuthRequest & { clientSessionId?: string }) | null {
    if (!raw) return null;
    try {
        const parsed = JSON.parse(atob(raw));
        return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
        return null;
    }
}

// Upstox's answer when an auth code has already been exchanged or has expired.
const UPSTOX_INVALID_AUTH_CODE = "UDAPI100057";

const UPSTREAM_ERROR_MESSAGES: Record<string, string> = {
    access_denied: "Upstox sign-in was cancelled.",
};

/**
 * Waits for the request that is already handling this callback to store its redirect, then hands
 * it out once. Returns null if that request failed or did not finish in time.
 */
async function awaitOtherCallback(kv: KVNamespace, resultKey: string): Promise<string | null> {
    for (let waited = 0; waited < DUPLICATE_WAIT_MS; waited += DUPLICATE_POLL_MS) {
        const value = await kv.get(resultKey);
        if (value?.startsWith("done:")) {
            await kv.put(resultKey, "used", { expirationTtl: CALLBACK_RESULT_TTL_SECONDS });
            return value.slice("done:".length);
        }
        if (!value || value === "used") return null;
        await new Promise((resolve) => setTimeout(resolve, DUPLICATE_POLL_MS));
    }
    return null;
}

app.get("/callback", async (c) => {
    const upstreamError = c.req.query("error");
    if (upstreamError) {
        return c.text(UPSTREAM_ERROR_MESSAGES[upstreamError] ?? "Upstox sign-in was not completed. Please try connecting again.", 400);
    }

    const rawState = c.req.query("state");
    const stateData = parseState(rawState);
    const code = c.req.query("code");
    if (!rawState || !stateData || !code) {
        return c.text("Invalid sign-in callback. Please start connecting again from your client.", 400);
    }
    const oauthReqInfo = stateData as AuthRequest;
    const clientSessionId = stateData.clientSessionId;

    if (!oauthReqInfo.clientId || !clientSessionId) {
		return c.text("Invalid state or missing session ID", 400);
	}

    // The browser can load this URL twice for one sign-in (a duplicate navigation or a reload).
    // An Upstox code is single use, so the repeat gets the first request's redirect, once.
    const kv = c.env.OAUTH_KV;
    const resultKey = await callbackResultKey(code, rawState);
    if (await kv.get(resultKey)) {
        const redirect = await awaitOtherCallback(kv, resultKey);
        if (redirect) return Response.redirect(redirect, 302);
        return c.text("This sign-in link has already been used. Please start connecting again from your client.", 400);
    }

    const marker = `pending:${crypto.randomUUID()}`;
    await kv.put(resultKey, marker, { expirationTtl: CALLBACK_RESULT_TTL_SECONDS });

    const work = completeCallback(c.env, c.req.raw.url, code, oauthReqInfo, clientSessionId, resultKey);
    // Finish the sign-in even if the browser abandons this request for a duplicate one.
    c.executionCtx.waitUntil(work);
    const outcome = await work;

    if (outcome.error) {
        // Two loads can both pass the check above and both reach Upstox. The one whose code was
        // already used waits for the other's result; markers can overwrite each other, so it
        // cannot tell from the marker alone whether another request is still running.
        if (outcome.codeAlreadyUsed) {
            const redirect = await awaitOtherCallback(kv, resultKey);
            if (redirect) return Response.redirect(redirect, 302);
        }
        if ((await kv.get(resultKey)) === marker) {
            await kv.delete(resultKey);
        }
        return outcome.error;
    }
    if (outcome.redirectTo) {
        return Response.redirect(outcome.redirectTo, 302);
    }
    return c.text(`Authorization completed for session: ${clientSessionId}`, 200);
});

async function completeCallback(
    bindings: Env & { OAUTH_PROVIDER: OAuthHelpers },
    requestUrl: string,
    code: string,
    oauthReqInfo: AuthRequest,
    clientSessionId: string,
    resultKey: string,
): Promise<{ redirectTo?: string; error?: Response; codeAlreadyUsed?: boolean }> {
    const [tokenDataStr, error, upstreamErrorCode] = await fetchUpstreamAuthToken({
        client_id: env.UPSTOX_CLIENT_ID,
        client_secret: env.UPSTOX_CLIENT_SECRET,
        code,
        redirect_uri: new URL("/callback", requestUrl).href,
        upstream_url: "https://api.upstox.com/v2/login/authorization/token",
    });

    if (error) return { error, codeAlreadyUsed: upstreamErrorCode === UPSTOX_INVALID_AUTH_CODE };

    // Parse the token response which includes user profile data
    const userData = JSON.parse(tokenDataStr!);
    
    // Use the client's existing session ID and store session data in KV
    const sessionData = {
        accessToken: userData.access_token,
        email: userData.email || "",
        userId: userData.user_id || "",
        userName: userData.user_name || "",
        createdAt: Date.now(),
        clientId: oauthReqInfo.clientId
    };

    const [, , { redirectTo }] = await Promise.all([
        bindings.OAUTH_KV.put(
            `session:${clientSessionId}`,
            JSON.stringify(sessionData), {expirationTtl: getTTLUntil330AMIST()}
        ),
        bindings.OAUTH_KV.delete(`session-revoked:${clientSessionId}`),
        bindings.OAUTH_PROVIDER.completeAuthorization({
            props: {
                sessionId: clientSessionId,
                sessionCreatedAt: sessionData.createdAt,
            },
            request: oauthReqInfo,
            userId: userData.user_id || "",
            metadata: {},
            scope: oauthReqInfo.scope,
        }),
    ]);

    if (redirectTo) {
        await bindings.OAUTH_KV.put(resultKey, `done:${redirectTo}`, { expirationTtl: CALLBACK_RESULT_TTL_SECONDS });
    }
    return { redirectTo };
}

export default app;