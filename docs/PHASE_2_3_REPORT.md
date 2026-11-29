# OPPORTUNITYAI — PHASE 2.3 REPORT

**Дата:** 2026-10-30  
**Фаза:** Phase 2.3 — Documentation Corrections & Test Safety Hardening  
**Статус:** **ACCEPTED WITH BLOCKERS**  
**Phase 3:** не начата.  
**Миграции:** не применялись ни к какой БД в этой фазе; production DB не изменялась.  
**Deploy:** не выполнялся.  
**Git commit/push:** не выполнялись.

---

## 1. Итог

Phase 2.3 закрывает findings независимого аудита Phase 2.2:

1. Исправлены противоречия и переоценки в `docs/PHASE_2_REPORT.md`; исторические снимки сохранены с явной маркировкой.
2. Тестовый guard переписан: вместо эвристики «в URL есть `test`» теперь обязательны explicit opt-in, strict allowlist/expected name, проверка host/port, запрет production-like и нелокальных целей без отдельного разрешения, fail-closed.
3. Подготовлен CI workflow с отдельными unit- и PostgreSQL-integration jobs; workflow не запускался на GitHub в этой фазе.
4. Проведено read-only расследование provenance/dedupe; подтверждена потеря provenance для одного canonical URL от нескольких провайдеров. Предложен минимальный аддитивный дизайн; схема не менялась.
5. Выполнена повторная валидация: unit 88/88, DB integration 16/16, guard 18/18, typecheck/builds exit 0.

Публичный API не менялся. Guard и CI — тестовая инфраструктура; routes/OpenAPI/DB-схема не затронуты.

---

## 2. Изменённые и добавленные файлы

| Файл | Тип | Назначение |
| --- | --- | --- |
| `docs/PHASE_2_REPORT.md` | изменён | Исправления аудита: миграции, user isolation, scope приёмки, web build env, исторический снимок, CI/provenance-ссылки |
| `docs/RESEARCH_ENGINE_ARCHITECTURE.md` | изменён | Синхронизация описания guard и CI с фактическим кодом |
| `artifacts/api-server/src/lib/test-db-guard.mjs` | новый | Fail-closed guard для destructive DB-тестов |
| `artifacts/api-server/src/lib/test-db-guard.test.mjs` | новый | 18 unit-тестов guard, включая malicious/ambiguous URL |
| `artifacts/api-server/src/lib/isolation.integration.test.mjs` | изменён | Guard подключён до импорта БД и до destructive SQL |
| `artifacts/api-server/src/lib/research-engine/queue.integration.test.mjs` | изменён | То же для queue/persistence-тестов |
| `artifacts/api-server/package.json` | изменён | Добавлены `test:unit` и `test:db`; прежний `test` сохранён |
| `.github/workflows/ci.yml` | новый | Unit job + PostgreSQL service integration job |
| `docs/PHASE_2_3_REPORT.md` | новый | Этот отчёт |

Схема БД, миграции `0001`/`0002`, runtime-код worker/API, routes и OpenAPI не изменялись.

---

## 3. Исправления документации

### 3.1. `docs/PHASE_2_REPORT.md`

