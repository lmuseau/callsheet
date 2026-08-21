/**
 * Database schema.
 *
 * Conventions used throughout:
 *
 *   - Columns are snake_case in Postgres and camelCase in TypeScript. Drizzle
 *     maps between them, so neither side has to hold its nose.
 *
 *   - Every timestamp is `withTimezone`. A scheduler that stores naive
 *     timestamps will publish at the wrong hour for anyone outside the server's
 *     zone, and the bug only shows up after a DST boundary.
 *
 *   - Tokens are stored ONLY as ciphertext produced by utils/crypto.ts. There is
 *     deliberately no plaintext token column anywhere in this file.
 *
 *   - Uniqueness is enforced in the database, not just in application code. The
 *     constraint on post_deliveries is the storage-level twin of the queue's
 *     deterministic job id: together they make a double-publish require two
 *     independent failures rather than one.
 */

import { relations } from "drizzle-orm";
import {
  bigint,
  index,
  integer,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/* -------------------------------------------------------------------------- */
/* Enums                                                                      */
/* -------------------------------------------------------------------------- */

/** Kept in the same order as PLATFORMS in jobs/steps/dispatch.ts. */
export const platformEnum = pgEnum("platform", ["tiktok", "instagram", "facebook"]);

export const mediaAssetStatusEnum = pgEnum("media_asset_status", [
  "pending_upload",
  "uploaded",
  "failed",
]);

export const scheduledPostStatusEnum = pgEnum("scheduled_post_status", [
  "draft",
  "scheduled",
  "publishing",
  "published",
  "failed",
]);

export const deliveryStatusEnum = pgEnum("delivery_status", [
  "queued",
  "processing",
  "published",
  "failed",
]);

/* -------------------------------------------------------------------------- */
/* users                                                                      */
/* -------------------------------------------------------------------------- */

export const users = pgTable(
  "users",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    email: text("email").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    // Exact-match uniqueness. Note this is case-SENSITIVE: Postgres will accept
    // both "Leo@x.com" and "leo@x.com" as distinct rows, so whoever creates
    // users must normalise case on the way in. Worth revisiting as a
    // lower(email) expression index once there is a user repository to own it.
    uniqueIndex("users_email_unique").on(table.email),
  ],
);

/* -------------------------------------------------------------------------- */
/* social_accounts                                                            */
/* -------------------------------------------------------------------------- */

export const socialAccounts = pgTable(
  "social_accounts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    platform: platformEnum("platform").notNull(),
    /** The platform's own id for this account (TikTok open_id, IG user id, Page id). */
    platformAccountId: text("platform_account_id").notNull(),
    /** Display handle, for the UI. Purely cosmetic — never used for auth. */
    accountName: text("account_name"),

    /**
     * AES-256-GCM ciphertext from encryptToken(), never a raw token.
     *
     * Bound with AAD to `social_account:<userId>:<platform>:<platformAccountId>`,
     * so a ciphertext lifted into another user's row fails to decrypt instead of
     * silently granting access to the wrong account.
     */
    encryptedAccessToken: text("encrypted_access_token").notNull(),
    /** Nullable: TikTok always issues one, Meta's long-lived tokens do not. */
    encryptedRefreshToken: text("encrypted_refresh_token"),

    tokenExpiresAt: timestamp("token_expires_at", { withTimezone: true, mode: "date" }),

    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    // Reconnecting an already-connected account must update it, not duplicate
    // it. This is also the upsert target in accountRepository.
    uniqueIndex("social_accounts_user_platform_account_unique").on(
      table.userId,
      table.platform,
      table.platformAccountId,
    ),
    index("social_accounts_user_id_idx").on(table.userId),
  ],
);

/* -------------------------------------------------------------------------- */
/* media_assets                                                               */
/* -------------------------------------------------------------------------- */

export const mediaAssets = pgTable(
  "media_assets",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** R2 object key. The row is created at presign time, before bytes exist. */
    objectKey: text("object_key").notNull(),
    contentType: text("content_type").notNull(),
    /**
     * bigint because a 4GB TikTok upload overflows int4. Read as a JS number:
     * safe to 2^53 bytes, which is roughly nine petabytes.
     */
    fileSizeBytes: bigint("file_size_bytes", { mode: "number" }),
    status: mediaAssetStatusEnum("status").notNull().default("pending_upload"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("media_assets_object_key_unique").on(table.objectKey),
    index("media_assets_user_id_idx").on(table.userId),
  ],
);

/* -------------------------------------------------------------------------- */
/* scheduled_posts                                                            */
/* -------------------------------------------------------------------------- */

