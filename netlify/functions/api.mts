// Nunchi API: profiles, follows, watchlists, ratings, reviews, likes, comments, notifications and profile images, stored in Netlify Blobs.
import { getStore } from "@netlify/blobs";
import { getUser, verifyRequestOrigin, admin } from "@netlify/identity";
import type { Config, Context } from "@netlify/functions";
import webpush from "web-push";
import { createHash } from "node:crypto";

const store = () => getStore({ name: "nunchi", consistency: "strong" });
const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { "cache-control": "no-store" } });
const err = (status: number, message: string) => json({ error: message }, status);

const HANDLE_RE = /^[a-z0-9_]{3,20}$/;
const PRESET_RE = /^\/(avatars\/a\d{2}\.svg|avatars\/(?:presets|set2)\/[a-z0-9-]{3,40}\.jpg|banners\/[a-z-]{3,40}\.jpg)$/;
const STATUSES = ["want", "watching", "done"];
const MAX_FAVORITES = 100;
const AVATAR_COUNT = 24;
const inv = () => String(9999999999999 - Date.now()).padStart(13, "0");

type Entry = { status?: string; rating?: number; at: number };
type Profile = {
  uid: string; handle: string; name: string; bio: string;
  avatar?: string; banner?: string; favorites: string[];
  list: Record<string, Entry>; createdAt: number;
};

const S = () => store();
async function getJSON<T = any>(key: string): Promise<T | null> { return (await S().get(key, { type: "json" })) as T | null; }
// Newest notification key this person has seen (keys sort newest first). Older versions saved the full path.
async function seenKey(uid: string) { return String((await S().get(`seen/${uid}`)) || "").split("/").pop() || ""; }
async function keys(prefix: string) { return (await S().list({ prefix })).blobs.map(b => b.key); }
async function loadProfile(uid: string) { return getJSON<Profile>(`profiles/${uid}`); }
async function saveProfile(p: Profile) { await S().setJSON(`profiles/${p.uid}`, p); }
async function uidForHandle(handle: string) { return (await S().get(`handles/${handle}`)) || null; }
const card = (p: Profile | null) => p && { uid: p.uid, handle: p.handle, name: p.name, avatar: p.avatar || null };
const cache = new Map<string, Promise<Profile | null>>();
const profileCached = (uid: string) => { if (!cache.has(uid)) cache.set(uid, loadProfile(uid)); return cache.get(uid)!; };

// Everyone who signed up and confirmed their email gets a profile, even if they haven't opened the site since.
async function syncMembers() {
  const last = Number(await S().get("meta/lastSync")) || 0;
  if (Date.now() - last < 60_000) return;
  await S().set("meta/lastSync", String(Date.now()));
  try {
    const have = new Set((await keys("profiles/")).map(k => k.split("/")[1]));
    for (let page = 1; page <= 20; page++) {
      const users = await admin.listUsers({ page, perPage: 100 });
      for (const u of users) if (u.confirmedAt && !have.has(u.id)) { await newProfile(u); have.add(u.id); }
      if (users.length < 100) break;
    }
  } catch (e) { console.warn("member sync skipped:", String(e)); }
}
async function newProfile(user: { id: string; email?: string; name?: string; createdAt?: string }): Promise<Profile> {
  const base = (user.name || user.email?.split("@")[0] || "fan").toLowerCase().replace(/[^a-z0-9_]/g, "").slice(0, 14) || "fan";
  let handle = base.length >= 3 ? base : `${base}fan`;
  for (let i = 0; i < 20; i++) {
    const { modified } = await S().set(`handles/${handle}`, user.id, { onlyIfNew: true });
    if (modified) break;
    handle = `${base}${Math.floor(Math.random() * 9000 + 1000)}`;
  }
  const avatar = `/avatars/set2/char-${String(Math.floor(Math.random() * AVATAR_COUNT) + 1).padStart(2, "0")}.jpg`;
  const p: Profile = { uid: user.id, handle, name: user.name || handle, bio: "", avatar, banner: "/banners/spring-palace.jpg", favorites: [], list: {}, createdAt: user.createdAt ? Date.parse(user.createdAt) || Date.now() : Date.now() };
  await saveProfile(p);
  return p;
}

