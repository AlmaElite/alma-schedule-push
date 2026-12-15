// scripts/dispatch.ts
import { FieldValue, Timestamp } from "firebase-admin/firestore";

// src/lib/format.ts
var TZ = "Asia/Jerusalem";
var WEEKDAY_INDEX = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6
};
function jerusalemNow(date = /* @__PURE__ */ new Date()) {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: TZ,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short"
  });
  const parts = Object.fromEntries(fmt.formatToParts(date).map((part) => [part.type, part.value]));
  let hour = Number(parts.hour);
  const minute = Number(parts.minute);
  if (hour === 24) hour = 0;
  return {
    iso: `${parts.year}-${parts.month}-${parts.day}`,
    minutes: hour * 60 + minute,
    weekday: WEEKDAY_INDEX[parts.weekday] ?? 0,
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day)
  };
}
function addDays(iso, days) {
  const [y, m, d] = iso.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(dt.getUTCDate()).padStart(2, "0");
  return `${yy}-${mm}-${dd}`;
}
function weekdayOf(iso) {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}
function weekStartSunday(iso) {
  return addDays(iso, -weekdayOf(iso));
}
function zonedToUtc(iso, minutes) {
  const [y, m, d] = iso.split("-").map(Number);
  const hour = Math.floor(minutes / 60);
  const minute = minutes % 60;
  let guess = new Date(Date.UTC(y, m - 1, d, hour, minute));
  for (let i = 0; i < 4; i += 1) {
    const got = jerusalemNow(guess);
    const gotAsUtc = Date.UTC(got.year, got.month - 1, got.day, Math.floor(got.minutes / 60), got.minutes % 60);
    const want = Date.UTC(y, m - 1, d, hour, minute);
    const diff = want - gotAsUtc;
    if (diff === 0) break;
    guess = new Date(guess.getTime() + diff);
  }
  return guess;
}
function shortDate(iso) {
  const [, m, d] = iso.split("-");
  return `${d}.${m}`;
}
function fullDate(iso) {
  const [y, m, d] = iso.split("-");
  return `${d}.${m}.${y}`;
}
function ltr(value) {
  return `\u2066${value}\u2069`;
}
function weekLabel(weekStart) {
  const end = addDays(weekStart, 6);
  const sameMonth = weekStart.slice(0, 7) === end.slice(0, 7);
  const text = sameMonth ? `${shortDate(weekStart)}\u2013${fullDate(end)}` : `${fullDate(weekStart)}\u2013${fullDate(end)}`;
  return ltr(text);
}
function deadlineDate(weekStart, deadlineWeekday) {
  return addDays(weekStart, deadlineWeekday - 7);
}
function deadlineInstant(weekStart, deadlineWeekday, deadlineMinutes) {
  return zonedToUtc(deadlineDate(weekStart, deadlineWeekday), deadlineMinutes);
}

// scripts/admin.ts
import { applicationDefault, cert, getApps, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";
import { getMessaging } from "firebase-admin/messaging";
function initAdmin() {
  if (getApps().length > 0) return;
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (raw) {
    initializeApp({ credential: cert(JSON.parse(raw)) });
    return;
  }
  if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
    initializeApp({ credential: applicationDefault() });
    return;
  }
  throw new Error("Set FIREBASE_SERVICE_ACCOUNT to the service-account JSON, or GOOGLE_APPLICATION_CREDENTIALS to its file path.");
}
function adminDb() {
  initAdmin();
  return getFirestore();
}
function adminMessaging() {
  initAdmin();
  return getMessaging();
}

