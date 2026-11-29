# Запрос на партнёрский доступ к каталогу JASA / Request for partner data access

**Статус: ЧЕРНОВИК ДЛЯ РУЧНОЙ ОТПРАВКИ. Письмо не отправлено. Никаких писем, форм
или API-вызовов от имени проекта не выполнялось.**
**Status: DRAFT FOR MANUAL SENDING ONLY. Nothing has been sent on the project's behalf.**

- Отправитель / From: OpportunityAI (исследовательский каталог летних исследовательских
  программ для студентов)
- Получатель / To: `[public contact redacted]` — адрес, указанный на https://www.jasa.dev
- Дата подготовки / Prepared: 2026-11-04
- Правовая ссылка / Legal reference: Условия использования JASA, п. 8.2 (запрет копирования
  контента без разрешения) — см. `docs/JASA_SOURCE_RESEARCH.md`
- Текущее состояние интеграции / Current integration state (не меняется этим письмом):
  `enabled: false`, `termsStatus: "restricted"`, `requestsPerMinute: 0`,
  `JASA_INGESTION_APPROVED` не выставлен (`src/lib/sources/jasa.ts:17-28`,
  `src/lib/sources/registry.ts:21`)

---

## 1. Письмо (RU)

Тема: Запрос официального способа получения данных каталога JASA (возможности для студентов)

Здравствуйте!

Проект OpportunityAI — некоммерческий исследовательский каталог, который помогает
студентам находить летние исследовательские программы, стажировки и гранты. Мы
считаем каталог JASA одним из наиболее полных русско-/англо-/казахоязычных сборников
таких возможностей и хотим использовать его как **приоритетный источник ссылок** —
но только легальным способом.

Мы не скрейпим сайт JASA, не обращаемся к Supabase и не копируем записи: автоматиче-
ская загрузка отключена в нашем коде до получения письменного разрешения или
официального канала. Это письмо — запрос на такой канал.

Просим подтвердить или уточнить следующие 12 пунктов.

1. **Официальный API или фид.** Существует ли документированный публичный API,
   RSS/Atom-фид, JSON-выгрузка или иной официальный способ доставки данных
   каталога? Если да — пришлите спецификацию, базовый URL, формат и пример ответа.
   Если нет — готовы ли вы предоставить небольшой фид по нашему формату (пример
   структуры приложен ниже) или периодическую выгрузку (CSV/JSON)?
2. **Разрешённый способ получения.** Какой способ вы разрешаете: (а) обращение к
   официальному API/фиду, (б) ручная курация со ссылкой на страницу JASA, (в) иной?
   Требуется ли ключ, токен или регистрация приложения? Какие учётные данные нужны?
3. **Разрешённые поля и объём.** Какие поля карточки мы можем получать и хранить
   (название, тип, организатор, ссылка на оригинал, локация/страна, формат, сроки,
   дедлайн, оплата, уровни образования/возраста, теги, язык, дата обновления) и
   какие — нет? Есть ли ограничение на количество записей или на ширину выборки
   (например, только возможности, релевантные академическим исследованиям)?
4. **Коммерческое использование.** Допускается ли использование данных в продукте,
   который может стать коммерческим (подписочным)? Требуется ли отдельная лицензия
   или лицензионное вознаграждение?
5. **Атрибуция.** Как именно указывать источник: формулировка credits, место
   (карточка и детальная страница), обязательность ссылки `dofollow`/`nofollow`,
   требуется ли логотип и до какой страницы должна вести ссылка.
6. **Кэширование.** Как долго мы можем хранить полученные записи до обязательного
   обновления? Приемлемы ли TTL 24 часа / 7 дней? Есть ли ограничения на хранение
   истории изменений?
7. **Редистрибуция и повторное использование.** Можно ли показывать фрагмент
   описания (например, до 200 символов) или только заголовок и ссылку? Разрешено ли
   передавать данные нашим партнёрам, открытым датасетами или NON-profit проектам?
   Наш текущий режим по умолчанию — «заголовок + ссылка на оригинал + короткая
   цитата», полный текст страницы мы не публикуем.
