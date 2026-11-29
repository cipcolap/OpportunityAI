# OPPORTUNITYAI — PHASE 2 REPORT

**Дата аудита:** 2026-10-30  
**Дата Phase 2.1 (reliability fixes):** 2026-10-30  
**Дата Phase 2.2 (DB integration & final validation):** 2026-10-30  
**Дата Phase 2.3 (documentation corrections & test safety hardening):** 2026-10-30  
**Ветка:** `main`  
**Базовая контрольная точка:** `d31edcb`  
**Статус после Phase 2.3:** **ACCEPTED WITH BLOCKERS** — DB-интеграция A–E/G–P (15/15) PASS, миграции `0001`/`0002` проверены на одноразовой PostgreSQL, runtime-сценарии S1–S5 PASS; guard ужесточён, CI workflow подготовлен (не запускался), provenance-расследование выполнено. Остаются непроверенными ручной UI, реальный внешний E2E и production-миграция/deploy. Детали — `docs/PHASE_2_3_REPORT.md`.  
**Phase 3:** не начата.  
**Миграции:** применены **только к одноразовой тестовой БД** (`opportunityai_test` на `127.0.0.1:55432`); production DB не изменялась.  
**Deploy:** не выполнялся.  
**Production DB:** не изменялась.  
**Git commit:** не создавался (изменения остаются в рабочем дереве).

**Метки проверок:** PASS — выполнено и подтверждено кодом/запуском; FAIL — обнаружен дефект или невыполненное требование; BLOCKED — невозможно проверить в текущем окружении; NOT RUN — проверка не запускалась (в том числе из-за запрета).

---

## 1. Executive summary

Phase 2 переводит research pipeline из синхронного выполнения внутри HTTP-запроса в асинхронную схему:

`HTTP request → run + plan job в PostgreSQL → worker → source jobs → нормализация → дедупликация → persistence → события/счётчики → API/UI`.

Что подтверждено:

- `POST /research-runs` создаёт run и plan job и отвечает `201`, не выполняя поиск в HTTP-запросе (`artifacts/api-server/src/routes/opportunity-ai.ts:288`).
- Очередь `research_jobs` реализована в PostgreSQL; claim использует `FOR UPDATE SKIP LOCKED` (`artifacts/api-server/src/lib/research-engine/queue.ts:65`).
- Retry/backoff/jitter/Retry-After и классификация постоянных ошибок реализованы и покрыты unit-тестами (`policy.ts`; 71 тест PASS, включая Phase 2.1).
- Worker работает отдельно от HTTP-обработчика, имеет bounded concurrency, периодический reap и graceful stop (`worker.ts:37`, `worker.ts:171`).
- Source Registry и единый adapter contract реализованы; Tavily переиспользует существующий клиент; Official Page использует существующую SSRF-защиту; JASA выключен и не делает сетевых запросов.
- Candidate отделён от verified opportunity; сохраняются provenance-связи; дедупликация не сливает автоматически неоднозначные записи.
- API истории/событий/отмены owner-scoped; UI использует реальные API-хуки, показывает источники, счётчики, события, partial/error-состояния и результаты.
- Typecheck, API build, web build и доступные тесты проходят; критических security-дефектов в проверенном коде не обнаружено.

Что исправлено в Phase 2.1 (подробности — раздел 1A):

1. **Cancellation persistence race — FIXED (code).** Persistence и создание candidate теперь выполняются в транзакции с `FOR UPDATE` на `agent_runs` и проверкой job lease непосредственно перед записью. Уже сохранённые результаты не удаляются; отмена идемпотентна.
2. **Worker lease heartbeat — IMPLEMENTED.** Worker продлевает lease только как текущий owner, прекращает работу при потере ownership, а graceful shutdown освобождает lease. Добавлены owner-scoped переходы job.
3. **`official_verification` — REMOVED.** Неподдерживаемая capability удалена из контракта и определения адаптера; никакая official-верификация не заявляется.
4. **Frontend loading/error/cancel states — IMPLEMENTED.** Run и events имеют loading/error/retry, cancel показывает pending и ошибку, повторный запрос блокируется; данные остаются реальными API-данными.

Что подтверждено в Phase 2.2 (подробности — раздел 26):

1. **DB-интеграция A–E и G–P: PASS.** Все 15 DB-тестов выполнены на одноразовой PostgreSQL 16.15 (`opportunityai_test`); 16/16 тестов в двух файлах PASS, 0 fail, 0 skipped. F (pure security) также PASS.
2. **Миграции `0001`/`0002`: PASS на disposable БД.** Схема Phase 0 восстановлена из HEAD, применены `0001` и `0002`; проверены таблицы, FKs, unique/partial indexes и CHECK-ограничения; legacy-данные сохранены.
3. **Runtime: PASS (S1–S5).** Реальные API+worker против тестовой БД с замоканными внешними ответами Tavily/страниц: асинхронный `201` (68 ms), персистентность job, crash recovery (`attempts=2`), отмена во время обработки (0 сохранённых результатов), heartbeat на job дольше lease timeout (25.3 s, `attempts=1`), partial success с сохранением успешного результата.
4. **Frontend manual UI: NOT RUN.** Clerk-ключей нет; браузерная проверка состояний против живого backend невозможна. Unit-тесты состояний (4/4) и сборка PASS; точные шаги ручной проверки приведены в разделе 26.6.

Что по-прежнему не подтверждено и блокирует полную приёмку:

1. **Ручная проверка UI в браузере не выполнялась** — loading/status/events/error/cancel/empty/partial проверены pure-тестами и сборкой, но не живым backend в браузере.
2. **Реальный E2E с внешними источниками не выполнялся** — runtime-проверка использует замоканные внешние ответы; production ingestion запрещён.
3. **Production-миграция и deploy не выполнялись** — миграции проверены только на одноразовой БД.

Итоговая рекомендация: **ACCEPTED WITH BLOCKERS**. Кодовые дефекты закрыты, DB-интеграция, миграции и runtime подтверждены; полная приёмка невозможна до ручной UI-проверки и реального E2E (раздел 24).

---

## 1A. Phase 2.1 — исправление четырёх дефектов

### D1. Cancellation persistence race

**Root cause:** `persistSourcePage` открывал независимую транзакцию и не проверял состояние run/job; `ensureCandidate` вставлял candidate без проверки. Проверка отмены существовала только в начале итерации цикла (`job-runner.ts`), поэтому страница, уже полученная worker’ом, могла быть сохранена после `cancel`.

**Changed files:**
- `artifacts/api-server/src/lib/research-engine/guards.ts` (new) — `assertRunWritable`.
- `artifacts/api-server/src/lib/research-engine/errors.ts` (new) — `RunNotWritableError`, `JobLeaseLostError`.
- `artifacts/api-server/src/lib/research-engine/persist.ts` — guard внутри той же транзакции перед любыми записями; optional `lease`.
- `artifacts/api-server/src/lib/research-engine/job-runner.ts` — guard в `ensureCandidate`; проверки lease/cancellation перед persistence; специальные ошибки не превращаются в `persist_failed`.
- `artifacts/api-server/src/lib/research-persistence.ts` — `RunNotWritableError`/`JobLeaseLostError` пробрасываются, остальные ошибки по-прежнему маскируются как `SourcePersistenceError`.
- `artifacts/api-server/src/lib/research-engine/lifecycle.ts` — отмена теперь отменяет и queued, и processing jobs; при конкурентной отмене возвращается актуальное состояние.
- `artifacts/api-server/src/lib/research-engine/queue.ts` — `cancelUnfinishedJobsForRun` для queued+processing.

**Implementation:**
- `assertRunWritable(tx, runId, lease?)` выполняет `SELECT ... FROM agent_runs WHERE id = $1 FOR UPDATE` и разрешает запись только для `queued`/`running`.
- При наличии lease дополнительно блокируется job row и проверяется `status='processing'` и `locked_by=workerId`.
- Порядок блокировок одинаков у persistence и отмены (`agent_runs` → `research_jobs`), поэтому транзакции не могут интерливить: либо persistence коммитит до терминального статуса, либо guard отменяет запись.
- Перед persistence дополнительно проверяются abort signal и `isRunCancelled`; отмена помечает processing job `cancelled` и очищает lock, поэтому worker не может завершить/повторить job.
- Существующие opportunities/evidence/links не удаляются и не переписываются; отмена идемпотентна и возвращает текущий run.

**Regression tests:**
- `queue.integration.test.mjs` **O** — persistence до отмены сохраняется, после отмены persistence и `ensureCandidate` отклоняются `RunNotWritableError`; job становится `cancelled`.
- `queue.integration.test.mjs` **P** — stale worker не может сохранить страницу, пока job принадлежит другому worker (`JobLeaseLostError`).
- `queue.integration.test.mjs` **J** — owner-scoped идемпотентная отмена.

**Result:** реализация — **PASS**; DB-регрессии O/P/J — **PASS** на одноразовой PostgreSQL; runtime S3 (отмена во время обработки, 0 persisted) — **PASS**; production не затрагивалась.

### D2. Worker lease heartbeat

**Root cause:** lease продлевался только при claim; долгий job мог превысить `lockTimeout` и быть повторно захвачен reaper’ом, а stale worker — завершить/повторить job без проверки ownership.

