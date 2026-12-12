import { httpRouter } from "convex/server";
import { httpAction } from "./_generated/server";
import { internal } from "./_generated/api";
import { auth } from "./auth";
import { generateRandomHex, sha256Hex } from "./authSecurity";

const http = httpRouter();

auth.addHttpRoutes(http);

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

function extractClientIp(request: Request): string {
  const cfIp = request.headers.get("cf-connecting-ip");
  if (cfIp && cfIp.trim()) return cfIp.trim();

  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded && forwarded.trim()) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first;
  }

  const realIp = request.headers.get("x-real-ip");
  if (realIp && realIp.trim()) return realIp.trim();

  return "unknown";
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...CORS_HEADERS,
    },
  });
}

http.route({
  path: "/api/auth/gate",
  method: "OPTIONS",
  handler: httpAction(async () => {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }),
});

/**
 * Auth Gate: enforces per-IP hourly rate limits (5/hr signUp & reset, 10/hr signIn)
 * and verifies Cloudflare Turnstile tokens when TURNSTILE_SECRET_KEY is configured,
 * issuing a single-use short-lived gateToken required by Password & Recovery flows.
 */
http.route({
  path: "/api/auth/gate",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    let body: { flow?: unknown; turnstileToken?: unknown };
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: "Invalid request payload." }, 400);
    }

    const flow = body.flow;
    if (flow !== "signIn" && flow !== "signUp" && flow !== "reset") {
      return jsonResponse({ error: "Invalid authentication flow." }, 400);
    }

    const clientIp = extractClientIp(request);
    const ipSalt = process.env.RATE_LIMIT_SALT || "paanam-ip-rl-v1";
    const ipHash = await sha256Hex(`${ipSalt}:${clientIp}`);

    const rate = await ctx.runMutation(internal.authSecurity.checkAndConsumeIpRateLimit, {
      ipHash,
      flow,
    });

    if (!rate.allowed) {
      const mins = Math.max(1, Math.ceil(rate.retryAfterSeconds / 60));
      return jsonResponse(
        {
          error: `Too many requests from your network. Please try again in ${mins} minute${mins === 1 ? "" : "s"}.`,
          retryAfterSeconds: rate.retryAfterSeconds,
        },
        429
      );
    }

    const turnstileSecret = process.env.TURNSTILE_SECRET_KEY;
    if (turnstileSecret) {
      const token = typeof body.turnstileToken === "string" ? body.turnstileToken.trim() : "";
      if (!token) {
        return jsonResponse({ error: "Please complete the human verification check." }, 403);
      }

      const form = new URLSearchParams();
      form.append("secret", turnstileSecret);
      form.append("response", token);
      if (clientIp !== "unknown") {
        form.append("remoteip", clientIp);
      }

      try {
        const verifyRes = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
          method: "POST",
          body: form,
        });
        const verifyJson = (await verifyRes.json()) as { success?: boolean };
        if (!verifyJson.success) {
          return jsonResponse({ error: "Human verification failed. Please refresh and try again." }, 403);
        }
      } catch {
        return jsonResponse({ error: "Verification service unreachable. Please try again." }, 503);
      }
    }

    const gateToken = generateRandomHex(24);
    const tokenHash = await sha256Hex(gateToken);

    await ctx.runMutation(internal.authSecurity.issueGateToken, {
      tokenHash,
      flow,
      ipHash,
    });

    return jsonResponse({ gateToken, remaining: rate.remaining }, 200);
  }),
});

http.route({
  path: "/api/amfi/nav",
  method: "OPTIONS",
  handler: httpAction(async () => {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }),
});

/**
 * Official AMFI Mutual Fund NAV Proxy:
 * Resolves live official AMFI NAVs (NAVAll.txt first, mfapi.in fallback) for browser clients
 * that cannot call portal.amfiindia.com directly due to CORS.
 */
http.route({
  path: "/api/amfi/nav",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    let body: { name?: unknown; notes?: unknown; schemeCode?: unknown; isin?: unknown; statementPrice?: unknown };
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: "Invalid JSON payload." }, 400);
    }

    const name = typeof body.name === "string" ? body.name.trim().slice(0, 200) : "";
    const notes = typeof body.notes === "string" ? body.notes.trim().slice(0, 300) : undefined;
    const rawCode = typeof body.schemeCode === "number" && Number.isFinite(body.schemeCode) && body.schemeCode > 0
      ? Math.floor(body.schemeCode)
      : undefined;
    const rawIsin = typeof body.isin === "string" ? body.isin.trim().toUpperCase() : "";
    const isin = /^INF[A-Z0-9]{9}$/.test(rawIsin) ? rawIsin : undefined;
    const statementPrice = typeof body.statementPrice === "number" && Number.isFinite(body.statementPrice) && body.statementPrice > 0
      ? body.statementPrice
      : undefined;

    if (!name && !rawCode && !isin) {
      return jsonResponse({ error: "Missing fund identifier." }, 400);
    }

    const result = await ctx.runAction(internal.investments.internalResolveMfNav, {
      name: name || String(rawCode || isin),
      notes,
      schemeCode: rawCode,
      isin,
      statementPrice,
    });

    if (!result || !(result.nav > 0)) {
      return jsonResponse({ found: false }, 200);
    }

    return jsonResponse({ found: true, ...result }, 200);
  }),
});

export default http;
