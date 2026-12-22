// 김비서 아침 브리핑 + 비비 알림 (Supabase Edge Function: kbs-brief)
// - pg_cron이 10분마다 호출(x-cron-secret) → 알림 시각(hour, 한국 시간)이 지금인 기기에 오늘 브리핑 푸시(하루 1번)
// - v11 비비 알림(06 SQL 후): 시간 있는 일정 remind_min분 전 · 기념일 전날 20시/당일 12시(nudge) · eve_hour시에 내일 일정. 중복은 kbs_sent(endpoint,k)로 막음
// - 앱의 [테스트 알림](로그인 토큰) → 그 사람 기기에 바로 한 번 보냄
// 비밀값: VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, CRON_SECRET  (SUPABASE_URL·SERVICE_ROLE_KEY는 자동)
// 함수 설정에서 Verify JWT 끔 — 크론 호출에는 로그인 토큰이 없음(대신 CRON_SECRET 확인, 테스트는 함수가 직접 토큰 확인)
import webpush from "npm:web-push@3.6.7";
import { createClient } from "npm:@supabase/supabase-js@2.117.2";
import KoreanLunarCalendar from "npm:korean-lunar-calendar@0.4.0";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const LUNAR = new KoreanLunarCalendar();
// 비밀값은 앞뒤 빈칸·줄바꿈을 지우고 씀(붙여넣기 실수 대비). 문제가 있으면 함수가 죽지 않고 원인을 돌려줌
const env = (k: string) => (Deno.env.get(k) ?? "").trim();
let vapidError = "";
try {
  if (!env("VAPID_PUBLIC_KEY") || !env("VAPID_PRIVATE_KEY")) throw new Error("VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY 비밀값이 없어요");
  webpush.setVapidDetails("https://cocodss7-cell.github.io/kimbiseo/", env("VAPID_PUBLIC_KEY"), env("VAPID_PRIVATE_KEY"));
} catch (e) { vapidError = "VAPID 키 오류: " + String((e as Error).message ?? e); }

// ---------- 한국 날짜 (UTC 자정 Date 하나 = 한국 날짜 하루) ----------
const DOW = ["일", "월", "화", "수", "목", "금", "토"];
const DAY = 86400000;
function kstToday(): Date { const k = new Date(Date.now() + 9 * 3600000); return new Date(Date.UTC(k.getUTCFullYear(), k.getUTCMonth(), k.getUTCDate())); }
function kstHour(): number { return new Date(Date.now() + 9 * 3600000).getUTCHours(); }
function kstMinOfDay(): number { const k = new Date(Date.now() + 9 * 3600000); return k.getUTCHours() * 60 + k.getUTCMinutes(); }
const ymd = (d: Date) => d.toISOString().slice(0, 10);
const parts = (s: string) => { const [y, m, d] = String(s).split("-").map(Number); return { y, m, d }; };
const utc = (y: number, m: number, d: number) => new Date(Date.UTC(y, m - 1, d));
const diff = (a: Date, b: Date) => Math.round((b.getTime() - a.getTime()) / DAY);
const md = (d: Date) => `${d.getUTCMonth() + 1}월 ${d.getUTCDate()}일 (${DOW[d.getUTCDay()]})`;
function lunarToSolar(y: number, m: number, d: number): Date | null {
  let ok = LUNAR.setLunarDate(y, m, d, false);
  if (!ok && d === 30) ok = LUNAR.setLunarDate(y, m, 29, false);
  if (!ok) return null;
  const c = LUNAR.getSolarCalendar();
  return utc(c.year, c.month, c.day);
}

type Item = { id: string; type: string; date?: string | null; dateEnd?: string | null; time?: string | null; title?: string; text?: string; done?: boolean; kind?: string; lunar?: boolean; noYear?: boolean; repeat?: string | null };

