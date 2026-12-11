import { action, internalMutation, internalQuery, mutation, query } from "./_generated/server";
import { internal } from "./_generated/api";
import { ConvexError, v } from "convex/values";
import { getAuthUserId, invalidateSessions, modifyAccountCredentials } from "@convex-dev/auth/server";

export type AuthGateFlow = "signIn" | "signUp" | "reset";

const ONE_HOUR_MS = 60 * 60 * 1000;
const GATE_TOKEN_TTL_MS = 90 * 1000; // 90 seconds to complete auth after gate check

export const IP_RATE_LIMITS: Record<"signIn" | "signUpOrReset", number> = {
  signUpOrReset: 5,
  signIn: 10,
};

const COMMON_WEAK_PASSWORDS = new Set([
  "password", "password1", "password12", "password123", "password1234",
  "12345678", "123456789", "1234567890", "0123456789", "9876543210",
  "qwerty123", "qwertyuiop", "1q2w3e4r5t", "abcd1234", "admin123",
  "admin1234", "welcome123", "letmein123", "iloveyou12", "monkey1234",
  "dragon1234", "baseball12", "football12", "sunshine12", "princess12",
  "trustno123", "passw0rd12", "p@ssword12", "panam12345", "panamdekho",
  "paanam1234", "1111111111", "0000000000", "aaaaaaaaaa",
]);

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * Validates password strength on both signUp and password reset.
 * Enforces min 10 chars, max 128 chars, blocks common/sequential passwords and email similarity.
 */
export function validatePasswordStrength(password: string, email?: string): void {
  if (!password || typeof password !== "string") {
    throw new ConvexError("Password is required.");
  }
  if (password.length < 10) {
    throw new ConvexError("Password must be at least 10 characters long.");
  }
  if (password.length > 128) {
    throw new ConvexError("Password must be 128 characters or fewer.");
  }
  const lower = password.toLowerCase();
  if (COMMON_WEAK_PASSWORDS.has(lower)) {
    throw new ConvexError("This password is too common. Please choose a stronger, unique password.");
  }
  // Reject all-identical characters (e.g. "aaaaaaaaaa")
  if (/^(.)\1+$/.test(password)) {
    throw new ConvexError("Password cannot be a single repeated character.");
  }
  // Reject simple sequential digits/letters
  if (
    "01234567890123456789".includes(lower) ||
    "98765432109876543210".includes(lower) ||
    "abcdefghijklmnopqrstuvwxyz".includes(lower)
  ) {
    throw new ConvexError("Password cannot be a simple sequence.");
  }
  if (email) {
    const normEmail = normalizeEmail(email);
    const localPart = normEmail.split("@")[0] || "";
    if (normEmail && lower.includes(normEmail)) {
      throw new ConvexError("Password cannot contain your email address.");
    }
    if (localPart.length >= 4 && lower.includes(localPart)) {
      throw new ConvexError("Password cannot contain your email username.");
    }
  }
}

