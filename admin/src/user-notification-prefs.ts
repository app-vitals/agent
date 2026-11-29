/**
 * admin/src/user-notification-prefs.ts
 * UserNotificationPrefsService (ACM-4.1): per-user notification preferences
 * read and written by memberId (AccountMember.id). The row's primary key stays
 * userEmail for now, so writes resolve the member's email through the
 * AccountMember lookup. Rows with a null memberId are skipped on reads.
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
   * resolve to a user (no email to key the row on). An email-only legacy row
   * for the same member is adopted rather than duplicated.
   */
  async upsertByMemberId(
    memberId: string,
    patch: UserNotificationPrefsPatch,
  ): Promise<UserNotificationPrefs | null> {
    const { principals } = await this.lookup.resolveMany([memberId]);
    const email = principals.find((p) => p.type === "user")?.email;
    if (!email) return null;
    const existing = await this.getByMemberId(memberId);
    return this.prisma.userNotificationPrefs.upsert({
      where: { userEmail: existing?.userEmail ?? email },
      create: { userEmail: email, memberId, ...patch },
      update: { memberId, ...patch },
    });
  }

  /**
   * Members with auto-follow on, each with their email resolved through the
   * lookup. Null-memberId rows and members that no longer resolve are skipped.
   */
  async listAutoFollowers(): Promise<
    Array<{ memberId: string; email: string; prefs: UserNotificationPrefs }>
  > {
    const rows = await this.prisma.userNotificationPrefs.findMany({
      where: { autoFollowSessions: true, memberId: { not: null } },
    });
    const { principals } = await this.lookup.resolveMany(
      rows.flatMap((r) => (r.memberId ? [r.memberId] : [])),
    );
    const emails = new Map(principals.map((p) => [p.id, p.email]));
    return rows.flatMap((prefs) => {
      const email = prefs.memberId ? emails.get(prefs.memberId) : null;
      return prefs.memberId && email
        ? [{ memberId: prefs.memberId, email, prefs }]
        : [];
    });
  }
}