- **§5 (строка ~227):** блок «Состояние на момент Phase 2.1» помечен как **исторический снимок**, а не текущее состояние; добавлено, что Phase 2.2/2.3 добавили файлы, коммит по-прежнему не создавался. Исторические цифры не переписаны.
- **Строки ~247 и ~270:** вместо «миграция не выполнена» указано: `0002` применена к одноразовой тестовой БД `opportunityai_test` и **не применялась к production**. Формулировка согласована с §17 и §26.
- **Строка ~522 (User isolation):** убрано утверждение, что runtime S1–S5 независимо проверили cross-user isolation. Теперь: межпользовательская изоляция подтверждена DB-тестами A–E/J/M/O/P; runtime S1–S5 выполнялись как отдельные сценарии и cross-user isolation независимо не проверяли.
- **Строка ~681 (критерий 57):** статус изменён на **PASS (в границах проверки)**; явно сказано, что это не полная приёмка Phase 2: UI manual, real E2E и production-миграция/deploy — NOT RUN.
- **Web build (строки ~447–456, ~677):** явно указано, что в этом окружении успешная сборка требует `PORT=5173 BASE_PATH=/`; bare-команда завершается exit 1 из-за обязательных env в `vite.config.ts`.
- **§17 (строка ~467):** условие запуска DB-тестов обновлено: старое условие Phase 2.2 помечено историческим, перечислены новые требования guard.
- **§19 (ограничение 13):** указано, что CI workflow подготовлен в Phase 2.3, но **NOT RUN**; проверен только синтаксис YAML.
- **§19 (ограничение 4):** добавлена ссылка на этот отчёт для provenance-расследования.
- Заголовочный статус обновлён на «после Phase 2.3», сам статус остался **ACCEPTED WITH BLOCKERS**.

### 3.2. `docs/RESEARCH_ENGINE_ARCHITECTURE.md`

- Описание DB-тестов синхронизировано с новым guard: обязательные `ALLOW_TEST_DB_RESET=1`, `TEST_EXPECTED_DB_NAME`, `REQUIRE_DB_TESTS=1` в CI; приведён новый пример команды.
- Добавлено описание правил fail-closed, проверки `current_database()` и ссылка на `.github/workflows/ci.yml`.

Исторические доказательства Phase 2.1/2.2 не удалялись и не переписывались.

---

## 4. Усиленный test database guard

### 4.1. Правила

Модуль: `artifacts/api-server/src/lib/test-db-guard.mjs`.  
Точка входа: `evaluateTestDatabase(env)` → `{ ok: true, databaseName, hostname, port, isLocal, remoteAllowlisted }` или `{ ok: false, reason }`.

Обязательные условия (любое нарушение — отказ):

| Проверка | Правило |
| --- | --- |
| Explicit opt-in | `ALLOW_TEST_DB_RESET` должен быть строго `"1"` |
| URL | `TEST_DATABASE_URL` задан и парсится как URL |
| Протокол | только `postgres:` / `postgresql:` |
| Username | непустой, без control/whitespace символов |
| Имя БД | plain identifier `[A-Za-z0-9_]+`; ровно `TEST_EXPECTED_DB_NAME`, иначе strict allowlist (`TEST_DB_ALLOWED_NAMES` или default `opportunityai_test`) |
| Host | обязателен; нормализуется; local = `localhost`/`127.0.0.1`/`::1` |
| Production-like host | всегда отказ (токены `prod/production/prd/live/primary/master/replica`, облачные production-суффиксы, metadata IP) |
| Non-local host | только при `ALLOW_REMOTE_TEST_DB=1` **и** hostname в `TEST_DB_REMOTE_HOST_ALLOWLIST` |
| Port | integer 1–65535; отсутствующий порт = 5432 |
| Query overrides | отказ при `host`, `hostaddr`, `port`, `dbname`, `database`, `user`, `password`, `service`, `passfile` (case-insensitive) |
| Fragment | отказ |
| Секреты | пароль никогда не попадает в результат или сообщение об ошибке |

Guard запускается при импорте integration-файла (до любых SQL). Дополнительно `loadModules()` бросает исключение до импорта `@workspace/db`, если guard не прошёл, и после импорта выполняет read-only `SELECT current_database()`; несовпадение имени БД останавливает suite до destructive SQL. Пароль драйвера при ошибке подключения не пробрасывается в сообщение.

`REQUIRE_DB_TESTS=1` превращает отказ guard в падение suite, а не в skip.

### 4.2. Проверенные атаки и неоднозначные конфигурации

Unit-тесты (`test-db-guard.test.mjs`) покрывают:

- отсутствие/неверный opt-in (`true`, `0`, пусто);
- отсутствующий URL и невалидный URL;
- non-PostgreSQL scheme;
- `test`-substring атаки: `mytestdb`, `opportunityai_production_test`;
- wrong expected name и restrictive allowlist override;
- production-like host: `db.prod.example.com`, `production-db…`, `prd…`, `live-db…`, `primary…`, `master…`, RDS/Supabase/Neon и др.;
- metadata IP `169.254.169.254`, `metadata.google.internal`;
- non-local host без remote opt-in; remote opt-in без allowlist; host не из allowlist; успешный explicit remote allowlist;
- wildcard `0.0.0.0`, single-label host, host со запятой (`localhost,evil.example.com`);
- encoded slash и path traversal в имени БД (`…%2Fextra`, `…/extra`, `db@evil.com/prod`);
- fragment `#production`;
- query overrides `host`, `dbname`, `database`, `password`, `service`, `HOST`;
- невалидные порты `0`, `99999`, `notaport`;
- пустой username, отсутствующее имя БД, отсутствующий host;
- loopback-варианты `[::1]`, `LOCALHOST`, default port 5432;
- отсутствие пароля в `reason`/result для всех отказов;
- `current_database()` mismatch, memoization, отсутствие утечки пароля из ошибки драйвера;
- `REQUIRE_DB_TESTS=1` + отказ → throw; без REQUIRE → skip.

CLI-проверки на уровне suite:

| Сценарий | Результат |
| --- | --- |
| Нет opt-in, URL задан | exit 0, 15 skipped (skip reason в выводе) |
| `REQUIRE_DB_TESTS=1`, нет opt-in/URL | exit **1**, guard rejection |
| `REQUIRE_DB_TESTS=1`, `mytestdb` | exit **1**, «not an allowlisted test database» |
| `REQUIRE_DB_TESTS=1`, `db.prod.example.com` | exit **1**, «looks like production» |
| `REQUIRE_DB_TESTS=1`, non-local без opt-in | exit **1**, «is not local» |

### 4.3. Результаты

- Guard unit: **18/18 PASS**, 0 fail, 0 skipped.
- DB integration с guard: **16/16 PASS**, 0 fail, 0 skipped (включая 15 DB-тестов и F).
- Default suite без БД: 104 tests, **89 pass**, 0 fail, **15 skipped** (skip — ожидаемый, не pass).

Публичный API не изменялся.

---

## 5. CI: PostgreSQL integration job

Файл: `.github/workflows/ci.yml`.

- **`unit` job:** checkout, pnpm 9.15.9, Node 24, `pnpm install --frozen-lockfile`, `pnpm --filter @workspace/api-server run test:unit`. Integration-файлы исключены из unit-набора.
- **`db-integration` job (needs: unit):** ephemeral service `postgres:16-alpine` с `POSTGRES_USER=oa_test`, `POSTGRES_DB=opportunityai_test`, `POSTGRES_HOST_AUTH_METHOD=trust`, порт `55432:5432`, healthcheck `pg_isready`.
- Env: `DATABASE_URL` и `TEST_DATABASE_URL` указывают на `127.0.0.1:55432/opportunityai_test`; `TEST_EXPECTED_DB_NAME=opportunityai_test`, `ALLOW_TEST_DB_RESET=1`, `REQUIRE_DB_TESTS=1`.
- Шаги: проверить `current_database()`, создать baseline через `drizzle-kit push --force` и применить `0001` → `0002` с `ON_ERROR_STOP=1`, затем `pnpm --filter @workspace/api-server run test:db`.
- Если guard отклонит конфигурацию, `REQUIRE_DB_TESTS=1` бросит исключение при импорте suite → job fail. После запуска CI дополнительно проверяет TAP-сводку: `# tests 16`, `# pass 16`, `# skipped 0`; любое пропущенное или недостающее тестовое событие валит job. Если DB-тесты не запустятся из-за отсутствия схемы, упадёт `drizzle-kit push`/`psql`/тесты.
- Нет production secrets, нет deploy, нет публикации артефактов; `permissions: contents: read`.

