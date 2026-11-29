# OpportunityAI — Phase 0 + Phase 1 report

Дата: 2026-10-30. Отчёт фиксирует только фактически выполненные действия. Статусы: PASS, FAIL, BLOCKED, NOT RUN. Секреты не выводились; production database не изменялась; deploy не выполнялся; миграция не применялась.

## 1. Краткий итог

Phase 0 и Phase 1A/1B выполнены в объёме, не требующем production-доступа:

- подтверждён baseline и описана фактическая архитектура (`docs/PROJECT_AUDIT.md`);
- добавлена реляционная связь research run ↔ opportunity ↔ source вместо доверия только к JSON metadata;
- добавлены роли источников (`discovery` / `official` / `supporting`) и ссылка evidence → source;
- введена серверная фильтрация видимости: пользователь видит возможности своих запусков и сохранённые им записи;
- усилена безопасность HTTP: health вне Clerk, безопасный JSON при 503, CORS allowlist, security headers, лимиты тела, JSON 404, error middleware, in-memory rate limit, trust-proxy policy;
- сохранена SSRF-защита без ослабления;
- исследован JASA.dev; production-ингест помечен BLOCKED из-за запрета копирования без разрешения;
- спроектирована мультиисточниковая архитектура, провенанс, безопасная дедупликация и evidence-модель;
- добавлены unit-тесты дедупликации и trust-proxy, а также integration-тесты A–F (A–E требуют тестовой БД и сейчас skipped).

Phase 2 не начата.

## 2. Границы и ограничения

Соблюдено:

- не выполнялся deploy;
- не изменялась production database;
- не применялась миграция;
- не удалялись пользовательские данные;
- не удалялись и не перезаписывались существующие миграции;
- не публиковались секреты;
- не отключалась авторизация;
- не ослаблялась SSRF-защита;
- не выполнялись массовый scraping JASA, обход CAPTCHA/paywall/авторизации;
- не выполнялись `git reset --hard`, `git clean -fd`, перезапись истории.

Ограничения среды:

- нет `TEST_DATABASE_URL` и доступного PostgreSQL → integration-тесты A–E не запущены;
- нет реального Clerk instance → путь invalid/expired token не проверен end-to-end;
- JASA production-ингест заблокирован правовым ограничением, а не технической ошибкой.

## 3. Phase 0 — аудит и baseline

Артефакт: `docs/PROJECT_AUDIT.md`.

Зафиксировано:

- ветка `main`, HEAD `d31edcb000c1e5dfeb7675097c0ea6be632669ba`; создан backup ref и bundle `/tmp/opportunityai-baseline.bundle`;
- 4 untracked файла в `attached_assets` (пользовательские вложения, не изменялись);
- frozen install падает с `ERR_PNPM_LOCKFILE_CONFIG_MISMATCH`; workaround `--lockfile=false`, lockfile checksum не изменён;
- baseline typecheck PASS, 21 unit test PASS, API build PASS, web build PASS;
- health без Clerk secret возвращал 500 HTML со stack trace;
- выявлены проблемы изоляции, CORS, отсутствия error middleware, N+1, неверного dashboard taskCount, отсутствия rate limit и др.

Новые зависимости не добавлялись. Lockfile не удалялся и не переписывался.

## 4. Phase 1A — изоляция, auth, health, HTTP

### 4.1. Модель видимости

Возможность (`opportunities`) остаётся канонической записью. Видимость определяется:

- наличием связи `research_run_opportunities` с run текущего пользователя; или
- наличием `saved_opportunities` текущего пользователя.

Это минимально рискованная модель: она не копирует глобальный каталог каждому пользователю и не раскрывает discovery-результаты чужих запусков. Официальные источники доступны всем, кто видит возможность; discovery-источники и evidence — только через собственные run links.

Реализовано в `domain.ts`:

- `visibleOpportunityCondition(userId)`;
- `isOpportunityVisible`;
- фильтрация detail/sources/evidence;
- `savedOnly` до `LIMIT`;
- стабильная сортировка `updatedAt DESC, id DESC`;
- `countOpportunityViews`, `listUpcomingOpportunities`, `countUpcomingOpportunities`;
- bulk-загрузка profile/saved/matches без N+1 для списков.

### 4.2. Маршруты

- detail, save, match и создание плана возвращают 404, если возможность не видна пользователю;
- save/match/plan вызывают `ensureUser` перед записью;
- список и saved используют реальный `total` через count; список поддерживает `limit` + `offset`;
- результаты run читаются из `research_run_opportunities`, legacy fallback на event metadata сохранён;
- dashboard считает задачи по всем планам пользователя, а не только по первому;
- `upcomingCount` — точное количество, `upcomingDeadlines` — ближайшие 4;
- `recommended` заменён на честный список видимых research-backed возможностей (UI: «From your research runs»).

