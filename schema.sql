-- 역방향 찾기 — 공유 학습 DB 스키마 (Supabase SQL Editor에 그대로 붙여넣기)
-- 공개 읽기 + 익명 추가만 허용하고, 길이/형식 CHECK로 악용을 막습니다.
-- 실행 후 앱을 새로고침하면 "공유 DB 연결됨"으로 바뀝니다.

create schema if not exists extensions;
create extension if not exists pg_trgm with schema extensions;

-- 1) 학습된 항목 -----------------------------------------------------------
create table if not exists public.entries (
  id          bigint generated always as identity primary key,
  title       text        not null,
  category    text        not null default 'obj',
  description text        not null default '',
  aliases     text[]      not null default '{}',
  bits        bigint      not null default 0,
  source      text        not null default 'user',
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  constraint entries_title_len      check (char_length(btrim(title)) between 1 and 60),
  constraint entries_title_clean    check (title !~ '[[:cntrl:]]'),
  constraint entries_category_len   check (char_length(category) between 1 and 24),
  constraint entries_category_chars check (category ~ '^[a-z][a-z0-9_]*$'),
  constraint entries_desc_len       check (char_length(description) <= 300),
  constraint entries_alias_count    check (coalesce(array_length(aliases, 1), 0) <= 8),
  constraint entries_bits_range     check (bits >= 0 and bits < 4294967296),
  constraint entries_source_values  check (source in ('user', 'seed', 'import', 'local')),
  constraint entries_unique         unique (title, category)
);

create index if not exists entries_created_idx on public.entries (created_at desc);
create index if not exists entries_title_trgm  on public.entries using gin (title extensions.gin_trgm_ops);
create index if not exists entries_desc_trgm   on public.entries using gin (description extensions.gin_trgm_ops);

-- 2) 질문/정답 피드백 로그 -------------------------------------------------
create table if not exists public.learning_logs (
  id             bigint generated always as identity primary key,
  query          text        not null default '',
  result_title   text        not null default '',
  correct        boolean     not null default false,
  question_count integer     not null default 0,
  source         text        not null default 'web',
  created_at     timestamptz not null default now(),
  constraint logs_query_len  check (char_length(query) <= 200),
  constraint logs_title_len  check (char_length(result_title) <= 80),
  constraint logs_q_range    check (question_count between 0 and 20),
  constraint logs_source     check (source in ('web', 'pwa', 'seed'))
);

create index if not exists logs_created_idx on public.learning_logs (created_at desc);

-- 3) 속성(질문) 신뢰도 가중치 ----------------------------------------------
create table if not exists public.attribute_weights (
  attr       text        primary key,
  samples    integer     not null default 0,
  correct    integer     not null default 0,
  weight     numeric(5, 4) not null default 0.85,
  updated_at timestamptz not null default now(),
  constraint attr_name  check (attr ~ '^[a-z_]{2,24}$'),
  constraint attr_range check (samples >= 0 and correct >= 0 and correct <= samples),
  constraint weight_range check (weight >= 0 and weight <= 1)
);

-- 4) 가중치 누적 함수 (익명 사용자도 호출 가능, 직접 UPDATE는 막음) --------
create or replace function public.bump_attribute(p_attr text, p_correct boolean)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_attr is null or p_attr !~ '^[a-z_]{2,24}$' then
    return;
  end if;
  insert into public.attribute_weights (attr, samples, correct, weight)
  values (p_attr, 1, case when p_correct then 1 else 0 end,
          case when p_correct then 0.9 else 0.7 end)
  on conflict (attr) do update
    set samples    = public.attribute_weights.samples + 1,
        correct    = public.attribute_weights.correct + case when p_correct then 1 else 0 end,
        weight     = round(
          (public.attribute_weights.correct + case when p_correct then 1 else 0 end)::numeric
          / (public.attribute_weights.samples + 1), 4),
        updated_at = now();
end;
$$;

revoke all on function public.bump_attribute(text, boolean) from public;
grant execute on function public.bump_attribute(text, boolean) to anon;

-- 5) updated_at 자동 갱신 --------------------------------------------------
create or replace function public.touch_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists entries_touch on public.entries;
create trigger entries_touch before update on public.entries
  for each row execute function public.touch_updated_at();

-- 6) RLS ------------------------------------------------------------------
alter table public.entries           enable row level security;
alter table public.learning_logs     enable row level security;
alter table public.attribute_weights enable row level security;

drop policy if exists entries_read on public.entries;
create policy entries_read on public.entries
  for select to anon, authenticated using (true);

drop policy if exists entries_insert on public.entries;
create policy entries_insert on public.entries
  for insert to anon, authenticated
  with check (
    char_length(btrim(title)) between 1 and 60
    and char_length(description) <= 300
    and coalesce(array_length(aliases, 1), 0) <= 8
    and bits >= 0 and bits < 4294967296
  );

drop policy if exists logs_insert on public.learning_logs;
create policy logs_insert on public.learning_logs
  for insert to anon, authenticated
  with check (
    char_length(query) <= 200
    and char_length(result_title) <= 80
    and question_count between 0 and 20
  );

drop policy if exists weights_read on public.attribute_weights;
create policy weights_read on public.attribute_weights
  for select to anon, authenticated using (true);

-- 7) 권한 ------------------------------------------------------------------
grant usage on schema public to anon, authenticated;
grant select, insert on public.entries           to anon, authenticated;
grant select, insert on public.learning_logs     to anon, authenticated;
grant select          on public.attribute_weights to anon, authenticated;
grant usage, select on all sequences in schema public to anon, authenticated;

-- 8) 초기 시드 몇 개 (앱에 이미 들어있으므로 선택 사항) --------------------
insert into public.entries (title, category, description, aliases, bits, source)
values
  ('책갈피', 'obj', '책 사이에 꽂아 어디까지 읽었는지 표시하는 물건.', array['북마크'], 1207959553, 'seed'),
  ('부익부 빈익빈', 'idiom', '부유한 사람은 더 부유해지고 가난한 사람은 더 가난해지는 현상.', array['富益富貧益貧'], 33556480, 'seed')
on conflict (title, category) do nothing;
