/**
 * admin/src/push-service.ts
 * PushService — orchestrates a "your agent replied" notification.
 *
 * Targeting flows through ChatThreadWatch (NOT a fan-out to every agent
 * member): the users watching a thread are exactly the ones who sent a message
 * in it, so only they are notified when the agent replies. Each of their
 * subscriptions gets a payload built at min(operator ceiling, that
 * subscription's opt-in). Subscriptions the sender reports gone (404/410) are
 * pruned immediately.
 *
 * Constructed with an injected fetchImpl (passed straight to PushSender) — no
 * global.fetch override. A partial VAPID config never reaches here: main.ts
 * only constructs a PushService when isPushEnabled() is true.
 */

import { PrincipalLookupService } from "./principal-lookup.ts";
import {
  buildNotificationPayload,
  buildSessionNotificationPayload,
  type NotificationThread,
  type PushDetailLevel,
  resolveDetailLevel,
  type SessionNotificationKind,
} from "./push-content.ts";
import {
  PushSender,
  type PushSubscriptionLike,
  type VapidConfig,
} from "./push-sender.ts";

// The narrow slice of PrismaClient this service touches. Injected so the unit
// tests use a plain object double instead of a real client.
interface PushPrismaLike {
  chatThreadWatch: {
    findMany(args: {
      where: { threadId: string; memberId: { not: null } };
      select: { memberId: true };
    }): Promise<Array<{ memberId: string | null }>>;
    upsert(args: {
      where: { userEmail_threadId: { userEmail: string; threadId: string } };
      create: {
        userEmail: string;
        threadId: string;
        agentId: string;
        memberId: string | null;
      };
      update: { agentId: string; memberId: string | null };
    }): Promise<{ id: string }>;
  };
  pushSubscription: {
    findMany(args: { where: { memberId: { in: string[] } } }): Promise<
      Array<{
        memberId: string | null;
        endpoint: string;
        p256dh: string;
        auth: string;
        detailOptIn: string;
      }>
    >;
    upsert(args: {
      where: { endpoint: string };
      create: {
        userEmail: string;
        memberId: string | null;
        endpoint: string;
        p256dh: string;
        auth: string;
      };
      update: {
        userEmail: string;
        memberId: string | null;
        p256dh: string;
        auth: string;
      };
    }): Promise<{ id: string }>;
    deleteMany(
      args:
        | { where: { endpoint: { in: string[] } } }
        | {
            where: { endpoint: string; memberId?: string; userEmail?: string };
          },
    ): Promise<{ count: number }>;
  };
}

/** Outcome of PushService.subscribe — distinguishes the response shapes the
 * route handler maps to HTTP status (503 unavailable / 409 no_member /
 * 500 store_failed / 200 ok). */
type PushSubscribeResult =
  | { ok: true }
  | { ok: false; reason: "unavailable" | "store_failed" | "no_member" };

/** Outcome of PushService.unsubscribe — delete failures are swallowed/logged
 * inside the service (best-effort), so only "unavailable" (model missing) is
 * distinguished from success. */
type PushUnsubscribeResult =
  | { ok: true }
  | { ok: false; reason: "unavailable" };

/**
 * A minimal carrier of "who to notify" for a session-based notification.
 * There is no real Session/SessionFollow Prisma model yet (that lands with
 * sibling tasks SES-1.1/SES-6.1) — notifySession only needs the resolved
 * list of emails to notify plus enough identifying info for the payload, not
 * a Prisma-backed lookup. Callers resolve `emails` themselves. `title` is
 * optional so a caller that hasn't resolved it yet still satisfies this type;
 * it structurally matches push-content.ts's `NotificationSession` (which
 * `buildSessionNotificationPayload` consumes), minus that type's `reason`
 * field — no caller here has one to offer yet.
 */
export interface NotificationSession {
  slug: string;
  emails: string[];
  title?: string | null;
}

/** The slice of PrincipalLookupService PushService needs (email -> member id). */
export interface MemberIdLookup {
  findIdByEmail(email: string): Promise<{ id: string } | null>;
}

export class PushService {
  private readonly sender: PushSender;
  private readonly lookup: MemberIdLookup;

  /**
   * ACM-4.1: watches and subscriptions are read and written by memberId
   * (AccountMember.id); rows with a null memberId are skipped. `lookup`
   * resolves the emails callers still pass; it defaults to a
   * PrincipalLookupService over `prisma`.
   */
  constructor(
    private readonly prisma: PushPrismaLike,
    vapid: VapidConfig,
    fetchImpl: typeof fetch,
    private readonly maxDetail: PushDetailLevel | string,
    lookup?: MemberIdLookup,
  ) {
    this.sender = new PushSender(vapid, fetchImpl);
    this.lookup = lookup ?? new PrincipalLookupService(prisma as never);
  }