Валидация: YAML успешно разобран Ruby YAML parser; `actionlint` в окружении отсутствует. **Workflow NOT RUN** (нет GitHub runner). Миграции в CI применяются только к эфемерному service-контейнеру; в этой фазе они не выполнялись.

---

## 6. Provenance и dedupe: расследование

### 6.1. Текущая модель (факты из кода)

- `research_candidates` уникален по `(run_id, canonical_url)` — `lib/db/src/schema/opportunity-ai.ts:329`.
- `ensureCandidate` делает `ON CONFLICT (run_id, canonical_url) DO NOTHING` и возвращает существующую строку — `job-runner.ts:117-153`.
- После этого source job пропускает уже сохранённые/директории: `if (row.status === "persisted" || row.status === "directory") continue;` — `job-runner.ts:306`. Событие `candidate_discovered` создаётся только при `isNew` — `job-runner.ts:307-315`.
- `opportunity_sources` уникален по `(opportunity_id, url)` — schema:147; source insert идемпотентен — `persist.ts:196-212`.
- `evidence_records` ищется по `(opportunity_id, source_url, field='description')`; если строка есть, новая не создаётся — `persist.ts:215-236`. DB unique-индекса на эту комбинацию нет.
- `research_run_opportunities` уникален по `(run_id, opportunity_id, source_id)` — schema:279; связь создаётся `onConflictDoNothing` — `persist.ts:258-280`.
- Dedupe: автоматически сливается только exact identity (normalized title + organizer + URL) — `dedupe.ts:78-106`. `probable_duplicate`/`possible_duplicate` создают **новую** opportunity с дискриминирующим slug — `persist.ts:161-182`.
- `official-page` — fetch-only адаптер (`search: false`), не входит в `createSearchAdapters()`; страница по URL загружается им в `job-runner.ts:177-199`, но persisted source всегда имеет `sourceRole: "discovery"` — `persist.ts:97`, `job-runner.ts:402`.

### 6.2. Сценарии

| Сценарий | Поведение | Provenance |
| --- | --- | --- |
| **A. Тот же canonical URL найден Tavily и официальной страницей** | Один candidate; страница загружается official-page адаптером, но source сохраняется как `discovery`; отдельной official-записи нет | Официальный источник как отдельная provenance-запись **не сохраняется**; остаётся только URL/domain страницы |
| **B. Несколько провайдеров, тот же canonical URL** | Первый создаёт candidate; второй получает существующую строку и на `job-runner.ts:306` полностью пропускается. `sourceKey`/`discoveryUrl` остаются от первого; события второго нет | **FAIL: provenance второго провайдера теряется** |
| **C. Разные source URLs, одна и та же opportunity** | Exact merge требует совпадения URL, поэтому разные URL не сливаются. При same organizer/title создаётся probable/possible duplicate — отдельная opportunity с новым slug | Provenance каждого URL сохраняется, но **opportunity фрагментируется**; pipeline не создаёт одну opportunity с несколькими source rows |
| **D. Разные source URLs, разные провайдеры, конфликтующие факты** | Каждый URL → своя opportunity/source/evidence (если не exact); конфликты не сводятся | Каждый источник сохранён отдельно, но **нет фактового разрешения конфликтов** и единой карточки |
| **E. Несколько source rows на одну opportunity** | Схема и `getOpportunityDetail` поддерживают это; тест E вставляет 3 source rows напрямую | DB-возможность **PASS**, но runtime-worker не создаёт несколько разных URL на одну opportunity |

Дополнительно: evidence хранится только для `field='description'`; `deadline=null`, `eligibilityStatus='unknown'`, `availabilityStatus='unverified'`, `lastVerifiedAt=null` (`persist.ts:82-89`). Скалярные поля opportunity не обновляются после первой вставки. Поэтому «конфликт фактов» сейчас выражается в разных описаниях/отдельных opportunity, а не в наборе evidence по каждому факту.

