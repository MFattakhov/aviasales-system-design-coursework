# NFR: granite

**Версия:** 0.1
**Дата:** 2026-05-08
**Автор:** Марат Фаттахов
**Целевая фаза:** старт (small-team production)
**Статус:** Approved

---

- Аудитория: 150 разработчиков, внутреннее использование, не публичный SaaS
- Размерные классы: репо медиана 200 МБ / max 1 ГБ; PR-diff медиана 1000 строк / tail 10 000 строк; PR median lifetime ~24 ч (от open до close/merge)
- Регион: AWS eu-central-1 (Frankfurt), все 3 AZ; данных вне региона не возникает. Регион выбран по гео-распределению команды (RU/EU); решение фиксирует latency-бюджеты в §2.2.1
- Бизнес-приоритет: **корректность ref-обновлений важнее latency UI** (потерянный коммит = катастрофа, медленный page load = неудобство)
- CI делается внешним инструментом (Jenkins), granite отдаёт ему webhooks и Git-протокол
- Бюджет: внутренний инструмент, ориентир ~$1 500-2 500 / мес инфры на старте
- Рынок для сравнения: GitLab Enterprise от $4350, GitHub Enterprise от $3150 / мес

---

## 1. Расчёт нагрузки (back-of-the-envelope)

### 1.1 Ежедневные операции на разработчика (рабочий день)

| Операция         | На dev / день | На 150 dev / день |
| ---------------- | ------------- | ----------------- |
| `git push`       | 20            | 3 000             |
| `git fetch/pull` | 50            | 7 500             |
| `git clone`      | 0.1           | 15                |
| `git *`          | 70,1          | 10 515            |
| --               | --            | --                |
| Web pageview     | 100           | 15 000            |
| --               | --            | --                |
| PR создан        | 5             | 750               |
| PR comment       | 20            | 3 000             |
| PR \*            | 25            | 3 750             |
| --               | --            | --                |
| Total            | 195,1         | 29 265            |

### 1.2 Распределение во времени

- 88% активности -- внутри 8 рабочих часов (9 если включать обеденный перерыв): 10:00-19:00
- Нагрузка распределена по классическому business-hours distribution

```
00-07: ▏ <0.5% каждый -- практически 0
08: █ 1%
09: ███ 3%
10: ██████ 6%
11: █████████ 9%
12: ███████████ 11%
13: ████████████ 12%
14: █████████████ 13% ◀── мода
15: ████████████ 12%
16: ██████████ 10%
17: ████████ 8%
18: ███████ 7%
19: █████ 5%
20: ████ 4%
21: ███ 3%
22: ██ 2%
23: ██ 2%
24: █ 1%
```

- CI-burst: до 50 параллельных shallow clone'ов в окне 30 секунд (массовый запуск джоб после merge)
- **Git smart-protocol -- только по SSH.** Git-over-HTTPS политикой запрещён,
  поэтому 100% git-операций идут через SSH; HTTP обслуживает только web UI и REST API.

### 1.3 RPS / concurrency (HTTP)

HTTP обслуживает только web UI и REST API; git-операции идут через SSH (см. §1.4).
CI-burst в HTTP не учитываем -- shallow clone от CI runner'ов это git, идёт по SSH.

| Метрика              | Расчёт                           | Значение |
| -------------------- | -------------------------------- | -------- |
| Total HTTP ops/день  | 15 000 (pageviews) + 3 750 (prs) | ~18 750  |
| Avg RPS (24h)        | 18 750 / 86 400                  | 0,22     |
| Avg working-hour RPS | 18 750 \* 0,88 / 9 / 3 600       | 0,51     |
| Peak-hour RPS        | 18 750 \* 0,13 / 3 600           | 0,68     |
| Spike RPS            | 0,68 \* 4 (spike)                | 2,71     |
| **Design RPS**       | spike \* 3 (headroom)            | **10**   |

### 1.4 RPS / concurrency (SSH)

100% git-нагрузки (push/fetch/clone, включая CI-burst) -- на SSH.

| Метрика              | Расчёт                     | Значение |
| -------------------- | -------------------------- | -------- |
| Total SSH ops/день   | 10 515 (git)               | ~10 515  |
| Avg RPS (24h)        | 10 515 / 86 400            | 0,12     |
| Avg working-hour RPS | 10 515 \* 0,88 / 9 / 3 600 | 0,29     |
| Peak-hour RPS        | 10 515 \* 0,13 / 3 600     | 0,38     |
| RPS from CI burst    | 50 / 30                    | 1,67     |
| Spike RPS            | (0,38 + 1,67) \* 4 (spike) | 8,20     |
| **Design RPS**       | spike \* 3 (headroom)      | **25**   |

### 1.5 Bandwidth

Оценим количество CI-джоб (1 push = 1 build, без nightly / sync / deploy chain):

- 3 000 pushes в feature-ветки \* 1 shallow clone = 3 000
- 750 merges в main \* 1 shallow clone = 750
- **Итого: ~3 750 CI clones / день**