  private async memberIdForEmail(email: string): Promise<string | null> {
    return (await this.lookup.findIdByEmail(email))?.id ?? null;
  }

  /** The deduped set of member ids watching a thread (null-memberId rows skipped). */
  private async watchersForThread(threadId: string): Promise<string[]> {
    const watchers = await this.prisma.chatThreadWatch.findMany({
      where: { threadId, memberId: { not: null } },
      select: { memberId: true },
    });
    return [
      ...new Set(watchers.flatMap((w) => (w.memberId ? [w.memberId] : []))),
    ];
  }

  /** All push subscriptions belonging to the given member ids. */
  private async subscriptionsForMembers(memberIds: string[]) {
    if (memberIds.length === 0) return [];
    return this.prisma.pushSubscription.findMany({
      where: { memberId: { in: memberIds } },
    });
  }

  /** All subscriptions belonging to the users watching a thread. */
  private async subscriptionsForThread(threadId: string) {
    const memberIds = await this.watchersForThread(threadId);
    return this.subscriptionsForMembers(memberIds);
  }

  /**
   * The effective detail level per watching subscription — exposed for the
   * dedicated content-policy audit and for tests.
   */
  async resolveLevelsForThread(threadId: string): Promise<PushDetailLevel[]> {
    const subs = await this.subscriptionsForThread(threadId);
    return subs.map((s) => resolveDetailLevel(this.maxDetail, s.detailOptIn));
  }

  /**
   * The reusable core of every "notify these users" flow: resolves push
   * subscriptions for the given emails, groups them by effective detail
   * level (min(operator ceiling, each subscription's opt-in)), builds one
   * payload per group via `buildPayload`, sends, then prunes any endpoints
   * the sender reports gone. Does NOT swallow errors itself — that's each
   * public entry point's job (notifyThreadReply, notifySession), so the
   * "never throws" contract lives at exactly one place per caller instead of
   * being duplicated or accidentally omitted here.
   */
  async sendToUsers(
    emails: string[],
    buildPayload: (level: PushDetailLevel) => string,
  ): Promise<{ delivered: number; pruned: number }> {
    const resolved = await Promise.all(
      [...new Set(emails)].map((e) => this.memberIdForEmail(e)),
    );
    return this.sendToMembers(
      resolved.flatMap((id) => (id ? [id] : [])),
      buildPayload,
    );
  }

  /** sendToUsers for callers that already hold AccountMember ids. */
  async sendToMembers(
    memberIds: string[],
    buildPayload: (level: PushDetailLevel) => string,
  ): Promise<{ delivered: number; pruned: number }> {
    const subs = await this.subscriptionsForMembers(memberIds);
    if (subs.length === 0) return { delivered: 0, pruned: 0 };

    // Group subscriptions by their effective detail level so each group gets
    // a single payload build. Different opt-ins → different visible content.
    const byPayload = new Map<string, PushSubscriptionLike[]>();
    for (const s of subs) {
      const level = resolveDetailLevel(this.maxDetail, s.detailOptIn);
      const payload = buildPayload(level);
      if (!byPayload.has(payload)) {
        byPayload.set(payload, []);
      }
      byPayload.get(payload)?.push({
        endpoint: s.endpoint,
        p256dh: s.p256dh,
        auth: s.auth,
      });
    }

    let delivered = 0;
    const prunedEndpoints: string[] = [];
    for (const [payload, group] of byPayload) {
      const res = await this.sender.sendToMany(group, payload);
      delivered += res.delivered;
      prunedEndpoints.push(...res.prunedEndpoints);
    }

    if (prunedEndpoints.length > 0) {
      await this.prisma.pushSubscription.deleteMany({
        where: { endpoint: { in: prunedEndpoints } },
      });
    }
    return { delivered, pruned: prunedEndpoints.length };
  }

  /**
   * Sends the "agent replied" notification to every subscription watching the
   * thread, then prunes any the sender reported gone. Never throws into the
   * caller's request/response cycle — a push failure must not fail the reply.
   */
  async notifyThreadReply(
    thread: NotificationThread,
  ): Promise<{ delivered: number; pruned: number }> {
    try {
      const memberIds = await this.watchersForThread(thread.threadId);
      if (memberIds.length === 0) return { delivered: 0, pruned: 0 };
      return await this.sendToMembers(memberIds, (level) =>
        JSON.stringify(buildNotificationPayload(level, thread)),
      );
    } catch (err) {
      // Push is a convenience layer over polling, never a replacement — a
      // failure here must never surface to the reply flow.
      console.error("[push] notifyThreadReply failed:", err);
      return { delivered: 0, pruned: 0 };
    }
  }