### 6.3. Вывод

- Для **одного canonical URL от нескольких провайдеров provenance теряется** (FAIL).
- Для **разных URL** provenance сохраняется, но возможности фрагментированы; агрегации «одна opportunity — N источников» в runtime нет.
- Официальная страница не маркируется как official provenance; `sourceRole='official'` в runtime не создаётся (только прямая вставка в тесте E).
- Конфликтующие факты не разрешаются; evidence фактически одно поле на source URL, без DB-уникальности.

### 6.4. Предлагаемый минимальный аддитивный дизайн (не реализован)

**Шаг 1 — `candidate_discoveries` (закрывает потерю provenance):**

```text
candidate_discoveries (
  id text PK,
  run_id text NOT NULL FK agent_runs ON DELETE CASCADE,
  candidate_id text NOT NULL FK research_candidates ON DELETE CASCADE,
  source_key text NOT NULL,
  discovery_url text NOT NULL,
  source_role text NOT NULL DEFAULT 'discovery'
    CHECK (source_role IN ('discovery','official','supporting')),
  retrieval_method text NOT NULL DEFAULT 'web_search',
  raw_metadata jsonb,
  discovered_at timestamptz NOT NULL DEFAULT now(),
  persisted_source_id text NULL FK opportunity_sources ON DELETE SET NULL,
  created_at/updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (candidate_id, source_key, discovery_url)
);
CREATE INDEX ... ON candidate_discoveries (run_id);
CREATE INDEX ... ON candidate_discoveries (candidate_id);
```

Изменение pipeline: в `ensureCandidate`/`executeSourceJob` записывать discovery для **каждого** провайдера (upsert) ещё до `continue` на строке 306; не удалять candidate и не менять его unique constraint. Это сохраняет второго провайдера без дублирования opportunity и без изменения публичного API. `persisted_source_id` заполняется после persist, чтобы связать discovery с source row.

**Шаг 2 — фактовый evidence (закрывает конфликты):**

- Оставить `evidence_records` и хранить по строке на `(opportunity_id, source_id, field)` для каждого факта (description, deadline, eligibility, cost, …), не перезаписывая старые значения.
- Добавить аддитивный unique index `(opportunity_id, source_url, field)` **после** проверки/дедупликации существующих строк; при наличии дублей — согласовать вручную, не удалять.
- Материализация скалярных полей opportunity — отдельный resolver: приоритет `official > supporting > discovery`, затем свежесть/confidence; конфликт отражается в events/UI, а не затирается.
- Backfill: из существующих `research_candidates` (первый провайдер) и событий `candidate_discovered`/`candidate_persisted`; не фабриковать отсутствующие provider-записи.

**Non-goals:** не менять правила merge opportunity, не объединять probable/possible duplicates автоматически, не менять API. Миграция была бы `0003_*` (аддитивная, `IF NOT EXISTS`), но в Phase 2.3 **не создавалась и не применялась**.

---

## 7. Валидация Phase 2.3

Окружение: macOS arm64, Node v24.21.0, pnpm 9.15.9 (через `npx --yes pnpm@9.15.9`). Одноразовая PostgreSQL 16.15 (`opportunityai-pg-test`, `127.0.0.1:55432`, `opportunityai_test`). Пароль читался из `/tmp/oa_pg_test_password` внутри процесса и не печатался.

