// 김비서 AI 함수 (Supabase Edge Function: kbs-ai)
// - parse : 말한 문장 → 일정/메모/D-day/찾기 로 해석
// - search: 기억나는 말 → 비슷한 뜻의 일정·메모 찾기
// - stt   : 녹음(base64) → 글자 (OpenAI 받아쓰기, v11.3 고성능 인식)
// 비밀값: ANTHROPIC_API_KEY (필수), OWNER_EMAIL (선택 — 넣으면 그 이메일 로그인만 허용),
//         stt용 키 둘 중 하나: GROQ_API_KEY (무료 — Whisper large-v3, 우선 사용) 또는 OPENAI_API_KEY (유료 — gpt-4o-transcribe)
//         STT_MODEL (선택 — 기본 Groq whisper-large-v3 / OpenAI gpt-4o-transcribe)
// Claude SDK는 쓸 때만 불러옴(받아쓰기만 쓸 때 서버가 빨리 깨어나게)
import { z } from "npm:zod@4.6.5";
import { createClient } from "npm:@supabase/supabase-js@2.117.2";

const MODEL = "claude-haiku-5-5";
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

// Claude 키가 없어도 함수가 켜지게(받아쓰기만 쓰는 경우) — 쓸 때 만듦
// deno-lint-ignore no-explicit-any
let _sdk: any = null;
async function sdk() {
  if (!_sdk) {
    const [m, h] = await Promise.all([import("npm:@anthropic-ai/sdk@0.130.0"), import("npm:@anthropic-ai/sdk@0.130.0/helpers/zod")]);
    _sdk = { client: new m.default({ apiKey: Deno.env.get("ANTHROPIC_API_KEY") }), zodOutputFormat: h.zodOutputFormat };
  }
  return _sdk;
}

const ParseSchema = z.object({
  kind: z.enum(["event", "memo", "dday", "find"]),
  date: z.string().nullable(),       // YYYY-MM-DD
  time: z.string().nullable(),       // HH:MM (24시간)
  title: z.string().nullable(),      // 일정·D-day 제목
  text: z.string().nullable(),       // 메모 본문
  dday_kind: z.enum(["since", "until", "yearly"]).nullable(),
  lunar: z.boolean().nullable(),     // yearly가 음력 기념일이면 true (date는 음력 날짜)
  no_year: z.boolean().nullable(),   // 연도를 말하지 않은 매년 기념일
  query: z.string().nullable(),      // 찾기 검색어
  note: z.string().nullable(),       // 애매해서 추정한 부분 (짧게)
});

const SearchSchema = z.object({
  answer: z.string(),                // 한두 문장 답 (읽어 주기용)
  ids: z.array(z.string()),          // 관련 높은 순
});

const PARSE_SYSTEM = `너는 한국어 개인 일정 비서다. 사용자가 말한 한 문장을 분류해 JSON으로만 답한다.
- event: 날짜가 있는 일정. date(YYYY-MM-DD) 필수, 시간이 있으면 time(HH:MM, 24시간). title은 "입력해줘/넣어줘/추가해줘" 같은 명령어를 뺀 짧은 제목.
- memo: 날짜 없는 생각·아이디어·"메모해줘/기억해줘". text에 명령어를 뺀 본문. 날짜가 언급되면 date도.
- dday: 기념일·D-day 등록("사귄 날 2024년 3월 1일", "아이 생일 등록", "시험 D-day"). title·date 필수. dday_kind: 그날부터 며칠째 세기=since(사귄 날, 아이 태어난 날), 그날까지 남은 날=until(시험·여행), 매년 반복=yearly(생일·결혼기념일). "음력"이라고 하면 lunar=true이고 date에는 음력 날짜를 그대로 적는다. 연도를 말하지 않은 매년 기념일은 올해 연도를 넣고 no_year=true.
- find: 예전 기록을 찾는 질문("~언제였지?", "~있었나?", "~찾아줘"). query에 핵심 단어.
규칙: 날짜는 기준일(오늘) 기준으로 계산. "다음 주 화요일"은 다음 주(월요일 시작)의 화요일. 연도가 없고 이미 60일 넘게 지난 날짜면 내년. 오전/오후 표시가 없는 1~7시는 오후로 보고 note에 "오후로 이해"라고 적는다. 해당 없는 칸은 null.`;

const SEARCH_SYSTEM = `너는 한국어 개인 기록 검색 비서다. 기록 목록(한 줄에 id|종류|날짜|내용)에서 질문과 관련 있는 것을 찾는다.
정확히 같은 단어가 아니어도 뜻이 비슷하거나 관련 있으면 포함한다(예: "지게차" ↔ "포크리프트", "명함" ↔ "명함 디자인").
ids에는 관련 높은 순으로 최대 8개 id만. 없으면 빈 배열.
answer는 운전 중 귀로 들을 수 있게 한두 문장(예: "10월 20일 메모에 신규 지게차 얘기가 있어요."). 없으면 "관련 기록을 찾지 못했어요."`;