**Changed files:**
- `artifacts/api-server/src/lib/research-engine/heartbeat.ts` (new) — цикл продления, `throwIfLeaseLost`.
- `artifacts/api-server/src/lib/research-engine/queue.ts` — `workerId` в `ClaimedJob`; `heartbeatJob`, `releaseJobLease`; owner-scoped complete/fail/cancel/retry.
- `artifacts/api-server/src/lib/research-engine/worker.ts` — heartbeat на каждый job, `AbortController`, обработка потери lease, graceful shutdown с release.
- `artifacts/api-server/src/lib/research-engine/job-runner.ts` — проверки signal перед candidate/persistence/completion.
- `artifacts/api-server/src/lib/research-engine/errors.ts` — `JobLeaseLostError`, `WorkerShutdownError`.
- `queue.integration.test.mjs`, `heartbeat.test.mjs` (new) — тесты.

**Implementation:**
- `claimNextJob` возвращает `locked_by` как `workerId`.
- Heartbeat interval = `max(1000ms, floor(lockTimeoutMs/3))` (по умолчанию 40s при lock timeout 120s).
- `heartbeatJob` обновляет `locked_at` только при `status='processing'`, `locked_by=owner` и активном run; иначе возвращает `false`.
- При `false`/ошибке heartbeat worker логирует событие, прерывает `AbortController`; checkpoints вызывают `throwIfLeaseLost` и прекращают обработку.
- `markJobCompleted/Failed/Retried` требуют ownership и активный run; `markJobCancelled` требует ownership. Stale worker не может перезаписать job.
- Graceful shutdown прерывает активные jobs, ждёт in-flight, затем `releaseJobLease` возвращает незавершённые jobs в очередь; crash recovery через `reapStaleJobs` сохранён.
- SKIP LOCKED + owner-scoped transitions + heartbeat не допускают одновременной обработки одного job двумя worker’ами.

**Regression tests (требуемые сценарии):**

| # | Сценарий | Тест | Результат |
| --- | --- | --- | --- |
| 1 | Successful heartbeat | `heartbeat.test.mjs` (renew on interval), **L** | unit PASS; DB L **PASS** |
| 2 | Renewal by wrong worker | **L**, **M** | DB L/M **PASS** |
| 3 | Lease expiration | **I**, **L** (stale `locked_at` + heartbeat) | DB I/L **PASS** |
| 4 | Heartbeat failure | `heartbeat.test.mjs` (rejection → error + lost) | unit PASS |
| 5 | Stale worker completion | **M** | DB M **PASS** |
| 6 | Long-running job beyond original lease | **L** + runtime **S4** (25.3 s job при lock timeout 10 s) | DB L **PASS**; runtime S4 **PASS** |

**Result:** реализация — **PASS**; unit-тесты heartbeat — **PASS**; DB L–N — **PASS**; реальный длительный job (S4) — **PASS**; graceful shutdown runtime — **NOT RUN**.

### D3. Official verification capability

**Root cause:** `official-page.ts` объявлял `official_verification: true`, хотя адаптер выполняет только безопасный fetch и сохраняет `sourceRole: "discovery"`.

**Changed files:** `artifacts/api-server/src/lib/sources/types.ts`, `official-page.ts`, `official-page.test.mjs`.

**Implementation (option B — удаление):**
- `official_verification` удалён из `SourceCapability` и из `OFFICIAL_PAGE_SOURCE.capabilities`.
- Ни один адаптер не заявляет official verification; official-status/fact-level verification не выполняются и не имитируются.
- `sourceRole` остаётся `discovery`; provenance не меняется. Phase 3 fact extraction и Phase 4 evidence verification не начаты.

**Regression test:** `official-page.test.mjs` — `"official_verification" in capabilities === false`; adapter по-прежнему не выполняет search.

**Result:** **PASS**.

### D4. Frontend loading/error/cancel states

**Root cause:** `AgentPage` не использовал `run.isLoading/isError`, `events.isLoading/isError` и не показывал ошибку cancel; при неудачной загрузке run отображалось пустое состояние.

**Changed files:**
- `artifacts/opportunity-ai/src/lib/research-state.ts` (new) — чистые функции состояний.
- `artifacts/opportunity-ai/src/lib/research-state.test.mjs` (new).
- `artifacts/opportunity-ai/src/pages/pages.tsx` — подключение состояний, retry, cancel feedback.
- `artifacts/opportunity-ai/package.json` — test script.

**Implementation:**
- Run panel: `idle`, `loading`, `error` с кнопкой retry, `ready`; при ошибке refetch поверх stale data показывается отдельный баннер.
- Events: `loading`, `error` с retry, `empty` («Waiting for the first activity event…»), `ready`; частично загруженные события сохраняются при ошибке refetch.
- Cancel: pending-состояние («Cancelling…», disabled), видимая ошибка, guard против повторного запроса (`canRequest`), инвалидация реальных query keys.
- Никаких вычисленных процентов, fake source progress или выдуманных событий; используются только API-данные.

**Regression tests:** `research-state.test.mjs` — 4 теста (panel, events, cancel controls, cancel error) — **PASS**. Typecheck и web build — **PASS**. Ручная проверка в браузере — **NOT RUN**.

**Result:** реализация и unit-тесты — **PASS**; UI runtime — **NOT RUN**.

---

## 2. Архитектура до изменений

- `artifacts/api-server/src/lib/research.ts` содержал единственный синхронный research engine: Tavily search, извлечение страниц и сохранение выполнялись внутри обработчика `POST /research-runs`.
- HTTP-запрос ждал завершения всего исследования; при таймауте/ошибке клиент не получал управляемого состояния.
- Не было persistent queue, worker, retry manager, history, cancel, source health и счётчиков выполнения.
- Существовали `agent_runs`, `agent_events`, `opportunities`, `opportunity_sources`, `research_run_opportunities`, SSRF-защищённый `fetchReadablePage`, клиент Tavily и дедупликация Phase 1.
- Интеграционные тесты Phase 1 A–E были написаны; на момент Phase 1 они skipped без тестовой БД, F (pure security) выполнялся. В Phase 2.2 все A–E прошли на одноразовой PostgreSQL (см. §17).

---

## 3. Архитектура после изменений

Pipeline:

1. **API** — аутентификация, валидация, проверка лимита активных run, создание run (`queued`) и plan job в одной транзакции, событие `run_created`.
2. **Worker** (в процессе API-сервера, но вне HTTP-запроса) — polling, claim через `FOR UPDATE SKIP LOCKED`, ограничение параллельности.
3. **Plan job** — построение поисковых запросов (LLM с bounded timeout, deterministic fallback), запись `planned_queries`, создание по одному source job на каждый разрешённый адаптер.
4. **Source job** — независимый поиск через один адаптер; ошибка одного источника не останавливает другие; результат нормализуется в candidates.
5. **Fetch / classification** — официальная страница через существующий SSRF-safe fetch; directory-страницы дают ограниченное число дочерних ссылок.
6. **Dedupe** — сравнение с существующими opportunities; автоматически связывается только точное совпадение; probable/possible остаются отдельными.
7. **Persistence** — opportunity + source + evidence + link на run; идемпотентность по каноническому URL и уникальным индексам.
8. **Counters / events / finalization** — счётчики пересчитываются из фактических jobs/candidates/links; run финализируется ровно один раз при отсутствии активных source jobs.
9. **API / UI** — статус, источники, счётчики, события, история, отмена, результаты.

Модульная карта: `research-engine/` (queue, worker, lifecycle, policy, job-runner, persist, plan, search, events, health, run-view, guards, heartbeat, errors) и `sources/` (types, registry, tavily, jasa, official-page, candidate). Старый `lib/research.ts` удалён — второй engine не создавался.

---

## 4. Новые модули

### `artifacts/api-server/src/lib/research-engine/`

| Модуль | Назначение |
| --- | --- |
| `policy.ts` | Retry-матрица, backoff+jitter, Retry-After, лимиты из env, санитизация ошибок, решение о статусе run |
| `queue.ts` | enqueue (идемпотентно), claim (`FOR UPDATE SKIP LOCKED`), complete/fail/cancel/retry, подсчёт source jobs, reaping stale locks |
| `lifecycle.ts` | Создание run, лимит активных run, running-переход, пересчёт счётчиков, единственная финализация, отмена |
| `job-runner.ts` | `executePlanJob` (fan-out source jobs) и `executeSourceJob` (поиск, fetch, classification, persistence, ошибки) |
| `worker.ts` | Poll loop, concurrency, reap, graceful stop, structured logging |
| `events.ts` | Константы видов событий и запись `agent_events` |
| `health.ts` | Запись состояния источника в `source_registry` без секретов |
| `persist.ts` | Сохранение страницы, evidence, source, run link; dedupe-решение |
| `plan.ts` | LLM-планирование запросов с таймаутом и deterministic fallback |
| `search.ts` | Независимый запуск нескольких адаптеров, per-source outcome |
| `run-view.ts` | Owner-scoped представление run, история, источники, события, результаты |
| `guards.ts` | `assertRunWritable`: транзакционная блокировка run/job и запрет записи в терминальный run |
| `heartbeat.ts` | Продление lease (`startLeaseHeartbeat`) и `throwIfLeaseLost` |
| `errors.ts` | `JobLeaseLostError`, `RunNotWritableError`, `WorkerShutdownError` |
| `*.test.mjs` | Unit-тесты policy/search/heartbeat и DB-интеграционные G–P (skip без тестовой БД) |

### `artifacts/api-server/src/lib/sources/`

