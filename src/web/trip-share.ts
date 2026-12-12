/**
 * 旅行の共有: every reservation any participant has under the trip name is shared
 * with every other participant through the per-reservation shares (sharing.ts),
 * so a family member sees the whole trip, not only what was shared one by one.
 *   ["trip_share", ownerUserId, fold]               → TripGroup
 *   ["trip_member", memberUserId, ownerUserId, fold] → { name, role, addedAt }
 */
import { z } from "zod";
import { listReservations, type WebIds } from "./store.ts";
import {
  addMember,
  displayLabel,
  isMember,
  type MemberRole,
  memberRoleSchema,
  removeMember,
  setMemberRole,
} from "./sharing.ts";
import { foldTrip, listTrips, setTripPeople, type TripMeta } from "./trips.ts";
import { getUser, type WebUser } from "./users.ts";

const GROUP = "trip_share";
const MEMBER = "trip_member";

const tripMemberSchema = z.object({
  userId: z.string(),
  role: memberRoleSchema,
  addedAt: z.string(),
});
const tripGroupSchema = z.object({
  /** The trip name as the owner wrote it. */
  name: z.string(),
  members: z.array(tripMemberSchema),
  created_at: z.string(),
});
export type TripGroup = z.infer<typeof tripGroupSchema>;

/** A trip share as seen from one participant. */
export interface TripShare {
  ownerUserId: string;
  fold: string;
  group: TripGroup;
}

async function readGroup(kv: Deno.Kv, ownerUserId: string, fold: string) {
  const parsed = tripGroupSchema.safeParse((await kv.get([GROUP, ownerUserId, fold])).value);
  return parsed.success ? parsed.data : null;
}

async function writeGroup(
  kv: Deno.Kv,
  ownerUserId: string,
  fold: string,
  group: TripGroup,
  from?: Deno.KvEntryMaybe<unknown>,
): Promise<boolean> {
  let tx = from === undefined ? kv.atomic() : kv.atomic().check(from);
  tx = group.members.length === 0
    ? tx.delete([GROUP, ownerUserId, fold])
    : tx.set([GROUP, ownerUserId, fold], group);
  for (const m of group.members) {
    tx = tx.set([MEMBER, m.userId, ownerUserId, fold], {
      name: group.name,
      role: m.role,
      addedAt: m.addedAt,
    });
  }
  return (await tx.commit()).ok;
}

/** The trip share `userId` is in for `name`: their own, or one they were invited to. */
export async function findTripShare(
  kv: Deno.Kv,
  userId: string,
  name: string,
): Promise<TripShare | null> {
  const fold = foldTrip(name);
  if (fold === "") return null;
  const own = await readGroup(kv, userId, fold);
  if (own !== null) return { ownerUserId: userId, fold, group: own };
  for await (const e of kv.list({ prefix: [MEMBER, userId] })) {
    const ownerUserId = e.key[2];
    if (typeof ownerUserId !== "string" || e.key[3] !== fold) continue;
    const group = await readGroup(kv, ownerUserId, fold);
    if (group !== null && group.members.some((m) => m.userId === userId)) {
      return { ownerUserId, fold, group };
    }
  }
  return null;
}

/** Everyone in it, with the role the others' reservations reach them with. */
function participants(s: TripShare): { userId: string; role: MemberRole }[] {
  return [
    { userId: s.ownerUserId, role: "editor" },
    ...s.group.members.map((m) => ({ userId: m.userId, role: m.role })),
  ];
}

/** Each participant's reservations under this trip, resolved to their user. */
async function tripReservations(kv: Deno.Kv, s: TripShare, userId: string) {
  const u = await getUser(kv, userId);
  if (u === null) return [];
  return (await listReservations(kv, u.ledgerId))
    .filter((r) => r.trip !== null && foldTrip(r.trip) === s.fold);
}

/** Adds only the missing shares (an existing one keeps its role), so it is safe to rerun. */
export async function syncTripShare(kv: Deno.Kv, s: TripShare, ids: WebIds): Promise<number> {
  const people = participants(s);
  let added = 0;
  for (const p of people) {
    for (const r of await tripReservations(kv, s, p.userId)) {
      for (const q of people) {
        if (q.userId === p.userId) continue;
        if (await isMember(kv, p.userId, r.id, q.userId)) continue;
        await addMember(kv, p.userId, r.id, q.userId, ids, q.role);
        added++;
      }
    }
  }
  return added;
}