| Поток                     | Расчёт                                | Объём/день  |
| ------------------------- | ------------------------------------- | ----------- |
| Egress: clones (humans)   | 15 \* 200 МБ (median pack, tail 1 ГБ) | 3 ГБ        |
| Egress: fetches (humans)  | 7 500 \* 5 МБ                         | 37,5 ГБ     |
| Egress: CI clones         | 3 750 \* 50 МБ (shallow, packed)      | ~188 ГБ     |
| Egress: pushes (ack)      | 3 000 \* 100 КБ                       | 300 МБ      |
| Egress: web pageviews     | 15 000 \* 100 КБ (HTML+HTMX+assets)   | 1,5 ГБ      |
| Egress: webhooks к CI     | ~6 750 событий (push+pr) \* 3 КБ      | ~20 МБ      |
| **Итого egress / день**   |                                       | **~230 ГБ** |
| --                        | --                                    | --          |
| Ingress: pushes (payload) | 3 000 \* 100 КБ (median diff packed)  | ~300 МБ     |
| **Итого ingress / день**  |                                       | **~300 МБ** |
| --                        | --                                    | --          |
| Avg egress                | 230 ГБ / 86 400 с                     | ~2,7 МБ/с   |
| Peak-hour avg             | 230 ГБ \* 0,13 / 3 600 с              | ~8,3 МБ/с   |
| CI-burst                  | 50 \* 50 МБ (shallow + packed) / 30 с | ~83 МБ/с    |

Будем располагать self-hosted jenkins в своем же VPC, в том же регионе. Заспавненные джобы будут ходить в инстансы нашего сервиса в том же AZ или в крайнем случае в соседнем.

### 1.6 Storage

| Хранилище                      | Расчёт                                               | Объём (1.5 года) |
| ------------------------------ | ---------------------------------------------------- | ---------------- |
| EFS (bare repos)               | 50 репо \* 200 МБ \* 3 (рост) \* 1,3 (.git overhead) | ~60 ГБ           |
| RDS PostgreSQL                 | users + repos + PR + comments + jobs + audit         | до 1 ГБ          |
| RDS (diff blobs, open PRs)     | см. 1.6.1                                            | до 500 МБ        |
| S3 (diff blobs, closed/merged) | см. 1.6.1                                            | ~100 ГБ          |
| S3 (LFS)                       | пока не поддерживаем, в будущем оценка: до 100 ГБ    | TBD              |
| S3 (audit, archive)            | append-only, 50 МБ/мес                               | ~1 ГБ            |

#### 1.6.1 Lifecycle для diff blob'ов

Highlighted HTML diff'ы pre-computed (Chroma на сервере) и хранятся отдельно от метаданных PR. Триггер миграции -- доменное событие в outbox, без отдельного крон-воркера.

**Где живёт diff**

| Состояние PR    | Хранилище | Почему                                                                                                       |
| --------------- | --------- | ------------------------------------------------------------------------------------------------------------ |
| open            | RDS       | Hot read path: ревьюеры открывают diff десятки раз, JOIN с комментариями локален, latency предсказуема       |
| merged / closed | S3        | Cold read: исторический просмотр, низкая частота. RDS дорог как append-only архив, S3 дешевле на 1-2 порядка |

**Переходы**