| Модуль | Назначение |
| --- | --- |
| `types.ts` | `SourceDefinition`, `SourceAdapter`, `SourceAdapterError`, capabilities, outcomes |
| `registry.ts` | Центральный список источников, `isIngestionAllowed`, фабрики адаптеров |
| `tavily.ts` | Обёртка существующего Tavily-клиента, mapping ошибок, нормализация |
| `jasa.ts` | Fixture-only адаптер, `terms_status=restricted`, выключен для production ingestion |
| `official-page.ts` | Адаптер поверх существующего SSRF-safe fetch; без поиска |
| `candidate.ts` | Консервативная нормализация candidate без выдумывания полей |

Дополнительно в рабочем дереве добавлен `lib/dedupe.ts` с 4-уровневой классификацией (`duplicateLevel`); прежний `evaluateDuplicate` сохранён для обратной совместимости. Файл не входит в `d31edcb` (untracked), как и остальные изменения Phase 1/2.

---

## 5. Изменённые файлы и состояние Git

**Исторический снимок на момент Phase 2.1** (не текущее состояние после Phase 2.2/2.3; сохранён как свидетельство):

- Ветка `main`, HEAD `d31edcb`.
- 29 tracked-файлов изменено/удалено: `1275 insertions(+), 572 deletions(-)`.
- 52 untracked-файла; из них 4 — `attached_assets/` с текстами запросов (не являются реализацией), остальные 48 — код, тесты, миграции, сгенерированные типы и `docs/`.
- Phase 2.1 добавила 6 untracked-файлов: `research-engine/errors.ts`, `guards.ts`, `heartbeat.ts`, `heartbeat.test.mjs`, `opportunity-ai/src/lib/research-state.ts`, `research-state.test.mjs`.
- Коммит не создавался; все изменения Phase 1/2/2.1 находятся в рабочем дереве и не зафиксированы в Git.

После этого снимка Phase 2.2 добавила DB/runtime-проверки и правки документации, Phase 2.3 — усиленный guard, CI workflow и `docs/PHASE_2_3_REPORT.md`. Коммит по-прежнему не создавался.

Основные изменения:

- `artifacts/api-server/src/routes/opportunity-ai.ts` — асинхронное создание run, 429 при лимите, `GET /research-runs`, cancel, owner-scoped views.
- `artifacts/api-server/src/index.ts` — запуск/остановка worker, graceful shutdown, закрытие pool.
- `artifacts/api-server/src/lib/research.ts` — удалён (старый синхронный engine).
- `artifacts/api-server/src/lib/dedupe.ts`, `rate-limit.ts` — новые файлы в рабочем дереве.
- `artifacts/api-server/package.json` — test script включает новые каталоги.
- `artifacts/api-server/tsconfig.json` — `allowImportingTsExtensions`, `noEmit` для native Node TS.
- `lib/api-spec/openapi.yaml` — аддитивные схемы/ручки (history, cancel, counters, sources).
- `lib/api-zod/**`, `lib/api-client-react/**` — регенерация клиентов.
- `lib/db/src/schema/opportunity-ai.ts` — Drizzle-схема новых таблиц/колонок.
- `lib/db/src/index.ts`, `lib/db/src/schema/index.ts`, `lib/db/tsconfig.json` — корректная загрузка TS-пакета под Node.
- `lib/db/migrations/0002_phase2_research_engine.sql` — новая миграция; в Phase 2.2 применена к одноразовой тестовой БД и **не применялась к production**.
- `artifacts/opportunity-ai/src/pages/pages.tsx` — история, источники, счётчики, cancel, partial/error states.
- `.env.example` — worker/лимиты/JASA-флаги.
- `docs/RESEARCH_ENGINE_ARCHITECTURE.md`, `docs/PHASE_2_REPORT.md` — документация.
- Все относительные импорты в новых модулях получили `.ts` (требование native Node ESM).

---

## 6. Новые зависимости и обоснование

**Новых runtime-зависимостей нет.** Использованы уже установленные:

- `drizzle-orm` / `pg` — queue через SQL `FOR UPDATE SKIP LOCKED`, транзакции.
- `@clerk/express` — существующая аутентификация.
- Существующий Tavily-клиент и SSRF-safe fetch.
- Node 24 `node:test` — тесты без новых пакетов.

Redis/RabbitMQ и отдельный сервис не добавлялись: очередь PostgreSQL достаточна для текущего масштаба и требований.

---

## 7. Изменения БД

Миграция `0002_phase2_research_engine.sql` (аддитивная; в Phase 2.2 применена к одноразовой тестовой БД `opportunityai_test` и **не применялась к production**):

- `agent_runs` (строки 38–47): `filters`, `planned_queries`, `queued_at`, `cancelled_at`, `total_sources`, `completed_sources`, `failed_sources`, `discovered_candidates`, `persisted_opportunities`, `error_summary`; индекс `(user_id, created_at)` (строка 49).
- `research_jobs` (строки 52–75): id, run_id (FK cascade), kind, source_key, status, attempts, max_attempts, available_at, locked_at/locked_by, started_at/finished_at, last_error, timestamps; unique `(run_id, kind, source_key)` (строка 70); индексы статуса/доступности и run (строки 72–74).
- `research_candidates` (строки 77–100): id, run_id (FK cascade), source_key, title, snippet, discovery_url, canonical_url, domain, status, dedupe_decision, opportunity_id (nullable FK set null), raw_metadata, discovered_at, timestamps; unique `(run_id, canonical_url)` (строка 95); индексы run/opportunity (строки 97–99).
- `source_registry` (строки 102–119): source_key PK, name, source_type, base_url, adapter_key, enabled, status, capabilities, rate_limit, timeout_ms, terms_status, last_success_at/failure_at, last_error; **секреты не хранятся**, пользовательских данных нет.
- CHECK-ограничения (строки 126, 131, 136, 141): job status/kind, candidate status, dedupe_decision; все добавлены как `NOT VALID`, чтобы не валидировать массово существующие строки.
- DROP/TRUNCATE/mass DELETE отсутствуют.

**Совместимость с `0001`:** миграция `0002` сама не создаёт `research_run_opportunities`, `opportunity_sources.source_role` и `evidence_records.source_id` — это объекты `0001_phase1_isolation.sql`. Приложение Phase 2 использует их в persistence, поэтому для runtime нужны **обе** миграции: сначала `0001`, затем `0002`. В Phase 2.2 обе применены на одноразовой БД (PASS); production-статус — NOT RUN.

---

## 8. Migration review и rollback

### 8.1. Характер изменений

- Только аддитивные операции: новые таблицы, колонки, индексы и `NOT VALID` CHECK-ограничения.
- Новые колонки имеют безопасные default; существующие строки не переписываются и не удаляются.
- Новые таблицы не влияют на старые запросы; старый код, не знающий о них, продолжит работать.
- `queued_at timestamptz NOT NULL DEFAULT now()` для существующих `agent_runs` заполняется временем миграции, а не фактическим временем постановки в очередь. Это семантический backfill-компромисс; для исторических run значение `queued_at` не является достоверным.
- `CHECK ... NOT VALID` не валидирует старые строки, но применяется к новым; это осознанный компромисс, а не полная гарантия целостности исторических данных.

### 8.2. FKs, индексы, уникальность, изоляция

- `research_jobs.run_id → agent_runs.id ON DELETE CASCADE`; `research_candidates.run_id → agent_runs.id ON DELETE CASCADE`.
- `research_candidates.opportunity_id → opportunities.id ON DELETE SET NULL` — кандидат сохраняется при удалении opportunity.
- Unique `(run_id, kind, source_key)` защищает от повторного enqueue одного и того же source job.
- Unique `(run_id, canonical_url)` защищает от дублей candidate в рамках run.
- Пользовательской изоляции на уровне новых таблиц нет: `research_jobs` и `research_candidates` не содержат `user_id`; изоляция обеспечивается через `run_id → agent_runs.user_id` в запросах API. Это корректно только при обязательной проверке owner scope в каждом запросе (она реализована в `run-view.ts`/`lifecycle.ts`).
- `source_registry` — глобальный справочник, не содержит пользовательских данных и секретов.

### 8.3. Rollback

Rollback описан в шапке миграции: удаление новых таблиц/колонок/индекса. Это **разрушительная** операция для очереди и истории кандидатов: перед rollback нужно остановить worker, дождаться/отменить jobs и экспортировать данные. Rollback `0001` отдельный и может не выполниться, если новая модель уже сохранила один URL на две opportunities; такие строки нужно согласовывать вручную, а не удалять. Автоматический безопасный rollback не предусмотрен.

### 8.4. Применение (Phase 2.2)

- Одноразовая PostgreSQL 16.15 (`postgres:16-alpine`, arm64) поднята в Docker Desktop: `127.0.0.1:55432`, БД `opportunityai_test`, отдельный пользователь `oa_test`. Пароль сгенерирован, хранится вне репозитория (mode 600) и не выводился.
- Проверка цели перед миграцией: host `127.0.0.1`, port `55432`, DB `opportunityai_test`, имя содержит `test`; `DATABASE_URL` production не использовался и не переиспользовался.
- Baseline: репозиторий не содержит baseline-миграции. Схема Phase 0 восстановлена из Drizzle-схемы HEAD (`d31edcb`) через `drizzle-kit push` на пустую тестовую БД; затем добавлены legacy-строки для проверки сохранности данных.
- `0001_phase1_isolation.sql` применена первой, `0002_phase2_research_engine.sql` — второй; обе завершились успешно, без ошибок.
- После применения проверены: 17 таблиц, FKs с `ON DELETE CASCADE/SET NULL`, unique-индексы `(run_id, kind, source_key)`, `(run_id, canonical_url)`, `(run_id, opportunity_id, source_id)`, индексы claim/reap, CHECK-ограничения (`NOT VALID` по замыслу миграций).
- Legacy-данные не удалены и не переписаны: до/после применения сохранены строки users/runs/opportunities/sources/evidence/events/links; фактические counts после runtime-проверок — в разделе 26.
- Dry-run и rollback на тестовой БД отдельно не выполнялись: миграции аддитивные, rollback описан как разрушительный (раздел 8.3) и не запускался.
- Production DB не изменялась; production-миграция **NOT RUN**.

