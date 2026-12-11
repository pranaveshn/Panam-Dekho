import { query, mutation, internalMutation } from "./_generated/server";
import { v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";

export const DEFAULT_CATEGORIES = [
  // Expense
  { name: "Food & Dining", type: "expense" as const, color: "#FFE600", icon: "Utensils" },
  { name: "Shopping & Retail", type: "expense" as const, color: "#FF4D8D", icon: "ShoppingBag" },
  { name: "Transport & Fuel", type: "expense" as const, color: "#00F0FF", icon: "Car" },
  { name: "Housing & Utilities", type: "expense" as const, color: "#9B51E0", icon: "Home" },
  { name: "Bills & Subscriptions", type: "expense" as const, color: "#FF8800", icon: "Receipt" },
  { name: "Health & Fitness", type: "expense" as const, color: "#05DF72", icon: "HeartPulse" },
  { name: "Entertainment", type: "expense" as const, color: "#FF4343", icon: "Film" },
  { name: "Education", type: "expense" as const, color: "#0066FF", icon: "GraduationCap" },
  { name: "Other Expense", type: "expense" as const, color: "#A0A0A0", icon: "CircleEllipsis" },
  // Income
  { name: "Salary & Wages", type: "income" as const, color: "#05DF72", icon: "Briefcase" },
  { name: "Freelance & Projects", type: "income" as const, color: "#2EE59D", icon: "Laptop" },
  { name: "Investments & Dividends", type: "income" as const, color: "#00F0FF", icon: "TrendingUp" },
  { name: "Business Revenue", type: "income" as const, color: "#FFE600", icon: "Store" },
  { name: "Gifts & Grants", type: "income" as const, color: "#FF4D8D", icon: "Gift" },
  { name: "Other Income", type: "income" as const, color: "#9B51E0", icon: "Coins" },
];

/**
 * Gets the current authenticated user profile and initializes default categories/settings if new.
 */
export const currentUser = query({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;

    const user = await ctx.db.get(userId);
    if (!user) return null;

    // Get identity from verified JWT session token
    const identity = await ctx.auth.getUserIdentity();

    let name = user.name || identity?.name || "";
    let email = user.email || identity?.email || "";
    let image = identity?.pictureUrl || user.image || "";

    // If still missing, check authAccounts
    if (!email) {
      const authAccount = await ctx.db
        .query("authAccounts")
        .withIndex("userIdAndProvider", (q) => q.eq("userId", userId))
        .first();

      if (authAccount) {
        if (authAccount.providerAccountId && authAccount.providerAccountId.includes("@")) {
          email = authAccount.providerAccountId;
        } else if (authAccount.emailVerified) {
          email = authAccount.emailVerified;
        }
      }
    }

    const settings = await ctx.db
      .query("userSettings")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .unique();

    const security = await ctx.db
      .query("userSecurity")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .unique();

    return {
      ...user,
      name: name.trim() ? name : (email ? email.split("@")[0] : "User"),
      email: email.trim() ? email : "",
      image: image,
      settings: settings || {
        currency: "INR",
        currencySymbol: "₹",
        monthStartDay: 1,
        budgetRollover: false,
      },
      hasPin: !!security?.pinEnabled,
      pinLength: (security?.pinLength ?? 6) as 4 | 6,
      autoLockTimeoutMs: security?.autoLockTimeoutMs ?? 300000, // default 5 mins
    };
  },
});

/**
 * Updates user profile name/email manually if needed.
 */