export const scheduledPosts = pgTable(
  "scheduled_posts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    mediaAssetId: uuid("media_asset_id")
      .notNull()
      // restrict, not cascade: deleting media out from under a scheduled post
      // should be refused rather than silently cancelling the post.
      .references(() => mediaAssets.id, { onDelete: "restrict" }),
    caption: text("caption").notNull().default(""),
    scheduledAt: timestamp("scheduled_at", { withTimezone: true, mode: "date" }).notNull(),
    status: scheduledPostStatusEnum("status").notNull().default("draft"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    // Serves the "what is due to publish?" sweep, which is the only hot read
    // path on this table.
    index("scheduled_posts_status_scheduled_at_idx").on(table.status, table.scheduledAt),
    index("scheduled_posts_user_id_idx").on(table.userId),
  ],
);

/* -------------------------------------------------------------------------- */
/* post_deliveries                                                            */
/* -------------------------------------------------------------------------- */

/**
 * One row per (post, platform) — the storage twin of one BullMQ job per
 * platform. A TikTok failure leaves the Instagram row untouched.
 */
export const postDeliveries = pgTable(
  "post_deliveries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    postId: uuid("post_id")
      .notNull()
      .references(() => scheduledPosts.id, { onDelete: "cascade" }),
    socialAccountId: uuid("social_account_id")
      .notNull()
      .references(() => socialAccounts.id, { onDelete: "restrict" }),
    platform: platformEnum("platform").notNull(),
    status: deliveryStatusEnum("status").notNull().default("queued"),
    /** The platform's id for the created post, for deep-linking after success. */
    platformPostId: text("platform_post_id"),
    /** Operator-facing failure reason. Must never contain a token. */
    errorMessage: text("error_message"),
    attempts: integer("attempts").notNull().default(0),
    publishedAt: timestamp("published_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    // The database-level idempotency guarantee: a post can reach a given
    // platform exactly once, no matter how many times a job is enqueued.
    uniqueIndex("post_deliveries_post_platform_unique").on(table.postId, table.platform),
    index("post_deliveries_post_id_idx").on(table.postId),
    index("post_deliveries_status_idx").on(table.status),
  ],
);

/* -------------------------------------------------------------------------- */
/* Relations                                                                  */
/* -------------------------------------------------------------------------- */

export const usersRelations = relations(users, ({ many }) => ({
  socialAccounts: many(socialAccounts),
  mediaAssets: many(mediaAssets),
  scheduledPosts: many(scheduledPosts),
}));

export const socialAccountsRelations = relations(socialAccounts, ({ one, many }) => ({
  user: one(users, { fields: [socialAccounts.userId], references: [users.id] }),
  deliveries: many(postDeliveries),
}));

export const mediaAssetsRelations = relations(mediaAssets, ({ one, many }) => ({
  user: one(users, { fields: [mediaAssets.userId], references: [users.id] }),
  scheduledPosts: many(scheduledPosts),
}));

export const scheduledPostsRelations = relations(scheduledPosts, ({ one, many }) => ({
  user: one(users, { fields: [scheduledPosts.userId], references: [users.id] }),
  mediaAsset: one(mediaAssets, {
    fields: [scheduledPosts.mediaAssetId],
    references: [mediaAssets.id],
  }),
  deliveries: many(postDeliveries),
}));

export const postDeliveriesRelations = relations(postDeliveries, ({ one }) => ({
  post: one(scheduledPosts, {
    fields: [postDeliveries.postId],
    references: [scheduledPosts.id],
  }),
  socialAccount: one(socialAccounts, {
    fields: [postDeliveries.socialAccountId],
    references: [socialAccounts.id],
  }),
}));

/* -------------------------------------------------------------------------- */
/* Inferred types                                                             */
/* -------------------------------------------------------------------------- */

export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;

export type SocialAccount = typeof socialAccounts.$inferSelect;
export type NewSocialAccount = typeof socialAccounts.$inferInsert;

export type MediaAsset = typeof mediaAssets.$inferSelect;
export type NewMediaAsset = typeof mediaAssets.$inferInsert;

export type ScheduledPost = typeof scheduledPosts.$inferSelect;
export type NewScheduledPost = typeof scheduledPosts.$inferInsert;

export type PostDelivery = typeof postDeliveries.$inferSelect;
export type NewPostDelivery = typeof postDeliveries.$inferInsert;

export type PlatformName = (typeof platformEnum.enumValues)[number];
export type DeliveryStatus = (typeof deliveryStatusEnum.enumValues)[number];
export type ScheduledPostStatus = (typeof scheduledPostStatusEnum.enumValues)[number];
export type MediaAssetStatus = (typeof mediaAssetStatusEnum.enumValues)[number];
