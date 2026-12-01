/**
 * admin/src/user-prefs.ts
 * UserPrefsService (formerly UserPrefsService, ACM-4.1): per-user preferences
 * read and written by memberId (AccountMember.id), which is the row's primary
 * key (ACM-5.1 dropped the userEmail column).
 */

import type {
  PrismaClient,
  UserNotificationPrefs,
} from "../prisma/client/client.ts";
import { PrincipalLookupService } from "./principal-lookup.ts";

export type { UserNotificationPrefs };

/** Thrown when a timezone is not a valid IANA zone name. */
export class InvalidTimezoneError extends Error {
  constructor(public readonly timezone: string) {
    super(`Invalid IANA timezone: ${timezone}`);
    this.name = "InvalidTimezoneError";
  }
}

export function isValidIanaTimezone(tz: string): boolean {
  if (!tz || tz.trim() !== tz) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export interface UserPrefsPatch {
  autoFollowSessions?: boolean;
  reminderHourLocal?: number;
  autoFollowSince?: Date | null;
  /** IANA zone name, or null to clear. */
  timezone?: string | null;
}

export class UserPrefsService {
  private readonly lookup: PrincipalLookupService;

  constructor(private prisma: PrismaClient) {
    this.lookup = new PrincipalLookupService(prisma);
  }

  async getByMemberId(memberId: string): Promise<UserNotificationPrefs | null> {
    return this.prisma.userNotificationPrefs.findFirst({
      where: { memberId },
    });
  }

  async getTimezone(memberId: string): Promise<string | null> {
    return (await this.getByMemberId(memberId))?.timezone ?? null;
  }

  /**
   * Creates or updates the member's row. Returns null when `memberId` does not
   * resolve to a user.
   */
  async upsertByMemberId(
    memberId: string,
    patch: UserPrefsPatch,
  ): Promise<UserNotificationPrefs | null> {
    if (patch.timezone != null && !isValidIanaTimezone(patch.timezone)) {
      throw new InvalidTimezoneError(patch.timezone);
    }
    const { principals } = await this.lookup.resolveMany([memberId]);
    if (!principals.some((p) => p.type === "user")) return null;
    return this.prisma.userNotificationPrefs.upsert({
      where: { memberId },
      create: { memberId, ...patch },
      update: patch,
    });
  }

  /**
   * Members with auto-follow on, each with their email resolved through the
   * lookup. Members that no longer resolve are skipped.
   */
  async listAutoFollowers(): Promise<
    Array<{ memberId: string; email: string; prefs: UserNotificationPrefs }>
  > {
    const rows = await this.prisma.userNotificationPrefs.findMany({
      where: { autoFollowSessions: true },
    });
    const { principals } = await this.lookup.resolveMany(
      rows.map((r) => r.memberId),
    );
    const emails = new Map(principals.map((p) => [p.id, p.email]));
    return rows.flatMap((prefs) => {
      const email = emails.get(prefs.memberId);
      return email ? [{ memberId: prefs.memberId, email, prefs }] : [];
    });
  }
}