export const updateProfile = mutation({
  args: {
    name: v.optional(v.string()),
    email: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Unauthorized");

    const user = await ctx.db.get(userId);
    if (!user) throw new Error("User not found");

    const updates: any = {};
    if (args.name !== undefined) {
      const trimmedName = args.name.trim();
      if (!trimmedName || trimmedName.length > 80) {
        throw new Error("Display name must be between 1 and 80 characters.");
      }
      updates.name = trimmedName;
    }

    // Prevent arbitrary email spoofing / account confusion:
    // Only allow setting email if the user currently has none and it isn't claimed by another user.
    if (args.email !== undefined) {
      const normEmail = args.email.trim().toLowerCase();
      const currentEmail = (user.email || "").trim().toLowerCase();
      if (normEmail && normEmail !== currentEmail) {
        if (currentEmail) {
          throw new Error("Email address cannot be changed directly for security reasons.");
        }
        const existing = await ctx.db
          .query("users")
          .withIndex("email", (q) => q.eq("email", normEmail))
          .first();
        if (existing && existing._id !== userId) {
          throw new Error("This email address is already in use.");
        }
        updates.email = normEmail;
      }
    }

    if (Object.keys(updates).length > 0) {
      await ctx.db.patch(userId, updates);
    }
    return { success: true };
  },
});

/**
 * Ensures user preferences and default categories exist in Convex Cloud DB.
 */
export const initializeUserData = mutation({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Unauthorized");

    const user = await ctx.db.get(userId);
    const identity = await ctx.auth.getUserIdentity();

    // Sync Google profile data to user document if missing
    if (user && identity) {
      const updates: any = {};
      if (identity.name && !user.name) updates.name = identity.name;
      if (identity.email && !user.email) updates.email = identity.email;
      if (identity.pictureUrl && user.image !== identity.pictureUrl) updates.image = identity.pictureUrl;
      if (Object.keys(updates).length > 0) {
        await ctx.db.patch(userId, updates);
      }
    }

    // Initialize user settings if not present
    const existingSettings = await ctx.db
      .query("userSettings")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .unique();

    if (!existingSettings) {
      await ctx.db.insert("userSettings", {
        userId,
        currency: "INR",
        currencySymbol: "₹",
        monthStartDay: 1,
        budgetRollover: false,
        updatedAt: Date.now(),
      });
    }

    // Initialize default categories if none exist
    const existingCategories = await ctx.db
      .query("categories")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .take(1);

    if (existingCategories.length === 0) {
      for (const cat of DEFAULT_CATEGORIES) {
        await ctx.db.insert("categories", {
          userId,
          name: cat.name,
          type: cat.type,
          color: cat.color,
          icon: cat.icon,
          isCustom: false,
        });
      }
    }

    // Initialize default wallets / accounts if none exist (MyMoney style)
    const userWallets = await ctx.db
      .query("wallets")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .collect();

    if (userWallets.length === 0) {
      const now = Date.now();
      await ctx.db.insert("wallets", {
        userId,
        name: "Primary Bank Account",
        type: "bank",
        balance: 0,
        initialBalance: 0,
        color: "#00F0FF",
        icon: "Building2",
        isDefault: true,
        notes: "Main checking & salary account",
        createdAt: now,
        updatedAt: now,
      });

      await ctx.db.insert("wallets", {
        userId,
        name: "Cash in Hand",
        type: "cash",
        balance: 0,
        initialBalance: 0,
        color: "#05DF72",
        icon: "Banknote",
        isDefault: false,
        notes: "Physical cash & daily wallet change",
        createdAt: now,
        updatedAt: now,
      });

      await ctx.db.insert("wallets", {
        userId,
        name: "UPI & Digital Wallet",
        type: "wallet",
        balance: 0,
        initialBalance: 0,
        color: "#FFE600",
        icon: "Wallet",
        isDefault: false,
        notes: "Fast UPI / GPay / Paytm payments",
        createdAt: now,
        updatedAt: now,
      });
    }

    return { success: true };
  },
});

/**
 * Updates user cloud preferences (currency, month start date)
 */