---

## 9. Реализация queue

- **Persistent jobs** в PostgreSQL; job создаётся в той же транзакции, что и run.
- **Идемпотентный enqueue** через unique `(run_id, kind, source_key)` + `ON CONFLICT DO NOTHING` (`queue.ts`).
- **Claim:** один атомарный `UPDATE ... WHERE id = (SELECT ... FOR UPDATE SKIP LOCKED LIMIT 1)`, увеличивает `attempts`, ставит `locked_at/locked_by`, фильтрует run по `status IN ('queued','running')`; `ClaimedJob` содержит `workerId` (`locked_by`).
- **Owner-scoped transitions:** complete/fail/retry требуют `status='processing'`, `locked_by=workerId` и активный run; cancel требует ownership. Это не позволяет stale worker’у завершить или повторить чужой job (`queue.ts`).
- **Heartbeat:** `heartbeatJob(jobId, workerId)` продлевает `locked_at` только для текущего owner’а и активного run. Worker вызывает его каждые `max(1s, lockTimeout/3)` (по умолчанию 40s при lock timeout 120s).
- **Release:** `releaseJobLease` возвращает job в `queued` только при совпадении owner’а; используется при graceful shutdown.
- **Retry:** `scheduleJobRetry` возвращает job в `queued` с `available_at`.
- **Crash recovery:** `reapStaleJobs` возвращает в очередь или помечает failed/cancelled jobs с истёкшим `locked_at`; worker запускает reap периодически и финализирует затронутые runs.
- **Cancellation:** run помечается `cancelled`; все незавершённые (`queued` и `processing`) jobs отменяются, lock очищается (`cancelUnfinishedJobsForRun`). Heartbeat сразу получает `false`, worker прерывает работу; persistence guard блокирует запись.
- **Concurrency:** `RESEARCH_WORKER_CONCURRENCY` (default 2, максимум 16); poll interval 2s; лимит активных run на пользователя 3.
- **Runtime limits:** run timeout 120s, job timeout 90s, lock timeout 120s; настраиваются env.
- `markQueuedJobsFailed` (`queue.ts`) в текущем коде не используется — мёртвый путь, не влияющий на поведение, но увеличивающий поверхность сопровождения.

**Гарантия против двойного выполнения:** SKIP LOCKED + heartbeat (`locked_at` обновляется, пока worker жив) + owner-scoped transitions. При потере ownership worker прекращает работу, а persistence/candidate guards отклоняют записи. Runtime-подтверждение — DB-тесты **I, L–P** (PASS на одноразовой БД) и runtime-сценарии S2/S4 (раздел 26).

---

## 10. Retry и recovery

Retryable: timeout, connection reset/network, 429, 502/503/504, provider unavailable, временные ошибки БД в рамках job (`policy.ts:36`).  
Non-retryable: 400/401/403, invalid URL, forbidden domain, SSRF-политика, terms restricted, постоянная validation-ошибка.

- Exponential backoff: база 1s, cap 30s, jitter 0.5–1.0 (`policy.ts:55–75`).
- `Retry-After` учитывается безопасно и ограничивается cap.
- Максимум попыток — `max_attempts` (default 3), затем job failed и событие `source_failed` (`policy.ts:85`).
- Отдельный fetch страницы имеет 2 попытки и общий deadline job; при исчерпании — terminal/partial, без бесконечных циклов.
- При отмене run retry не планируется.
- Recovery: истёкшие блокировки освобождаются, attempts сохраняются, exhausted jobs помечаются failed; run финализируется как `partial`/`failed` по фактическим данным.
- Ошибки санитизируются (`sanitizeErrorMessage`), секреты/HTML не попадают в `last_error` и события (`policy.ts:131`).

Unit-тесты policy подтверждают retryable/non-retryable, backoff/cap, jitter, Retry-After, исчерпание попыток и решение о статусе run. DB-runtime retry/recovery подтверждены тестами **H, I** и runtime-сценарием S2 (PASS).

---

## 11. Worker lifecycle

- `startResearchWorker` запускается после `server.listen`; отключается через `RESEARCH_WORKER_ENABLED=false`.
- Poll interval 2s; concurrency default 2, максимум 16; каждые пять тиков выполняется `reapStaleJobs`.
- `runJob` выполняет claim → heartbeat start → execute → обработку ошибки; `handleJobFailure` применяет retry/fail policy, но не пишет для потерянного lease.
- Каждый job получает `AbortController`; heartbeat при потере ownership/ошибке прерывает controller, checkpoints в `job-runner` вызывают `throwIfLeaseLost`.
- `stopResearchWorker(timeoutMs=5000)` прекращает claim, прерывает активные jobs, ждёт in-flight и освобождает lease (`releaseJobLease`); затем `index.ts` закрывает pool. При превышении таймаута lease всё равно освобождается, а crash recovery остаётся через reaper.
- Graceful shutdown реализован в коде; runtime-проверка **graceful shutdown / release** отдельно не выполнялась (S2 проверяет crash recovery через SIGKILL, а не graceful stop); DB-тест **N** подтверждает семантику release и единственного claim.
- Worker работает в процессе API-сервера; это отделяет выполнение от HTTP-запроса, но не даёт независимого масштабирования/изоляции процесса.

---

## 12. Реализация adapters

Единый контракт (`SourceAdapter`): `validateConfig`, `search`, `fetch`, `normalize`, `getCapabilities`, `getHealth`; ошибки — `SourceAdapterError` с кодом/retryable/httpStatus/retryAfterMs.

- **Tavily:** переиспользует существующий клиент и ключ; проверяет конфигурацию без сетевого вызова; ограничивает запросы и результаты; дедуплицирует канонические URL; сохраняет исходный URL; mapping 429/5xx/401/403/timeout/parse/network; не логирует ключ. Ошибка Tavily не останавливает другие источники (`searchSources` изолирует outcomes). Заявленный `rateLimit: 30 rpm` — метаданные registry; проактивное ограничение запросов не реализовано.
- **Official Page:** только fetch, без поиска (`official-page.ts`); использует существующую SSRF-защиту `fetchReadablePage`: валидация URL, DNS pinning, блокировка private/local, revalidation редиректов, лимиты размера/времени, content-type, извлечение текста. Capability `official_verification` **удалена** из контракта и определения в Phase 2.1; official-верификация и fact-level verification не выполняются, сохраняется `sourceRole: "discovery"`.
- **JASA:** отдельный модуль, `enabled: false` (`jasa.ts:23`), `termsStatus: "restricted"` (`jasa.ts:27`), fixture-only нормализация; `search` не выполняет сетевых запросов и возвращает `terms_restricted` (`jasa.ts:99–104`); `validateConfig` всегда false (`jasa.ts:81`); `JASA_INGESTION_APPROVED=true` сам по себе недостаточен.
- **Registry:** централизованные определения без секретов; `isIngestionAllowed` требует `enabled` и `termsStatus === "allowed"` (`registry.ts:16–20`); `createSearchAdapters` возвращает только разрешённые источники (`registry.ts:38–44`), сейчас `["tavily"]`.
- **Candidate normalization:** консервативная; не выдумывает дедлайны, eligibility, статусы и организаторов.

---

## 13. JASA ограничения

- Автоматический production ingestion из JASA **запрещён** из-за Terms 8.2; адаптер выключен по умолчанию и не участвует в `createSearchAdapters`.
- Сетевые запросы к JASA в коде и тестах отсутствуют.
- Synthetic fixtures явно помечены как синтетические и не выдаются за реальные данные JASA.
- `terms_status` сохраняется в registry/health и доступен API.
- Включение возможно только после письменного разрешения/пересмотра Terms и отдельного решения; флаг окружения — не разрешение.

---

## 14. Поведение pipeline