async function ownerOf(req: Request) {
  const auth = req.headers.get("Authorization") ?? "";
  if (!auth.startsWith("Bearer ")) return null;
  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY") ?? req.headers.get("apikey") ?? "", {
    global: { headers: { Authorization: auth } },
    auth: { persistSession: false },
  });
  const { data, error } = await sb.auth.getUser(auth.slice(7));
  if (error || !data.user) return null;
  const owner = (Deno.env.get("OWNER_EMAIL") ?? "").trim().toLowerCase();
  if (owner && (data.user.email ?? "").toLowerCase() !== owner) return null;
  return data.user;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "method" }, 405);

  const user = await ownerOf(req);
  if (!user) return json({ error: "unauthorized" }, 401);

  let body: { action?: string; text?: string; today?: string; query?: string; items?: string[]; audio?: string; mime?: string; hint?: string };
  try { body = await req.json(); } catch { return json({ error: "bad json" }, 400); }

  // 깨우기: 앱이 녹음을 시작할 때 미리 불러 서버를 깨워 둠(말하는 동안 준비)
  if (body.action === "ping") return json({ result: { ok: true } });

  // 고성능 인식: 실패해도 200 + {error}로 답함(앱이 이유를 보여 줌)
  if (body.action === "stt") {
    const groq = Deno.env.get("GROQ_API_KEY");
    const key = groq || Deno.env.get("OPENAI_API_KEY");
    if (!key) return json({ error: "no_stt_key" });
    const sttUrl = groq ? "https://api.groq.com/openai/v1/audio/transcriptions" : "https://api.openai.com/v1/audio/transcriptions";
    const b64 = String(body.audio ?? "");
    if (!b64 || b64.length > 8_000_000) return json({ error: "audio_size" });
    try {
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const mime = String(body.mime ?? "audio/webm").split(";")[0].trim() || "audio/webm";
      const ext = mime.includes("mp4") ? "mp4" : mime.includes("ogg") ? "ogg" : mime.includes("wav") ? "wav" : mime.includes("mpeg") ? "mp3" : "webm";
      const fd = new FormData();
      fd.append("file", new Blob([bytes], { type: mime }), "voice." + ext);
      fd.append("model", Deno.env.get("STT_MODEL") || (groq ? "whisper-large-v3" : "gpt-4o-transcribe"));
      fd.append("language", "ko");
      fd.append("response_format", "json");
      const hint = String(body.hint ?? "").slice(0, groq ? 400 : 800); // Whisper는 앞말(prompt) 224토큰까지
      if (hint) fd.append("prompt", hint);
      const r = await fetch(sttUrl, {
        method: "POST",
        headers: { Authorization: `Bearer ${key}` },
        body: fd,
      });
      if (!r.ok) return json({ error: "stt_api", status: r.status, message: (await r.text()).slice(0, 300) });
      const j = await r.json();
      return json({ result: { text: String(j.text ?? "").trim() } });
    } catch (e) {
      return json({ error: "stt_server", message: String(e).slice(0, 300) });
    }
  }

  if (!Deno.env.get("ANTHROPIC_API_KEY")) return json({ error: "no_ai_key" }); // 앱은 규칙 해석으로 대신함

  try {
    if (body.action === "parse") {
      const text = String(body.text ?? "").slice(0, 500);
      if (!text.trim()) return json({ error: "empty" }, 400);
      const res = await (await sdk()).client.messages.parse({
        model: MODEL,
        max_tokens: 2000,
        system: PARSE_SYSTEM,
        output_config: { effort: "low", format: (await sdk()).zodOutputFormat(ParseSchema) },
        messages: [{ role: "user", content: `기준일(오늘): ${String(body.today ?? "").slice(0, 40)}\n문장: ${text}` }],
      });
      if (res.stop_reason === "refusal" || !res.parsed_output) return json({ error: "no_result" }, 200);
      return json({ result: res.parsed_output });
    }

    if (body.action === "search") {
      const query = String(body.query ?? "").slice(0, 200);
      const items = (Array.isArray(body.items) ? body.items : []).slice(0, 600).map((s) => String(s).slice(0, 200));
      if (!query.trim()) return json({ error: "empty" }, 400);
      if (!items.length) return json({ result: { answer: "기록이 아직 없어요.", ids: [] } });
      const res = await (await sdk()).client.messages.parse({
        model: MODEL,
        max_tokens: 2000,
        system: SEARCH_SYSTEM,
        output_config: { effort: "low", format: (await sdk()).zodOutputFormat(SearchSchema) },
        messages: [{ role: "user", content: `질문: ${query}\n\n기록 목록:\n${items.join("\n")}` }],
      });
      if (res.stop_reason === "refusal" || !res.parsed_output) return json({ error: "no_result" }, 200);
      return json({ result: res.parsed_output });
    }

    return json({ error: "unknown action" }, 400); // (앱은 이 경우 kbs-ai 재배포 안내)
  } catch (e) {
    const st = (e as { status?: number })?.status;
    if (st === 429) return json({ error: "rate_limit" }, 429);
    if (st === 401) return json({ error: "anthropic_key" }, 500);
    if (st) return json({ error: "anthropic", status: st }, 502);
    return json({ error: "server", message: String(e) }, 500);
  }
});
