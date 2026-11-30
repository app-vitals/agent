/**
 * admin/src/user-notification-prefs.ts
 * UserNotificationPrefsService (ACM-4.1): per-user notification preferences
 * read and written by memberId (AccountMember.id), which is the row's primary
 * key (ACM-5.1 dropped the userEmail column).
 */

import type {
  PrismaClient,
  UserNotificationPrefs,
} from "../prisma/client/client.ts";
import { PrincipalLookupService } from "./principal-lookup.ts";

export type { UserNotificationPrefs };

export interface UserNotificationPrefsPatch {
  autoFollowSessions?: boolean;
  reminderHourLocal?: number;
  autoFollowSince?: Date | null;
}

export class UserNotificationPrefsService {
  private readonly lookup: PrincipalLookupService;

  constructor(private prisma: PrismaClient) {
    this.lookup = new PrincipalLookupService(prisma);
  }

  async getByMemberId(memberId: string): Promise<UserNotificationPrefs | null> {
    return this.prisma.userNotificationPrefs.findFirst({
      where: { memberId },
    });
  }

  /**
   * Creates or updates the member's row. Returns null when `memberId` does not
   * resolve to a user.
   */
  async upsertByMemberId(
    memberId: string,
    patch: UserNotificationPrefsPatch,
  ): Promise<UserNotificationPrefs | null> {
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
