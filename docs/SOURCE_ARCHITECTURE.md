# Multi-source architecture: adapters, provenance, evidence

Статус: проектирование для Phase 1B. В этом этапе реализованы только безопасная модель провенанса, таблица связи запуска с возможностью и дедупликация. Полный набор адаптеров и извлечение фактов не реализованы.

## 1. Цели и ограничения

Цели:

- поддержать много независимых источников без привязки к одному сайту;
- отделить discovery-источник от официального подтверждения;
- сохранять несколько источников для одной возможности;
- не сливать похожие, но разные возможности автоматически;
- хранить доказательство для каждого факта, а не общий «confidence».

Ограничения:

- не обходить CAPTCHA, авторизацию, paywall и технические ограничения;
- не собирать данные при неизвестных или запрещающих условиях использования;
- не ослаблять SSRF-защиту;
- не добавлять обязательные поля, которых ещё нет в данных;
- не выдавать публичную доступность за разрешение на переиспользование.

## 2. Текущий поток и целевой поток

Текущий (реализовано):

1. Пользователь запускает research run.
2. Tavily возвращает URL-кандидаты.
3. SSRF-safe загрузчик получает страницу.
4. Создаётся/переиспользуется `opportunities`, `opportunity_sources`, `evidence_records`.
5. Создаётся строка `research_run_opportunities` (`run_id`, `opportunity_id`, `source_id`, `discovery_url`).
6. Видимость возможности определяется наличием связи с run пользователя или сохранением.

Целевой (не реализовано в Phase 1):

1. `SourceRegistry` выбирает адаптеры по типу источника и политике доступа.
2. Адаптер возвращает нормализованные `SourceResult` с провенансом.
3. Discovery-результат сопоставляется с существующими возможностями через `evaluateDuplicate`.
4. Для каждого факта создаётся отдельная evidence-запись.
5. Официальный источник подтверждает факты отдельно от discovery-источника.
6. `SourceHealth` и `SourceCapabilities` управляют частотой, форматом и допустимостью запуска.

## 3. Интерфейсы адаптеров

```ts
export type SourceKind =
  | "catalog"        // JASA, профильные каталоги
  | "university"     // страницы вузов
  | "organizer"      // организаторы программ
  | "international"  // международные организации
  | "scholarship"    // стипендии и гранты
  | "rss"            // RSS/Atom
  | "telegram"       // только при явном разрешении канала
  | "manual";        // ручная курация

export type RetrievalMethod = "api" | "rss" | "html" | "manual" | "web_search";

export interface SourceMetadata {
  id: string;
  name: string;
  kind: SourceKind;
  baseUrl: string;
  termsUrl?: string;
  licenseStatus: "allowed" | "unknown" | "blocked";
  attribution?: string;
  contact?: string;
}

export interface SourceCapabilities {
  listOpportunities: boolean;
  fetchDetail: boolean;
  incrementalSync: boolean;
  officialConfirmation: boolean;
  rateLimitPerMinute?: number;
  formats: Array<"json" | "xml" | "html">;
}

export interface SourceHealth {
  status: "healthy" | "degraded" | "blocked" | "unknown";
  checkedAt: string;
  message?: string;
  lastSuccessfulSyncAt?: string;
}

export interface SourceResult {
  metadata: SourceMetadata;
  externalId?: string;
  canonicalUrl: string;
  originalUrl: string;
  retrievalMethod: RetrievalMethod;
  discoveredAt: string;
  fetchedAt: string;
  publishedAt?: string;
  updatedAt?: string;
  title: string;
  type?: string;
  description?: string;
  organizerName?: string;
  fields: SourceFact[];
}

export interface SourceFact {
  field: string;              // deadline | age | education | cost | eligibility | country | format | funding | application_url
  value: unknown;
  excerpt?: string;
  sourceUrl: string;
  retrievedAt: string;
  status: EvidenceStatus;
}

export interface SourceAdapter {
  metadata: SourceMetadata;
  capabilities: SourceCapabilities;
  health(): Promise<SourceHealth>;
  discover(input: { query?: string; limit: number }): Promise<SourceResult[]>;
  fetchDetail?(url: string): Promise<SourceResult | null>;
}

export type EvidenceStatus =
  | "unknown"
  | "extracted"
  | "source_supported"
  | "official_source"
  | "corroborated"
  | "conflicting"
  | "outdated";
```