// 앱(ddayInfo·yearlyNext)과 같은 계산: 다가오는 기념일까지 남은 날
function ddayNext(x: Item, today: Date): { left: number; label: string } | null {
  if (!x.date) return null;
  const b = parts(x.date);
  if (x.kind === "yearly") {
    let nx: Date | null = null;
    if (x.lunar) {
      for (let y = today.getUTCFullYear() - 1; y <= today.getUTCFullYear() + 1 && !nx; y++) {
        const s = lunarToSolar(y, b.m, b.d);
        if (s && s >= today) nx = s;
      }
    } else {
      nx = utc(today.getUTCFullYear(), b.m, b.d);
      if (nx < today) nx = utc(today.getUTCFullYear() + 1, b.m, b.d);
    }
    if (!nx) return null;
    return { left: diff(today, nx), label: x.title ?? "" };
  }
  const base = utc(b.y, b.m, b.d);
  if (x.kind === "since") {
    const n = diff(base, today) + 1;
    if (n < 1) return { left: 1 - n, label: `${x.title} 시작` };
    const n100 = n % 100 === 0 ? n : Math.ceil(n / 100) * 100;
    const c: { left: number; label: string }[] = [{ left: n100 - n, label: `${x.title} ${n100}일` }];
    let yr = today.getUTCFullYear() - b.y;
    let ann = utc(b.y + yr, b.m, b.d);
    if (ann < today) ann = utc(b.y + (++yr), b.m, b.d);
    if (yr >= 1) c.push({ left: diff(today, ann), label: `${x.title} ${yr}주년` });
    return c.sort((p, q) => p.left - q.left)[0];
  }
  const left = diff(today, base);
  return left >= 0 ? { left, label: x.title ?? "" } : null;
}
// 알려 줄 날: 1주 전부터 매일, 그리고 2주·30일 전
const remind = (left: number) => left <= 7 || left === 14 || left === 30;

// ---------- v11.1 원주 날씨 (Open-Meteo, 키 없음) — 아침 브리핑 첫 줄, 월요일은 이번 주 요약 ----------
const WX_NAME = (c: number) => c === 0 ? "맑음" : c <= 2 ? "구름 조금" : c === 3 ? "흐림" : c === 45 || c === 48 ? "안개"
  : c >= 51 && c <= 57 ? "이슬비" : (c >= 61 && c <= 67) || (c >= 80 && c <= 82) ? "비" : (c >= 71 && c <= 77) || c === 85 || c === 86 ? "눈" : c >= 95 ? "천둥번개" : "흐림";
const PM = (v: number | null) => v == null ? "" : v <= 30 ? "좋음" : v <= 80 ? "보통" : v <= 150 ? "나쁨" : "매우 나쁨";
let wxCache: { at: number; lines: { today: string; week: string } } | null = null;
async function wxLines(today: Date): Promise<{ today: string; week: string }> {
  if (wxCache && Date.now() - wxCache.at < 20 * 60000) return wxCache.lines;
  const empty = { today: "", week: "" };
  try {
    const q = "latitude=37.342&longitude=127.920&timezone=Asia%2FSeoul";
    const sig = AbortSignal.timeout(6000);
    const [f, a] = await Promise.all([
      fetch(`https://api.open-meteo.com/v1/forecast?${q}&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max&forecast_days=7`, { signal: sig }).then((r) => r.json()),
      fetch(`https://air-quality-api.open-meteo.com/v1/air-quality?${q}&hourly=pm10&forecast_days=1`, { signal: sig }).then((r) => r.json()).catch(() => null),
    ]);
    const d = f?.daily; if (!d) return empty;
    let pm: number | null = null;
    (a?.hourly?.time ?? []).forEach((t: string, i: number) => { const h = +t.slice(11, 13), v = a.hourly.pm10[i]; if (h >= 9 && h <= 18 && v != null) pm = Math.max(pm ?? 0, v); });
    const r = Math.round, pop0 = d.precipitation_probability_max[0];
    let t = `원주 ${WX_NAME(d.weather_code[0])} ${r(d.temperature_2m_min[0])}°/${r(d.temperature_2m_max[0])}°`;
    if (pop0 != null && pop0 >= 30) t += ` · 비/눈 ${pop0}%`;
    if (pm != null) t += ` · 미세먼지 ${PM(r(pm))}`;
    if (pop0 >= 60) t += " · 우산 챙기세요";
    let week = "";
    if (today.getUTCDay() === 1) {
      const lo = r(Math.min(...d.temperature_2m_min)), hi = r(Math.max(...d.temperature_2m_max));
      const wet = d.time.map((s: string, i: number) => ({ s, i })).filter((o: { i: number }) => (d.precipitation_probability_max[o.i] ?? 0) >= 60 || ["비", "눈", "이슬비", "천둥번개"].includes(WX_NAME(d.weather_code[o.i])))
        .map((o: { s: string; i: number }) => DOW[new Date(o.s + "T00:00:00Z").getUTCDay()] + " " + WX_NAME(d.weather_code[o.i]));
      week = `이번 주 ${lo}°~${hi}°` + (wet.length ? ` · ${wet.join(", ")}` : " · 비/눈 소식 없음");
    }
    wxCache = { at: Date.now(), lines: { today: t, week } };
    return wxCache.lines;
  } catch (_) { return empty; }
}

