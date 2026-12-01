# 2026-11 보안 hardening 적용 전후 점검

대상은 `supabase/migrations/20261107120000_security_audit_hardening.sql`과 같은 브랜치의 서버, edge function, 클라이언트 변경이다(DEC-0027).
에이전트는 migration을 적용하지 않고 운영 DB에 쓰지 않는다.
Andrew가 Supabase SQL Editor에서 아래 순서로 실행한다.
두 쿼리 모두 한 행만 돌려주는 읽기 전용 쿼리다.

## 배포 순서

1. PRE 쿼리를 실행하고 결과 한 행을 보관한다.
2. migration을 적용한다.
   파일 전체가 `begin; ... commit;` 한 transaction이라 중간에 실패하면 전부 되돌아간다.
   다시 실행해도 안전하다.
3. POST 쿼리를 실행하고 주석의 기대값과 비교한다.
   하나라도 다르면 다음 단계로 가지 않는다.
4. workflow-server를 배포한다(F3 소유자 재확인, 요약 route의 403, 재생성 비저장, MCP `list_projects`).
5. `note-audio-url` edge function을 배포한다(F1).
   2026-10-09에 적용된 `storage_object_owner` RPC만 쓴다.
6. web을 배포한다(F2).
   mobile F2는 다음 APK에 들어간다.

migration은 서버 코드와 독립적이다.
서비스 키로만 부르는 RPC 두 개의 client 실행 권한만 회수하고, 정상 경로의 note_image와 chat 쓰기는 그대로 통과한다.
서버를 먼저 배포해도 기존 정책으로 동작하므로 4, 5, 6의 순서는 바뀌어도 된다.

## 1. 적용 전 (PRE)

리뷰에서 받은 쿼리 그대로다.

```sql
with rpc as (
  select to_regprocedure('public.add_note_to_project_for_user(text,text,text)') as add_fn,
         to_regprocedure('public.remove_note_from_project_for_user(text,text,text)') as rm_fn
), null_audio as (
  select o.name,
         (select count(distinct f.user_id) from public.file f where f.bucket = o.bucket_id and f.storage_path = o.name) as owner_cnt
  from storage.objects o where o.bucket_id = 'meeting-recordings' and o.owner_id is null
)
select
  (select has_function_privilege('anon', add_fn, 'execute') from rpc) as anon_exec_add_rpc,
  (select has_function_privilege('authenticated', add_fn, 'execute') from rpc) as auth_exec_add_rpc,
  (select has_function_privilege('anon', rm_fn, 'execute') from rpc) as anon_exec_remove_rpc,
  (select has_function_privilege('authenticated', rm_fn, 'execute') from rpc) as auth_exec_remove_rpc,
  (select count(*) from null_audio) as null_owner_audio_objects,
  (select count(*) from null_audio where name like 'android/%') as null_owner_android_objects,
  (select count(*) from null_audio where owner_cnt = 0) as null_owner_audio_without_file_row,
  (select count(*) from null_audio where owner_cnt > 1) as null_owner_audio_multi_owner_rows,
  (select count(*) from public.note_image ni join public.note n on n.id = ni.note_id
     where split_part(ni.storage_path, '/', 1) <> ni.user_id
        or (ni.thumbnail_storage_path is not null and split_part(ni.thumbnail_storage_path, '/', 1) <> ni.user_id)
        or ni.user_id is distinct from n.user_id) as note_image_rows_failing_new_rule,
  (select count(*) from public.chat c where not exists (select 1 from public.project p
     where p.id::text = c.project_id::text and (p.user_id = c.user_id or coalesce(p.shared_users, array[]::text[]) @> array[c.user_id]))) as chat_rows_author_cannot_edit_after,
  (select count(*) from public.workflow_job j join public.note n on n.id::text = j.note_id::text where n.user_id is distinct from j.user_id) as jobs_on_foreign_note,
  (select count(*) from public.note_insight i join public.note n on n.id::text = i.note_id::text where i.user_id is distinct from n.user_id) as insight_owner_mismatch,
  (select count(*) from public.workflow_usage u join public.note n on n.id::text = u.note_id
     where u.stage = 'summary-regeneration' and u.user_id <> n.user_id and u.created_at > now() - interval '30 days') as recipient_regenerations_30d;
```

읽는 법:

- `*_exec_*_rpc`가 `true`이면 지금 anon 키만으로 남의 프로젝트에 노트를 넣거나 뺄 수 있는 상태다.
  migration 뒤에는 모두 `false`여야 한다.
- `null_owner_audio_objects`는 storage owner_id가 없는 녹음 수다.
  `null_owner_android_objects`는 그중 `android/<uid>/` 경로라서 F1 이후 경로 uid로 판단하는 수다.
  나머지(웹 legacy)는 노트 소유자의 file 행으로 판단한다.
- `null_owner_audio_without_file_row`는 android가 아닌 경우 F1 이후에도 서명되지 않는 후보다.
  0보다 크면 표본을 보고 owner_id backfill 대상으로 남긴다.
- `null_owner_audio_multi_owner_rows`가 0보다 크면 한 객체를 여러 사용자의 file 행이 가리킨다.
  #81의 "모든 행이 소유자 것" 규칙이었다면 재생이 막혔을 객체 수다.
- `note_image_rows_failing_new_rule`은 기존 행 중 새 SELECT 정책에서 이미지가 보이지 않게 되는 수다.
  0이 아니면 적용 전에 표본을 확인한다.
- `chat_rows_author_cannot_edit_after`는 작성자가 더 이상 접근할 수 없는 프로젝트에 있는 채팅 수다.
  읽기에는 영향이 없고, 그 메시지의 수정만 막힌다.
- `jobs_on_foreign_note`, `insight_owner_mismatch`, `recipient_regenerations_30d`는 감사가 막으려는 경로가 이미 쓰였는지 보는 값이다.
  0이 아니면 해당 행을 보안 사건으로 따로 검토한다.

## 2. 적용 후 (POST)

리뷰에서 받은 쿼리 그대로다.
주석이 기대값이다.

```sql
with rpc as (
  select to_regprocedure('public.add_note_to_project_for_user(text,text,text)') as add_fn,
         to_regprocedure('public.remove_note_from_project_for_user(text,text,text)') as rm_fn
)
select
  (select has_function_privilege('anon', add_fn, 'execute') or has_function_privilege('authenticated', add_fn, 'execute')
       or has_function_privilege('anon', rm_fn, 'execute') or has_function_privilege('authenticated', rm_fn, 'execute') from rpc) as client_can_exec_rpcs,   -- false
  (select has_function_privilege('service_role', add_fn, 'execute') and has_function_privilege('service_role', rm_fn, 'execute') from rpc) as service_can_exec_rpcs, -- true
  (select count(*) from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
     where ns.nspname = 'public' and p.prosecdef and 'p_user_id' = any(coalesce(p.proargnames, array[]::text[]))
       and (has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute'))) as open_definer_fns_with_p_user_id, -- 0
  (select count(*) from pg_policies where schemaname = 'storage' and tablename = 'objects'
     and policyname = 'meeting_note_images_authenticated_select' and qual like '%foldername%') as image_select_folder_check,          -- 1
  (select count(*) from pg_policies where schemaname = 'public' and tablename = 'note_image'
     and policyname in ('note_image_owner_insert','note_image_owner_update') and with_check like '%split_part%') as note_image_folder_checks, -- 2
  (select count(*) from pg_policies where schemaname = 'public' and tablename = 'chat'
     and policyname = 'chat_author_update' and with_check like '%project%') as chat_update_project_check;                               -- 1
```

`open_definer_fns_with_p_user_id`는 public 스키마의 SECURITY DEFINER 함수 중 `p_user_id`를 받으면서 anon이나 authenticated가 실행할 수 있는 수다.
저장소 migration 기준으로 이 조건에 맞는 함수는 없다(`search_notes`는 invoker이고, `mn_*` 읽기 함수는 client 권한이 회수돼 있다).
0이 아니면 대시보드에서 손으로 만든 함수가 있다는 뜻이니 이름을 확인한다.

## SQL 검증과 수정

두 쿼리는 `workflow-server/src/security-hardening-rls.test.ts`가 이 문서에서 그대로 읽어 PGlite에서 실행한다.
fixture는 쿼리가 참조하는 열(file, storage.objects, note_image, note, chat, project, workflow_job, note_insight, workflow_usage)을 저장소 migration과 같은 이름과 타입으로 둔다.
문법 오류나 열 오류는 없었고, 문서의 쿼리는 리뷰 원문에서 바꾸지 않았다.
