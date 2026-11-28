import { query, mutation } from "./_generated/server";
import { v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";

/**
 * Fast SHA-256 hasher using standard Web Crypto API
 */
async function hashPin(pin: string, salt: string): Promise<string> {
  const encoder = new TextEncoder();
  const data = encoder.encode(pin + ":" + salt);
  const hashBuffer = await crypto.subtle.digest("SHA-256", data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, "0")).join("");
}

function generateSalt(): string {
  const array = new Uint8Array(16);
  crypto.getRandomValues(array);
  return Array.from(array)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

const MAX_PIN_ATTEMPTS = 5;
const LOCKOUT_DURATION_MS = 60_000;

function getLockoutRemainingMs(
  failedAttempts: number | undefined,
  lastFailedAttemptAt: number | undefined,
  now: number
): number {
  if (!failedAttempts || failedAttempts < MAX_PIN_ATTEMPTS || !lastFailedAttemptAt) {
    return 0;
  }
  const remaining = LOCKOUT_DURATION_MS - (now - lastFailedAttemptAt);
  return remaining > 0 ? remaining : 0;
}

/**
 * Returns whether PIN lock is enabled and current auto-lock settings.
 */
export const getPinStatus = query({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;

    const security = await ctx.db
      .query("userSecurity")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .unique();

    const lockoutRemainingMs = getLockoutRemainingMs(
      security?.failedAttempts,
      security?.lastFailedAttemptAt,
      Date.now()
    );

    return {
      pinEnabled: security?.pinEnabled ?? false,
      pinLength: (security?.pinLength ?? 6) as 4 | 6,
      autoLockTimeoutMs: security?.autoLockTimeoutMs ?? 300000,
      failedAttempts: security?.failedAttempts ?? 0,
      isLockedOut: lockoutRemainingMs > 0,
      lockoutRemainingMs,
    };
  },
});

/**
 * Sets or updates the 4-Digit or 6-Digit PIN
 */
export const setPin = mutation({
  args: {
    pin: v.string(),
    pinLength: v.optional(v.union(v.literal(4), v.literal(6))),
    autoLockTimeoutMs: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Unauthorized");

    if (args.autoLockTimeoutMs !== undefined && (!Number.isFinite(args.autoLockTimeoutMs) || args.autoLockTimeoutMs < 0 || args.autoLockTimeoutMs > 86_400_000)) {
      throw new Error("Invalid auto-lock timeout");
    }

    const pinLen = args.pinLength ?? (args.pin.length === 4 ? 4 : 6);
    if (pinLen === 4 && !/^\d{4}$/.test(args.pin)) {
      throw new Error("PIN must be exactly 4 numeric digits");
    }
    if (pinLen === 6 && !/^\d{6}$/.test(args.pin)) {
      throw new Error("PIN must be exactly 6 numeric digits");
    }

    const salt = generateSalt();
    const hash = await hashPin(args.pin, salt);

    const existing = await ctx.db
      .query("userSecurity")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .unique();

    if (existing) {
      await ctx.db.patch(existing._id, {
        pinEnabled: true,
        pinLength: pinLen,
        pinHash: hash,
        pinSalt: salt,
        autoLockTimeoutMs: args.autoLockTimeoutMs ?? existing.autoLockTimeoutMs,
        failedAttempts: 0,
        updatedAt: Date.now(),
      });
    } else {
      await ctx.db.insert("userSecurity", {
        userId,
        pinEnabled: true,
        pinLength: pinLen,
        pinHash: hash,
        pinSalt: salt,
        autoLockTimeoutMs: args.autoLockTimeoutMs ?? 300000,
        failedAttempts: 0,
        updatedAt: Date.now(),
      });
    }

    return { success: true };
  },
});

/**
 * Verifies the entered 6-Digit PIN
 */