  /**
   * Sends a session-lifecycle notification (SESH-7.1) to every email on
   * `session.emails`, then prunes any endpoints the sender reports gone.
   * Never throws into the caller — same convenience-layer contract as
   * notifyThreadReply. The payload content is built by
   * `buildSessionNotificationPayload` (push-content.ts's session policy),
   * mirroring exactly how notifyThreadReply builds its own via
   * `buildNotificationPayload`. The detail level honors the same privacy
   * invariant notifyThreadReply does: `level` is the caller's per-call
   * ceiling, and the effective level of each subscription's payload is
   * min(caller ceiling, operator ceiling, that subscription's opt-in). A
   * caller can ask for less detail, never more.
   */
  async notifySession(
    session: NotificationSession,
    level: PushDetailLevel,
    kind: SessionNotificationKind,
  ): Promise<{ delivered: number; pruned: number }> {
    try {
      if (session.emails.length === 0) return { delivered: 0, pruned: 0 };
      // `subLevel` already is min(this.maxDetail, subscription opt-in);
      // resolveDetailLevel caps it once more against the caller's request.
      return await this.sendToUsers(session.emails, (subLevel) =>
        JSON.stringify(
          buildSessionNotificationPayload(
            resolveDetailLevel(level, subLevel),
            kind,
            session,
          ),
        ),
      );
    } catch (err) {
      console.error("[push] notifySession failed:", err);
      return { delivered: 0, pruned: 0 };
    }
  }

  /**
   * Best-effort upsert of a ChatThreadWatch row (CFB-4.2). Never throws into
   * a request cycle — push is a convenience layer, so a watch-write failure
   * must not fail the message send it rides along with. The `!this.prisma.
   * chatThreadWatch` guard is load-bearing: main.ts constructs this service
   * with `prisma as never`, bypassing type-checking, so the real client may
   * genuinely lack this model if a migration hasn't landed yet.
   */
  async recordWatch(
    userEmail: string,
    agentId: string,
    threadId: string,
  ): Promise<void> {
    if (!this.prisma.chatThreadWatch) return;
    try {
      const memberId = await this.memberIdForEmail(userEmail);
      await this.prisma.chatThreadWatch.upsert({
        where: { userEmail_threadId: { userEmail, threadId } },
        create: { userEmail, threadId, agentId, memberId },
        update: { agentId, memberId },
      });
    } catch (err) {
      console.error("[push] watchThread upsert failed:", err);
    }
  }

  /**
   * Upserts a browser push subscription for userEmail. The `unavailable`
   * reason covers the same not-yet-migrated case as recordWatch's guard;
   * `store_failed` surfaces an upsert error to the caller (unlike
   * recordWatch/unsubscribe, this one isn't swallowed — the client needs to
   * know its subscription didn't stick).
   */
  async subscribe(
    userEmail: string,
    endpoint: string,
    p256dh: string,
    auth: string,
  ): Promise<PushSubscribeResult> {
    if (!this.prisma.pushSubscription)
      return { ok: false, reason: "unavailable" };
    try {
      const memberId = await this.memberIdForEmail(userEmail);
      // No account member record: nothing to attach the subscription to, so
      // store nothing and let the caller say why.
      if (!memberId) return { ok: false, reason: "no_member" };
      await this.prisma.pushSubscription.upsert({
        where: { endpoint },
        create: { userEmail, memberId, endpoint, p256dh, auth },
        update: { userEmail, memberId, p256dh, auth },
      });
      return { ok: true };
    } catch (err) {
      console.error("[push] subscribe upsert failed:", err);
      return { ok: false, reason: "store_failed" };
    }
  }

  /**
   * Deletes a browser push subscription, scoped to both endpoint and
   * the owning member (memberId; falls back to userEmail for an email with no member) — this scoping prevents a stale endpoint from pruning another
   * user's subscription. Delete failures are best-effort: logged and
   * swallowed, never surfaced as a distinct outcome.
   */
  async unsubscribe(
    userEmail: string,
    endpoint: string,
  ): Promise<PushUnsubscribeResult> {
    if (!this.prisma.pushSubscription)
      return { ok: false, reason: "unavailable" };
    try {
      const memberId = await this.memberIdForEmail(userEmail);
      await this.prisma.pushSubscription.deleteMany({
        where: memberId ? { endpoint, memberId } : { endpoint, userEmail },
      });
    } catch (err) {
      console.error("[push] unsubscribe delete failed:", err);
    }
    return { ok: true };
  }
}