- **Plan job** (`job-runner.ts:53`) строит queries (LLM с таймаутом, deterministic fallback), сохраняет `planned_queries` и делает fan-out: по одному source job на каждый разрешённый адаптер (`job-runner.ts:84`).
- **Source job** (`job-runner.ts:218`) проверяет definition/ingestion/deadline, выполняет `searchSources`, нормализует candidates, дедуплицирует, извлекает страницы с retry, классифицирует directory-страницы, сохраняет страницы и обновляет статусы candidates.
- **Partial success:** ошибка одного источника не ломает остальные; `decideRunStatus` возвращает `partial` при failed source/candidate, `failed` при отсутствии источников/сохранённых записей, `completed` при успехе (`policy.ts:123`).
- **Finalization:** счётчики пересчитываются из фактических jobs/candidates/links; `finalizeRunIfIdle` делает условный UPDATE `status IN ('queued','running')`, поэтому финализация не выполняется дважды (`lifecycle.ts:168`).
- **Cancellation:** отмена помечает run `cancelled` и отменяет все незавершённые jobs. `executeSourceJob` проверяет signal и `isRunCancelled` перед candidate creation, перед persistence и перед completion. Внутри транзакции `persistSourcePage`/`ensureCandidate` `assertRunWritable` блокирует run row `FOR UPDATE` и отклоняет запись, если run уже терминальный. Уже сохранённые результаты сохраняются; повторная отмена идемпотентна. Строгий критерий реализован; DB O/P — **PASS**, runtime S3 — **PASS**.
- **Candidate ≠ verified opportunity:** при сохранении выставляются `deadline: null` (`persist.ts:82`), `eligibilityStatus: "unknown"` (`persist.ts:87`), `availabilityStatus: "unverified"` (`persist.ts:88`), `lastVerifiedAt: null` (`persist.ts:89`). Никакие дедлайны/eligibility не выдумываются.
- **Provenance:** opportunity source получает `sourceRole: "discovery"` (`persist.ts:97`); evidence имеет `evidenceStatus: "source_supported"` (`persist.ts:110`) и фактическую цитату; создаются source/evidence/link-связи. Ограничение: один и тот же canonical URL от двух провайдеров схлопывается в одного candidate из-за unique `(run_id, canonical_url)`; provenance второго провайдера не создаёт отдельную строку candidate (дедупликация при этом классифицируется корректно).
- **Dedupe:** 4 уровня; автоматическое слияние только для exact duplicate (`persist.ts:132`, `persist.ts:132–180`); probable/possible остаются отдельными.
- **Idempotency:** уникальные индексы и условные вставки; подтверждено кодом и DB-тестом K **PASS**.

---

## 15. API и frontend

### 15.1. API

- `POST /research-runs` (`opportunity-ai.ts:288`) — аутентификация, валидация, `createResearchRun`, ответ `201`; `429` при `ActiveRunLimitError`; поиск/pipeline в запросе не выполняются.
- `GET /research-runs` (`opportunity-ai.ts:276`) — owner-scoped история.
- `GET /research-runs/:id` (`opportunity-ai.ts:315`) — owner-scoped run view.
- `POST /research-runs/:id/cancel` (`opportunity-ai.ts:331`) — owner-scoped, idempotent для terminal run.
- `GET /research-runs/:id/events` (`opportunity-ai.ts:352`) — owner-scoped события.
- Без аутентификации — `401` (`requireUserId`); owner scope реализован в `run-view.ts` и `lifecycle.ts`.

### 15.2. Frontend

`AgentPage` (`artifacts/opportunity-ai/src/pages/pages.tsx:104`) использует реальные хуки:

- `useListResearchRuns` — история, limit 10, polling 10s (`pages.tsx:110`).
- `useGetResearchRun` — run, polling 3s до terminal (`pages.tsx:111`).
- `useGetResearchEvents` — события, polling 4s (`pages.tsx:118`).
- `useCancelResearchRun` — cancel только для активного run (`pages.tsx:109`, обработчик `pages.tsx:123`, кнопка `pages.tsx:125`).
- Отображаются статус, реальные источники с candidate/persisted/error, счётчики, timeline, `errorSummary`, `providerMessage`, результаты.
- History loading/error обрабатываются; start error показывает сообщение, включая подсказку про лимит активных run.
- Данные не фальсифицируются; результаты берутся из API.

Phase 2.1 добавила состояния (`research-state.ts`):

- Run panel: loading («Loading research status…»), error с retry, ready; stale refresh error показывается отдельным баннером.
- Events: loading, error с retry, empty, ready; частичные данные не скрываются.
- Cancel: pending-состояние с disabled кнопкой, видимая ошибка и guard против повторного запроса.
- Счётчик «Failed» по-прежнему показывает только `failedSources`; page/candidate-ошибки видны через `errorSummary` и events. Это семантическое ограничение, не скрытие ошибок.
- Prefilled goal по умолчанию — не фиктивные данные, но повышает риск случайного запуска; это UX-решение, не дефект данных.
- Ручная проверка loading/error/partial/cancel в браузере против живого backend/БД — **NOT RUN**; чистые функции состояний покрыты 4 unit-тестами, typecheck и build проходят.

---

## 16. Тесты: команды, exit codes и результаты (Phase 2.2, фактические)

Окружение: macOS arm64, Node v24.21.0, pnpm 9.15.9. Одноразовая PostgreSQL 16.15 в Docker (`127.0.0.1:55432`, `opportunityai_test`, пользователь `oa_test`). Внешние API не вызывались; runtime использует замоканные ответы (раздел 26).

| # | Команда | Exit code | Результат (фактический) |
| --- | --- | --- | --- |
| 1 | `npx --yes pnpm@9.15.9 --filter @workspace/api-server test` | **0** | tests 86, pass 71, fail 0, skipped 15, todo 0 |
| 2 | `TEST_DATABASE_URL=… npx --yes pnpm@9.15.9 --filter @workspace/api-server exec node --test src/lib/isolation.integration.test.mjs src/lib/research-engine/queue.integration.test.mjs` | **0** | tests 16, pass 16, fail 0, skipped 0, todo 0 (A–P, включая 15 DB-тестов) |
| 3 | `npx --yes pnpm@9.15.9 typecheck` | **0** | 4 проекта, все Done |
| 4 | `npx --yes pnpm@9.15.9 --filter @workspace/api-server build` | **0** | `dist/index.mjs` собран, build успешен |
| 5 | `npx --yes pnpm@9.15.9 --filter @workspace/opportunity-ai build` | **1** | FAIL только из-за отсутствия обязательных env `PORT`/`BASE_PATH` в `vite.config.ts` (pre-existing требование, не дефект Phase 2) |
| 6 | `PORT=5173 BASE_PATH=/ npx --yes pnpm@9.15.9 --filter @workspace/opportunity-ai build` | **0** | 1832 modules; `index-DWGLoclw.css` 110.30 kB; `index-Vo_ARujN.js` 517.70 kB; built in 1.28s; только warning по chunk size |
| 7 | `npx --yes pnpm@9.15.9 --filter @workspace/opportunity-ai test` | **0** | tests 4, pass 4, fail 0 |
| 8 | `git diff --check` | **0** | whitespace-ошибок нет |

Пояснения:

- Команда 1 по-прежнему показывает **15 skipped**, потому что в окружении не заданы `TEST_DATABASE_URL` и `ALLOW_TEST_DB_RESET=1`; это не pass. Те же 15 тестов выполнены отдельно (команда 2) на одноразовой БД и прошли.
- F (`identical opportunities link only when title, organizer, and canonical URL agree`) не имеет skip-guard и входит в 16/16; он не заменяет DB-тесты.
- Команда 5 запускалась «как есть» по требованию задания; ошибка возникает до сборки из-за обязательных env в конфиге Vite. В этом окружении успешная web-сборка требует именно `PORT=5173 BASE_PATH=/` (команда 6); без них `vite.config.ts` падает.
- Runtime-проверка (S1–S5) и UI-проверка описаны в разделе 26; ручной UI — **NOT RUN**, реальный внешний E2E — **NOT RUN**.
- Результаты таблицы — исторические для Phase 2.2. Phase 2.3 перезапустила unit-набор (88 PASS) и DB-интеграцию (16/16 PASS) с усиленным guard; команды и exit codes — в `docs/PHASE_2_3_REPORT.md`.

---

## 17. DB-интеграционные тесты A–E и G–P (выполнены в Phase 2.2)

Условие запуска: `TEST_DATABASE_URL` задан и содержит `test` (регистронезависимо) **или** `ALLOW_TEST_DB_RESET=1`. Это историческое условие Phase 2.2; в Phase 2.3 guard усилен: обязательны `ALLOW_TEST_DB_RESET=1`, `TEST_DATABASE_URL`, strict allowlist/`TEST_EXPECTED_DB_NAME`, локальный host (или явный remote allowlist), запрещены production-like host и query-overrides. Детали — `docs/PHASE_2_3_REPORT.md`. Использована одноразовая PostgreSQL 16.15 с применёнными `0001` и `0002`; Clerk/внешняя сеть не требовались (D использует fake request).

Команда и результат:

```text
$ TEST_DATABASE_URL=… npx --yes pnpm@9.15.9 --filter @workspace/api-server \
    exec node --test src/lib/isolation.integration.test.mjs \
    src/lib/research-engine/queue.integration.test.mjs
… (A–P; 16/16)
ℹ tests 16  ℹ pass 16  ℹ fail 0  ℹ skipped 0
exit 0
```