async function notify(to: string, from: string, type: string, extra: Record<string, unknown> = {}) {
  if (to === from && type !== "badge") return;
  await S().setJSON(`notes/${to}/${inv()}-${from.slice(0, 8)}`, { type, from, at: Date.now(), ...extra });
  try { await pushTo(to, from, type, extra); } catch (e) { console.error("push failed", e); }
}

// ---------- web push (home-screen notifications) ----------
// VAPID keys are made once and kept in the store, so no extra secret has to be set in Netlify.
async function vapid() {
  let k = await getJSON<{ publicKey: string; privateKey: string }>("push/vapid");
  if (!k) { await S().setJSON("push/vapid", webpush.generateVAPIDKeys(), { onlyIfNew: true }); k = await getJSON("push/vapid"); }
  return k!;
}
const subKey = (uid: string, endpoint: string) => `push/subs/${uid}/${createHash("sha256").update(endpoint).digest("hex").slice(0, 32)}`;
const BADGE_NAMES: Record<string, string> = {
  "first-finale": "First finale", binge: "Binge royalty", veteran: "Drama veteran", critic: "Critic", "pen-gold": "Pen of gold",
  "star-giver": "Star giver", gem: "Hidden gem hunter", joseon: "Joseon scholar", explorer: "Genre explorer", classic: "Classic soul",
  social: "Social butterfly", "fan-fav": "Fan favorite"
};
function activityLine(name: string, x: Record<string, unknown>) {
  const t = String(x.title || "a drama"), stars = x.rating ? ` ${x.rating}★` : "";
  return x.act === "review" ? `${name} reviewed ${t}${stars}` : x.act === "done" ? `${name} finished ${t}${stars}`
    : x.act === "watching" ? `${name} started watching ${t}` : x.act === "want" ? `${name} wants to watch ${t}` : `${name} rated ${t}${stars}`;
}
async function unreadCount(uid: string) {
  const seen = await seenKey(uid);
  return (await keys(`notes/${uid}/`)).filter(k => !seen || k.split("/")[2] < seen).length;
}
async function pushTo(to: string, from: string, type: string, extra: Record<string, unknown>) {
  const subs = await keys(`push/subs/${to}/`); if (!subs.length) return;
  const who = type === "badge" ? null : await loadProfile(from);
  const name = who?.name || "Someone";
  const msg = type === "follow" ? { title: `${name} started following you`, body: "Tap to see their profile.", url: `/#u-${who?.handle || ""}` }
    : type === "like" ? { title: `${name} liked your review`, body: "Tap to see it on Nunchi.", url: `/#drama-${extra.dramaId}` }
    : type === "comment" ? { title: `${name} commented on your review`, body: String(extra.text || ""), url: `/#drama-${extra.dramaId}` }
    : type === "activity" ? { title: activityLine(name, extra), body: "Tap to see it on Nunchi.", url: `/#drama-${extra.dramaId}` }
    : { title: `You earned a badge: ${BADGE_NAMES[String(extra.badge)] || "New badge"}`, body: "Tap to see your badges.", url: "/#notifications" };
  const k = await vapid();
  const payload = JSON.stringify({ ...msg, badge: await unreadCount(to), tag: `${type}-${Date.now()}` });
  await Promise.all(subs.map(async key => {
    const sub = await getJSON(key); if (!sub) return;
    try { await webpush.sendNotification(sub, payload, { TTL: 86400, vapidDetails: { subject: "https://nunchi-kdrama.netlify.app", publicKey: k.publicKey, privateKey: k.privateKey } }); }
    catch (e: any) { if (e?.statusCode === 404 || e?.statusCode === 410) await S().delete(key); else console.error("push", e?.statusCode, e?.body); }
  }));
}
async function tellFollowers(me: Profile, dramaId: string, act: string, extra: { rating: number | null; title: string }) {
  const tk = `actlast/${me.uid}/${dramaId}/${act}`;
  const last = Number(await S().get(tk)) || 0;
  if (Date.now() - last < 15 * 60 * 1000) return;
  await S().set(tk, String(Date.now()));
  const fans = (await keys(`followers/${me.uid}/`)).map(k => k.split("/")[2]).slice(0, 300);
  await Promise.all(fans.map(f => notify(f, me.uid, "activity", { dramaId, act, ...extra })));
}
// Badges are worked out in the app (they need the catalog); the server keeps the earned set and announces new ones.
// The first time it hears from someone it only records what they already have, so nobody gets a pile of old badges.
async function awardBadges(uid: string, earned: string[]) {
  const valid = earned.filter(k => k in BADGE_NAMES);
  const had = await getJSON<string[]>(`badges/${uid}`);
  if (!had) { await S().setJSON(`badges/${uid}`, [...new Set(valid)]); return []; }
  const fresh = valid.filter(k => !had.includes(k));
  if (!fresh.length) return [];
  await S().setJSON(`badges/${uid}`, [...new Set([...had, ...fresh])]);
  for (const b of fresh) await notify(uid, uid, "badge", { badge: b });
  return fresh;
}