`SourceAdapter` не должен сам решать, можно ли запускать сбор: это делает реестр на основании `licenseStatus`, `SourceHealth` и политики.

## 4. Реестр источников и политика доступа

```ts
export interface SourcePolicy {
  allowAutomatedIngestion: boolean;
  allowStorageOfDescription: boolean;
  allowStorageOfLogo: boolean;
  requiresAttribution: boolean;
  reason?: string;
}

export interface RegisteredSource {
  metadata: SourceMetadata;
  capabilities: SourceCapabilities;
  policy: SourcePolicy;
  adapter?: SourceAdapter;
}
```

Правила:

- `licenseStatus !== "allowed"` → адаптер может работать только в режиме link-out или не запускаться;
- JASA: `licenseStatus: "blocked"`, `allowAutomatedIngestion: false` до письменного разрешения;
- источник без официального API/фида и с запретом копирования не получает production-адаптер;
- Telegram-каналы допускаются только при явном разрешении владельца канала;
- RSS/Atom — предпочтительный способ для блогов и новостных лент организаторов.

## 5. Провенанс

### 5.1. Уже реализовано

`opportunity_sources`:

- `url` — канонический URL источника;
- `domain`, `title`, `sourceType`, `retrievedAt`;
- `sourceRole` — `discovery` или `official`.

`evidence_records`:

- `sourceId` — ссылка на конкретный источник;
- `field`, `value`, `quote`, `sourceUrl`, `sourceTitle`, `sourceType`;
- `retrievedAt`, `confidence`, `evidenceStatus`.

`research_run_opportunities`:

- `runId`, `opportunityId`, `sourceId`;
- `discoveryUrl`, `retrievalMethod`, `discoveredAt`.

### 5.2. Требуется добавить позже

Не добавлять в схему, пока нет реального потребителя:

- `original_url` — URL до канонизации;
- `last_checked_at` — последняя проверка доступности/актуальности;
- `source_published_at`, `source_updated_at`;
- `source_status` — `available`, `changed`, `gone`, `blocked`;
- `external_id` — стабильный ID источника, если он есть;
- `adapter_id` — какой адаптер обнаружил запись.

До появления этих полей использовать `retrievedAt`, `discoveredAt` и `sourceRole`.

## 6. Дедупликация

Реализовано в `artifacts/api-server/src/lib/dedupe.ts`.

Правила:

- `same` — только при совпадении нормализованного названия, организатора и канонического URL;
- `possible_duplicate` — совпадает URL, но отличается название; совпадает название и организатор, но отличается URL; различаются только год/выпуск; совпадает название, но отличается организатор;
- `distinct` — нет достаточных совпадений.

Политика:

- автоматически связывать можно только `same`;
- `possible_duplicate` сохраняется отдельно и помечается для ручной проверки;
- запрещено сливать записи только по одинаковому URL или только по похожему названию;
- несколько discovery-источников могут указывать на одну возможность;
- официальный источник не заменяет discovery-источники и наоборот.

Будущие сигналы (не реализованы): год выпуска, тип, страна, организатор, external ID. Любой новый сигнал должен сохранять правило «нет автослияния при низкой уверенности».

## 7. Evidence по фактам

Целевая модель: одна evidence-запись = один факт одной возможности из одного источника.

Поля фактов:

- `deadline`, `age`, `education`, `cost`, `eligibility`, `country`, `format`, `funding`, `application_url`.

Статусы:

- `unknown` — факт не найден;
- `extracted` — значение извлечено, но не проверено;
- `source_supported` — значение подтверждено текстом источника;
- `official_source` — значение взято с официальной страницы;
- `corroborated` — подтверждено независимыми источниками;
- `conflicting` — источники противоречат;
- `outdated` — есть более новая информация.