| # | Команда | Exit | Результат |
| --- | --- | --- | --- |
| 1 | `node --test src/lib/test-db-guard.test.mjs` | **0** | tests 18, pass 18, fail 0, skipped 0 |
| 2 | `pnpm --filter @workspace/api-server run test:unit` | **0** | tests 88, pass 88, fail 0, skipped 0 |
| 3 | `pnpm --filter @workspace/api-server test` (без DB env) | **0** | tests 104, pass 89, fail 0, skipped 15 |
| 4 | DB integration: `node --test src/lib/isolation.integration.test.mjs src/lib/research-engine/queue.integration.test.mjs` с `ALLOW_TEST_DB_RESET=1`, `TEST_EXPECTED_DB_NAME=opportunityai_test`, `REQUIRE_DB_TESTS=1` | **0** | tests 16, pass 16, fail 0, skipped 0 (TAP: tests 16 / pass 16 / skipped 0) |
| 5 | `REQUIRE_DB_TESTS=1` без opt-in/URL | **1** | guard rejection (fail, не skip) |
| 6 | `REQUIRE_DB_TESTS=1`, `mytestdb` | **1** | «not an allowlisted test database» |
| 7 | `REQUIRE_DB_TESTS=1`, `db.prod.example.com` | **1** | «looks like production» |
| 8 | `REQUIRE_DB_TESTS=1`, non-local без remote opt-in | **1** | «is not local» |
| 9 | `pnpm typecheck` (workspace) | **0** | 4 проекта, все Done |
| 10 | `pnpm --filter @workspace/api-server typecheck` | **0** | Done |
| 11 | `pnpm --filter @workspace/api-server build` | **0** | `dist/index.mjs` собран |
| 12 | `PORT=5173 BASE_PATH=/ pnpm --filter @workspace/opportunity-ai build` | **0** | built, только warning chunk size |
| 13 | `pnpm --filter @workspace/opportunity-ai test` | **0** | tests 4, pass 4, fail 0 |
| 14 | `git diff --check` | **0** | whitespace-ошибок нет |
| 15 | `node --check` новых .mjs + trailing-whitespace grep | **0** | syntax-ok, no trailing whitespace |
| 16 | YAML parse `.github/workflows/ci.yml` | **0** | YAML синтаксис корректен; actionlint отсутствует |

Пояснения:

- 15 skipped в строке 3 — это 15 DB-тестов без `TEST_DATABASE_URL`/opt-in; они **не** считаются pass. Те же 15 выполнены в строке 4 и прошли.
- Рост общего числа тестов с 86 до 104 объясняется 18 новыми guard-тестами; состав integration-тестов не менялся.
- Runtime S1–S5 и UI в Phase 2.3 не перезапускались; их статус из Phase 2.2 не менялся.
- В этой фазе не выполнялись: применение миграций, изменение контейнера `opportunityai-pg-test`, подключение к production, deploy, commit/push. Integration-тесты использовали только fixture-строки и удалили их в cleanup.

---

## 8. Остающиеся блокеры и рекомендация

**Блокеры (не закрыты в Phase 2.3):**

1. **CI workflow NOT RUN** на GitHub; проверен только YAML-синтаксис. Реальное поведение service-контейнера, `drizzle-kit push` и fail-on-skip будет подтверждено только первым запуском CI.
2. **Ручная UI-проверка NOT RUN**, реальный внешний E2E **NOT RUN**, production-миграция и deploy **NOT RUN**.
3. **Provenance loss не устранён:** один canonical URL от нескольких провайдеров сохраняет только первого; official provenance не маркируется. Предложен дизайн, но schema/pipeline не менялись (осознанно, вне scope Phase 2.3).
4. **Фактовые конфликты не разрешаются:** evidence ограничен description, scalar-поля opportunity не пересчитываются, DB unique для evidence отсутствует.
5. Guard защищает только эти integration-suites; он не является универсальной защитой для произвольных SQL-команд.

**Не блокеры:** документация приведена в соответствие; guard покрыт 18 тестами и проверен на malicious-конфигурациях; DB integration 16/16 и все сборки/typecheck PASS.

**Рекомендация:** **ACCEPTED WITH BLOCKERS**. Phase 2.3 достигает своих целей и не ухудшает Phase 2.2. Перед production-приёмкой нужны: первый успешный запуск CI, UI manual + real E2E, отдельное разрешение на production-миграцию/deploy, а также отдельная задача Phase 3 на реализацию `candidate_discoveries` и фактового evidence.

**Phase 3 не начата. Остановка после Phase 2.3.**