// Adds author card, like count, whether I liked it, and comment count to each review.
async function enrich(revs: any[], meUid?: string) {
  return (await Promise.all(revs.map(async r => {
    if (!r) return null;
    const [user, likes, comments] = await Promise.all([profileCached(r.uid), keys(`likes/${r.dramaId}/${r.uid}/`), keys(`comments/${r.dramaId}/${r.uid}/`)]);
    if (!user) return null;
    return { ...r, user: card(user), likes: likes.length, liked: !!meUid && likes.some(k => k.endsWith(`/${meUid}`)), comments: comments.length };
  }))).filter(Boolean);
}

async function readBody(req: Request) { try { return await req.json(); } catch { return {}; } }

export default async (req: Request, _context: Context) => {
  cache.clear();
  const url = new URL(req.url);
  const parts = url.pathname.replace(/^\/api\/?/, "").split("/").filter(Boolean).map(decodeURIComponent);
  const method = req.method;
  const write = method !== "GET" && method !== "HEAD";
  try { if (write) verifyRequestOrigin(req); } catch { return err(403, "Request blocked: wrong origin."); }

  let meCache: Profile | null | undefined;
  const authed = async () => {
    if (meCache !== undefined) return meCache;
    const u = await getUser();
    meCache = u ? ((await loadProfile(u.id)) || (await newProfile({ id: u.id, email: u.email, name: u.name }))) : null;
    return meCache;
  };
  const [a, b, c, d] = parts;

  // Profiles, reviews and activity are for members only; the catalog itself is public (static files).
  const MEMBERS_ONLY = new Set(["feed", "comments", "u", "members", "media", "activity"]);
  if (method === "GET" && MEMBERS_ONLY.has(a) && !(await authed())) return err(401, "Create a free profile to see the community.");

  // ---------- me ----------
  if (a === "me" && !b && method === "GET") {
    const me = await authed(); if (!me) return err(401, "Log in to see your profile.");
    const [following, notes] = await Promise.all([keys(`follows/${me.uid}/`), keys(`notes/${me.uid}/`)]);
    const seen = await seenKey(me.uid);
    return json({ ...me, following: following.map(k => k.split("/")[2]), unread: notes.filter(k => !seen || k.split("/")[2] < seen).length });
  }
  if (a === "me" && !b && method === "PUT") {
    const me = await authed(); if (!me) return err(401, "Log in to edit your profile.");
    const body = await readBody(req);
    if (typeof body.name === "string") me.name = body.name.trim().slice(0, 40) || me.handle;
    if (typeof body.bio === "string") me.bio = body.bio.trim().slice(0, 280);
    if (Array.isArray(body.favorites)) me.favorites = [...new Set(body.favorites.map(String))].slice(0, MAX_FAVORITES) as string[];
    for (const k of ["avatar", "banner"] as const) if (typeof body[k] === "string") {
      if (body[k] === "") delete me[k];
      else if (PRESET_RE.test(body[k])) me[k] = body[k];
      else return err(400, "Pick one of the illustrations or upload your own image.");
    }
    if (typeof body.handle === "string" && body.handle !== me.handle) {
      const h = body.handle.toLowerCase().trim();
      if (!HANDLE_RE.test(h)) return err(400, "Usernames use 3–20 letters, numbers or underscores.");
      const { modified } = await S().set(`handles/${h}`, me.uid, { onlyIfNew: true });
      if (!modified) return err(409, `@${h} is taken. Try another username.`);
      await S().delete(`handles/${me.handle}`);
      me.handle = h;
    }
    await saveProfile(me);
    return json(me);
  }
  if (a === "me" && b === "badges" && method === "POST") {
    const me = await authed(); if (!me) return err(401, "Log in first.");
    const body = await readBody(req);
    return json({ fresh: await awardBadges(me.uid, Array.isArray(body.earned) ? body.earned.map(String).slice(0, 20) : []) });
  }
  if (a === "push" && b === "key" && method === "GET") return json({ key: (await vapid()).publicKey });
  if (a === "push" && b === "subscribe" && (method === "POST" || method === "DELETE")) {
    const me = await authed(); if (!me) return err(401, "Log in to turn on notifications.");
    const sub = await readBody(req);
    if (typeof sub?.endpoint !== "string" || !/^https:\/\//.test(sub.endpoint)) return err(400, "Invalid subscription.");
    if (method === "DELETE") { await S().delete(subKey(me.uid, sub.endpoint)); return json({ ok: true }); }
    if (!sub.keys?.p256dh || !sub.keys?.auth) return err(400, "Invalid subscription.");
    await S().setJSON(subKey(me.uid, sub.endpoint), { endpoint: sub.endpoint, keys: { p256dh: String(sub.keys.p256dh), auth: String(sub.keys.auth) } });
    return json({ ok: true });
  }
  if (a === "me" && b === "image" && method === "POST") {
    if (c !== "avatar" && c !== "banner") return err(400, "Unknown image type.");
    const me = await authed(); if (!me) return err(401, "Log in to change your photo.");
    const type = req.headers.get("content-type") || "";
    if (!/^image\/(jpeg|png|webp)$/.test(type)) return err(415, "Use a JPG, PNG or WebP image.");
    const buf = await req.arrayBuffer();
    if (buf.byteLength > 3 * 1024 * 1024) return err(413, "That image is over 3 MB.");
    await S().set(`media/${me.uid}/${c}`, buf, { metadata: { type } });
    me[c] = `/api/media/${me.uid}/${c}?v=${Date.now()}`;
    await saveProfile(me);
    return json(me);
  }
  if (a === "media" && b && c && method === "GET") {
    const entry = await S().getWithMetadata(`media/${b}/${c}`, { type: "arrayBuffer" });
    if (entry === null) return new Response("Not found", { status: 404 });
    return new Response(entry.data as ArrayBuffer, { headers: { "content-type": String(entry.metadata?.type || "image/jpeg"), "cache-control": "public, max-age=31536000, immutable" } });
  }

  // ---------- list, ratings, reviews ----------
  if (a === "list" && b && method === "PUT") {
    const me = await authed(); if (!me) return err(401, "Log in to save dramas to your list.");
    const id = b.slice(0, 40);
    const body = await readBody(req);
    const cur: Entry = me.list[id] || { at: Date.now() };
    const before = { status: cur.status, rating: cur.rating };
    if (body.status !== undefined) {
      if (body.status === "none") delete cur.status;
      else if (STATUSES.includes(body.status)) cur.status = body.status;
      else return err(400, "Unknown status.");
    }
    if (body.rating !== undefined) {
      const r = Number(body.rating);
      if (r === 0) delete cur.rating;
      else if (r >= 0.5 && r <= 5) cur.rating = Math.round(r * 2) / 2;
      else return err(400, "Ratings go from 0.5 to 5 stars.");
    }
    cur.at = Date.now();
    if (cur.status || cur.rating) me.list[id] = cur; else delete me.list[id];
    const rkey = `reviews/${id}/${me.uid}`;
    const old = await getJSON(rkey);
    if (typeof body.review === "string" || (old && body.rating !== undefined)) {
      const text = typeof body.review === "string" ? body.review.trim().slice(0, 2000) : old?.text || "";
      const spoiler = typeof body.spoiler === "boolean" ? body.spoiler : !!old?.spoiler;
      if (old?.feedKey) await S().delete(old.feedKey);
      if (text || cur.rating) {
        const feedKey = `feed/${inv()}-${me.uid}`;
        const rev = { uid: me.uid, dramaId: id, rating: cur.rating || null, text, spoiler, at: old?.at && old.text === text ? old.at : Date.now(), editedAt: Date.now(), feedKey };
        await S().setJSON(rkey, rev);
        if (text) await S().setJSON(feedKey, { uid: me.uid, dramaId: id });
      } else await S().delete(rkey);
    }
    await saveProfile(me);
    // Tell followers what changed (one note per kind of action per drama every 15 minutes).
    const after = await getJSON(rkey);
    const act = typeof body.review === "string" && after?.text && after.text !== old?.text ? "review"
      : cur.status && cur.status !== before.status ? cur.status
      : cur.rating && cur.rating !== before.rating ? "rated" : null;
    if (act) await tellFollowers(me, id, act, { rating: cur.rating || null, title: typeof body.title === "string" ? body.title.slice(0, 120) : "" });
    return json(me);
  }
  if (a === "reviews" && b && method === "GET") {
    const me = await authed();
    const revs = await Promise.all((await keys(`reviews/${b}/`)).slice(0, 200).map(k => getJSON(k)));
    if (!me) { // visitors only get the totals, never who wrote what
      const rated = revs.filter((r: any) => r?.rating);
      return json({ locked: true, count: revs.filter((r: any) => r?.text).length, rated: rated.length,
        avg: rated.length ? rated.reduce((s: number, r: any) => s + r.rating, 0) / rated.length : null });
    }
    return json((await enrich(revs, me?.uid)).sort((x: any, y: any) => (y.likes - x.likes) || (y.at - x.at)));
  }
  if (a === "feed" && method === "GET") {
    const me = await authed();
    const ks = (await keys("feed/")).sort().slice(0, 24);
    const ptrs = await Promise.all(ks.map(k => getJSON(k)));
    const revs = await Promise.all(ptrs.filter(Boolean).map((p: any) => getJSON(`reviews/${p.dramaId}/${p.uid}`)));
    return json(await enrich(revs.filter((r: any) => r?.text), me?.uid));
  }

  // ---------- likes & comments ----------
  if (a === "like" && b && c && (method === "POST" || method === "DELETE")) {
    const me = await authed(); if (!me) return err(401, "Log in to like reviews.");
    const review = await getJSON(`reviews/${b}/${c}`); if (!review) return err(404, "That review no longer exists.");
    const k = `likes/${b}/${c}/${me.uid}`;
    if (method === "POST") { const { modified } = await S().set(k, "1", { onlyIfNew: true }); if (modified) await notify(c, me.uid, "like", { dramaId: b }); }
    else await S().delete(k);
    const likes = await keys(`likes/${b}/${c}/`);
    return json({ likes: likes.length, liked: method === "POST" });
  }
  if (a === "comments" && b && c && method === "GET") {
    const cs = await Promise.all((await keys(`comments/${b}/${c}/`)).sort().slice(0, 200).map(async k => {
      const cm = await getJSON(k); return cm && { ...cm, key: k.split("/").pop(), user: card(await profileCached(cm.uid)) };
    }));
    return json(cs.filter((x: any) => x?.user));
  }
  if (a === "comments" && b && c && method === "POST") {
    const me = await authed(); if (!me) return err(401, "Log in to comment.");
    const review = await getJSON(`reviews/${b}/${c}`); if (!review) return err(404, "That review no longer exists.");
    const text = String((await readBody(req)).text || "").trim().slice(0, 600);
    if (!text) return err(400, "Write something first.");
    const key = `${String(Date.now()).padStart(13, "0")}-${me.uid.slice(0, 8)}`;
    await S().setJSON(`comments/${b}/${c}/${key}`, { uid: me.uid, text, at: Date.now() });
    await notify(c, me.uid, "comment", { dramaId: b, text: text.slice(0, 80) });
    return json({ key, uid: me.uid, text, at: Date.now(), user: card(me) });
  }
  if (a === "comments" && b && c && d && method === "DELETE") {
    const me = await authed(); if (!me) return err(401, "Log in first.");
    const k = `comments/${b}/${c}/${d}`; const cm = await getJSON(k);
    if (!cm) return json({ ok: true });
    if (cm.uid !== me.uid && c !== me.uid) return err(403, "You can only delete your own comments, or comments on your review.");
    await S().delete(k);
    return json({ ok: true });
  }

  // ---------- follows ----------
  if (a === "follow" && b && (method === "POST" || method === "DELETE")) {
    const me = await authed(); if (!me) return err(401, "Log in to follow people.");
    const them = await uidForHandle(b.toLowerCase()); if (!them) return err(404, "We couldn't find that profile.");
    if (them === me.uid) return err(400, "You can't follow yourself.");
    if (method === "POST") {
      const { modified } = await S().set(`follows/${me.uid}/${them}`, "1", { onlyIfNew: true });
      await S().set(`followers/${them}/${me.uid}`, "1");
      if (modified) {
        await notify(them, me.uid, "follow");
        if ((await keys(`followers/${them}/`)).length >= 10 && (await getJSON(`badges/${them}`))) await awardBadges(them, ["fan-fav"]);
      }
    } else { await S().delete(`follows/${me.uid}/${them}`); await S().delete(`followers/${them}/${me.uid}`); }
    return json({ following: method === "POST", followers: (await keys(`followers/${them}/`)).length });
  }
  if (a === "u" && b && (c === "followers" || c === "following") && method === "GET") {
    const uid = await uidForHandle(b.toLowerCase()); if (!uid) return err(404, "We couldn't find that profile.");
    const ids = (await keys(`${c === "followers" ? "followers" : "follows"}/${uid}/`)).map(k => k.split("/")[2]);
    return json((await Promise.all(ids.slice(0, 500).map(profileCached))).filter(Boolean).map(p => ({ ...card(p), bio: p!.bio })));
  }

  // ---------- activity & notifications ----------
  if (a === "activity" && method === "GET") {
    const me = await authed(); if (!me) return err(401, "Log in to see your friends' activity.");
    const ids = (await keys(`follows/${me.uid}/`)).map(k => k.split("/")[2]);
    const items: any[] = [];
    for (const p of (await Promise.all(ids.slice(0, 200).map(profileCached))).filter(Boolean) as Profile[])
      for (const [dramaId, e] of Object.entries(p.list)) items.push({ user: card(p), dramaId, status: e.status || null, rating: e.rating || null, at: e.at });
    items.sort((x, y) => y.at - x.at);
    const top = items.slice(0, 40);
    const withText = await Promise.all(top.map(async it => { const r = await getJSON(`reviews/${it.dramaId}/${it.user.uid}`); return { ...it, text: r?.text || "" }; }));
    return json(withText);
  }
  if (a === "notifications" && method === "GET") {
    const me = await authed(); if (!me) return err(401, "Log in to see notifications.");
    const ks = (await keys(`notes/${me.uid}/`)).sort().slice(0, 30);
    const seen = await seenKey(me.uid);
    const ns = await Promise.all(ks.map(async k => { const n = await getJSON(k); const key = k.split("/")[2]; return n && { ...n, unread: !seen || key < seen, user: card(await profileCached(n.from)) }; }));
    const newest = ks[0]?.split("/")[2];
    if (newest && newest !== seen) await S().set(`seen/${me.uid}`, newest);
    return json(ns.filter((n: any) => n?.user));
  }

  // ---------- profiles & members ----------
  if (a === "u" && b && !c && method === "GET") {
    const uid = await uidForHandle(b.toLowerCase());
    const p = uid && (await loadProfile(uid));
    if (!p) return err(404, "We couldn't find that profile.");
    const me = await authed();
    const reviewKeys = (await keys("reviews/")).filter(k => k.endsWith(`/${p.uid}`)).slice(0, 200);
    const [reviews, followers, following] = await Promise.all([
      enrich(await Promise.all(reviewKeys.map(k => getJSON(k))), me?.uid),
      keys(`followers/${p.uid}/`), keys(`follows/${p.uid}/`)
    ]);
    return json({ ...p, reviews, followers: followers.length, following: following.length, isFollowing: !!me && followers.some(k => k.endsWith(`/${me.uid}`)), followsYou: !!me && following.some(k => k.endsWith(`/${me.uid}`)) });
  }
  if (a === "members" && method === "GET") {
    const me = await authed();
    await syncMembers();
    const myFollows = me ? new Set((await keys(`follows/${me.uid}/`)).map(k => k.split("/")[2])) : new Set();
    const ps = (await Promise.all((await keys("profiles/")).slice(0, 500).map(k => getJSON<Profile>(k)))).filter(Boolean) as Profile[];
    const counts = await Promise.all(ps.map(p => keys(`followers/${p.uid}/`)));
    return json(ps.map((p, i) => ({
      ...card(p), bio: p.bio, banner: p.banner || null, favorites: p.favorites.slice(0, 6), followers: counts[i].length, isFollowing: myFollows.has(p.uid),
      finished: Object.values(p.list).filter(e => e.status === "done").length,
      ratings: Object.values(p.list).filter(e => e.rating).length, createdAt: p.createdAt
    })).sort((x, y) => y.followers - x.followers || y.createdAt - x.createdAt));
  }

  return err(404, "Unknown API route.");
};

export const config: Config = { path: "/api/*" };
