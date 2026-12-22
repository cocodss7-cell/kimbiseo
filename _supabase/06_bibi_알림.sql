-- v11 비비 알림 (SQL Editor에서 한 번 실행) — 일정 미리 알림 · 기념일 챙기기 · 저녁 내일 일정
-- 실행 후: kbs-brief 함수 재배포(_supabase/functions/kbs-brief/index.ts) → 앱 설정 › 알림에서 켜고 끄기
-- 비밀값 없음(크론 주소·CRON_SECRET은 그대로 두고 실행 주기만 바꿈)

-- 1) 기기별 설정 칸
alter table public.kbs_push add column if not exists remind_min int  not null default 60 check (remind_min between 0 and 240); -- 0 = 끔
alter table public.kbs_push add column if not exists nudge      boolean not null default true;                               -- 기념일 챙기기
alter table public.kbs_push add column if not exists eve_hour   int  check (eve_hour between 0 and 23);                       -- null = 끔

-- 2) 이미 보낸 알림 (같은 알림 두 번 안 보내기) — 서버 함수만 씀
create table if not exists public.kbs_sent (
  endpoint text not null references public.kbs_push(endpoint) on delete cascade,
  k        text not null,
  at       timestamptz not null default now(),
  primary key (endpoint, k)
);
alter table public.kbs_sent enable row level security;   -- 정책 없음 = 앱(anon·authenticated)은 못 읽고 못 씀
revoke all on public.kbs_sent from anon, authenticated;
grant select, insert, update, delete on public.kbs_sent to service_role;

-- 3) 크론 주기: 매시 정각 → 10분마다 (이름·주소·비밀값은 그대로)
select cron.alter_job((select jobid from cron.job where jobname = 'kbs-brief-hourly'), schedule := '*/10 * * * *');

-- 확인: kbs-brief-hourly | */10 * * * * | true  /  칸 3개
select jobname, schedule, active from cron.job where jobname = 'kbs-brief-hourly';
select column_name from information_schema.columns where table_schema = 'public' and table_name = 'kbs_push' and column_name in ('remind_min','nudge','eve_hour');

-- 되돌리기:
-- select cron.alter_job((select jobid from cron.job where jobname = 'kbs-brief-hourly'), schedule := '0 * * * *');
-- drop table public.kbs_sent; alter table public.kbs_push drop column remind_min, drop column nudge, drop column eve_hour;
