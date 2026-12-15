import { z } from "zod";

// --- URL search-parameter schemas (used by TanStack Router `validateSearch`) ---

export const loginSearchSchema = z.object({
  mode: z.enum(["login", "register"]).optional().catch(undefined),
});
export type LoginSearch = z.infer<typeof loginSearchSchema>;

export const devicesSearchSchema = z.object({
  q: z.string().optional().catch(undefined),
  status: z.enum(["active", "revoked"]).optional().catch(undefined),
  browser: z.string().optional().catch(undefined),
  sort: z.enum(["name", "browser", "platform", "lastSeenAt", "createdAt", "status"]).optional().catch(undefined),
  dir: z.enum(["asc", "desc"]).optional().catch(undefined),
});
export type DevicesSearch = z.infer<typeof devicesSearchSchema>;

export const restorePointsSearchSchema = z.object({
  q: z.string().optional().catch(undefined),
  kind: z.string().optional().catch(undefined),
  pinned: z.enum(["pinned", "unpinned"]).optional().catch(undefined),
  sort: z
    .enum(["createdAt", "kind", "deviceName", "bookmarkCount", "sizeBytes", "lastRestoredAt"])
    .optional()
    .catch(undefined),
  dir: z.enum(["asc", "desc"]).optional().catch(undefined),
});
export type RestorePointsSearch = z.infer<typeof restorePointsSearchSchema>;

export const backupsSearchSchema = z.object({
  fq: z.string().optional().catch(undefined),
  fkind: z.string().optional().catch(undefined),
  q: z.string().optional().catch(undefined),
  event: z.enum(["completed", "failed", "restored"]).optional().catch(undefined),
});
export type BackupsSearch = z.infer<typeof backupsSearchSchema>;

/** Vault URL search syncs only the active tab; plaintext vault queries stay in memory. */
export const vaultSearchSchema = z.object({
  tab: z.enum(["bookmarks", "history", "tabs"]).optional().catch(undefined),
});
export type VaultSearch = z.infer<typeof vaultSearchSchema>;

// --- Client-side form validation schemas ---

const HTML_EMAIL_PATTERN = /^[^\s@]+@[^\s@]+$/;

export const registerFormSchema = z
  .object({
    email: z.string().trim().regex(HTML_EMAIL_PATTERN, "login.invalidEmail"),
    password: z.string().min(12, "login.passwordTooShort"),
    confirmPassword: z.string(),
    understood: z.boolean(),
  })
  .superRefine((data, ctx) => {
    if (data.password !== data.confirmPassword) {
      ctx.addIssue({ code: "custom", path: ["confirmPassword"], message: "login.passwordsMismatch" });
    }
    if (!data.understood) {
      ctx.addIssue({ code: "custom", path: ["understood"], message: "login.understandRequired" });
    }
  });

// --- Runtime API response schemas (single source of truth for API types, forward-compatible with newer/older servers) ---

export const devicePublicSchema = z.object({
  id: z.string(),
  name: z.string(),
  browser: z.string().nullable().optional().default(null),
  browserVersion: z.string().nullable().optional().default(null),
  platform: z.string().nullable().optional().default(null),
  extensionVersion: z.string().nullable().optional().default(null),
  lastSeenAt: z.string().nullable().optional().default(null),
  createdAt: z.string(),
  revokedAt: z.string().nullable().optional().default(null),
});
export type DevicePublic = z.infer<typeof devicePublicSchema>;

export const deviceListSchema = z.array(devicePublicSchema);

export const serverVersionSchema = z.object({
  apiVersion: z.string().optional().default("v1"),
  protocolVersion: z.number(),
  minimumSupportedProtocolVersion: z.number().optional().default(1),
  /** True once the server has bookmark restore points. Missing on an older server; read as false. */
  restorePoints: z.boolean().optional(),
  /** True once the server has the read-only Backups page. Missing on an older server; read as false. */
  backups: z.boolean().optional(),
  /** True once the server has rulesets. Missing on an older server; read as false. */
  rulesets: z.boolean().optional(),
  /** False when the operator has set `ALLOW_REGISTRATION=false`. Missing means registration open. */
  registrationEnabled: z.boolean().optional(),
});
export type ServerVersion = z.infer<typeof serverVersionSchema>;