Правила:

- нельзя создавать evidence без excerpt/source URL;
- `confidence` не заменяет статус и не является доказательством;
- нельзя помечать факт `official_source` только потому, что страница выглядит официальной;
- при конфликте показывать конфликт, а не выбирать «наиболее вероятное» значение без объяснения.

Текущее ограничение: research pipeline создаёт evidence только для `description`. Остальные факты остаются `unknown` до реализации извлечения и проверки.

## 8. Сопоставление полей с текущей схемой

| Поле | Сейчас | Решение |
|---|---|---|
| title, type, description | Есть | Использовать |
| organizerName, officialUrl, applicationUrl | Есть | Использовать; officialUrl не считать подтверждением |
| countries, fields, languages | Есть | Использовать, но не заполнять догадками |
| ageMin, ageMax | Есть | Использовать только при наличии источника |
| deadline, deadlineType | Есть | `deadlineType` обязателен; неизвестность — `unknown` |
| costAmount, costCurrency, isFree | Есть | Не выводить из отсутствия данных |
| eligibilityStatus, availabilityStatus | Есть | Не путать с evidence-статусом |
| format | Нет | Добавить позже, когда появится адаптер с этим полем |
| duration | Нет | Добавить позже |
| educationLevel | Нет | Добавить позже |
| fundingType | Нет | Добавить позже; не смешивать с cost |
| sourcePublishedAt / sourceUpdatedAt | Нет | Добавить вместе с адаптером, который их отдаёт |
| lastCheckedAt / sourceStatus | Нет | Добавить при мониторинге источников |
| externalId | Нет | Добавить только для источников со стабильным ID |

Не делать новые поля обязательными и не мигрировать неиспользуемые поля «на будущее».

## 9. Жизненный цикл ingestion

1. Пользователь задаёт цель.
2. Реестр отбирает источники с `allowAutomatedIngestion`.
3. Discovery-адаптер возвращает кандидатов.
4. Дедупликация решает `same` / `possible_duplicate` / `distinct`.
5. Сохраняются возможность, discovery-источник, evidence и связь с run.
6. Официальный источник (если доступен) добавляется отдельной записью с `sourceRole=official`.
7. Факты обновляются только при наличии нового evidence; старые evidence не удаляются.
8. `SourceHealth` фиксирует деградацию и блокировки.

## 10. Безопасность

- Все URL проходят текущую SSRF-защиту: запрет private/local IP, IPv4/IPv6/IPv4-mapped, DNS rebinding, перепроверка редиректов, запрет credentials в URL, ограничение портов, таймаута и размера.
- Адаптеры не получают права обходить эту защиту.
- HTML-адаптер не исполняет произвольный JS и не вызывает внутренние API сайта.
- Rate limit задаётся адаптером и реестром.
- Логи не содержат токенов, cookie и полных тел ответов.

## 11. План внедрения

- Phase 1 (сделано): `sourceRole`, `sourceId`, `research_run_opportunities`, безопасная дедупликация, тесты.
- Phase 2 (отдельное разрешение): реестр источников, RSS-адаптер, ручная курация, health.
- Phase 3: извлечение фактов и evidence по полям.
- Phase 4: официальное подтверждение и конфликты.
- Phase 5: JASA-адаптер только после разрешения и наличия официального способа доставки.

## 12. Статус

| Компонент | Статус |
|---|---|
| Модель провенанса (sourceRole, sourceId) | Реализовано |
| Связь run ↔ opportunity ↔ source | Реализовано |
| Безопасная дедупликация | Реализовано, покрыто unit-тестами |
| Реестр адаптеров | Спроектировано, не реализовано |
| RSS/Atom адаптер | Спроектировано, не реализовано |
| JASA production-адаптер | BLOCKED (правовое ограничение) |
| Evidence по всем фактам | Спроектировано, не реализовано |