/** After `user` writes a reservation under `trip`: share it with the rest of the trip. */
export async function shareIfInTrip(
  kv: Deno.Kv,
  user: WebUser,
  trip: string | null,
  ids: WebIds,
): Promise<void> {
  if (trip === null || trip.trim() === "") return;
  const s = await findTripShare(kv, user.id, trip);
  if (s !== null) await syncTripShare(kv, s, ids);
}

export type InviteOutcome =
  | { kind: "added"; share: TripShare; shared: number }
  | { kind: "already"; share: TripShare }
  /** `user` was invited to this trip by someone else; only that owner invites. */
  | { kind: "not_owner"; ownerUserId: string }
  /** The invitee already shares a trip of the same name with someone else. */
  | { kind: "in_other_share" };

export async function inviteToTrip(
  kv: Deno.Kv,
  owner: WebUser,
  name: string,
  target: WebUser,
  role: MemberRole,
  ids: WebIds,
): Promise<InviteOutcome> {
  const fold = foldTrip(name);
  const existing = await findTripShare(kv, owner.id, name);
  if (existing !== null && existing.ownerUserId !== owner.id) {
    return { kind: "not_owner", ownerUserId: existing.ownerUserId };
  }
  if (existing !== null && existing.group.members.some((m) => m.userId === target.id)) {
    await syncTripShare(kv, existing, ids);
    return { kind: "already", share: existing };
  }
  const theirs = await findTripShare(kv, target.id, name);
  if (theirs !== null && theirs.ownerUserId !== owner.id) return { kind: "in_other_share" };

  // Written over the version it was built from, so two invites at once do not drop one of them.
  let group: TripGroup | null = null;
  for (let attempt = 0; attempt < 5 && group === null; attempt++) {
    const e = await kv.get([GROUP, owner.id, fold]);
    const base = tripGroupSchema.safeParse(e.value);
    const g: TripGroup = base.success
      ? base.data
      : { name: name.trim(), members: [], created_at: ids.nowIso() };
    g.members = [...g.members.filter((m) => m.userId !== target.id), {
      userId: target.id,
      role,
      addedAt: ids.nowIso(),
    }];
    if (await writeGroup(kv, owner.id, fold, g, e)) group = g;
  }
  if (group === null) throw new Error("trip share kept changing; try again");
  const share: TripShare = { ownerUserId: owner.id, fold, group };
  const shared = await syncTripShare(kv, share, ids);
  // The invitee sees the party size the owner set, not a guess from seat counts.
  const meta = (await listTrips(kv, owner.ledgerId)).find((t) => foldTrip(t.name) === fold);
  if (meta !== undefined && meta.people !== null) {
    await setTripPeople(kv, target.ledgerId, meta.name, meta.people, ids.nowIso());
  }
  return { kind: "added", share, shared };
}

/**
 * Takes `memberUserId` out of the trip: their reservations under it stop being
 * shared with the others, and the others' stop being shared with them.
 */
export async function removeFromTrip(
  kv: Deno.Kv,
  s: TripShare,
  memberUserId: string,
): Promise<boolean> {
  if (!s.group.members.some((m) => m.userId === memberUserId)) return false;
  const rest = participants(s).filter((p) => p.userId !== memberUserId);
  for (const r of await tripReservations(kv, s, memberUserId)) {
    for (const q of rest) await removeMember(kv, memberUserId, r.id, q.userId);
  }
  for (const p of rest) {
    for (const r of await tripReservations(kv, s, p.userId)) {
      await removeMember(kv, p.userId, r.id, memberUserId);
    }
  }
  await kv.delete([MEMBER, memberUserId, s.ownerUserId, s.fold]);
  await writeGroup(kv, s.ownerUserId, s.fold, {
    ...s.group,
    members: s.group.members.filter((m) => m.userId !== memberUserId),
  });
  return true;
}