| ID | Точное имя теста | Файл:строка | Статус | Фактический результат |
| --- | --- | --- | --- | --- |
| A | `two users cannot see each other's run-linked opportunities` | `isolation.integration.test.mjs:44` | **PASS** | 926 ms; изоляция двух пользователей подтверждена |
| B | `direct ID access is denied without a run link or save` | `isolation.integration.test.mjs:108` | **PASS** | 39 ms; прямой доступ без link/save отклонён |
| C | `results of two runs are not mixed` | `isolation.integration.test.mjs:168` | **PASS** | 16 ms; результаты двух run не смешиваются |
| D | `a missing local user row is created before dependent writes` | `isolation.integration.test.mjs:224` | **PASS** | 4 ms; `ensureUser` создаёт local user row |
| E | `multiple discovery sources are retained and official provenance is not overwritten` | `isolation.integration.test.mjs:239` | **PASS** | 24 ms; discovery provenance сохранён |
| G | `enqueue is idempotent and every job is claimed once` | `research-engine/queue.integration.test.mjs:56` | **PASS** | 934 ms; ровно один claim |
| H | `a retried job waits for its next available time and cannot be double-scheduled` | `research-engine/queue.integration.test.mjs:83` | **PASS** | 19 ms; retry не планируется дважды |
| I | `stale worker locks are recovered and exhausted jobs fail` | `research-engine/queue.integration.test.mjs:110` | **PASS** | 23 ms; stale lock recovery/exhaustion |
| J | `cancelling a run is owner-scoped, idempotent, and stops queued work` | `research-engine/queue.integration.test.mjs:142` | **PASS** | 25 ms; cancel owner-scoped и идемпотентен |
| K | `page persistence is idempotent and keeps uncertain editions separate` | `research-engine/queue.integration.test.mjs:174` | **PASS** | 54 ms; повторная persistence идемпотентна |
| L | `only the lease owner can renew, and a heartbeat keeps an expired-looking job alive` | `research-engine/queue.integration.test.mjs:237` | **PASS** | 10 ms; heartbeat удерживает lease |
| M | `a stale worker cannot renew, complete, fail, retry, cancel, or release another worker's job` | `research-engine/queue.integration.test.mjs:266` | **PASS** | 9 ms; stale owner заблокирован во всех переходах |
| N | `a released lease is claimable by exactly one other worker` | `research-engine/queue.integration.test.mjs:299` | **PASS** | 12 ms; ровно один новый claim |
| O | `cancellation aborts persistence and stops new candidates after the run is terminal` | `research-engine/queue.integration.test.mjs:327` | **PASS** | 23 ms; запись после terminal отклонена |
| P | `a stale worker cannot persist even while another worker owns the job` | `research-engine/queue.integration.test.mjs:397` | **PASS** | 12 ms; stale writer отклонён |

Изменения тестового harness в Phase 2.2 (не продуктового кода):

- **D:** `fakeRequest` теперь помечает auth-handler символом `Symbol.for("@clerk/express.auth")` и передаёт `tokenType: "session_token"`/`isAuthenticated`, чтобы реальный `getAuth` → `getAuthObjectForAcceptedToken` возвращал signed-in user. Без этого Clerk возвращал signed-out объект.
- **C:** `getOpportunityIdsForRun` импортируется из `research-run-results.ts` (функция перемещена туда).
- **N:** гонка двух параллельных claim проверяет «ровно один не-null claim», а не конкретного победителя.

Что покрывают L–P (регрессии Phase 2.1) — все PASS на живой БД:

- **L** — `heartbeatJob` продлевает lease только владельцу; reaper не забирает «ожившую» job.
- **M** — после смены `locked_by` старый worker не может renew/complete/fail/retry/cancel/release.
- **N** — `releaseJobLease` возвращает job в очередь, ровно один другой worker её захватывает.
- **O** — после терминального статуса run persistence отклоняется (`RunNotWritableError`); сохранённые результаты остаются.
- **P** — stale worker не может persist, даже если job принадлежит другому worker (`JobLeaseLostError`).

**Вывод:** все 15 DB-тестов PASS; skipped-статус снят. Это подтверждает user/run isolation, queue/claim, retry/recovery, heartbeat/lease ownership, cancellation guard и stale-writer защиту на реальной PostgreSQL.

---

## 18. Security findings

Критических уязвимостей в проверенном коде не обнаружено. Ниже — findings и ограничения; они не скрываются и не понижаются в статусе.

| Область | Статус | Finding |
| --- | --- | --- |
| SSRF | PASS | Official Page использует существующий `fetchReadablePage`; tests официальной страницы и SSRF-политики проходят |
| JASA / Terms 8.2 | PASS | Адаптер disabled, `termsStatus=restricted`, сетевых вызовов нет; fixtures синтетические |
| Secrets | PASS | Tavily key не логируется/не попадает в события/health; health-записи санитизируются |
| AuthN/AuthZ | PASS | `requireUserId` → 401; run/history/cancel/events owner-scoped; DB A–E PASS |
| User isolation | PASS | A–E и J/M/O/P PASS на живой БД (межпользовательская изоляция подтверждена DB-интеграционными тестами); runtime S1–S5 выполнялись как отдельные сценарии и **не проверяли cross-user isolation независимо** |
| Cancellation integrity | **PASS** | Транзакционный guard `assertRunWritable`; DB O/P PASS; runtime S3: отмена во время обработки → 0 сохранённых результатов и статус `cancelled` |
| Capability accuracy | **PASS** | `official_verification` удалена из `SourceCapability` и объявления адаптера; unit-тест проверяет отсутствие |
| Rate limiting | PARTIAL | API rate limit in-memory/per-process, не распределённый; Tavily `30 rpm` не enforced проактивно |
| Worker lease | **PASS** | DB L–N PASS; runtime S4: job дольше lock timeout (25.3 s) завершён с `attempts=1`; runtime S2: crash recovery с повторным claim (`attempts=2`) |
| LLM privacy | NOTE | При наличии `OPENAI_API_KEY` goal и выбранные поля профиля отправляются в LLM; секреты не отправляются |
| Migration safety | PASS | Аддитивная; применена на одноразовой БД с сохранением legacy-данных; rollback остаётся разрушительным и не запускался; production не изменялась |
| Production impact | PASS | Production DB не изменялась, deploy не выполнялся, commit не создавался |

Ни один critical security-дефект не выявлен. Дефекты D1 (отмена/persistence) и D2 (lease/heartbeat) подтверждены на реальной PostgreSQL (O/P, L–N) и runtime-сценариями S2–S4.

---

## 19. Известные ограничения

1. Реальный E2E с внешними источниками (реальные Tavily/страницы) не выполнялся: runtime-проверка использует замоканные внешние ответы и одноразовую БД; production ingestion запрещён.
2. Ручная UI-проверка в браузере не выполнялась: нет Clerk-ключей/сессии. Состояния покрыты pure-тестами и сборкой, но не живым backend.
3. Production-миграция и deploy не выполнялись; `0001`/`0002` проверены только на одноразовой БД.
4. Одинаковый canonical URL, найденный двумя провайдерами, схлопывается в одного candidate (unique `run_id + canonical_url`); provenance второго провайдера не создаёт отдельную строку candidate. Детали и аддитивное предложение — `docs/PHASE_2_3_REPORT.md`.
5. Worker работает в процессе API-сервера; нет независимого масштабирования/изоляции процесса.
6. API rate limit in-memory, не распределённый.
7. LLM-планирование зависит от `OPENAI_API_KEY`; при недоступности используется deterministic fallback (по дизайну).
8. CHECK-ограничения миграций добавлены `NOT VALID`: старые строки не валидируются, новые проверяются. Это осознанный компромисс.
9. Tavily rate limit заявлен в registry, но не enforced проактивно.
10. Official verification не реализуется; capability удалена из контракта (выбран вариант B).
11. `queued_at` для исторических run заполняется временем миграции, а не фактическим.
12. `markQueuedJobsFailed` не используется.
13. CI с PostgreSQL: в Phase 2.3 подготовлен `.github/workflows/ci.yml` (отдельный unit job и DB job на эфемерном PostgreSQL service); workflow в этом окружении **NOT RUN** (нет GitHub runner), проверен только синтаксис YAML.
14. Heartbeat проверен runtime-сценарием S4 (job 25.3 s при lock timeout 10 s) и DB L–N, но экстремальная голодовка event-loop под нагрузкой не измерялась.
15. Graceful shutdown/lease release на уровне процесса отдельно не проверялся; семантика release подтверждена DB-тестом N, crash recovery — runtime S2 (SIGKILL).
16. Runtime harness (вне репозитория) симулирует Clerk auth branded `req.auth` и перехватывает только внешний сетевой ввод-вывод; реальные маршруты, БД, worker и SQL выполняются.
17. Одноразовая тестовая БД и пароль хранятся вне репозитория; после завершения проверок контейнер можно удалить.

---

## 20. BLOCKED / NOT RUN проверки (после Phase 2.2)

Закрыты в Phase 2.2: DB integration A–E/G–P (PASS), миграции на disposable БД (PASS), runtime queue/claim/reap/cancel/persistence/heartbeat/partial (PASS S1–S5).

| Проверка | Статус | Причина | Как разблокировать |
| --- | --- | --- | --- |
| Graceful shutdown / lease release на уровне процесса | NOT RUN | проверялась семантика release (DB N) и crash recovery (S2), но не graceful SIGTERM с активным job | тестовое окружение: SIGTERM во время job, проверить release и повторный claim |
| Реальный E2E с внешними источниками | NOT RUN | нет разрешённых production/test ключей и источников; runtime использует mock | тестовая БД + тестовые ключи Tavily + разрешённые источники |
| Ручная проверка UI (loading/status/events/error/pending/cancel/empty/partial) | NOT RUN | нет Clerk-ключей/сессии; браузерная проверка невозможна | Clerk test keys + тестовый backend (раздел 26.6) |
| Production-миграция `0001`/`0002` | NOT RUN | запрещено без отдельного разрешения | явное разрешение, backup/restore plan, окно миграции |
| Deploy | NOT RUN | вне рамок Phase 2 | отдельное разрешение |

---

## 21. Риски