8. **Частота обновлений.** Как часто обновляется каталог и как мы узнаем об
   изменениях: инкрементальный фид, метка `updated_at`, webhook или ежемесячная
   выгрузка?
9. **Снятие и изменение записей.** Как быть уведомлённым об удалении или изменении
   возможности? Обязуемся удалять запись и кэшированные производные в течение 5
   рабочих дней после уведомления. Подтвердите приемлемость такого срока и канал
   уведомления.
10. **Ограничения доступа.** Rate limit, квоты, разрешённый User-Agent, требуемые
    заголовки, часы доступности, требования к IPv6/IP-белым спискам. Мы соблюдаем
    robots.txt и не ускоряем запросы сверх согласованного лимита.
11. **Технический контакт.** Имя, e-mail (и, если удобно, мессенджер) технического
    ответственного, а также лицо, принимающее решения по использованию контента.
12. **Процесс координации.** Предлагаем: (а) письменное подтверждение условий
    (достаточно ответа по e-mail), (б) тестовый период 30 дней с ограниченным
    набором полей, (в) ежеквартальную сверку данных и списка изменений, (г) канал
    для срочных запросов на удаление. Готовы подписать простое партнёрское соглашение
    или data-use agreement, если это удобно вашей стороне.

Что мы гарантируем со своей стороны независимо от ответа:

- автоматическая загрузка JASA остаётся отключённой, пока не будет письменного
  разрешения или официального фида;
- мы не обходим CAPTCHA, машинные проверки, аутентификацию и ограничения частоты
  запросов и не исполняем JavaScript чужих страниц;
- JASA указывается как **агрегатор/каталог**, а не как организатор программы:
  карточка всегда ссылается на первоисточник, и организатором считается организация,
  указанная в оригинальном объявлении;
- записи, помеченные вами как удалённые или исправленные, убираются или исправляются
  в согласованный срок.

Если удобный канал — короткий фид, пришлите, пожалуйста, минимальный пример:
`GET https://…/feed.json` со списком объектов
`{ externalId, title, url, organizer, organizerUrl, summary, category, country,
format, funding, deadline, deadlineType, educationLevel, ageMin, ageMax, tags,
language, publishedAt, updatedAt }`. Мы готовы адаптировать наш существующий
адаптер (`src/lib/sources/jasa.ts`) под ваш формат без изменений в вашей системе.

Заранее благодарю. Готов обсудить любые условия.

С уважением,
Команда OpportunityAI
[Имя, роль, контакт — заполнить отправителем перед отправкой]

---

## 2. Letter (EN)

Subject: Request for an official way to consume the JASA opportunity catalog

Dear JASA team,

OpportunityAI is a research catalog that helps students find summer research
programs, internships and grants. We consider the JASA catalog one of the most
complete collections of such opportunities in Russian, English and Kazakh, and we
would like to treat it as a **priority linking source** — through a legal channel
only.

We do not scrape jasa.dev, we do not call Supabase, and we do not copy records:
automated ingestion is switched off in our code until we receive written permission
or an official feed. This letter asks for that channel.

Please confirm or clarify the following twelve points.

1. **Official API or feed.** Is there a documented public API, RSS/Atom feed, JSON
   export or any other official way to receive catalog data? If yes, please share
   the specification, base URL, format and a sample response. If not, would you be
   willing to provide a small feed in an agreed shape (sample structure below) or a
   periodic CSV/JSON export?
2. **Permitted retrieval method.** Which method do you permit: (a) the official
   API/feed, (b) manual curation with a link to the JASA page, (c) something else?
   Is a key, token or app registration required?
