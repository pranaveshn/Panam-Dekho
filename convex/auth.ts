import Google from "@auth/core/providers/google";
import { ConvexCredentials } from "@convex-dev/auth/providers/ConvexCredentials";
import { Password } from "@convex-dev/auth/providers/Password";
import { convexAuth } from "@convex-dev/auth/server";
import { ConvexError } from "convex/values";
import { internal } from "./_generated/api";
import { MutationCtx } from "./_generated/server";
import { normalizeEmail, sha256Hex, validatePasswordStrength } from "./authSecurity";

const basePassword = Password({
  profile(params) {
    const email = normalizeEmail(String(params.email ?? ""));
    const name = typeof params.name === "string" ? params.name.trim() : undefined;
    return name ? { email, name } : { email };
  },
  validatePasswordRequirements(password) {
    validatePasswordStrength(password);
  },
});

// Wrap via ConvexCredentials while preserving basePassword.options (crypto Scrypt hashSecret/verifySecret,
// extraProviders, profile, validatePasswordRequirements) so providerDefaults() merges our custom authorize.
const SecurePassword = ConvexCredentials({
  ...(basePassword as any).options,
  id: "password",
  authorize: async (params: Record<string, any>, ctx: any) => {
    const flow = params.flow;
    if (flow !== "signIn" && flow !== "signUp") {
      throw new ConvexError("Unsupported authentication flow.");
    }

    const gateToken = typeof params.gateToken === "string" ? params.gateToken : "";
    if (!gateToken) {
      throw new ConvexError("Security verification required. Please refresh and try again.");
    }

    const tokenHash = await sha256Hex(gateToken);
    const gateOk = await ctx.runMutation(internal.authSecurity.consumeGateToken, {
      tokenHash,
      flow,
    });
    if (!gateOk) {
      throw new ConvexError("Security verification expired or invalid. Please try again.");
    }

    const normEmail = normalizeEmail(String(params.email ?? ""));
    if (!normEmail || !normEmail.includes("@")) {
      throw new ConvexError("Please enter a valid email address.");
    }

    const { conflict } = await ctx.runQuery(internal.authSecurity.checkEmailConflictForSignUp, {
      email: normEmail,
    });

    if (flow === "signIn") {
      // Verify email existence in Convex DB first before checking password
      if (conflict === null) {
        throw new ConvexError("NEW_USER_ACCOUNT_NOT_FOUND");
      }
      if (conflict === "google") {
        throw new ConvexError("This email is registered with Google. Please continue with Google.");
      }
      if (typeof params.password !== "string" || !params.password) {
        throw new ConvexError("Please enter your password.");
      }
    } else {
      validatePasswordStrength(String(params.password ?? ""), normEmail);
      if (conflict === "google") {
        throw new ConvexError("This email is already registered with Google. Please sign in with Google.");
      }
      if (conflict === "password") {
        throw new ConvexError("An account with this email already exists. Please sign in instead.");
      }
    }

    const delegateAuthorize = (basePassword as any).options?.authorize;
    if (typeof delegateAuthorize !== "function") {
      throw new ConvexError("Authentication service configuration error.");
    }

    try {
      return await delegateAuthorize({ ...params, email: normEmail }, ctx);
    } catch (err: any) {
      if (err instanceof ConvexError) {
        throw err;
      }
      const msg = String(err?.message || "");
      if (msg.includes("TooManyFailedAttempts")) {
        throw new ConvexError(
          "Too many failed sign-in attempts. Please wait a few minutes or reset your password."
        );
      }
      if (msg.includes("InvalidSecret")) {
        throw new ConvexError("Incorrect password. Please try again or use Forgot password.");
      }
      if (flow === "signIn" && msg.includes("InvalidAccountId")) {
        throw new ConvexError("NEW_USER_ACCOUNT_NOT_FOUND");
      }
      if (msg.includes("Invalid credentials")) {
        throw new ConvexError("Incorrect email or password.");
      }
      if (msg.includes("already exists")) {
        throw new ConvexError("An account with this email already exists. Please sign in instead.");
      }
      throw new ConvexError("Authentication failed. Please check your credentials.");
    }
  },
});

export const { auth, signIn, signOut, store, isAuthenticated } = convexAuth({
  providers: [
    Google({
      profile(googleProfile) {
        return {
          id: googleProfile.sub,
          name: googleProfile.name,
          email: googleProfile.email ? normalizeEmail(googleProfile.email) : undefined,
          image: googleProfile.picture,
          emailVerified: Boolean(googleProfile.email_verified),
        };
      },
    }),
    SecurePassword,
  ],
  callbacks: {
    async createOrUpdateUser(ctx, args) {
      const profile = args.profile as any;
      const normEmail = typeof profile?.email === "string" ? normalizeEmail(profile.email) : undefined;
      const isGoogleVerified = args.provider.id === "google" && Boolean(profile?.emailVerified);

      if (args.existingUserId) {
        const existingUser = await ctx.db.get(args.existingUserId);
        const updates: Record<string, any> = {};

        // Never overwrite an existing user's custom name if they already have one
        if (!existingUser?.name && profile?.name) {
          updates.name = profile.name;
        }
        if (!existingUser?.email && normEmail) {
          updates.email = normEmail;
        }
        if (!existingUser?.image && (profile?.picture || profile?.image)) {
          updates.image = profile.picture || profile.image;
        }
        if (isGoogleVerified && !existingUser?.emailVerificationTime) {
          updates.emailVerificationTime = Date.now();
        }
        if (Object.keys(updates).length > 0) {
          await ctx.db.patch(args.existingUserId, updates);
        }
        return args.existingUserId;
      }

      // Safe account linking: when Google signs in with a verified email, link to matching existing user
      // and revoke any unverified password credential to prevent pre-account takeover.
      if (isGoogleVerified && normEmail) {
        const db = ctx.db as MutationCtx["db"];
        const matchingUsers = await db
          .query("users")
          .withIndex("email", (q) => q.eq("email", normEmail))
          .take(2);

        if (matchingUsers.length === 1) {
          const existingUser = matchingUsers[0];
          const wasUnverified = !existingUser.emailVerificationTime;

          if (wasUnverified) {
            const accounts = await db
              .query("authAccounts")
              .withIndex("userIdAndProvider", (q) =>
                q.eq("userId", existingUser._id).eq("provider", "password")
              )
              .collect();
            for (const acc of accounts) {
              await db.delete(acc._id);
            }
            const sessions = await db
              .query("authSessions")
              .withIndex("userId", (q) => q.eq("userId", existingUser._id))
              .collect();
            for (const session of sessions) {
              const refreshTokens = await db
                .query("authRefreshTokens")
                .withIndex("sessionId", (q) => q.eq("sessionId", session._id))
                .collect();
              for (const rt of refreshTokens) {
                await db.delete(rt._id);
              }
              await db.delete(session._id);
            }
          }

          const updates: Record<string, any> = {};
          if (!existingUser.name && profile?.name) updates.name = profile.name;
          if (!existingUser.image && (profile?.picture || profile?.image)) {
            updates.image = profile.picture || profile.image;
          }
          if (!existingUser.emailVerificationTime) {
            updates.emailVerificationTime = Date.now();
          }
          if (Object.keys(updates).length > 0) {
            await db.patch(existingUser._id, updates);
          }

          return existingUser._id;
        }
      }

      return ctx.db.insert("users", {
        name: profile?.name,
        email: normEmail,
        image: profile?.picture || profile?.image,
        ...(isGoogleVerified ? { emailVerificationTime: Date.now() } : {}),
      });
    },
  },
});