export async function sha256Hex(input: string): Promise<string> {
  const data = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function generateRandomHex(byteLength = 16): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

const RECOVERY_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/**
 * Generates a 20-character high-entropy recovery key formatted as PAANAM-XXXX-XXXX-XXXX-XXXX.
 */
export function generateRecoveryKey(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const chars = Array.from(bytes, (b) => RECOVERY_ALPHABET[b % RECOVERY_ALPHABET.length]);
  return `PAANAM-${chars.slice(0, 4).join("")}-${chars.slice(4, 8).join("")}-${chars.slice(8, 12).join("")}-${chars.slice(12, 16).join("")}`;
}

export function normalizeRecoveryKey(raw: string): string {
  return raw.trim().toUpperCase().replace(/\s+/g, "");
}

async function upsertRecoveryKeyInDb(ctx: any, userId: any): Promise<string> {
  const recoveryKey = generateRecoveryKey();
  const salt = generateRandomHex(16);
  const hash = await sha256Hex(`${normalizeRecoveryKey(recoveryKey)}:${salt}`);
  const now = Date.now();

  const existing = await ctx.db
    .query("userSecurity")
    .withIndex("by_user", (q: any) => q.eq("userId", userId))
    .unique();

  if (existing) {
    await ctx.db.patch(existing._id, {
      recoveryKeyHash: hash,
      recoveryKeySalt: salt,
      recoveryKeyUpdatedAt: now,
      updatedAt: now,
    });
  } else {
    await ctx.db.insert("userSecurity", {
      userId,
      pinEnabled: false,
      pinHash: "",
      pinSalt: "",
      autoLockTimeoutMs: 300000,
      failedAttempts: 0,
      recoveryKeyHash: hash,
      recoveryKeySalt: salt,
      recoveryKeyUpdatedAt: now,
      updatedAt: now,
    });
  }

  return recoveryKey;
}

/**
 * Checks and increments the per-IP hourly rate limit bucket.
 * signUp & reset share 5/hr; signIn allows 10/hr.
 */
export const checkAndConsumeIpRateLimit = internalMutation({
  args: {
    ipHash: v.string(),
    flow: v.union(v.literal("signIn"), v.literal("signUp"), v.literal("reset")),
  },
  handler: async (ctx, args) => {
    const bucket = args.flow === "signIn" ? "signIn" : "signUpOrReset";
    const maxAttempts = IP_RATE_LIMITS[bucket];
    const now = Date.now();

    const existing = await ctx.db
      .query("authIpRateLimits")
      .withIndex("by_ip_bucket", (q) => q.eq("ipHash", args.ipHash).eq("bucket", bucket))
      .unique();

    if (!existing) {
      await ctx.db.insert("authIpRateLimits", {
        ipHash: args.ipHash,
        bucket,
        windowStart: now,
        count: 1,
        updatedAt: now,
      });
      return { allowed: true, retryAfterSeconds: 0, remaining: maxAttempts - 1 };
    }

    const windowElapsed = now - existing.windowStart;
    if (windowElapsed >= ONE_HOUR_MS) {
      await ctx.db.patch(existing._id, {
        windowStart: now,
        count: 1,
        updatedAt: now,
      });
      return { allowed: true, retryAfterSeconds: 0, remaining: maxAttempts - 1 };
    }

    if (existing.count >= maxAttempts) {
      const retryAfterSeconds = Math.max(1, Math.ceil((ONE_HOUR_MS - windowElapsed) / 1000));
      return { allowed: false, retryAfterSeconds, remaining: 0 };
    }

    const newCount = existing.count + 1;
    await ctx.db.patch(existing._id, {
      count: newCount,
      updatedAt: now,
    });
    return { allowed: true, retryAfterSeconds: 0, remaining: Math.max(0, maxAttempts - newCount) };
  },
});

export const issueGateToken = internalMutation({
  args: {
    tokenHash: v.string(),
    flow: v.union(v.literal("signIn"), v.literal("signUp"), v.literal("reset")),
    ipHash: v.string(),
  },
  handler: async (ctx, args) => {
    const now = Date.now();
    // Opportunistically clean up up to 20 expired gate tokens
    const expired = await ctx.db
      .query("authGateTokens")
      .withIndex("by_expires", (q) => q.lt("expiresAt", now))
      .take(20);
    for (const row of expired) {
      await ctx.db.delete(row._id);
    }

    await ctx.db.insert("authGateTokens", {
      tokenHash: args.tokenHash,
      flow: args.flow,
      ipHash: args.ipHash,
      expiresAt: now + GATE_TOKEN_TTL_MS,
    });
  },
});

export const consumeGateToken = internalMutation({
  args: {
    tokenHash: v.string(),
    flow: v.union(v.literal("signIn"), v.literal("signUp"), v.literal("reset")),
  },
  handler: async (ctx, args) => {
    const now = Date.now();
    const record = await ctx.db
      .query("authGateTokens")
      .withIndex("by_token_hash", (q) => q.eq("tokenHash", args.tokenHash))
      .unique();

    if (!record || record.usedAt !== undefined || record.expiresAt < now || record.flow !== args.flow) {
      return false;
    }

    await ctx.db.patch(record._id, { usedAt: now });
    return true;
  },
});

/**
 * Checks if an email already belongs to a verified/Google account before allowing Password signUp.
 */
export const checkEmailConflictForSignUp = internalQuery({
  args: {
    email: v.string(),
  },
  handler: async (ctx, args) => {
    const normEmail = normalizeEmail(args.email);

    // Check password authAccounts directly (covers older accounts where users.email may be unset/unnormalized)
    const passwordAcc = await ctx.db
      .query("authAccounts")
      .withIndex("providerAndAccountId", (q) =>
        q.eq("provider", "password").eq("providerAccountId", normEmail)
      )
      .first();
    if (passwordAcc) {
      return { conflict: "password" as const };
    }

    const existingUsers = await ctx.db
      .query("users")
      .withIndex("email", (q) => q.eq("email", normEmail))
      .take(5);

    for (const u of existingUsers) {
      const accounts = await ctx.db
        .query("authAccounts")
        .withIndex("userIdAndProvider", (q) => q.eq("userId", u._id))
        .collect();
      if (accounts.some((a) => a.provider === "google")) {
        return { conflict: "google" as const };
      }
      if (accounts.some((a) => a.provider === "password")) {
        return { conflict: "password" as const };
      }
    }
    return { conflict: null };
  },
});

export const getRecoveryTargetByEmail = internalQuery({
  args: {
    email: v.string(),
  },
  handler: async (ctx, args) => {
    const normEmail = normalizeEmail(args.email);
    const account = await ctx.db
      .query("authAccounts")
      .withIndex("providerAndAccountId", (q) =>
        q.eq("provider", "password").eq("providerAccountId", normEmail)
      )
      .unique();

    if (!account) return null;

    const security = await ctx.db
      .query("userSecurity")
      .withIndex("by_user", (q) => q.eq("userId", account.userId))
      .unique();

    return {
      userId: account.userId,
      hasRecoveryKey: Boolean(security?.recoveryKeyHash && security?.recoveryKeySalt),
      recoveryKeyHash: security?.recoveryKeyHash ?? null,
      recoveryKeySalt: security?.recoveryKeySalt ?? null,
    };
  },
});

export const rotateRecoveryKeyInternal = internalMutation({
  args: {
    userId: v.id("users"),
  },
  handler: async (ctx, args) => {
    return await upsertRecoveryKeyInDb(ctx, args.userId);
  },
});

/**
 * Returns whether the authenticated user has configured a backup recovery key.
 */
export const getRecoveryKeyStatus = query({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;

    const security = await ctx.db
      .query("userSecurity")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .unique();

    const accounts = await ctx.db
      .query("authAccounts")
      .withIndex("userIdAndProvider", (q) => q.eq("userId", userId))
      .collect();

    return {
      hasRecoveryKey: Boolean(security?.recoveryKeyHash && security?.recoveryKeySalt),
      updatedAt: security?.recoveryKeyUpdatedAt ?? null,
      hasPasswordAccount: accounts.some((a) => a.provider === "password"),
      hasGoogleAccount: accounts.some((a) => a.provider === "google"),
    };
  },
});

