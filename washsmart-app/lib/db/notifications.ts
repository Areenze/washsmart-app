/* In-app notifications. Email dispatch plugs into notify() later
 * (Resend) without changing call sites. */

import { getSupabase } from "./supabase";

export interface Notification {
  id: string;
  kind: string;
  title: string;
  body: string;
  link: string | null;
  read: boolean;
  createdAt: string;
}

function mapN(r: any): Notification {
  return {
    id: r.id,
    kind: r.kind,
    title: r.title,
    body: r.body ?? "",
    link: r.link,
    read: !!r.read,
    createdAt: r.created_at,
  };
}

export type Audience = "subscriber" | "partner" | "admin";

/** Queue a notification for any user (uses the SECURITY DEFINER RPC).
 * audience routes it: 'subscriber' (default), 'partner' or 'admin'. */
export async function notify(
  userId: string,
  kind: string,
  title: string,
  body = "",
  link: string | null = null,
  audience: Audience = "subscriber"
): Promise<void> {
  const { error } = await getSupabase().rpc("notify_user", {
    p_user_id: userId,
    p_kind: kind,
    p_title: title,
    p_body: body,
    p_link: link,
    p_audience: audience,
  });
  if (error) throw error;
}

/** Fire-and-forget notify — never throws, safe from any context. */
export function notifySoon(
  userId: string,
  kind: string,
  title: string,
  body = "",
  link: string | null = null,
  audience: Audience = "subscriber"
): void {
  notify(userId, kind, title, body, link, audience).catch(() => {});
}

/** Fan a notification out to every admin account (migration_046 RPC —
 * notify_user is relationship-gated, so reporters can't reach admins
 * through it). Kinds are whitelisted in the RPC: ticket alerts only.
 * Fire-and-forget — never throws, safe from any context. Until the
 * migration runs, the RPC is missing and this silently no-ops. */
export function notifyAdminsSoon(
  kind: string,
  title: string,
  body = "",
  link: string | null = null
): void {
  (async () => {
    try {
      await getSupabase().rpc("notify_admins", {
        p_kind: kind,
        p_title: title,
        p_body: body,
        p_link: link,
      });
    } catch {
      /* best-effort — admin alerts must never break ticket flows */
    }
  })();
}

export async function listNotifications(
  userId: string,
  limit = 30,
  audience: Audience = "subscriber"
): Promise<Notification[]> {
  const { data, error } = await getSupabase()
    .from("notifications")
    .select("*")
    .eq("user_id", userId)
    .eq("audience", audience)
    .order("created_at", { ascending: false })
    .limit(limit);
  if (error) throw error;
  return ((data ?? []) as any[]).map(mapN);
}

export async function unreadCount(
  userId: string,
  audience: Audience = "subscriber"
): Promise<number> {
  const { count, error } = await getSupabase()
    .from("notifications")
    .select("id", { count: "exact", head: true })
    .eq("user_id", userId)
    .eq("audience", audience)
    .eq("read", false);
  if (error) return 0;
  return count ?? 0;
}

/** The bell (components/notification-bell.tsx) listens for this event
 * so its unread badge refreshes the moment anything marks
 * notifications read — without it, the badge only caught up on the
 * bell's 60-second poll or a full reload. */
export const NOTIFICATIONS_CHANGED = "washsmart:notifications-changed";

export function signalNotificationsChanged(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(NOTIFICATIONS_CHANGED));
  }
}

export async function markAllRead(
  userId: string,
  audience: Audience = "subscriber"
): Promise<void> {
  const { error } = await getSupabase()
    .from("notifications")
    .update({ read: true })
    .eq("user_id", userId)
    .eq("audience", audience)
    .eq("read", false);
  if (error) throw error;
  signalNotificationsChanged();
}

export async function markRead(id: string): Promise<void> {
  const { error } = await getSupabase()
    .from("notifications")
    .update({ read: true })
    .eq("id", id);
  if (error) throw error;
  signalNotificationsChanged();
}