export const syncStatsSchema = z.object({
  bookmarks: z.number(),
  historyVisits: z.number(),
  tabs: z.number(),
  storageBytes: z.number(),
  storageLimitBytes: z.number(),
  /** Restore points have their own budget, separate from `storageBytes`. Missing on an older server. */
  restorePointCount: z.number().optional(),
  restorePointBytes: z.number().optional(),
  restorePointLimitBytes: z.number().optional(),
});
export type SyncStats = z.infer<typeof syncStatsSchema>;

export const tabRestorePolicySchema = z.enum(["disabled", "ask", "automatic"]).or(z.string());
export const historyRetentionSchema = z.enum(["7d", "30d", "90d", "1y", "unlimited"]).or(z.string());

export const userSettingsSchema = z.object({
  syncBookmarks: z.boolean(),
  syncHistory: z.boolean(),
  syncTabs: z.boolean(),
  syncTabGroups: z.boolean(),
  syncExtensions: z.boolean(),
  tabRestorePolicy: tabRestorePolicySchema,
  historyRetention: historyRetentionSchema,
  requireEncryption: z.boolean(),
  /** Missing on a server from before restore points; read as on. */
  restorePointsAutomatic: z.boolean().optional(),
});
export type UserSettings = z.infer<typeof userSettingsSchema>;

export const webSessionSchema = z.object({
  id: z.string(),
  createdAt: z.string(),
  expiresAt: z.string().optional().default(""),
  userAgent: z.string().nullable().optional().default(null),
  ipAddress: z.string().nullable().optional().default(null),
  current: z.boolean(),
});
export type WebSession = z.infer<typeof webSessionSchema>;

export const webSessionListSchema = z.array(webSessionSchema);

export const restorePointKindSchema = z
  .enum(["manual", "scheduled", "pre_restore", "pre_import", "pre_resync", "mass_delete"])
  .or(z.string());
export type RestorePointKind = z.infer<typeof restorePointKindSchema>;

export const restorePointSchema = z.object({
  id: z.string(),
  kind: restorePointKindSchema,
  bookmarkCount: z.number(),
  sizeBytes: z.number(),
  pinned: z.boolean(),
  createdAt: z.string(),
  lastRestoredAt: z.string().nullable().optional().default(null),
  deviceId: z.string().nullable().optional().default(null),
  deviceName: z.string().nullable().optional().default(null),
});
export type RestorePoint = z.infer<typeof restorePointSchema>;

export const restorePointListSchema = z.array(restorePointSchema);
export const restorePointsResponseSchema = z.object({
  points: restorePointListSchema,
});

export const backupKindSchema = z.enum(["scheduled", "manual", "prerestore"]).or(z.string());
export type BackupKind = z.infer<typeof backupKindSchema>;

export const backupFileSchema = z.object({
  name: z.string(),
  kind: backupKindSchema,
  createdAt: z.string(),
  sizeBytes: z.number(),
});
export type BackupFile = z.infer<typeof backupFileSchema>;

export const backupEventTypeSchema = z.enum(["completed", "failed", "restored"]).or(z.string());

export const backupEventSchema = z.object({
  event: backupEventTypeSchema,
  at: z.string(),
  kind: z.enum(["scheduled", "manual"]).or(z.string()).nullable().optional().default(null),
  file: z.string().nullable().optional().default(null),
  bytes: z.number().nullable().optional().default(null),
  rows: z.number().nullable().optional().default(null),
});
export type BackupEvent = z.infer<typeof backupEventSchema>;

export const backupOffReasonSchema = z.enum(["disabled", "missingKey", "invalidKey"]).or(z.string());
export type BackupOffReason = z.infer<typeof backupOffReasonSchema>;

export const backupStatusSchema = z.object({
  enabled: z.boolean(),
  /** Why backups are off. Only when not `enabled`. */
  offReason: backupOffReasonSchema.nullable().optional().default(null),
  /** Five-field cron expression, UTC. Only when `enabled`. */
  cron: z.string().nullable().optional().default(null),
  keepLast: z.number().nullable().optional().default(null),
  nextRunAt: z.string().nullable().optional().default(null),
  files: z.array(backupFileSchema),
  history: z.array(backupEventSchema),
});
export type BackupStatus = z.infer<typeof backupStatusSchema>;