function brief(items: Item[], today: Date, wx: { today: string; week: string } = { today: "", week: "" }) {
  const t = ymd(today), tm = ymd(new Date(today.getTime() + DAY));
  // 매월 반복 일정(앱 monthlyHits와 같은 규칙: 시작일 이후 매달 같은 날, 그날이 없으면 말일)
  const monthly = (x: Item, d: string) => {
    if (x.repeat !== "monthly" || !x.date || d < x.date) return false;
    const b = parts(x.date), p = parts(d);
    return p.d === Math.min(b.d, new Date(Date.UTC(p.y, p.m, 0)).getUTCDate());
  };
  const evLine = (d: string) => items.filter((x) => x.type === "event" && (x.date === d || monthly(x, d)))
    .sort((a, b) => (a.time ?? "99").localeCompare(b.time ?? "99"))
    .map((x) => (x.time ? x.time + " " : "") + (x.title ?? ""));
  const today_ = evLine(t), tomorrow = evLine(tm);
  const memo = items.filter((x) => x.type === "memo" && x.date === t && !x.done).map((x) => String(x.text ?? "").split("\n")[0]);
  const dd = items.filter((x) => x.type === "dday").map((x) => ddayNext(x, today)).filter((o): o is { left: number; label: string } => !!o && remind(o.left))
    .sort((a, b) => a.left - b.left).map((o) => o.label + (o.left === 0 ? " 오늘!" : ` D-${o.left}`));
  const lines = [
    ...(wx.today ? ["날씨 · " + wx.today] : []),
    ...(wx.week ? ["주간 · " + wx.week] : []),
    "오늘 · " + (today_.length ? today_.join(" · ") : "일정 없음"),
    ...(tomorrow.length ? ["내일 · " + tomorrow.join(" · ")] : []),
    ...(memo.length ? ["메모 · " + memo.join(" · ")] : []),
    ...(dd.length ? ["기념일 · " + dd.join(" · ")] : []),
  ];
  let body = lines.join("\n");
  if (body.length > 360) body = body.slice(0, 357) + "…";
  return { title: `좋은 아침이에요 · ${md(today)}`, body, url: "./", tag: "kbs-brief-" + t };
}