// scripts/dispatch.ts
var WINDOW_MS = 20 * 60 * 1e3;
var CLAIM_MS = 10 * 60 * 1e3;
async function main() {
  initAdmin();
  const db = adminDb();
  const settings = await loadSettings(db);
  await ensureCalendars(db, settings);
  const queued = await queueDueReminders(db, settings);
  const sent = await processOutbox(db, settings);
  console.log(`Queued ${queued} reminder(s). Processed ${sent} outbox item(s).`);
}
async function loadSettings(db) {
  const snap = await db.collection("settings").doc("schedule").get();
  const data = snap.data() ?? {};
  return {
    deadlineWeekday: Number(data.deadlineWeekday ?? 4),
    deadlineMinutes: Number(data.deadlineMinutes ?? 18 * 60),
    appPublicUrl: String(data.appPublicUrl ?? "").replace(/\/$/, "")
  };
}
async function ensureCalendars(db, settings) {
  let start = weekStartSunday(jerusalemNow().iso);
  for (let i = 0; i < 5; i += 1) {
    const ref = db.collection("calendars").doc(start);
    const snap = await ref.get();
    if (!snap.exists) {
      await ref.set({
        deadlineAt: Timestamp.fromDate(deadlineInstant(start, settings.deadlineWeekday, settings.deadlineMinutes)),
        locked: false
      });
    }
    start = addDays(start, 7);
  }
}
async function queueDueReminders(db, settings) {
  const now = /* @__PURE__ */ new Date();
  const reminders = await db.collection("reminders").get();
  let start = weekStartSunday(jerusalemNow(now).iso);
  const weeks = [0, 1, 2, 3].map((index) => addDays(start, index * 7));
  let queued = 0;
  for (const weekStart of weeks) {
    const deadline = deadlineInstant(weekStart, settings.deadlineWeekday, settings.deadlineMinutes);
    for (const reminder of reminders.docs) {
      const data = reminder.data();
      if (data.enabled === false) continue;
      const when = reminderInstant(data, weekStart, deadline);
      if (!when) continue;
      const delta = now.getTime() - when.getTime();
      if (delta < 0 || delta > WINDOW_MS) continue;
      const slotKey = when.toISOString().slice(0, 16);
      const dispatchId = `${reminder.id}_${weekStart}_${slotKey}`.replace(/[:.]/g, "-");
      try {
        await db.collection("dispatches").doc(dispatchId).create({
          reminderId: reminder.id,
          weekStart,
          slotKey,
          createdAt: FieldValue.serverTimestamp()
        });
      } catch {
        continue;
      }
      await db.collection("outbox").add({
        status: "pending",
        type: "reminder",
        weekStart,
        title: "\u05EA\u05D6\u05DB\u05D5\u05E8\u05EA \u05DE\u05E2\u05DC\u05DE\u05D4",
        body: "\u05EA\u05D6\u05DB\u05D5\u05E8\u05EA \u05DC\u05DE\u05D9 \u05E9\u05D8\u05E8\u05DD \u05D4\u05D2\u05D9\u05E9 \u05D1\u05E7\u05E9\u05D5\u05EA \u05DC\u05DE\u05E9\u05DE\u05E8\u05D5\u05EA.",
        url: `/availability?week=${weekStart}`,
        userId: "",
        reminderId: reminder.id,
        createdAt: FieldValue.serverTimestamp()
      });
      queued += 1;
    }
  }
  return queued;
}
function reminderInstant(data, weekStart, deadline) {
  if (data.kind === "before_deadline" && data.offsetMin != null) {
    return new Date(deadline.getTime() - Number(data.offsetMin) * 60 * 1e3);
  }
  if (data.kind === "absolute" && data.weekday != null && data.timeMin != null) {
    return zonedToUtc(addDays(weekStart, Number(data.weekday) - 7), Number(data.timeMin));
  }
  return null;
}
async function processOutbox(db, settings) {
  const pending = await db.collection("outbox").where("status", "==", "pending").get();
  const stale = await db.collection("outbox").where("status", "==", "sending").get();
  let count = 0;
  for (const doc of [...pending.docs, ...stale.docs]) {
    const claimed = await claim(db, doc.ref);
    if (!claimed) continue;
    await deliverOutbox(db, doc.id, claimed, settings);
    await doc.ref.update({ status: "sent", sentAt: FieldValue.serverTimestamp() });
    count += 1;
  }
  return count;
}
async function claim(db, ref) {
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return null;
    const data = snap.data() ?? {};
    const claimedAt = data.claimedAt?.toDate?.();
    const stale = data.status === "sending" && (!claimedAt || Date.now() - claimedAt.getTime() > CLAIM_MS);
    if (data.status !== "pending" && !stale) return null;
    tx.update(ref, { status: "sending", claimedAt: FieldValue.serverTimestamp() });
    return data;
  });
}
async function deliverOutbox(db, outboxId, data, settings) {
  const type = String(data.type ?? "");
  const weekStart = String(data.weekStart ?? "");
  const people = await loadPeople(db);
  let recipients = [];
  if (type === "publish") recipients = people.filter((person) => person.status === "active");
  else if (type === "approval") recipients = people.filter((person) => person.id === data.userId && person.status === "active");
  else if (type === "reminder") recipients = await missingSubmitters(db, people, weekStart);
  const source = data.reminderId ? `scheduled:${data.reminderId}` : type === "reminder" ? "manual" : type;
  const path = String(data.url ?? "/");
  const url = settings.appPublicUrl && path.startsWith("/") ? `${settings.appPublicUrl}${path}` : path;
  for (const person of recipients) {
    const deliveryId = `${outboxId}_${person.id}`;
    try {
      await db.collection("deliveries").doc(deliveryId).create({ at: FieldValue.serverTimestamp() });
    } catch {
      continue;
    }
    const body = messageBody(type, person.name, weekStart, url, String(data.body ?? ""));
    const title = String(data.title || "\u05E2\u05DC\u05DE\u05D4");
    const status = await pushOrBanner(db, person, title, body, path);
    await db.collection("messageLog").add({
      kind: type,
      body,
      status,
      source,
      createdAt: FieldValue.serverTimestamp(),
      userId: person.id,
      phone: person.phone
    });
  }
}
function messageBody(type, name, weekStart, url, fallback) {
  if (type === "reminder" && weekStart) {
    return `\u05E9\u05DC\u05D5\u05DD ${name}, \u05EA\u05D6\u05DB\u05D5\u05E8\u05EA \u05DE\u05E2\u05DC\u05DE\u05D4: \u05E2\u05D5\u05D3 \u05DC\u05D0 \u05D4\u05D2\u05E9\u05EA \u05D0\u05EA \u05D1\u05E7\u05E9\u05D5\u05EA \u05D4\u05DE\u05E9\u05DE\u05E8\u05D5\u05EA \u05DC\u05E9\u05D1\u05D5\u05E2 ${weekLabel(weekStart)}. \u05DC\u05D4\u05D2\u05E9\u05D4: ${url}`;
  }
  if (type === "publish" && weekStart) return `\u05D4\u05E1\u05D9\u05D3\u05D5\u05E8 \u05DC\u05E9\u05D1\u05D5\u05E2 ${weekLabel(weekStart)} \u05E4\u05D5\u05E8\u05E1\u05DD.`;
  if (type === "approval") return `\u05E9\u05DC\u05D5\u05DD ${name}, \u05D0\u05D5\u05E9\u05E8\u05EA \u05DC\u05E2\u05D1\u05D5\u05D3\u05D4 \u05D1\u05E2\u05DC\u05DE\u05D4. \u05D0\u05E4\u05E9\u05E8 \u05DC\u05D4\u05EA\u05D7\u05D1\u05E8 \u05E2\u05DD \u05DE\u05E1\u05E4\u05E8 \u05D4\u05D8\u05DC\u05E4\u05D5\u05DF \u05D5\u05D4\u05E7\u05D5\u05D3 \u05D4\u05D0\u05D9\u05E9\u05D9.`;
  return fallback;
}
async function missingSubmitters(db, people, weekStart) {
  const active = people.filter((person) => person.status === "active" && person.access !== "admin");
  if (!weekStart) return active;
  const subs = await db.collection("weeks").doc(weekStart).collection("submissions").get();
  const submitted = new Set(subs.docs.filter((item) => item.data().submittedAt).map((item) => item.id));
  return active.filter((person) => !submitted.has(person.id));
}
async function loadPeople(db) {
  const snap = await db.collection("users").get();
  return snap.docs.map((item) => ({
    id: item.id,
    name: String(item.data().name ?? ""),
    phone: String(item.data().phone ?? ""),
    status: String(item.data().status ?? ""),
    access: String(item.data().access ?? "")
  }));
}
async function pushOrBanner(db, person, title, body, href) {
  const tokenDoc = await db.collection("fcmTokens").doc(person.id).get();
  const tokens = Array.isArray(tokenDoc.data()?.tokens) ? tokenDoc.data()?.tokens : [];
  if (tokens.length === 0) {
    await db.collection("users").doc(person.id).collection("banners").add({
      body,
      href,
      seen: false,
      createdAt: FieldValue.serverTimestamp()
    });
    return "banner";
  }
  try {
    const result = await adminMessaging().sendEachForMulticast({
      tokens,
      notification: { title, body },
      data: { url: href },
      webpush: {
        ...href.startsWith("https://") ? { fcmOptions: { link: href } } : {},
        notification: { title, body, dir: "rtl", lang: "he" }
      }
    });
    const kept = [];
    result.responses.forEach((response, index) => {
      const code = response.error?.code ?? "";
      if (response.success) kept.push(tokens[index]);
      else if (!code.includes("registration-token-not-registered") && !code.includes("invalid-registration-token")) kept.push(tokens[index]);
    });
    if (kept.length !== tokens.length) await tokenDoc.ref.set({ tokens: kept, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    if (result.successCount > 0) return "sent";
    await db.collection("users").doc(person.id).collection("banners").add({
      body,
      href,
      seen: false,
      createdAt: FieldValue.serverTimestamp()
    });
    return "failed";
  } catch {
    await db.collection("users").doc(person.id).collection("banners").add({
      body,
      href,
      seen: false,
      createdAt: FieldValue.serverTimestamp()
    });
    return "failed";
  }
}
main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
