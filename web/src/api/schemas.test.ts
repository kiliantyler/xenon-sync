import { describe, expect, it } from "vitest";
import "@/i18n";
import { errorText } from "@/i18n/errors";
import {
  backupStatusSchema,
  devicesSearchSchema,
  loginSearchSchema,
  registerFormSchema,
  restorePointSchema,
  restorePointsSearchSchema,
  serverVersionSchema,
  vaultSearchSchema,
} from "./schemas";

describe("Zod route search, form, and API schemas", () => {
  it("recovers cleanly from invalid route search params and keeps vault queries out of URLs", () => {
    expect(loginSearchSchema.parse({ mode: "bogus" })).toEqual({ mode: undefined });
    expect(loginSearchSchema.parse({ mode: "register" })).toEqual({ mode: "register" });

    expect(devicesSearchSchema.parse({ status: "unknown", sort: "nope", dir: "sideways", q: "mac" })).toEqual({
      status: undefined,
      sort: undefined,
      dir: undefined,
      q: "mac",
    });

    expect(restorePointsSearchSchema.parse({ pinned: "yes", sort: "sizeBytes", dir: "desc" })).toEqual({
      pinned: undefined,
      sort: "sizeBytes",
      dir: "desc",
    });

    // Vault URL search retains only the selected tab and strips plaintext query parameters.
    expect(vaultSearchSchema.parse({ tab: "history", q: "sensitive-search" })).toEqual({ tab: "history" });
    expect(vaultSearchSchema.parse({ tab: "invalid" })).toEqual({ tab: undefined });
  });

  it("validates register email, password length, confirmation, and understanding checkbox with localized keys", () => {
    const validLocal = registerFormSchema.safeParse({
      email: "alex@localhost",
      password: "correct horse battery",
      confirmPassword: "correct horse battery",
      understood: true,
    });
    expect(validLocal.success).toBe(true);

    const badEmail = registerFormSchema.safeParse({
      email: "not-an-email",
      password: "correct horse battery",
      confirmPassword: "correct horse battery",
      understood: true,
    });
    expect(badEmail.success).toBe(false);
    if (!badEmail.success) {
      expect(badEmail.error.issues[0]?.message).toBe("login.invalidEmail");
    }

    const shortPw = registerFormSchema.safeParse({
      email: "alex@localhost",
      password: "short",
      confirmPassword: "short",
      understood: true,
    });
    expect(shortPw.success).toBe(false);
    if (!shortPw.success) {
      expect(shortPw.error.issues[0]?.message).toBe("login.passwordTooShort");
    }

    const mismatch = registerFormSchema.safeParse({
      email: "alex@localhost",
      password: "correct horse battery",
      confirmPassword: "different password",
      understood: true,
    });
    expect(mismatch.success).toBe(false);
    if (!mismatch.success) {
      expect(mismatch.error.issues[0]?.message).toBe("login.passwordsMismatch");
    }

    const unchecked = registerFormSchema.safeParse({
      email: "alex@localhost",
      password: "correct horse battery",
      confirmPassword: "correct horse battery",
      understood: false,
    });
    expect(unchecked.success).toBe(false);
    if (!unchecked.success) {
      expect(unchecked.error.issues[0]?.message).toBe("login.understandRequired");
    }
  });

  it("accepts older payloads and forward-compatible enum values, and formats ZodError cleanly", () => {
    const parsed = serverVersionSchema.parse({ protocolVersion: 1 });
    expect(parsed).toMatchObject({
      apiVersion: "v1",
      protocolVersion: 1,
      minimumSupportedProtocolVersion: 1,
    });
    expect(parsed.restorePoints).toBeUndefined();
    expect(parsed.backups).toBeUndefined();

    const futurePoint = restorePointSchema.parse({
      id: "rp-future",
      kind: "future_snapshot_kind",
      bookmarkCount: 12,
      sizeBytes: 1024,
      pinned: false,
      createdAt: "2026-01-15T00:00:00.000Z",
    });
    expect(futurePoint.kind).toBe("future_snapshot_kind");

    const futureBackup = backupStatusSchema.parse({
      enabled: true,
      files: [{ name: "a.enc", kind: "future_kind", createdAt: "2026-01-15T00:00:00.000Z", sizeBytes: 10 }],
      history: [{ event: "future_event", at: "2026-01-15T00:00:00.000Z", kind: "future_kind" }],
    });
    expect(futureBackup.history[0]?.event).toBe("future_event");

    const bad = serverVersionSchema.safeParse({ protocolVersion: "not-a-number" });
    expect(bad.success).toBe(false);
    if (!bad.success) {
      expect(errorText(bad.error)).toBe("Unexpected response from the server.");
    }
  });
});