// ---------- v11 비비 알림 ----------
const BB = "비비";
const ieyo = (w: string) => { const s = String(w).trim(), c = s.charCodeAt(s.length - 1); if (c >= 0xac00 && c <= 0xd7a3) return s + ((c - 0xac00) % 28 ? "이에요" : "예요"); return s + (/[2459]$/.test(s) ? "예요" : "이에요"); };
const hm = (t: string) => { const [h, m] = String(t).split(":").map(Number); return h * 60 + (m || 0); };
const tLabel = (t: string) => { const [h, m] = t.split(":").map(Number); return (h < 12 ? "오전 " : "오후 ") + (h % 12 === 0 ? 12 : h % 12) + "시" + (m ? " " + m + "분" : ""); };
function eventsOn(items: Item[], d: string) {
  const monthly = (x: Item) => { if (x.repeat !== "monthly" || !x.date || d < x.date) return false; const b = parts(x.date), p = parts(d); return p.d === Math.min(b.d, new Date(Date.UTC(p.y, p.m, 0)).getUTCDate()); };
  return items.filter((x) => x.type === "event" && (x.date === d || (x.dateEnd && d > (x.date ?? "") && d <= x.dateEnd) || monthly(x)))
    .sort((a, b) => (a.time ?? "99").localeCompare(b.time ?? "99"));
}
type Sub = { endpoint: string; p256dh: string; auth: string; user_id: string; remind_min?: number | null; nudge?: boolean | null; eve_hour?: number | null };
type Msg = { k: string; title: string; body: string; tag: string };
// 이 기기에 지금 보낼 알림 후보 (중복 여부는 kbs_sent로 따로 확인)
function nudges(items: Item[], s: Sub, today: Date, nowM: number): Msg[] {
  const t = ymd(today), tm = ymd(new Date(today.getTime() + DAY)), out: Msg[] = [];
  const rm = s.remind_min ?? 60;
  if (rm > 0) {
    eventsOn(items, t).filter((x) => x.time && x.date === t || (x.time && x.repeat === "monthly")).forEach((x) => {
      const left = hm(x.time!) - nowM;
      if (left > 0 && left <= rm) out.push({
        k: `ev:${t}:${x.id}:${x.time}`, tag: "kbs-ev-" + x.id,
        title: `${BB} · ${left >= 60 ? Math.floor(left / 60) + "시간" + (left % 60 ? " " + (left % 60) + "분" : "") : left + "분"} 뒤 일정`,
        body: `${tLabel(x.time!)} ${x.title ?? ""}${left <= 30 ? " — 슬슬 준비하셔야 해요!" : " — 잊지 않으셨죠?"}`,
      });
    });
  }
  const H = Math.floor(nowM / 60);
  if (s.nudge !== false) {
    const dd = items.filter((x) => x.type === "dday").map((x) => ({ x, n: ddayNext(x, today) })).filter((o) => o.n);
    if (H >= 12) dd.filter((o) => o.n!.left === 0).forEach((o) => out.push({ k: `dd0:${t}:${o.x.id}`, tag: "kbs-dd-" + o.x.id, title: `${BB} · 오늘 기념일`, body: `오늘 ${ieyo(o.n!.label)}. 잊지 않으셨죠?` }));
    if (H >= 20) dd.filter((o) => o.n!.left === 1).forEach((o) => out.push({ k: `dd1:${t}:${o.x.id}`, tag: "kbs-dd-" + o.x.id, title: `${BB} · 내일 기념일`, body: `내일 ${ieyo(o.n!.label)}. ${/(생일|생신|기념일|주년)/.test(o.n!.label) ? "선물은 준비하셨어요?" : "미리 챙겨 두세요."}` }));
  }
  if (s.eve_hour != null && H >= s.eve_hour) {
    const te = eventsOn(items, tm);
    const line = te.map((x) => (x.time ? tLabel(x.time) + " " : "") + (x.title ?? "")).join(" · ");
    out.push({ k: `eve:${tm}`, tag: "kbs-eve", title: `${BB} · 내일 ${md(new Date(today.getTime() + DAY))}`, body: te.length ? `내일 일정 ${te.length}개 — ${line}`.slice(0, 300) : "내일은 일정이 없어요. 푹 쉬세요." });
  }
  return out;
}
async function pushOne(s: { endpoint: string; p256dh: string; auth: string }, payload: string): Promise<"ok" | "gone" | "fail"> {
  try { await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload, { TTL: 3600, urgency: "high" }); return "ok"; }
  catch (e) { const code = (e as { statusCode?: number }).statusCode; if (code === 404 || code === 410) { await sb.from("kbs_push").delete().eq("endpoint", s.endpoint); return "gone"; } return "fail"; }
}
async function runNudges(today: Date) {
  const { data: subs, error } = await sb.from("kbs_push").select("endpoint,p256dh,auth,user_id,remind_min,nudge,eve_hour");
  if (error) return { nudged: 0, note: "06 SQL 전: " + error.message };
  const nowM = kstMinOfDay(), cache = new Map<string, Item[]>();
  let nudged = 0;
  for (const s of (subs ?? []) as Sub[]) {
    if (!cache.has(s.user_id)) {
      const { data: rows } = await sb.from("kbs_items").select("data").eq("user_id", s.user_id).eq("deleted", false);
      cache.set(s.user_id, (rows ?? []).map((r) => r.data as Item));
    }
    const cand = nudges(cache.get(s.user_id)!, s, today, nowM);
    if (!cand.length) continue;
    // 처음 보내는 것만 남김(이미 보낸 키는 무시) — insert가 성공한 키만 보냄
    const { data: claimed, error: ce } = await sb.from("kbs_sent").upsert(cand.map((m) => ({ endpoint: s.endpoint, k: m.k })), { onConflict: "endpoint,k", ignoreDuplicates: true }).select("k");
    if (ce) continue;
    const ok = new Set((claimed ?? []).map((r) => r.k));
    for (const m of cand.filter((m) => ok.has(m.k))) {
      const r = await pushOne(s, JSON.stringify({ title: m.title, body: m.body, url: "./", tag: m.tag }));
      if (r === "ok") nudged++;
      if (r === "gone") break;
    }
  }
  if (nowM < 10) await sb.from("kbs_sent").delete().lt("at", new Date(Date.now() - 3 * DAY).toISOString()); // 오래된 기록 정리
  return { nudged };
}