export const verifyPin = mutation({
  args: {
    pin: v.string(),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Unauthorized");

    const security = await ctx.db
      .query("userSecurity")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .unique();

    if (!security || !security.pinEnabled) {
      return { success: true, message: "PIN lock not enabled" };
    }

    const now = Date.now();
    const lockoutRemainingMs = getLockoutRemainingMs(
      security.failedAttempts,
      security.lastFailedAttemptAt,
      now
    );
    if (lockoutRemainingMs > 0) {
      const waitSecs = Math.ceil(lockoutRemainingMs / 1000);
      return {
        success: false,
        isLockedOut: true,
        lockoutRemainingMs,
        failedAttempts: security.failedAttempts,
        message: `Too many failed attempts. Try again in ${waitSecs}s`,
      };
    }

    const testHash = await hashPin(args.pin, security.pinSalt);
    if (testHash === security.pinHash) {
      // Reset failed attempts on success
      await ctx.db.patch(security._id, {
        failedAttempts: 0,
        updatedAt: now,
      });
      return { success: true };
    } else {
      // Reset counter if previous failure window already expired
      const isStale = security.lastFailedAttemptAt && (now - security.lastFailedAttemptAt > LOCKOUT_DURATION_MS);
      const currentFailed = isStale ? 0 : (security.failedAttempts || 0);
      const newFailed = currentFailed + 1;
      await ctx.db.patch(security._id, {
        failedAttempts: newFailed,
        lastFailedAttemptAt: now,
        updatedAt: now,
      });
      const isNowLockedOut = newFailed >= MAX_PIN_ATTEMPTS;
      return {
        success: false,
        isLockedOut: isNowLockedOut,
        lockoutRemainingMs: isNowLockedOut ? LOCKOUT_DURATION_MS : 0,
        failedAttempts: newFailed,
        message: isNowLockedOut
          ? `Too many failed attempts. Locked for ${LOCKOUT_DURATION_MS / 1000}s`
          : `Incorrect PIN (Attempt ${newFailed}/${MAX_PIN_ATTEMPTS})`,
      };
    }
  },
});

/**
 * Resets failed attempts counter only after any active lockout window has expired.
 */
export const resetFailedAttempts = mutation({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return { success: false };

    const security = await ctx.db
      .query("userSecurity")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .unique();

    if (security && security.failedAttempts > 0) {
      const lockoutRemainingMs = getLockoutRemainingMs(
        security.failedAttempts,
        security.lastFailedAttemptAt,
        Date.now()
      );
      if (lockoutRemainingMs > 0) {
        return { success: false, isLockedOut: true, lockoutRemainingMs };
      }
      await ctx.db.patch(security._id, {
        failedAttempts: 0,
        updatedAt: Date.now(),
      });
    }
    return { success: true };
  },
});

/**
 * Disables PIN Lock after validating current PIN
 */
export const disablePin = mutation({
  args: {
    currentPin: v.string(),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Unauthorized");

    const security = await ctx.db
      .query("userSecurity")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .unique();

    if (!security || !security.pinEnabled) {
      return { success: true };
    }

    const now = Date.now();
    const lockoutRemainingMs = getLockoutRemainingMs(
      security.failedAttempts,
      security.lastFailedAttemptAt,
      now
    );
    if (lockoutRemainingMs > 0) {
      const waitSecs = Math.ceil(lockoutRemainingMs / 1000);
      throw new Error(`Too many failed attempts. Try again in ${waitSecs}s`);
    }

    const testHash = await hashPin(args.currentPin, security.pinSalt);
    if (testHash !== security.pinHash) {
      const isStale = security.lastFailedAttemptAt && (now - security.lastFailedAttemptAt > LOCKOUT_DURATION_MS);
      const currentFailed = isStale ? 0 : (security.failedAttempts || 0);
      const newFailed = currentFailed + 1;
      await ctx.db.patch(security._id, {
        failedAttempts: newFailed,
        lastFailedAttemptAt: now,
        updatedAt: now,
      });
      throw new Error("Incorrect current PIN");
    }

    await ctx.db.patch(security._id, {
      pinEnabled: false,
      failedAttempts: 0,
      updatedAt: now,
    });

    return { success: true };
  },
});

/**
 * Updates the auto-lock timeout duration
 */
export const setAutoLockTimeout = mutation({
  args: {
    autoLockTimeoutMs: v.number(),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Unauthorized");

    if (!Number.isFinite(args.autoLockTimeoutMs) || args.autoLockTimeoutMs < 0 || args.autoLockTimeoutMs > 86_400_000) {
      throw new Error("Invalid auto-lock timeout");
    }

    const security = await ctx.db
      .query("userSecurity")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .unique();

    if (security) {
      await ctx.db.patch(security._id, {
        autoLockTimeoutMs: args.autoLockTimeoutMs,
        updatedAt: Date.now(),
      });
    }

    return { success: true };
  },
});