### 4.3. Auth и health

- `/api/healthz` смонтирован до Clerk и до защищённых маршрутов;
- health проверяет `select 1` и наличие Clerk keys; отвечает `200 {"status":"ok"}` или `503 {"status":"degraded"}` без деталей и stack trace;
- при отсутствии Clerk keys защищённые endpoint’ы возвращают 401 JSON, `/api/auth/user` — `200 {isAuthenticated:false}`;
- `/api/auth/user` теперь отдаёт локальные `name/email/avatarUrl`, если пользователь синхронизирован;
- `getCurrentUserId` безопасно обрабатывает отсутствие Clerk middleware.

### 4.4. HTTP hardening

- security headers: `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy`;
- CORS: same-origin по умолчанию; allowlist через `CORS_ORIGINS`;
- body limit: JSON 256 KB, urlencoded 64 KB;
- JSON 404 для неизвестных `/api/*`;
- error middleware: JSON 400/413/500 без деталей;
- in-memory rate limit: research 10/10 мин, write 60/мин;
- `TRUST_PROXY` управляет доверием к `X-Forwarded-*`; без него берётся `Host`, а spoofed `X-Forwarded-Host` игнорируется;
- `x-powered-by` отключён.

## 5. Phase 1B — JASA и мультиисточники

Артефакты:

- `docs/JASA_SOURCE_RESEARCH.md`;
- `docs/SOURCE_ARCHITECTURE.md`.

Итог по JASA:

- публичный SPA на Vercel + Supabase, контент рендерится на клиенте;
- карточки содержат title, type, description, location, duration, format, level, payment/funding, deadline, tags, age range, external URL, organizer;
- официального API, RSS/Atom не найдено;
- robots.txt разрешает публичные страницы, но не является лицензией;
- Terms 8.1/8.2: элементы платформы принадлежат оператору, копирование без разрешения запрещено;
- **production-ингест JASA: BLOCKED** до письменного разрешения/официального фида.

Архитектура:

- описаны `SourceAdapter`, `SourceResult`, `SourceMetadata`, `SourceHealth`, `SourceCapabilities`, `SourcePolicy`;
- discovery отделён от official confirmation;
- провенанс: `sourceRole`, `sourceId`, `research_run_opportunities`;
- дедупликация: автослияние только при совпадении title + organizer + canonical URL; иначе `possible_duplicate` или `distinct`;
- evidence по фактам со статусами `unknown` / `extracted` / `source_supported` / `official_source` / `corroborated` / `conflicting` / `outdated`;
- новые поля не добавлялись в БД, пока нет реального потребителя.

## 6. Изменённые файлы

Основные:

- `artifacts/api-server/src/lib/domain.ts`
- `artifacts/api-server/src/lib/research.ts`
- `artifacts/api-server/src/lib/dedupe.ts` (new)
- `artifacts/api-server/src/lib/rate-limit.ts` (new)
- `artifacts/api-server/src/lib/auth.ts`
- `artifacts/api-server/src/routes/opportunity-ai.ts`
- `artifacts/api-server/src/routes/health.ts`
- `artifacts/api-server/src/routes/auth.ts`
- `artifacts/api-server/src/routes/index.ts`
- `artifacts/api-server/src/app.ts`
- `artifacts/api-server/src/middlewares/clerkProxyMiddleware.ts`
- `artifacts/api-server/package.json` (test glob)
- `artifacts/opportunity-ai/src/pages/pages.tsx`
- `lib/db/src/schema/opportunity-ai.ts`
- `lib/db/migrations/0001_phase1_isolation.sql` (new, not executed)
- `lib/api-spec/openapi.yaml` + regenerated `lib/api-zod` / `lib/api-client-react` (one additive `sourceRole` field)
- `.env.example`, `.gitignore` (секретные env-файлы)
- `docs/PROJECT_AUDIT.md`, `docs/JASA_SOURCE_RESEARCH.md`, `docs/SOURCE_ARCHITECTURE.md`, `docs/PHASE_0_1_REPORT.md`

Тесты:

- `artifacts/api-server/src/lib/dedupe.test.mjs`
- `artifacts/api-server/src/lib/isolation.integration.test.mjs`
- `artifacts/api-server/src/middlewares/clerk-proxy-host.test.mjs`

## 7. Модель данных и миграция

Добавлено в схему:

- `opportunity_sources.source_role` (`discovery` по умолчанию);
- уникальность `(opportunity_id, url)` вместо глобальной уникальности URL;
- `evidence_records.source_id` → `opportunity_sources(id)` с `ON DELETE SET NULL`;
- таблица `research_run_opportunities` с FK на run/opportunity/source, уникальностью `(run_id, opportunity_id, source_id)` и индексами;
- индекс `saved_opportunities(opportunity_id)`.

Миграция `0001_phase1_isolation.sql`:

- не удаляет данные;
- добавляет таблицу/колонки/индексы;
- backfill evidence.source_id по `(opportunity_id, source_url)`;
- backfill run links из `agent_events.metadata`;
- CHECK-констрейнты `source_role` и `confidence` добавлены `NOT VALID`;
- содержит rollback-инструкции;
- **NOT RUN** — production/staging не затрагивались.

**Порядок выката:** миграция должна быть применена до деплоя этого кода. Код читает `opportunity_sources.source_role` и `research_run_opportunities`; на старой схеме эти запросы завершатся ошибкой. Обратная совместимость намеренно не добавлялась, чтобы не скрывать расхождение схемы.

## 8. Изоляция пользователей

| Проверка | Статус | Доказательство |
|---|---|---|
| Списки фильтруются по run links/saves | PASS (код, typecheck) | `visibleOpportunityCondition`, `listOpportunityViews` |
| Detail/save/match/plan проверяют видимость | PASS (код) | 404 при отсутствии видимости |
| Run results читаются из реляционной связи | PASS (код) | `research_run_opportunities` + legacy fallback |
| Два пользователя не видят чужие возможности | BLOCKED | нет `TEST_DATABASE_URL` |
| Прямой доступ по ID отклоняется | BLOCKED | тест B написан, skipped |
| Два запуска не смешиваются | BLOCKED | тест C написан, skipped |
| Отсутствующий локальный user синхронизируется | BLOCKED | тест D написан, skipped |
| Несколько discovery-источников сохраняются | BLOCKED | тест E написан, skipped |
| Похожие, но разные возможности не сливаются | PASS | 6 unit-тестов дедупликации + integration F |

## 9. HTML/HTTP security checks

| Проверка | Статус | Результат |
|---|---|---|
| Health без Clerk secret | PASS | `503 {"status":"degraded"}`, JSON, без stack |
| Health с недоступной БД | PASS | `503`, JSON, без деталей |
| Protected endpoint без Clerk keys | PASS | `401 {"error":"Authentication required"}` |
| `/api/auth/user` без Clerk keys | PASS | `200 {"isAuthenticated":false,...}` |
| Неизвестный `/api/*` | PASS | `404 {"error":"Not found"}` |
| Битый JSON | PASS | `400 {"error":"Invalid JSON body"}` |
| Тело > 256 KB | PASS | `413 {"error":"Request body is too large"}` |
| CORS allowlist | PASS | разрешённый origin получает ACAO; запрещённый — нет |
| Rate limit | PASS | 11-й research-запрос → 429 |
| Security headers | PASS | заголовки присутствуют |
| Invalid/expired token с реальным Clerk | BLOCKED | нет Clerk instance |
| SSRF unit-тесты | PASS | private/local/credentials/redirect/DNS/size/timeout |

## 10. Целостность БД и API-контракты

- FK: run/opportunity/source в новой таблице; evidence.source_id с SET NULL;
- уникальность: `(run_id, opportunity_id, source_id)`, `(opportunity_id, url)`, slug возможности;
- индексы: run_id, opportunity_id, evidence.source_id, saved.opportunity_id;
- каскады: links каскадно удаляются вместе с run/opportunity/source; evidence.source_id обнуляется при удалении source;
- confidence ограничен 0..1 (NOT VALID);
- source_role ограничен значениями (NOT VALID);
- API-контракт расширен только опциональным `Source.sourceRole`; существующие поля и маршруты не удалены;
- `total` списка теперь отражает полное число совпадений, а не размер страницы;
- добавлен опциональный `offset` (default 0); контракт обратно совместим;
- внутренние поля (`sourceId`, metadata связей) в DTO не добавлены.

## 11. Dashboard и честность данных