- **close / merge.** Outbox event -> worker: PUT в S3 -> атомарно с обновлением `pr.diff_location = 's3'` сделать DELETE из RDS. Diff после merge immutable, поэтому повторный PUT идемпотентен (retry безопасен).
- **reopen.** Outbox event -> worker: re-render diff из git (Chroma) -> INSERT в RDS -> `pr.diff_location = 'rds'`, S3-объект удаляем. Источник правды -- git, не S3, поэтому регенерация всегда корректна и не зависит от того, что лежало в архиве.
- **force-push на open PR.** Полная регенерация: push -> outbox event -> re-render diff (Chroma) -> REPLACE в RDS. Старая highlighted-версия теряется (история ревью diff'ов вне скоупа стартовой фазы). Семантика та же, что у reopen -- git source of truth, не храним промежуточные снапшоты. Storage не растёт: на PR всегда одна актуальная версия.

**Grace period: не делаем.** Read-path детерминирован по `pr.diff_location`: open -> RDS, closed/merged -> S3. На время самой миграции (порядок секунд, промежуточный state `migrating`) UI показывает спиннер вместо diff. Альтернатива "RDS -> S3 fallback" избыточна: единственное окно, от которого она защищала бы -- между PUT в S3 и DELETE из RDS, и оно покрыто транзакцией обновления `diff_location`.

**Объём**

- **RDS.** ~750 одновременно открытых PR (750 PR/день \* median lifetime 24 ч / 24 ч; константа в шапке) \* ~300 КБ highlighted HTML (median 1000 строк \* ~80 байт с учётом Chroma span-разметки и unified-diff контекста) ~ **~225 МБ steady-state**, с запасом на tail (открытые 10k-line PR'ы) -- **до 500 МБ**.
- **S3.** 750 PR/день \* 250 раб. дней \* 1,5 года ~ 280 000 PR \* ~300 КБ avg ~ **~85 ГБ**, округляем до **~100 ГБ** с учётом hot-tail.

---

## 2. NFR: Производительность

### 2.1 HTTP / Web UI

| Метрика             | Целевое значение | Обоснование                                                  |
| ------------------- | ---------------- | ------------------------------------------------------------ |
| p50 web pageview    | < 150 мс         | Горячий кэш Postgres, 1-3 SELECT, шаблон                     |
| p95 web pageview    | < 400 мс         | Крупные списки PR, diff до 1k строк, S3 read для закрытых PR |
| p99 web pageview    | < 800 мс         | 10k-line diff, S3 cold read, gzip большого payload           |
| p50 REST API (JSON) | < 100 мс         | Хождение в RDS, простые SELECT                               |
| p99 REST API (JSON) | < 500 мс         | Под нагрузкой, конкурентных операциях с ПРами                |

Для web pageview считаем Time To First Byte на сервере.

В API (REST) входят:

- список репозиториев
- список ПРов
- работа с комментариями к ПРам и апрувами
- а также статусы CI джоб для конкретных ПРов

### 2.2 Git smart-protocol (push/fetch/clone)

| Метрика                         | Целевое значение |
| ------------------------------- | ---------------- |
| `git push` p99 (диff <= 1 МБ)   | < 3 с            |
| `git push` p99 (диff <= 10 МБ)  | < 10 с           |
| `git fetch` (incremental) p99   | < 2 с            |
| `git clone` 200 МБ репо p99     | < 30 с           |
| `git clone` 1 ГБ репо p99       | < 3 мин          |
| pre-receive hook latency budget | < 500 мс         |

#### 2.2.0 Enabling assumptions: pre-compute фичи современного git

Все бюджеты §2.2.5-§2.2.6 предполагают, что на сервере включены три фичи git'а, переводящие reachability-walk из O(commits \* trees) в O(bits):

| Фича                                        | Что делает                                                  | Зачем нам                                                                                      |
| ------------------------------------------- | ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `core.commitGraph` + `gc.writeCommitGraph`  | Кэш topological order и generation numbers всех коммитов    | Ускоряет негациацию `want/have` в fetch и любые `git log`-подобные операции                    |
| `repack.writeBitmaps` + `pack.useBitmaps`   | EWAH-bitmap "достижимые объекты от каждого selected commit" | Главный ускоритель `clone` / `fetch`: reachability за миллисекунды вместо секунд               |
| Multi-pack-index (MIDX) + `bitmapPackIndex` | Один bitmap поверх **нескольких** packs                     | Позволяет инкрементально добавлять packs от push'ей, не делая полный repack ради нового bitmap |

С этими фичами шаг "выяснить, какие объекты включить в pack" (доминирующий в clone крупных репо) становится O(размер EWAH-bitmap), а не O(всех reachable объектов). На 1 ГБ репо это разница 25 с -> ~1 с.

##### Базовые термины

- **Объект git** -- единица хранения: commit, tree (директория), blob (содержимое файла), tag. Каждый идентифицируется SHA-1 от своего содержимого, лежит в `.git/objects/`.
- **Reachable объекты от коммита C** -- всё, до чего можно дойти, начиная с C: его parent commits -> их root trees -> subtrees -> blobs. Это **полный набор**, который нужен для checkout этого коммита. Для clone клиенту нужны reachable объекты от всех `want`-ов.
- **Pack** -- один файл `.pack`, содержащий много объектов, с delta-compression между похожими (например, две версии одного файла как `base + diff`). Рядом лежит `.idx` -- отображение `SHA -> offset в pack'е`.
- **Loose object** -- объект, хранящийся как отдельный файл `.git/objects/ab/cdef...` (zlib-compressed). Создаётся при push до того, как объекты упакуют в pack.
- **want/have negotiation** -- фаза git smart-protocol v2: клиент шлёт `want <sha>` (что хочет получить) и `have <sha>` (что уже имеет). Сервер считает разницу -- какие объекты reachable от `want`, но не от `have`. Этот расчёт и есть "reachability walk", главный CPU-cost.
- **EWAH** (Enhanced Word-Aligned Hybrid) -- формат сжатия битсетов, оптимизированный под длинные серии из 0 или 1. Reachability-bitmap'ы для git-репо именно такие: один коммит обычно "достаёт" большой непрерывный кусок объектов. Compression rate 50-100\*, операции AND/OR работают прямо на сжатом виде.

##### Углубление по каждой фиче

**`core.commitGraph` + `gc.writeCommitGraph`.** Файл `.git/objects/info/commit-graph` (бинарный) хранит parent-pointers, **topological order** и **generation numbers** для всех коммитов в репо.

- _Topological order_ -- порядок, при котором каждый коммит идёт после всех своих предков. Нужен для `git log`, для walk'ов типа "найти merge-base".
- _Generation number_ -- целое, присваиваемое коммиту так, что `gen(child) > gen(parent)`. Это позволяет проверять "является ли A предком B?" за O(1) без обхода графа в простых случаях: если `gen(A) > gen(B)`, A точно не предок B.

Без commit-graph каждое "пройти 1000 коммитов вглубь" = 1000 чтений отдельных commit-объектов из pack'а или loose-файлов. С commit-graph -- один последовательный read одного файла.

**`repack.writeBitmaps` + `pack.useBitmaps`.** Файл `pack-XYZ.bitmap` рядом с pack'ом. Содержит:

- Список **selected commits** -- подмножество коммитов, для которых git заранее посчитал и сохранил полный reachability-bitmap. Эвристика выбора: tip каждой ветки, теги, плюс равномерно распределённые "опорные точки" по истории. Обычно несколько сотен коммитов на репо.
- Для каждого selected commit -- EWAH-bitmap длины N (где N = число объектов в pack'е): `1` на позиции i, если объект-i достижим от этого коммита.

При clone сервер: находит ближайший selected к нужному `want`, берёт его bitmap, OR'ит с bitmap'ами коммитов между selected и want (которые быстро посчитать walk'ом по commit-graph). Вместо обхода миллиона объектов -- операция над сжатым битсетом.

**Multi-pack-index (MIDX) + bitmap поверх MIDX.** Без MIDX каждый push создаёт новый `.pack` со своим `.idx`, и git при поиске объекта проверяет каждый `.idx` по очереди (O(packs) на lookup). MIDX -- файл `multi-pack-index`, объединяющий записи всех `.idx` в одну отсортированную структуру: lookup стал O(log объектов) независимо от числа packs.

Bitmap **поверх MIDX** (`git multi-pack-index write --bitmap`) -- это ключевая возможность: bitmap нумерует объекты по их позиции в MIDX, а не в отдельном pack'е. Поэтому добавить новый pack от push'а -- это **просто обновить MIDX и расширить bitmap**, не делая полный repack. Без MIDX bitmap привязан к одному pack'у и устаревает с каждым push'ем.

##### Применение

Строим repack -> bitmap каждые 24 часа в самый менее загруженный час. Ретраим до успеха, но не более 2 часов. Ожидаем > 99.9% успешности. В таком случае latency для клона большого репозитория в 1 ГБ будет ~1 с для чтения с bitmap + ~1-5 с для walk новых объектов (24h delta).

#### 2.2.1 Базовые константы

Все бюджеты ниже собираются из одинаковых "кирпичей". Чтобы цифры были воспроизводимы, фиксируем источники:

| Константа             | Значение                | Откуда                                                                                                        |
| --------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------- |
| RTT клиент <-> сервер | ~50 мс                  | RU/EU <-> AWS eu-central-1 через корпоративный VPN; измерен мной, через домашнего провайдера                  |
| TCP handshake         | 1 RTT (~50 мс)          | Стандартный 3-way handshake                                                                                   |
| TLS 1.3 handshake     | 1 RTT (~50 мс)          | TLS 1.3 full handshake = 1-RTT; с session resumption -- 0-RTT                                                 |
| SSH handshake         | 3-4 RTT (~150-200 мс)   | Key Exchange + host-key verify + user-key auth, >= 3 round-trip'а + ассиметричная криптография                |
| Upload bandwidth      | 10 Мбит/с               | Домашний провайдер (консервативно)                                                                            |
| Download bandwidth    | 100 Мбит/с              | Домашний провайдер (консервативно)                                                                            |
| EFS small-file write  | 3-10 мс                 | latency на одиночный `write+fsync` (https://docs.aws.amazon.com/efs/latest/ug/performance.html)               |
| RDS single INSERT     | 5-20 мс                 | Multi-AZ Postgres, sync-replica в другом AZ (+1 RTT внутри VPC ~1мс)                                          |
| `git pack-objects`    | 1-5 с                   | Reachability берётся из EWAH-bitmap + небольшой walk по новым объектам с последнего репака                    |
| `git index-pack`      | ~30 мс фикс. + 100 МБ/с | Задача disk-bound в 100 МБ/с, также присутствует фиксированный оверхед из-за обязательной записи файлов в EFS |

#### 2.2.2 `git push` p99 (диф <= 1 МБ) < 3 с

| Этап                              | Бюджет     | Сторона       | Откуда                                         |
| --------------------------------- | ---------- | ------------- | ---------------------------------------------- |
| TCP + SSH                         | ~200 мс    | Клиент (сеть) | TCP 1 RTT + SSH 3 RTT \* 50 мс                 |
| Upload 1 МБ packfile              | ~800 мс    | Клиент (сеть) | 1 МБ / 1,25 МБ/с                               |
| `index-pack` на сервере           | ~50 мс     | Сервер        | 1 МБ / 75 МБ/с + накладные fsync               |
| pre-receive hook                  | <= 500 мс  | Сервер        | См. §2.2.7                                     |
| ref-update (write + fsync на EFS) | ~50 мс     | Сервер        | 1 EFS write + fsync                            |
| Outbox INSERT в RDS               | ~20 мс     | Сервер        | Один INSERT в Multi-AZ                         |
| Post-receive ack клиенту          | ~50 мс     | Клиент (сеть) | 1 RTT обратно                                  |
| **Итого**                         | **~1,7 с** | --            | До 3 с -- headroom на retry hook'а и хвост EFS |

#### 2.2.3 `git push` p99 (диф <= 10 МБ) < 10 с

| Этап                | Бюджет     | Сторона       | Откуда                                                    |
| ------------------- | ---------- | ------------- | --------------------------------------------------------- |
| Handshake           | ~200 мс    | Клиент (сеть) | Как §2.2.2                                                |
| Upload 10 МБ        | ~8 с       | Клиент (сеть) | 10 МБ / 1,25 МБ/с (доминирующая компонента)               |
| `index-pack`        | ~150 мс    | Сервер        | 10 МБ / 75 МБ/с                                           |
| Hook + ref + outbox | ~600 мс    | Сервер        | Как §2.2.2                                                |
| **Итого**           | **~9,0 с** | --            | Bandwidth-bound; сильно зависит от клиентского провайдера |

#### 2.2.4 `git fetch` (incremental) p99 < 2 с

Фетч малой дельты -- это в основном round-trip'ы протокола v2, а не передача данных:

| Этап                                                    | Бюджет     | Сторона       | Откуда                                                                                     |
| ------------------------------------------------------- | ---------- | ------------- | ------------------------------------------------------------------------------------------ |
| Handshake (часто пере-используется в SSH ControlMaster) | ~50 мс     | Клиент (сеть) | SSH ControlMaster: на горячем мультиплексированном conn -- 1 RTT, без TLS/SSH key-exchange |
| `ls-refs` (получить список refs)                        | ~80 мс     | Сервер        | 1 RTT + lookup в Postgres + чтение packed-refs                                             |
| `fetch` negotiation (want/have)                         | ~150 мс    | Клиент (сеть) | До 3 round-trip'ов \* 50 мс в worst case                                                   |
| Pack-build delta (мелкая)                               | ~200 мс    | Сервер        | CPU pack-objects на нескольких объектах                                                    |
| Transfer (несколько КБ -- 1 МБ)                         | ~150 мс    | Клиент (сеть) | Доминирует RTT, не bandwidth                                                               |
| **Итого**                                               | **~0,7 с** | --            | До 2 с -- большой headroom на cold-start без ControlMaster и холодный кэш refs             |

#### 2.2.5 `git clone` 200 МБ репо p99 < 30 с

| Этап                                 | Бюджет    | Сторона                | Откуда                                                       |
| ------------------------------------ | --------- | ---------------------- | ------------------------------------------------------------ |
| Handshake + ls-refs                  | ~280 мс   | Клиент (сеть) + сервер | Cold SSH handshake (~200 мс) + ls-refs (~80 мс)              |
| `pack-objects` reachability (bitmap) | 1-5 с     | Сервер                 | EWAH-OR битсетов + walk коммитов поверх selected; см. §2.2.0 |
| Стрим 200 МБ клиенту                 | ~16 с     | Клиент (сеть)          | 200 МБ / 12,5 МБ/с (100 Мбит)                                |
| Распаковка + checkout на клиенте     | вне SLA   | Клиент                 | Отдаём как есть                                              |
| **Итого**                            | **~21 с** | --                     | Bandwidth-bound; сильно зависит от клиентского провайдера    |

#### 2.2.6 `git clone` 1 ГБ репо p99 < 3 мин

| Этап                                 | Бюджет    | Сторона                | Откуда                                                       |
| ------------------------------------ | --------- | ---------------------- | ------------------------------------------------------------ |
| Handshake + ls-refs                  | ~280 мс   | Клиент (сеть) + сервер | Как §2.2.5                                                   |
| `pack-objects` reachability (bitmap) | 1-5 с     | Сервер                 | EWAH-OR битсетов + walk коммитов поверх selected; см. §2.2.0 |
| Стрим 1 ГБ клиенту                   | ~80 с     | Клиент (сеть)          | 1024 МБ / 12,5 МБ/с (100 Мбит)                               |
| Распаковка + checkout на клиенте     | вне SLA   | Клиент                 | Отдаём как есть                                              |
| **Итого**                            | **~85 с** | --                     | Bandwidth-bound; сильно зависит от клиентского провайдера    |

#### 2.2.7 pre-receive hook < 500 мс

Бюджет жёсткий, поэтому проверки внутри hook'а выполняются не последовательно, а **параллельным fan-out'ом** с учётом графа зависимостей. Sequential-сумма (~500 мс) была бы выше hard cap'а; параллельная схема даёт запас на p99-хвосты.

##### Граф зависимостей

```
                       ┌─ fasttrack reject если no-access ─┐
                       │                                   │
git push ─-> Stage 1 ───┴─-> permission(user×repo×ref) ──┐   ↓
            (sequential)                               │  return NACK
                                                       ↓
                       ┌──────────────────────────────────┐
           Stage 2 ───->│ branch_rules (определяет КАКИЕ   │
           (sequential │  проверки запускать в Stage 3)   │
           -- needed    └──────────────────────────────────┘
           as input               │
           for Stage 3)           ↓
                       ┌─────────────┬────────┬─────────┐
            Stage 3 ──->│ verify_sigs │ policy │ lfs_ptr │ parallel fan-out
            (parallel) │ (100 мс)    │ (50)   │ (100)   │ max() не sum()
                       └─────────────┼────────┴─────────┘
                                     ↓
                              return ACK / NACK(aggregated errors)
```

Логика порядка: permission первой, потому что 90% no-access push'ей дёшево отбить до чтения packfile и до GPG-CPU; `branch_rules` второй, потому что её результат -- это **конфиг** для Stage 3 (нужны ли подписи, какие regex'ы policy, включён ли LFS). Stage 3 -- три независимые проверки, идут параллельно, время этапа = `max()`, не `sum()`.

##### Бюджет (параллельная схема)

| Этап          | Что внутри                                      | Бюджет      | Сторона | Откуда                                                                                                  |
| ------------- | ----------------------------------------------- | ----------- | ------- | ------------------------------------------------------------------------------------------------------- | --- | ------- | --- | ----------------------------------------- |
| Stage 1 (seq) | Permission check (user \* repo \* ref)          | ~30 мс      | Сервер  | Один SELECT, кэшируется в app; fasttrack reject                                                         |
| Stage 2 (seq) | Lookup branch protection rules                  | ~20 мс      | Сервер  | Один SELECT по индексу; результат -- конфиг для Stage 3                                                 |
| Stage 3 (par) | `max(verify_sigs, policy_checks, lfs_validate)` | ~100 мс     | Сервер  | До 10 коммитов \* 10 мс GPG/SSH                                                                         |     | regex'ы |     | HEAD к S3 на pointer'ы -- всё параллельно |
| RPC overhead  | UDS (Unix Domain Socket) + gRPC, 2 round-trip'а | ~20 мс      | Сервер  | Payload ~500 байт (N троек old/new/ref), UDS-gRPC p99 ~10 мс \* 2 RTT; явный выбор транспорта, см. ниже |
| **Итого**     |                                                 | **~170 мс** | --      | Запас ~330 мс до hard cap 500 мс на p99-хвосты GPG/S3/БД;                                               |

- Любая sync-проверка наружу выводит за бюджет -- делаем async после ref-update.

##### Особенности реализации

- **PgBouncer обязателен.** Stage 1 + Stage 2 = 2 коннекта к БД на hook; при 250 RPS push'ей это до 500 одновременных коннектов. Прямое подключение к Postgres не выдержит, нужен PgBouncer в `transaction` pooling mode перед RDS.
- **Fast-path reject первым этапом.** Соблазн запустить `permission` параллельно с `branch_rules` ради экономии 20 мс -- антипаттерн: при reject мы зря потратим SELECT на branch_rules и CPU на инициализацию Stage 3. При 250 RPS экономия 20 мс на happy path не окупает лишнюю нагрузку на 90% rejected push'ах.
- **CPU contention на GPG verify.** `verify_sigs` -- CPU-bound (RSA/Ed25519). При множестве параллельных hook'ов реальный прирост от fan-out'а в Stage 3 меньше теоретического -- нужен глобальный thread pool, ограниченный числом CPU, иначе context-switching съест выигрыш.
- **Cancellation при fast-fail в Stage 3.** Если `lfs_validate` упал на 30 мс, остальные параллельные горутины/Future'ы нужно отменять через `ctx.Cancel()` -- иначе зря жжём CPU на GPG verify, который уже никому не нужен.
- **Error aggregation, не fail-first.** Если в Stage 3 несколько проверок зафейлили -- возвращаем **все** ошибки одновременно, чтобы автор за один push увидел все проблемы. Без этого UX-цикл "починил одно, увидел второе" = 3 итерации \* 350 мс + ментальный switching.
- **Выбор транспорта hook <-> receive-pack: UDS + gRPC.** Hook вынесен в отдельный sidecar-процесс (как Gitaly у GitLab) ради crash isolation, hot reload без рестарта git daemon и независимого CPU/memory budget. Payload крошечный (~500 байт на push: N троек `old_sha:20 + new_sha:20 + ref_name:~50`), packfile через RPC **не** ходит -- лежит в quarantine-директории, hook читает напрямую. UDS-gRPC даёт p99 ~10 мс на вызов; 20 мс в таблице -- это 2 RTT (запрос + ответ). Альтернативы: in-process (0 мс, но падение hook'а валит receive-pack); pod-to-pod gRPC (30-50 мс, нет смысла платить за сеть для локального вызова); fork/exec shell hook (50-100 мс, устаревшая git-серверная архитектура).
- **Закон Амдала уже не доминирует.** Serial fraction = (30+20+20)/170 ~ 41%; max теоретическое ускорение от дополнительной параллельности ~2.4\*, но дальше выжимать смысла нет -- мы уже в 3\* ниже hard cap. Дальнейшая оптимизация перенесётся на маневр "положить hook в in-process", только если NFR ужесточится до < 100 мс.

#### 2.2.8 Repository maintenance (bitmap freshness)

Bitmap-индекс эффективен, пока не накопилось много мелких pack'ов от push'ей. Поддержание свежести bitmap -- фоновый maintenance-loop, отдельный от hot path. Корректность чтений не зависит от него: stale bitmap -> fallback на полный walk графа, но clone/fetch остаются работоспособны.

| Аспект                         | Значение                                                                                               | Обоснование                                                                                                |
| ------------------------------ | ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| Когда триггерим repack         | После 50 push'ей в репо ИЛИ 24 ч с последнего repack                                                   | Эмпирический порог: после 50 мелких packs walk их в дополнение к bitmap начинает съедать > 500 мс          |
| Bitmap rebuild SLA             | < 30 с для 200 МБ репо, < 2 мин для 1 ГБ                                                               | Полный repack делает full walk + write-bitmap; в degraded режиме это 1 ГБ / 40 МБ/с ~ 25 с + bitmap write  |
| Concurrency                    | 1 repack на репо в любой момент времени                                                                | Postgres advisory lock per repo_id; параллельные push'и не блокируются (пишут в новые packs)               |
| CPU budget на maintenance      | ~30 минут CPU/день суммарно по 50 репо                                                                 | 50 репо \* ~30 с repack avg/день; идёт фоном, не конкурирует с hot path при правильном планировании        |
| Lag между push и bitmap update | До 24 ч                                                                                                | Допустимо: clone в этот период работает с lower-bound bitmap + walk новых packs; degradation линейная      |
| Fallback при отсутствии bitmap | Полный walk графа                                                                                      | Корректность сохраняется; latency `clone` 1 ГБ репо вырастает до ~105 с (из §2.2.6) -- всё ещё в SLA 3 мин |
| Включаемые фичи git            | `core.commitGraph`, `repack.writeBitmaps`, `pack.useBitmaps`, MIDX (`multi-pack-index write --bitmap`) | См. §2.2.0                                                                                                 |

Maintenance idempotent и retriable: если repack упал на середине (OOM, инстанс рестартанул), следующий запуск делает с нуля без потери данных. Pack'ы immutable, repack создаёт новый файл и атомарно переключает `objects/info/packs`.

### 2.3 Merge queue

| Метрика                                                | Целевое значение | Обоснование                            |
| ------------------------------------------------------ | ---------------- | -------------------------------------- |
| Время от "approve+ready" до старта обработки p95       | < 30 с           | Polling-based queue с интервалом 5 с   |
| Время прохождения PR через очередь (за вычетом CI) p95 | < 2 мин          | Auto-rebase + CI (не учитываем) + push |
| Throughput merge queue                                 | >= 10 PR/час     | На целевом RPS этого с запасом         |

---

## 3. NFR: Надёжность

### 3.1 Availability

| Компонент                | Availability       | Downtime/год | Обоснование                                          |
| ------------------------ | ------------------ | ------------ | ---------------------------------------------------- |
| HTTP web/API             | 99,9%              | 8,77 ч       | Блокирует работу разработчиков + возможные хот-фиксы |
| Git smart-protocol (SSH) | 99,9%              | 8,77 ч       | То же самое                                          |
| Webhook delivery         | 99,5% within 5 min | -            | Async, retry с экспоненциальным backoff до 24ч       |
| Background jobs (queue)  | 99,5% within 1 min | -            | Худший сценарий -- отложенные уведомления на минуту  |

> **Про async-метрики.** Для sync-компонентов (HTTP/Git) availability -- это "отвечает корректно прямо сейчас". Для async (webhook/jobs) -- это latency-SLO: "работа завершается в дедлайн". Если воркер упал, очередь начинает копиться и SLO ломается через N минут -- таким образом одна метрика ловит и downtime, и backlog.

**Webhook delivery -- 99,5% within 5 min:**

- Получатели (CI/CD, Slack, Jira) внешние, их доступность мы не контролируем; первая попытка может не пройти из-за сети или перегрузки получателя.
- 5 минут -- порог, при котором CI-пайплайны ещё ощущаются "реактивными"; больше -- пользователь решит, что сломалось.
- Оставшиеся 0,5% покрываются retry с экспоненциальным backoff до 24ч -> eventual delivery ~99,99%, но уже без latency-гарантии.
- Семантика at-least-once: дубликат допустим (получатель дедуплицирует по `event_id`), потеря -- нет.

**Background jobs -- 99,5% within 1 min:**

- Метрика измеряет лаг от "job стал eligible" до "worker подхватил", не до завершения работы.
- 1 минута выбрана как "незаметно для человека": уведомления, auto-rebase, indexing -- пользователь готов подождать.
- 0,5% бюджет на: всплески трафика, рестарты воркеров при деплое, временную перегрузку Postgres-as-queue.
- Сгорание бюджета -- сигнал к масштабированию воркеров или к переходу на более реактивную модель pub/sub.

### 3.2 Durability

| Тип данных                  | RPO     | RTO     | Механизм                                    |
| --------------------------- | ------- | ------- | ------------------------------------------- |
| Refs (ветки/теги)           | 0       | < 5 мин | EFS Regional + `ref_log` в RDS              |
| Объекты git (loose + pack)  | 0       | < 1 мин | EFS Regional                                |
| Метаданные PR / комментарии | 0       | < 35 с  | RDS Multi-AZ DB Cluster (1W+2R, кворум 2/3) |
| Audit log                   | 0       | -       | RDS + ежечасный snapshot в S3               |
| Job queue                   | < 1 мин | < 1 мин | RDS; job idempotent                         |

**Refs** -- потеря ref = потерянный коммит, недопустимо:

- EFS Regional синхронно реплицирует `refs/heads/*` в 3 AZ -- защита от storage-failure.
- Append-only `ref_log` в RDS пишет каждое ref-update (old_oid -> new_oid, actor, ts) в той же транзакции, что и push -- дает возможность откатить force-push / accidental delete.
- Self-service restore через UI: читает старый `oid` из `ref_log`, делает `update-ref`. Работает пока объект не удалён `git gc`.
- Retention `ref_log` должен быть >= git gc grace period = 14 дней.

**Объекты git (loose + pack)** -- immutable, content-addressable:

- EFS 3-AZ replication покрывает storage-failure (отказ AZ, bit-rot).
- Логическая потеря (gc удалил orphan после force-push) защищена `gc.pruneExpire >= 14d` + ref_log-based recovery -- окно для восстановления.
- Утрата региона -- §3.3 (cross-region restore из AWS Backup).

**Метаданные PR / комментарии** -- RPO=0 для всего, что подтверждено клиенту через 200 OK:

- App возвращает 200 только после `COMMIT` success от Postgres.
- `synchronous_commit = remote_apply` + `synchronous_standby_names = ANY 1 (reader1, reader2)` гарантирует WAL применён на writer + >= 1 reader (т.е. в >= 2 AZ) до ACK клиенту.
- Single-node failure (включая writer) не теряет данных: автоматический promotion одного из readers, ~35 с.
- Idempotency keys на write API защищают от дубликатов при retry клиента после network glitch.
- PITR (Point-In-Time Recover) оставлен как защита от logical bug / DROP TABLE (RPO <= 5 мин, RTO <= 4 часа -- см. §3.3).
- Окно потери возникает только при cascade-failure 2 из 3 нод в интервале < 35 с (cluster failover). При AWS Multi-AZ SLA 99,99% на ноду и предположении независимости AZ ожидаемая частота такого события < 1 раз в 100 лет -- на порядки реже, чем error budget по availability (99,9% = 8,76 ч/год).

### 3.3 RTO/RPO для всей системы

- **RTO (плановый restore из бэкапа):** < 4 часа (RDS PITR + EFS restore + ASG self-heal)
- **RTO (failover в той же VPC):** < 15 минут (Multi-AZ автоматика)
- **RPO worst-case:** < 5 минут (последний committed batch на async-стороне репликации при cascade-failure)

---

## 4. NFR: Консистентность

| Операция                          | Модель                 | Обоснование                                            |
| --------------------------------- | ---------------------- | ------------------------------------------------------ |
| `git push` ref-update             | Linearizable per ref   | Атомарность ref-update -- фундаментальное свойство git |
| Постановка в merge queue          | Serializable per repo  | FIFO + dedup по PR id                                  |
| Чтение списка PR / комментариев   | Read-your-writes       | После POST комментария он виден в той же сессии        |
| Webhook delivery                  | At-least-once          | Идемпотентность на стороне получателя через event_id   |
| Поиск (Full Text Search, позднее) | Eventual (<= 30 с lag) | Async-индексация после merge                           |
| Audit log                         | Append-only            | Не редактируется и не удаляется                        |

---

## 5. NFR: Масштабируемость

- Стратегия HTTP/SSH ASG: **горизонтально по CPU и активным соединениям**, min=3 (по 1 в AZ), max=12 на старте
- Stateless app-инстанс: state живёт в Postgres + EFS; sticky sessions не требуются
- Ограничение: **per-repo serial** для receive-pack (git internal lock на ref-update); параллелизм между репо
- Postgres-as-queue на старте; переход на Redis Streams позднее (по требованию, при подходе к 100 jobs/сек; сейчас ~ 1)
- EFS Regional работает в режиме **Bursting throughput**: baseline пропускная способность пропорциональна объёму ФС, пики покрываются накопленными burst credits. При исчерпании кредитов throughput падает до baseline -- поэтому ставим CloudWatch-alarm на `BurstCreditBalance`; по алерту переключаем ФС в **Provisioned** или **Elastic throughput**

---

## 6. NFR: Безопасность (на уровне требований)

- TLS 1.2+ (через ACM на ALB), для SSH -- только key-based auth, host-keys ротируем 1/год
- **Git smart-protocol -- только по SSH.** Эндпоинты `/repo/*.git/info/refs`,
  `/repo/*.git/git-upload-pack`, `/repo/*.git/git-receive-pack` отключены на ALB
  (404). Это устраняет атаки/мисконфигурации с password-based git auth и
  утечкой токенов в `git remote -v`
- Secrets -- AWS Secrets Manager; никаких static keys в коде/AMI
- Audit log: все security-relevant события (login, ssh-key add, branch protection change, force-push)
- IAM: одна роль на компонент; least privilege; никаких admin-wide permissions

---

## 7. Ограничения и допущения

- Только AWS eu-central-1; дисциплина "один регион" -- federation вне скоупа
- Только корпоративная сеть/VPN; публичный signup отсутствует -- упрощает ratelimit/abuse
- Данные репозиториев крупнее 1 ГБ предполагают LFS (добавляем позднее по требованию), до тех пор отказ
- На старте нет requirement по federation, replicated git (Praefect-style), search

---

## 8. Что осознанно НЕ NFR на старте

- p99 < 1 мин для clone больших репо (limited by bandwidth)
- 99,99% availability (стоит дорого, бизнес-цели не требуют)
- Cross-region DR (вне скоупа)
- LFS, OAuth, Full Text Search -- добавляем позднее по требованию