/**
 * Generates or rotates the authenticated user's downloadable recovery key.
 */
export const generateMyRecoveryKey = mutation({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Unauthorized");
    const recoveryKey = await upsertRecoveryKeyInDb(ctx, userId);
    return { recoveryKey };
  },
});

/**
 * Called right after email/password signUp to issue the initial recovery key once.
 */
export const ensureSignupRecoveryKey = mutation({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Unauthorized");

    const security = await ctx.db
      .query("userSecurity")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .unique();

    if (security?.recoveryKeyHash && security?.recoveryKeySalt) {
      return { recoveryKey: null };
    }

    const recoveryKey = await upsertRecoveryKeyInDb(ctx, userId);
    return { recoveryKey };
  },
});

/**
 * Resets a Password account using a valid Recovery Key + Gate Token (IP rate-limited 5/hr + Turnstile).
 */
export const recoverPasswordWithKey = action({
  args: {
    email: v.string(),
    recoveryKey: v.string(),
    newPassword: v.string(),
    gateToken: v.string(),
  },
  handler: async (ctx, args) => {
    if (!args.gateToken) {
      throw new ConvexError("Security verification required. Please try again.");
    }
    const tokenHash = await sha256Hex(args.gateToken);
    const gateOk = await ctx.runMutation(internal.authSecurity.consumeGateToken, {
      tokenHash,
      flow: "reset",
    });
    if (!gateOk) {
      throw new ConvexError("Security verification expired or invalid. Please submit again.");
    }

    const normEmail = normalizeEmail(args.email);
    validatePasswordStrength(args.newPassword, normEmail);

    const target = await ctx.runQuery(internal.authSecurity.getRecoveryTargetByEmail, {
      email: normEmail,
    });

    if (!target || !target.hasRecoveryKey || !target.recoveryKeyHash || !target.recoveryKeySalt) {
      throw new ConvexError("Invalid email or recovery key.");
    }

    const candidateHash = await sha256Hex(
      `${normalizeRecoveryKey(args.recoveryKey)}:${target.recoveryKeySalt}`
    );

    if (!timingSafeEqual(candidateHash, target.recoveryKeyHash)) {
      throw new ConvexError("Invalid email or recovery key.");
    }

    await modifyAccountCredentials(ctx, {
      provider: "password",
      account: { id: normEmail, secret: args.newPassword },
    });

    await invalidateSessions(ctx, { userId: target.userId });

    const newRecoveryKey = await ctx.runMutation(internal.authSecurity.rotateRecoveryKeyInternal, {
      userId: target.userId,
    });

    return { success: true, newRecoveryKey };
  },
});