- `taskCount` и `completedTaskCount` считаются по всем планам пользователя;
- `upcomingCount` — точное число будущих дедлайнов, а не длина среза;
- `upcomingDeadlines` — ближайшие 4 среди видимых возможностей;
- `recommended` — видимые research-backed возможности; UI-подпись изменена на «From your research runs»;
- пустые состояния объясняют отсутствие данных и не содержат фиктивных примеров;
- Settings больше не зависает на спиннере при отсутствии профиля: показывает форму создания;
- Discover использует реальные типы (`scholarship`, `hackathon`, `summer_school`, `research_program`, `olympiad`, `other`) и реальные статусы (`open`, `unverified`, `verified eligibility`);
- Agent copy больше не обещает несуществующие контролы «6 types / 12 countries».

## 12. Тесты и проверки

Команды и результаты:

| Проверка | Команда | Статус |
|---|---|---|
| Typecheck | `pnpm typecheck` | PASS |
| Unit/API tests | `pnpm --filter @workspace/api-server test` | PASS: 32 passed, 5 skipped, 0 failed |
| Integration A–E | тот же запуск | BLOCKED: нет `TEST_DATABASE_URL` |
| Dedupe F | тот же запуск | PASS |
| Trust-proxy tests | тот же запуск | PASS (4) |
| API build | `pnpm --filter @workspace/api-server build` | PASS |
| Web build | `pnpm --filter @workspace/opportunity-ai build` | PASS |
| Schema generation | `drizzle-kit generate` в `/tmp` | PASS: 14 tables, новая таблица распознана |
| Production migration | — | NOT RUN (запрещено) |
| Deploy | — | NOT RUN (запрещено) |

Integration-тесты A–F находятся в `isolation.integration.test.mjs`. A–E запускаются только при `TEST_DATABASE_URL`, указывающем на одноразовую тестовую БД; F не требует БД и проходит.

## 13. Риски и открытые вопросы

1. **Legacy-возможности без run links.** Backfill восстановит связи только там, где в `agent_events.metadata` есть `opportunityId` и `sourceId`. Остальные записи станут невидимыми. Это безопасно для изоляции, но требует ручной проверки на staging.
2. **Миграция не проверена на реальных данных.** Перед применением нужен backup и прогон на копии production. Код зависит от новой схемы: миграция должна быть применена до деплоя.
3. **JASA.** Любой автоматический сбор до разрешения — нарушение условий. Нужен письменный ответ и официальный способ доставки.
4. **Evidence ограничен description.** Остальные факты остаются `unknown`; это честно, но ограничивает matching.
5. **Rate limit in-memory.** Не разделяется между инстансами; при горизонтальном масштабировании нужен внешний store.
6. **Health 503 без Clerk keys.** Это readiness-сигнал, а не liveness; при необходимости разделить `/healthz` и `/readyz`.
7. **Нет CI.** Проверки выполнялись вручную; регрессии могут проскочить.
8. **CORS same-origin по умолчанию.** Для раздельного frontend/backend в dev нужно явно задать `CORS_ORIGINS`.
9. **Clerk invalid/expired token.** Требуется реальный тестовый instance для end-to-end проверки.
10. **Глобальный каталог.** Внутренние канонические записи могут переиспользоваться, но наружу отдаются только через собственные run links/saves.

## 14. Готовность к Phase 2

Phase 2 **не начата**.

Условия для старта:

1. применить миграцию на копии production и проверить backfill;
2. поднять одноразовую тестовую БД и выполнить A–E;
3. проверить invalid/expired token на тестовом Clerk instance;
4. получить решение по JASA (разрешение/фид или режим link-out);
5. добавить CI для typecheck/tests/build.

До выполнения этих условий Phase 2 безопасно начинать только в части, не зависящей от БД и внешних источников (например, дизайн RSS-адаптера и реестра), без production-включения.

## 15. Итоговая сводка

**Сделано:** Phase 0 аудит; изоляция видимости; реляционная связь run↔opportunity↔source; роли источников и evidence→source; безопасная дедупликация; health/auth/HTTP hardening; CORS/rate limit/headers/error handling; trust-proxy policy; frontend-исправления; JASA research и multi-source design; тесты; отчёты.

**Файлы:** перечислены в разделе 6. Lockfile и существующие миграции не изменялись.

**Тесты:** typecheck PASS; 32 passed, 5 skipped, 0 failed; API и web builds PASS; schema generation PASS. A–E BLOCKED без тестовой БД; invalid/expired token BLOCKED без Clerk instance.

**Заблокировано:** production migration, deploy, JASA production ingestion, DB integration A–E, реальный Clerk token flow.

**Риски данных:** legacy-записи без backfill-связей станут невидимыми; миграция требует staging-проверки; evidence пока только по description.

**Можно ли начинать Phase 2:** условно да — после staging-миграции, A–E и решения по JASA. Production-включение новых источников до этого недопустимо.