export const updateSettings = mutation({
  args: {
    currency: v.string(),
    currencySymbol: v.string(),
    monthStartDay: v.number(),
    budgetRollover: v.boolean(),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Unauthorized");

    const currency = args.currency.trim().toUpperCase();
    const currencySymbol = args.currencySymbol.trim();
    if (!currency || currency.length > 8 || !currencySymbol || currencySymbol.length > 8) {
      throw new Error("Invalid currency configuration");
    }
    if (!Number.isInteger(args.monthStartDay) || args.monthStartDay < 1 || args.monthStartDay > 28) {
      throw new Error("Month start day must be between 1 and 28");
    }

    const existing = await ctx.db
      .query("userSettings")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .unique();

    if (existing) {
      await ctx.db.patch(existing._id, {
        currency,
        currencySymbol,
        monthStartDay: args.monthStartDay,
        budgetRollover: args.budgetRollover,
        updatedAt: Date.now(),
      });
    } else {
      await ctx.db.insert("userSettings", {
        userId,
        currency,
        currencySymbol,
        monthStartDay: args.monthStartDay,
        budgetRollover: args.budgetRollover,
        updatedAt: Date.now(),
      });
    }

    return { success: true };
  },
});

async function purgeUserIdRecords(
  ctx: any,
  userId: any,
  inc: (table: string, n?: number) => void
) {
  const userTables = [
    "wallets",
    "transactions",
    "budgets",
    "investments",
    "importBatches",
    "categories",
    "userSecurity",
    "userSettings",
  ] as const;

  for (const table of userTables) {
    const rows = await ctx.db
      .query(table)
      .withIndex("by_user", (q: any) => q.eq("userId", userId))
      .collect();
    for (const row of rows) {
      await ctx.db.delete(row._id);
      inc(table);
    }
  }

  const sessions = await ctx.db
    .query("authSessions")
    .withIndex("userId", (q: any) => q.eq("userId", userId))
    .collect();
  for (const session of sessions) {
    const refreshTokens = await ctx.db
      .query("authRefreshTokens")
      .withIndex("sessionId", (q: any) => q.eq("sessionId", session._id))
      .collect();
    for (const rt of refreshTokens) {
      await ctx.db.delete(rt._id);
      inc("authRefreshTokens");
    }
    await ctx.db.delete(session._id);
    inc("authSessions");
  }

  const accounts = await ctx.db
    .query("authAccounts")
    .withIndex("userIdAndProvider", (q: any) => q.eq("userId", userId))
    .collect();
  for (const acc of accounts) {
    const codes = await ctx.db
      .query("authVerificationCodes")
      .withIndex("accountId", (q: any) => q.eq("accountId", acc._id))
      .collect();
    for (const code of codes) {
      await ctx.db.delete(code._id);
      inc("authVerificationCodes");
    }
    await ctx.db.delete(acc._id);
    inc("authAccounts");
  }

  const existingUser = await ctx.db.get(userId);
  if (existingUser) {
    await ctx.db.delete(userId);
    inc("users");
  }
}

/**
 * Internal-only cleanup mutation to purge a test user and all associated records.
 */
export const internalPurgeUserByEmail = internalMutation({
  args: {
    email: v.string(),
  },
  handler: async (ctx, args) => {
    const targetEmail = args.email.trim().toLowerCase();
    const allUsers = await ctx.db.query("users").collect();
    const matches = allUsers.filter((u) => (u.email || "").trim().toLowerCase() === targetEmail);
    if (matches.length === 0) {
      return { deletedUsers: 0, counts: {} };
    }

    const counts: Record<string, number> = {};
    const inc = (table: string, n = 1) => {
      counts[table] = (counts[table] || 0) + n;
    };

    for (const user of matches) {
      await purgeUserIdRecords(ctx, user._id, inc);
    }

    return { deletedUsers: matches.length, counts };
  },
});

/**
 * Internal-only cleanup mutation to purge specific userIds (including orphaned authAccounts).
 */
export const internalPurgeByUserIds = internalMutation({
  args: {
    userIds: v.array(v.id("users")),
  },
  handler: async (ctx, args) => {
    const counts: Record<string, number> = {};
    const inc = (table: string, n = 1) => {
      counts[table] = (counts[table] || 0) + n;
    };

    for (const userId of args.userIds) {
      await purgeUserIdRecords(ctx, userId, inc);
    }

    return { purgedUserIds: args.userIds.length, counts };
  },
});