3. **Permitted fields and volume.** Which card fields may we receive and store
   (title, type, organizer, link to the original, location/country, format, dates,
   deadline, funding, education/age levels, tags, language, last-updated) and which
   may we not? Is there a limit on record count or breadth (e.g. only
   research-relevant opportunities)?
4. **Commercial use.** May the data be used in a product that could later become
   commercial (subscription-based)? Is a separate licence or fee required?
5. **Attribution.** How exactly should the source be credited: wording, placement
   (card and detail view), whether the link must be `nofollow`, whether a logo is
   required, and which page the link must point to?
6. **Caching.** How long may we store retrieved records before a refresh is
   mandatory? Are TTLs of 24 hours / 7 days acceptable? Any limits on keeping change
   history?
7. **Redistribution and reuse.** May we show a snippet of the description (e.g. up
   to 200 characters), or only the title plus a link? May we pass data to partners,
   open datasets or other non-profit projects? Our current default is "title + link
   to the original + a short quote"; we never publish a full page text.
8. **Update frequency.** How often does the catalog change, and how do we learn
   about it: an incremental feed, an `updated_at` marker, a webhook, or a monthly
   export?
9. **Removals and corrections.** How should we be notified when an opportunity is
   removed or corrected? We commit to removing or fixing the record and any cached
   derivatives within 5 working days of notice — please confirm that window and the
   notification channel.
10. **Access limits.** Rate limits, quotas, an allowed User-Agent, required headers,
    availability windows, IP allowlists. We honour robots.txt and never exceed an
    agreed request rate.
11. **Technical contact.** Name and e-mail of the technical owner, plus the person
    who decides on content use.
12. **Coordination process.** We propose: (a) written confirmation of terms (an
    e-mail reply is enough), (b) a 30-day pilot with a limited field set, (c)
    quarterly reconciliation of records and changes, (d) an urgent channel for
    takedown requests. We are ready to sign a simple partnership or data-use
    agreement.

Regardless of your answer we guarantee that:

- automated JASA ingestion stays disabled until there is written permission or an
  official feed;
- we do not bypass CAPTCHAs, machine checks, authentication or rate limits, and we
  do not execute JavaScript on third-party pages;
- JASA is credited as an **aggregator/catalog**, never as the organizer of a program:
  every card links to the original announcement, and the organizer recorded is the
  organization named there;
- records you mark as removed or corrected are removed or corrected within the agreed
  window.

If a short feed is the convenient option, please send a minimal example:
`GET https://…/feed.json` returning objects shaped like
`{ externalId, title, url, organizer, organizerUrl, summary, category, country,
format, funding, deadline, deadlineType, educationLevel, ageMin, ageMax, tags,
language, publishedAt, updatedAt }`. We will adapt our existing JASA adapter to your
format without asking you to change your systems.

Thank you — happy to discuss any of these terms.

Best regards,
The OpportunityAI team
[Name, role, contact — to be filled in by the sender]

---

## 3. Заметки для отправителя (не часть письма)

- Отправлять вручную, с корпоративного/личного адреса проекта; не использовать
  автоматические отправители и не добавлять получателя в какие-либо списки.
- Перед отправкой подставить имя, роль и контакт; приложить ссылку на
  `docs/JASA_SOURCE_RESEARCH.md`-резюме (1 страница), если захотите объяснить
  контекст.
- Это письмо **не меняет** состояние интеграции: флаги `enabled: false`,
  `termsStatus: "restricted"`, `requestsPerMinute: 0` и отсутствие
  `JASA_INGESTION_APPROVED` остаются в силе до письменного ответа.
- Если придёт согласие: условия фиксируются в реестре источников (`termsStatus`,
  `reusePolicy`, `rateLimit`) и только затем включается адаптер; отдельное
  разрешение на изменение этих значений не подразумевается этим письмом.
- Если ответа нет: JASA остаётся заблокированным источником; единственный допустимый
  режим — ссылка на публичную страницу, добавленная человеком вручную, без загрузки
  и копирования содержимого.
