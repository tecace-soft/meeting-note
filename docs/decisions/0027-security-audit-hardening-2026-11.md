---
id: DEC-0027
date: 2026-11-07
status: active
question: 2026-11 보안 감사에서 나온 교차 사용자 쓰기와 읽기 경로를 어떤 기준으로 막을 것인가
options:
  - (a) 정상 경로를 바꾸지 않는 서버와 RLS 조건만 추가하고, 설정과 큰 기능 변경은 운영 확인 뒤로 미룬다
  - (b) 토큰 client gate, tenant fail-closed, OAuth 동의 화면, 메이저 의존성 업그레이드까지 한 번에 적용한다
chosen: (a). 요약 작업 경로는 다른 사용자가 소유한 noteId를 403으로 거부하고, 노트 저장 직후 소유자를 다시 읽어 다르면 작업을 끝낸다. 서비스 키 쓰기에 user_id 조건을 붙인다. regenerate-summary는 공유 받은 사용자에게 결과만 돌려주며 저장하지 않고 소유자 메모리를 쓰지 않으며, 화면은 재생성 버튼을 노트 소유자에게만 보인다. note-audio-url은 owner_id가 있으면 그것으로, 없으면 meeting-recordings 안에서 android 경로 uid 또는 소유자의 file 행으로만 서명하고 다른 사용자의 file 행은 근거로 쓰지 않는다. migration은 한 transaction으로 서비스 전용 RPC 두 개의 client 실행 권한을 회수하고, note_image를 작성자 폴더로 묶고, 채팅 수정이 접근할 수 없는 프로젝트로 옮기지 못하게 한다. MCP 노트 범위 필터는 형식이 잘못된 user id에서 닫힌 쪽으로 실패하고, list_projects는 공유 받은 프로젝트를 보이되 위조된 note.projects 참조로는 남의 프로젝트를 보이지 않는다. 의존성은 semver 범위 안의 npm audit fix만 적용한다.
reason: 각 수정은 정상 사용자가 밟는 경로(자기 노트 재시도, 소유자 재생성, 자기 폴더 업로드, 서비스 키 RPC 호출, 공유 노트 재생)를 그대로 두고 공격 경로만 닫는다. 클라이언트가 쓸 수 있는 file 행은 소유 근거가 될 수 없으므로 거부권도 승인권도 주지 않는다. 토큰 client gate와 tenant gate는 운영 환경 변수 값을 확인해야 안전하게 켤 수 있고, OAuth 동의 화면과 메이저 업그레이드는 별도 설계와 회귀 검증이 필요해 분리한다.
paths:
  - workflow-server/src/routes/jobs.ts
  - workflow-server/src/routes/regenerateSummary.ts
  - workflow-server/src/pipeline/summarize.ts
  - workflow-server/src/pipeline/finalize.ts
  - workflow-server/src/jobs/store.ts
  - workflow-server/src/jobs/runner.ts
  - workflow-server/src/mcp/lib/supabase.ts
  - workflow-server/src/mcp/tools/projects.ts
  - supabase/functions/note-audio-url/**
  - supabase/migrations/20261107120000_security_audit_hardening.sql
  - src/pages/SummaryHistory.tsx
  - src/pages/TranscriptionSummary.tsx
  - meeting-note-mobile/app/lib/features/notes/ui/summary_screen.dart
supersedes: []
source: 2026-11-07 Hans 요청 레포 전체 보안 감사와 "안전하게 고칠 수 있는 것은 모두 수행" 지시, PR #81 리뷰(F1~F5), 2026-11-30 Andrew 결정(F2)
---
## 2026-11-30 리뷰 반영

PR #81 리뷰의 F1~F5를 반영했다.
점검 쿼리와 기대값은 `docs/refactor/SECURITY_2026_11_CHECKS.md`에 있다.

- F1 (note-audio-url): #81의 "그 객체를 가리키는 file 행이 모두 소유자 것일 때만 서명" 규칙은 공유 받은 사용자가 위조 행 하나만 넣어도 소유자와 모든 수신자의 재생을 영구히 막았다.
  service-role 업로드는 owner_id가 비어 있어 모든 Android 녹음이 해당됐다.
  이제 owner_id가 있으면 그것만 보고, 없으면 meeting-recordings 안에서만 판단한다.
  `android/<uid>/...` 경로는 경로 uid가 노트 소유자일 때 서명한다(client는 owner_id 없는 객체를 만들 수 없다).
  그 밖의 legacy 객체는 소유자의 file 행이 있으면 서명하고, 다른 사용자의 행은 읽지 않는다.
  판단 로직은 `supabase/functions/note-audio-url/audioOwnership.ts` 순수 함수이고 node 테스트로 검증한다.
- F2 (Andrew 결정 2026-11-30): 재생성은 노트 소유자에게만 보인다.
  web SummaryHistory의 세 화면, TranscriptionSummary의 "이름으로 요약 업데이트"와 자동 이름 반영, mobile 요약 화면이 대상이다.
  서버의 비저장 응답(persisted:false, 소유자 메모리 미사용)은 이중 방어로 유지한다.
- F3: 소유권 검사가 route 진입에만 있었다.
  배포 전에 큐에 들어간 작업, S10 재개, orphan sweep 재실행은 그 검사를 거치지 않고, ignoreDuplicates 업서트는 남의 노트를 조용히 건너뛴다.
  이제 노트 저장 직후 user_id를 다시 읽어 작업 사용자와 다르면 NoteOwnershipConflictError로 끝내고(재시도 없음), 완료 처리와 finalize를 하지 않으며 ops incident를 남긴다.
- F4: MCP list_projects가 `shared_users @> {me}` 프로젝트도 보인다.
  위조된 note.projects 참조만으로는 여전히 보이지 않는다.
- F5: migration 전체를 `begin; ... commit;`으로 감쌌다.
  모든 문장이 transaction 안에서 도는 DDL이고 다시 실행해도 안전하다.

## 배포 순서

1. PRE 점검 쿼리를 실행해 결과를 보관한다.
2. migration을 적용한다(Andrew, SQL Editor).
3. POST 점검 쿼리로 기대값을 확인한다.
4. workflow-server, `note-audio-url` edge function, web 순으로 배포한다.
   mobile 변경은 다음 APK에 들어간다.

migration과 서버 변경은 서로 의존하지 않아 4번의 순서는 바뀌어도 된다.

## 남은 위험

legacy(owner_id 없음, android 아님) 오디오는 경로를 이미 아는 사용자가 자기 file 행과 자기 노트를 만들면 자기 몫으로 서명받을 수 있다.
경로는 무작위이고 공유로 재생할 수 있던 사람만 알 수 있으며, owner_id backfill이 끝나면 이 범위는 0이 된다.

## 작성자 정리

PR #81의 커밋은 저장소 작성자 규칙(작성자 andrewyoo_tecace, trailer 없음)에 맞지 않아, 같은 내용을 새 브랜치 `fix/security-audit-hardening-2026-11`에서 다시 만들고 리뷰 수정을 이어 붙였다.
force-push는 하지 않았고 #81 브랜치는 그대로 두었다.

## 남긴 항목

운영 확인이 먼저인 항목: MS_TOKEN_REQUIRE_KNOWN_CLIENT, SUPABASE_TOKEN_REQUIRE_ID_TOKEN, ALLOWED_MS_TENANT_IDS 운영 값.
별도 설계가 필요한 항목: MCP OAuth proxy 동의 화면, session 정책의 소유자 전용 수정과 삭제, ops incident 읽기 범위, zod 4와 react-router 7 같은 메이저 업그레이드, meeting-recordings owner_id backfill.
migration은 저장소에만 추가했으며 운영 DB 적용은 배포 절차를 따른다.