/** Re-grades a member on the whole trip (every other participant's reservations). */
export async function setTripRole(
  kv: Deno.Kv,
  s: TripShare,
  memberUserId: string,
  role: MemberRole,
): Promise<boolean> {
  if (!s.group.members.some((m) => m.userId === memberUserId)) return false;
  for (const p of participants(s)) {
    if (p.userId === memberUserId) continue;
    for (const r of await tripReservations(kv, s, p.userId)) {
      await setMemberRole(kv, p.userId, r.id, memberUserId, role);
    }
  }
  await writeGroup(kv, s.ownerUserId, s.fold, {
    ...s.group,
    members: s.group.members.map((m) => m.userId === memberUserId ? { ...m, role } : m),
  });
  return true;
}

/**
 * Sets the party size in `user`'s ledger and, when the trip is shared, in every
 * participant's — the family should not each see a different 「4人」.
 */
export async function setSharedTripPeople(
  kv: Deno.Kv,
  user: WebUser | null,
  ledger: string,
  name: string,
  people: number | null,
  nowIso: string,
): Promise<TripMeta | null> {
  const meta = await setTripPeople(kv, ledger, name, people, nowIso);
  if (user === null) return meta;
  const s = await findTripShare(kv, user.id, name);
  if (s === null) return meta;
  // 「見るだけ」の人の人数は、その人の台帳だけ（ほかの人の台帳は変えない）。
  const mine = s.group.members.find((m) => m.userId === user.id);
  if (s.ownerUserId !== user.id && mine?.role !== "editor") return meta;
  for (const p of participants(s)) {
    if (p.userId === user.id) continue;
    const u = await getUser(kv, p.userId);
    if (u !== null) await setTripPeople(kv, u.ledgerId, name, people, nowIso);
  }
  return meta;
}

export interface TripPersonView {
  userId: string;
  label: string;
  /** "owner" for whoever shared the trip. */
  role: MemberRole | "owner";
  me: boolean;
}
export interface TripShareView {
  name: string;
  /** The viewer's own place in it. */
  myRole: MemberRole | "owner";
  ownerLabel: string;
  people: TripPersonView[];
}

/** How the share reads to `viewerId`. Never carries an e-mail address (see displayLabel). */
export async function tripShareView(
  kv: Deno.Kv,
  s: TripShare,
  viewerId: string,
): Promise<TripShareView> {
  const people: TripPersonView[] = [];
  let ownerLabel = "共有ユーザー";
  for (const p of participants(s)) {
    const u = await getUser(kv, p.userId);
    if (u === null) continue;
    const isOwner = p.userId === s.ownerUserId;
    if (isOwner) ownerLabel = displayLabel(u);
    people.push({
      userId: u.id,
      label: displayLabel(u),
      role: isOwner ? "owner" : p.role,
      me: u.id === viewerId,
    });
  }
  const mine = s.group.members.find((m) => m.userId === viewerId);
  return {
    name: s.group.name,
    myRole: viewerId === s.ownerUserId ? "owner" : mine?.role ?? "viewer",
    ownerLabel,
    people,
  };
}

/** Every trip share `userId` is in (their own and those they were invited to). */
export async function listTripShareViews(kv: Deno.Kv, userId: string): Promise<TripShareView[]> {
  const out: TripShareView[] = [];
  for await (const e of kv.list({ prefix: [GROUP, userId] })) {
    const parsed = tripGroupSchema.safeParse(e.value);
    const fold = e.key[2];
    if (!parsed.success || typeof fold !== "string") continue;
    out.push(await tripShareView(kv, { ownerUserId: userId, fold, group: parsed.data }, userId));
  }
  for await (const e of kv.list({ prefix: [MEMBER, userId] })) {
    const ownerUserId = e.key[2];
    const fold = e.key[3];
    if (typeof ownerUserId !== "string" || typeof fold !== "string") continue;
    const group = await readGroup(kv, ownerUserId, fold);
    if (group === null || !group.members.some((m) => m.userId === userId)) continue;
    out.push(await tripShareView(kv, { ownerUserId, fold, group }, userId));
  }
  return out;
}

/** True when `userId` has at least one reservation of their own under `name`. */
export async function hasTrip(kv: Deno.Kv, user: WebUser, name: string): Promise<boolean> {
  const fold = foldTrip(name);
  return (await listReservations(kv, user.ledgerId))
    .some((r) => r.trip !== null && foldTrip(r.trip) === fold);
}