- **Production-миграция:** проверена на одноразовой БД, но не на production; `queued_at` для исторических run получает время миграции, а CHECK-ограничения остаются `NOT VALID`. Нужны backup/restore plan и окно миграции.
- **Общий процесс worker+API:** тяжёлый job может влиять на HTTP-latency; смягчено concurrency limit и bounded timeouts.
- **Отмена:** guard подтверждён DB O/P и runtime S3; остаточный риск — блокировки `agent_runs`/`research_jobs` под высокой нагрузкой не измерялись.
- **Lease/heartbeat:** подтверждено L–N и S4 (job 25.3 s при timeout 10 s); при экстремально долгом event-loop tick продление всё ещё может опоздать.
- **Реальный E2E:** runtime использует замоканные Tavily/страницы; поведение реальных провайдеров, лимитов и разметки не проверено.
- **UI:** состояния проверены unit-тестами и сборкой, но не в браузере; возможны расхождения в реальном рендере/сети.
- **Мок-граница runtime:** Clerk auth симулирован, внешние ответы замоканы; БД, маршруты и worker — реальные.
- **Ложные слияния:** исключены автоматическим слиянием только exact; probable/possible остаются отдельными.
- **JASA:** юридическое ограничение остаётся; включение без разрешения недопустимо.
- **Секреты:** ключи не пишутся в логи/события/health; тестовый пароль хранится вне репозитория.
- **LLM privacy:** профильные поля уходят в LLM при наличии ключа; нужно минимизировать/документировать.

---

## 22. Критерии приёмки Phase 2

Каждый критерий имеет **один** статус; пояснения не меняют статус.

### Research Engine

| # | Критерий | Статус | Доказательство |
| --- | --- | --- | --- |
| 1 | Research создаётся через API | **PASS** | `opportunity-ai.ts:288`; typecheck |
| 2 | HTTP request не ждёт завершения исследования | **PASS** | handler создаёт run/job и отвечает `201`; pipeline в worker |
| 3 | Research попадает в persistent queue | **PASS** | schema + `enqueueJob`; runtime S1: plan/source jobs в БД |
| 4 | Worker выполняет задачу отдельно | **PASS** | `worker.ts:37`, `worker.ts:88`; runtime S1 |
| 5 | Статусы корректны | **PASS** | `policy.ts:123`, `lifecycle.ts`; DB K/J/O/P + runtime S1–S5 |
| 6 | Прогресс основан на реальных событиях | **PASS** | events/counters из БД; runtime S1–S5 |
| 7 | Результаты сохраняются | **PASS** | `persist.ts`; DB K/O/P; runtime S1/S5 |
| 8 | История доступна пользователю | **PASS** | API + UI; runtime S1–S5 через API |

### Queue

| # | Критерий | Статус | Доказательство |
| --- | --- | --- | --- |
| 9 | Jobs сохраняются в БД | **PASS** | schema/queue; runtime S1–S5 |
| 10 | Нет двойного выполнения | **PASS** | G/N/M PASS на БД; runtime S2/S4 |
| 11 | Retry работает | **PASS** | `policy.ts` unit; DB H PASS |
| 12 | Backoff работает | **PASS** | unit backoff/jitter/cap |
| 13 | Crash recovery работает | **PASS** | I PASS; runtime S2 (SIGKILL → reclaim `attempts=2`) |
| 14 | Cancellation останавливает queued work | **PASS** | J PASS; runtime S3 |
| 15 | Cancellation предотвращает persistence | **PASS** | O/P PASS; runtime S3 (0 persisted) |
| 16 | Идемпотентность подтверждена тестами | **PASS** | G–P PASS на БД |
| 17 | Owner-scoped cancel/history | **PASS** | code + A–E/J PASS |

### Sources

| # | Критерий | Статус | Доказательство |
| --- | --- | --- | --- |
| 18 | Централизованный Source Registry | **PASS** | `registry.ts` |
| 19 | Единый adapter contract | **PASS** | `types.ts` |
| 20 | Tavily использует существующую интеграцию | **PASS** | `tavily.ts` + tests |
| 21 | Official Page использует SSRF protection | **PASS** | `official-page.ts` + tests |
| 22 | JASA подготовлен и выключен | **PASS** | `jasa.ts` + tests |
| 23 | Ошибка одного источника не ломает другие | **PASS** | `search.ts` unit |
| 24 | Capability соответствует реальному поведению | **PASS** | `official_verification` удалена из union и адаптера; тест отсутствия |

### Data Integrity

| # | Критерий | Статус | Доказательство |
| --- | --- | --- | --- |
| 25 | Candidate отделён от Verified Opportunity | **PASS** | `persist.ts:80–87` |
| 26 | Provenance сохраняется | **PASS** | `persist.ts:95–108`; E PASS |
| 27 | Дедупликация не объединяет разные программы | **PASS** | dedupe tests; K PASS |
| 28 | Повторный запуск не создаёт неконтролируемые дубликаты | **PASS** | K PASS + unique indexes на БД |
| 29 | Данные пользователей изолированы | **PASS** | A–E/J/M/O/P PASS на БД |
| 30 | Не выдумываются deadlines/eligibility/verified | **PASS** | `persist.ts:80–87` |

### Reliability / Operations

| # | Критерий | Статус | Доказательство |
| --- | --- | --- | --- |
| 31 | Нет бесконечных повторов | **PASS** | max attempts + cap |
| 32 | Лимиты API и параллельности | **PASS** | rate-limit, concurrency |
| 33 | Worker корректно завершается | **PASS** (code) | `stopResearchWorker`; graceful shutdown runtime **NOT RUN**, release semantics N PASS |
| 34 | Ошибки документируются | **PASS** | events, errorSummary, last_error; runtime S5 |
| 35 | Partial success работает | **PASS** | policy unit; runtime S5 (partial, 1 результат сохранён) |
| 36 | Lease heartbeat | **PASS** | heartbeat + L–N PASS; runtime S4 |
| 37 | Миграции проверены на disposable БД | **PASS** | `0001`+`0002` применены; схема/FK/index/constraints проверены |
| 38 | Production-миграция / deploy | **NOT RUN** | запрещено; production DB не изменялась |

### Frontend

| # | Критерий | Статус | Доказательство |
| --- | --- | --- | --- |
| 39 | Реальные API-данные статуса/истории/источников/счётчиков | **PASS** | `pages.tsx:104–125` |
| 40 | Partial/error/cancel отображаются | **PASS** | errorSummary/providerMessage/cancel button |
| 41 | Loading/error для run/events | **PASS** | `runPanelView`/`eventsView` + UI branches; 4 pure tests; manual UI NOT RUN |
| 42 | Error-состояние cancel | **PASS** | `cancellationError` + `text-cancel-error`; duplicate guard; tests |
| 43 | Нет фиктивных результатов | **PASS** | данные из API; prefilled goal — UX, не fake data |
| 44 | Ручная проверка в браузере | **NOT RUN** | нет Clerk-ключей/сессии; инструкция — раздел 26.6 |

### Testing

| # | Критерий | Статус | Доказательство |
| --- | --- | --- | --- |
| 45 | API/unit tests | **PASS** | 86 tests: 71 pass, 0 fail, 15 skipped в default-run; все 15 отдельно PASS с БД |
| 46 | Retry tests | **PASS** | policy tests + H |
| 47 | Pipeline tests | **PASS** | search/persist unit + K |
| 48 | Security tests (доступные) | **PASS** | F + trust-proxy + A–E/G–P |
| 49 | DB integration A–E | **PASS** | 5/5 PASS на одноразовой БД |
| 50 | DB integration G–P | **PASS** | 10/10 PASS на одноразовой БД |
| 51 | Typecheck | **PASS** | exit 0 |
| 52 | Backend build | **PASS** | exit 0 |
| 53 | Frontend build | **PASS** | exit 0 с `PORT`/`BASE_PATH`; bare-команда exit 1 из-за отсутствия env |
| 54 | Regression | **PASS** | 71 pass, 0 fail; 15 DB-тестов PASS отдельно |
| 55 | Реальный E2E с внешними источниками | **NOT RUN** | нет тестовых ключей/источников; runtime замокан |
| 56 | Валидация миграций на disposable БД | **PASS** | `0001`+`0002` применены, схема проверена; rollback не запускался |
| 57 | Полная приёмка с БД и runtime | **PASS (в границах проверки)** | DB-интеграция и S1–S5 PASS в своих областях; это **не** полная приёмка Phase 2: UI manual и real E2E — NOT RUN, production-миграция/deploy — NOT RUN |

### Docs

| # | Критерий | Статус | Доказательство |
| --- | --- | --- | --- |
| 58 | Architecture doc существует и точен | **PASS** | `docs/RESEARCH_ENGINE_ARCHITECTURE.md`; исправлены official verification, статусы, child/active runs, limitations |
| 59 | Report содержит ограничения и blocked checks | **PASS** | этот файл |
| 60 | Нет неподтверждённых completion claims | **PASS** | статус ACCEPTED WITH BLOCKERS; skipped не названы pass |
| 61 | Deployment prerequisites описаны | **PASS** | раздел 23 |

---

## 23. Deployment prerequisites

До запуска Phase 2 в любом общем окружении:

1. **Тестовая БД:** сделано в Phase 2.2 — одноразовая PostgreSQL, `0001`→`0002`, проверка схемы, DB-тесты и runtime. Повторить в целевом тестовом окружении (не production).
2. **DB integration:** `TEST_DATABASE_URL` на disposable БД; A–E и G–P — **PASS 15/15**; при изменении кода прогнать повторно.
3. **Миграции:** на одноразовой БД применены успешно; для production нужно отдельное явное разрешение и окно миграции, backup/restore plan. Rollback `0002` уничтожает queue/candidates; rollback `0001` может потребовать ручного согласования provenance.
4. **Конфигурация:** `DATABASE_URL`, Clerk keys, `TAVILY_API_KEY`, `OPENAI_API_KEY` (опционально), `RESEARCH_WORKER_ENABLED`, лимиты worker/run/job/lock; для сборки frontend — `PORT` и `BASE_PATH`.
5. **JASA:** оставить `enabled=false`/`terms_status=restricted`; не включать без письменного разрешения; `JASA_INGESTION_APPROVED` не является разрешением.
6. **Сеть/SSRF:** сохранить egress-политику и SSRF-защиту; не добавлять адаптеры, обходящие `fetchReadablePage`.
7. **Наблюдаемость:** мониторинг `research_jobs` (queued/processing/failed), stale locks, heartbeat/release, source health, errorSummary; алерты на рост failed/partial.
8. **E2E:** провести реальный run с тестовыми ключами и источниками; проверить partial/failed/cancel и отсутствие утечек секретов. Сейчас **NOT RUN**.
9. **UI:** ручная проверка loading/status/events/error/pending/cancel/empty/partial в браузере против тестового backend. Сейчас **NOT RUN**.
10. **Production deploy:** только после E2E и UI-проверок, а также отдельного разрешения на production-миграцию. DB/runtime-проверки и кодовые фиксы уже выполнены.

---

## 24. Рекомендация

### ACCEPTED WITH BLOCKERS

Обоснование:

- Архитектура Phase 2 реализована в одном engine, без второго Research Engine и без новых runtime-зависимостей.
- Все DB-интеграционные тесты A–E и G–P **PASS (15/15)** на одноразовой PostgreSQL; default suite: 71 pass, 0 fail.
- Миграции `0001`/`0002` применены и проверены на disposable БД: таблицы, FKs, unique/partial indexes, CHECK-ограничения, сохранность legacy-данных.
- Runtime-сценарии S1–S5 **PASS**: асинхронный API (68 ms), персистентность job, crash recovery (`attempts=2`), отмена во время обработки (0 persisted), heartbeat (25.3 s при lock timeout 10 s, `attempts=1`), partial success с сохранением результата.
- Кодовые дефекты D1–D4 закрыты и подтверждены; критических security-дефектов не найдено.
- Однако полная приёмка невозможна без ручной UI-проверки, реального внешнего E2E и отдельного разрешения на production-миграцию/deploy.

**Условия снятия blockers:**

1. Проверить UI вручную в браузере (loading/status/events/error/pending/cancel/empty/partial) против тестового backend с Clerk test keys; зафиксировать результат.
2. Выполнить реальный E2E с тестовыми ключами и разрешёнными источниками; проверить completed/partial/failed/cancel и отсутствие утечек секретов.
3. Провести graceful shutdown-сценарий (SIGTERM во время активного job) и подтвердить release + повторный claim (сейчас NOT RUN; N/S2 покрывают смежные пути).
4. Получить явное разрешение на production-миграцию и deploy; выполнить backup/restore plan.

DB, миграции и runtime больше не являются blockers. Статус остаётся **ACCEPTED WITH BLOCKERS**, не полным ACCEPTED, до выполнения условий 1–4.

---

## 25. Рекомендации для Phase 3

1. До начала Phase 3 закрыть оставшиеся blockers раздела 24: ручной UI, реальный внешний E2E, graceful shutdown runtime, разрешение на production-миграцию/deploy.
2. Реализовывать fact extraction **отдельно** от candidate discovery, с явной evidence-моделью: не выставлять `verified`/`source_supported` без доказательств, не придумывать дедлайны/eligibility.
3. Ввести хранение provenance по каждому discovery-источнику (сейчас unique по run+canonical URL это ограничивает) до того, как несколько провайдеров станут активными.
4. Обновлять `source_registry`/health и учитывать `terms_status` при добавлении новых источников; JASA включать только после юридического разрешения.
5. Добавить CI: typecheck, unit tests, builds и отдельный job с одноразовой PostgreSQL для A–P; закрепить `PORT`/`BASE_PATH` для frontend build.
6. Рассмотреть вынос worker в отдельный процесс при росте нагрузки; очередь уже готова к этому.
7. Провести ручную UI-проверку loading/error/empty/partial/cancel на тестовом окружении с Clerk test keys.
8. Если official verification понадобится, реализовать её как отдельную Phase 3/4 capability с явно designated official sources и доказательствами; не возвращать необоснованный флаг. Проактивный rate limit и расширенный набор UI edge states — по мере роста.

## 26. Phase 2.2 — журнал верификации

### 26.1. Изолированная тестовая БД

- PostgreSQL 16.15 (`postgres:16-alpine`, arm64) в Docker Desktop; контейнер `opportunityai-pg-test`, `127.0.0.1:55432`.
- БД `opportunityai_test`, пользователь `oa_test`; пароль сгенерирован и хранится вне репозитория (mode 600), в отчёт не выводится.
- Перед миграцией проверено: host loopback, порт 55432, имя БД содержит `test`; production `DATABASE_URL` не использовался.
- Baseline Phase 0 восстановлен из Drizzle-схемы HEAD (`d31edcb`) через `drizzle-kit push`; затем добавлены legacy-строки.
- Применены `lib/db/migrations/0001_phase1_isolation.sql`, затем `0002_phase2_research_engine.sql`; ошибок нет.
- Проверено 17 таблиц; FKs `ON DELETE CASCADE/SET NULL`; unique-индексы `(run_id, kind, source_key)`, `(run_id, canonical_url)`, `(run_id, opportunity_id, source_id)`; индексы claim/reap; CHECK-ограничения `NOT VALID`.
- Legacy-данные сохранены; фактические counts после runtime-проверок: users 6, agent_runs 6, opportunities 4, opportunity_sources 4, evidence_records 4, agent_events 54, research_run_opportunities 9, research_jobs 10, research_candidates 10, source_registry 1. Рост относительно baseline — только данные тестовых сценариев на одноразовой БД.
- Production DB не изменялась; тестовый контейнер можно удалить после проверок.

### 26.2. DB-интеграция (15/15 PASS)

Команда: `TEST_DATABASE_URL=… npx --yes pnpm@9.15.9 --filter @workspace/api-server exec node --test src/lib/isolation.integration.test.mjs src/lib/research-engine/queue.integration.test.mjs`

Результат: tests 16, pass 16, fail 0, skipped 0, exit 0. Подробная таблица A–E/G–P — раздел 17.

### 26.3. Runtime-проверка API + worker (S1–S5 PASS)

Harness находится **вне репозитория** (`/tmp/oa_runtime`), запускает реальные Express-маршруты, реальный worker и реальную PostgreSQL. Замоканы только внешний сетевой ввод-вывод (Tavily и загрузка страниц) и Clerk auth (branded `req.auth`, поскольку ключей нет). Продуктовый код не изменялся.

| ID | Сценарий | Статус | Фактический результат |
| --- | --- | --- | --- |
| S1 | Асинхронный API, персистентность job, успешный run | **PASS** | `POST /api/research-runs` → 201 за **68 ms**, initial `queued`; run завершён `completed`, persisted 1, `attempts=1`, 9 events |
| S2 | SIGKILL worker во время job + recovery новым процессом | **PASS** | run завершён `completed`, persisted 3, `attempts=2` (lease reclaimed) |
| S3 | Отмена во время обработки страницы | **PASS** | run `cancelled`, persisted 0, results 0, source job `cancelled`, нет `candidate_persisted`/`run_completed` |
| S4 | Job дольше lease timeout + heartbeat | **PASS** | длительность **25.3 s** при lock timeout 10 s; `completed`, persisted 3, `attempts=1`, error null |
| S5 | Partial success + сохранение успешного результата | **PASS** | `partial`, persisted 1, errorSummary `research.example.com: The source page could not be retrieved.`; через 5 s результат и статус сохранились |

Ограничения runtime-проверки: не проверялся graceful shutdown (SIGTERM) с активным job; stale-worker-запись подтверждена DB-тестом M/P, а не двумя одновременно живыми worker-процессами; внешние ответы замоканы.

### 26.4. Ограничения и blockers

- Ручная UI-проверка — **NOT RUN** (нет Clerk-ключей/сессии).
- Реальный внешний E2E — **NOT RUN**.
- Production-миграция/deploy — **NOT RUN**.
- Graceful shutdown runtime — **NOT RUN**.

### 26.5. Итог

D1–D4 закрыты; DB-интеграция, миграции на disposable БД и runtime S1–S5 подтверждены. Статус: **ACCEPTED WITH BLOCKERS** до ручного UI, реального E2E и разрешения на production-миграцию/deploy.

### 26.6. Инструкция для ручной UI-проверки (NOT RUN)

1. Backend: развернуть тестовую PostgreSQL с `0001`+`0002`, задать `DATABASE_URL`, `TAVILY_API_KEY` (test), Clerk test keys, `RESEARCH_JOB_LOCK_TIMEOUT_MS=10000`, запустить API+worker.
2. Frontend: `VITE_CLERK_PUBLISHABLE_KEY=<test key> PORT=5173 BASE_PATH=/ pnpm --filter @workspace/opportunity-ai dev`; войти тестовым пользователем.
3. Проверить и зафиксировать: (a) loading/status при старте run; (b) events loading → populated; (c) ошибка API (остановить backend) и retry; (d) cancel pending/disabled; (e) cancel failure с видимой ошибкой; (f) empty history; (g) partial run с errorSummary и сохранённым результатом; (h) cancelled run без скрытых новых событий.
4. Для partial использовать mock/тестовый источник с одним недоступным URL; для cancel failure — остановить backend между нажатием и ответом.

---

**Phase 2 остановлена здесь. Phase 3 не начата. Миграции выполнены только на одноразовой тестовой БД; production DB не изменялась. Deploy не выполнялся. Git commit не создавался.**