async function sendTo(userId: string, subs: { endpoint: string; p256dh: string; auth: string }[], today: Date) {
  const { data: rows, error } = await sb.from("kbs_items").select("data").eq("user_id", userId).eq("deleted", false);
  if (error) throw error;
  const payload = JSON.stringify(brief((rows ?? []).map((r) => r.data as Item), today, await wxLines(today)));
  let sent = 0, gone = 0;
  for (const s of subs) {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload, { TTL: 6 * 3600, urgency: "normal" });
      sent++;
    } catch (e) {
      const code = (e as { statusCode?: number }).statusCode;
      if (code === 404 || code === 410) { await sb.from("kbs_push").delete().eq("endpoint", s.endpoint); gone++; }
    }
  }
  return { sent, gone };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "method" }, 405);
  const today = kstToday();
  if (vapidError) return json({ error: "vapid", message: vapidError }, 500);

  try {
    // 1) 매시 정각 예약 실행
    const secret = env("CRON_SECRET");
    if (secret && (req.headers.get("x-cron-secret") ?? "").trim() === secret) {
      const hour = kstHour();
      const { data: subs, error } = await sb.from("kbs_push").select("endpoint,p256dh,auth,user_id,last_sent").eq("hour", hour);
      if (error) throw error;
      const due = (subs ?? []).filter((s) => s.last_sent !== ymd(today));
      const byUser = new Map<string, typeof due>();
      due.forEach((s) => byUser.set(s.user_id, [...(byUser.get(s.user_id) ?? []), s]));
      let sent = 0, gone = 0;
      for (const [uid, list] of byUser) {
        const r = await sendTo(uid, list, today);
        sent += r.sent; gone += r.gone;
        await sb.from("kbs_push").update({ last_sent: ymd(today) }).in("endpoint", list.map((s) => s.endpoint));
      }
      const nd = await runNudges(today);
      return json({ ok: true, hour, sent, gone, ...nd });
    }

    // 2) 앱의 테스트 알림 (로그인 토큰)
    const auth = req.headers.get("Authorization") ?? "";
    if (!auth.startsWith("Bearer ")) return json({ error: "unauthorized" }, 401);
    const { data: u, error: ue } = await sb.auth.getUser(auth.slice(7));
    if (ue || !u.user) return json({ error: "unauthorized" }, 401);
    const { data: subs, error } = await sb.from("kbs_push").select("endpoint,p256dh,auth").eq("user_id", u.user.id);
    if (error) throw error;
    if (!subs?.length) return json({ ok: true, sent: 0, gone: 0, note: "no_subscription" });
    return json({ ok: true, ...(await sendTo(u.user.id, subs, today)) });
  } catch (e) {
    const m = e instanceof Error ? e.message : (e && typeof e === "object" ? [(e as Record<string, unknown>).code, (e as Record<string, unknown>).message].filter(Boolean).join(" ") || JSON.stringify(e) : String(e));
    return json({ error: "server", message: m }, 500);
  }
});
