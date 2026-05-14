# Capacity Plan: granite

**Версия:** 0.1
**Дата:** 2026-05-08
**Основан на NFR:** [01-nfr.md](./01-nfr.md)
**Статус:** Approved

---

## 1. Трафик (сводка из NFR)

| Метрика                        | Значение                                                               |
| ------------------------------ | ---------------------------------------------------------------------- |
| Аудитория                      | 150 разработчиков (внутренний инструмент)                              |
| Регион                         | AWS eu-central-1 (Frankfurt), 3 AZ                                     |
| HTTP design RPS                | 10 (web UI + REST, без git)                                            |
| SSH design RPS                 | 25 (включая CI-burst)                                                  |
| SSH design concurrency         | 100 (CI-burst 50 параллельных clone + headroom \*2)                    |
| Egress avg / peak / CI-burst   | 2,7 МБ/с / 8,3 МБ/с / 83 МБ/с (NFR §1.5)                               |
| Storage EFS (1.5 года)         | ~60 ГБ                                                                 |
| Storage RDS (1.5 года)         | ~1,5 ГБ (метаданные/jobs/audit <= 1 ГБ + diff blobs open PR <= 500 МБ) |
| Storage S3 PR-diffs (1.5 года) | ~100 ГБ (highlighted HTML diff'ов для closed/merged PR, NFR §1.6.1)    |

---

## 2. Вычислительные ресурсы

### 2.1 CPU (закон Литтла)

Compute-нагрузка granite: pack-build при clone/fetch (CPU-bound, zlib + delta-walk),
рендер diff'ов + syntax highlighting (Chroma -- CPU-bound), pre-receive hooks.

| Компонент                | Concurrency       | CPU profile        | Cores needed | Расчёт                                    |
| ------------------------ | ----------------- | ------------------ | ------------ | ----------------------------------------- |
| HTTP requests            | 10 \* 0,5 с p99   | 30% IO-bound       | 1,5          | RPS \* latency \* 0,3 утилизация          |
| SSH/Git serve            | 100 \* pack-build | 60% peak / 20% avg | 12           | 50 burst \* 0,2 ядра/поток + 2 запас = 12 |
| Background workers       | 5 \* 1 с/job      | 10% IO-bound       | 0,5          | jobs poll PG, отправка webhooks           |
| Web rendering            | 20 \* 0,1 с       | 50% CPU (Chroma)   | 1            | основная нагрузка на 10k diff             |
| Запас (gc, hooks, тесты) | -                 | -                  | 2            | -                                         |
| **Итого**                |                   |                    | **~18,5**    |                                           |

### 2.2 Инстансы ASG

3 AZ \* 1 инстанс минимум (N+2 redundancy внутри региона). По 8 vCPU на инстанс:

| Параметр           | Значение                           |
| ------------------ | ---------------------------------- |
| Тип EC2            | c6i.2xlarge (8 vCPU / 16 ГБ)       |
| Min size           | 3 (по 1 в AZ)                      |
| Desired            | 3                                  |
| Max size           | 12                                 |
| Scale-out triggers | CPU > 60% **или** active conn > 70 |
| Scale-in cooldown  | 15 минут                           |

24 vCPU на 3 инстансах ~ 30% baseline utilization -> запас на CI-burst и fail-one-AZ.

### 2.3 RAM

| Компонент            | Per-request       | Concurrent | Heap   | Overhead | Итого/инстанс |
| -------------------- | ----------------- | ---------- | ------ | -------- | ------------- |
| HTTP                 | 1 МБ              | 7          | 7 МБ   | \*3 GC   | 21 МБ         |
| Pack-build (clone)   | 50 МБ (1 ГБ репо) | 2          | 100 МБ | \*2      | 200 МБ        |
| Diff rendering       | 5 МБ (10k diff)   | 7          | 35 МБ  | \*2      | 70 МБ         |
| Templ + HTMX cache   | -                 | -          | 50 МБ  | -        | 50 МБ         |
| Page cache + buffers | -                 | -          | 200 МБ | -        | 200 МБ        |
| Запас на gc/hooks    | -                 | -          | 500 МБ | -        | 500 МБ        |
| **Итого**            |                   |            |        |          | **~1 ГБ**     |

GOMEMLIMIT = 80% от 16 ГБ = 13 ГБ -- c запасом \*10. Memory не constraint.

---

## 3. Хранилище

### 3.1 EFS (bare repos)

| Параметр         | Значение                                                                                             |
| ---------------- | ---------------------------------------------------------------------------------------------------- |
| Класс            | EFS Regional (Multi-AZ)                                                                              |
| Performance mode | General Purpose                                                                                      |
| Throughput mode  | Elastic (платим только за использованное)                                                            |
| Объём (1.5 года) | 60 ГБ                                                                                                |
| Backup           | AWS Backup, daily, 30-day retention                                                                  |
| Mount targets    | 3 (по 1 в AZ)                                                                                        |
| NFS опции        | Из официального гайда (https://docs.aws.amazon.com/efs/latest/ug/mounting-fs-mount-cmd-general.html) |

### 3.2 RDS PostgreSQL (метаданные + queue)

| Параметр         | Значение                                                                                                          |
| ---------------- | ----------------------------------------------------------------------------------------------------------------- |
| Тип              | db.r6gd.large (2 vCPU / 16 ГБ, NVMe-backed -- требование Multi-AZ DB Cluster)                                     |
| Topology         | **Multi-AZ DB Cluster**: 1 writer + 2 readers в 3 AZ, sync кворум 2/3                                             |
| Storage          | 100 ГБ gp3 на ноду (запас на job queue + audit + ref_log + индексы)                                               |
| Replication      | Postgres streaming с `synchronous_commit = remote_apply` через synchronous_standby_names=ANY 1 (reader1, reader2) |
| Backups          | automated, 35-day PITR (на cluster level)                                                                         |
| Backup storage   | managed AWS S3, ~28 ГБ (snapshots + WAL archive), free до 100 ГБ provisioned -> $0 на старте                      |
| Failover         | автоматический promotion одного из readers, типично ~35 с                                                         |
| max_connections  | 200 на ноду                                                                                                       |
| Idle txn timeout | 30 с                                                                                                              |
| Read traffic     | на старте весь трафик идёт на writer; readers -- резерв для failover (опц. routing позднее)                       |

**Обоснование выбора:**

- **Семейство `r` (memory-optimized, 1:8 vCPU:RAM).** Наша нагрузка memory-bound: shared_buffers (~25% RAM) + 200 connections \* ~10 МБ + work_mem + page cache горячих индексов, при этом трафик к БД < 1 МБ/с (§4) -> CPU простаивает. Семейство `m` (1:4) даёт мало RAM, `c` (1:2) -- совсем мало, `x` (1:32+) -- overkill при объёме данных 1.5 ГБ.
- **`db.r6gd.large` -- минимально доступный размер семейства для Multi-AZ DB Cluster.** Сервис требует NVMe-backed инстансы (суффикс `d`), а из всех поддерживаемых семейств только `db.c6gd` имеет размер `medium` -- для `r6gd` минимум именно `large` ([AWS docs: Instance class availability](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/multi-az-db-clusters-concepts.html#multi-az-db-clusters-concepts.InstanceAvailability)). 16 ГБ RAM с запасом покрывают всё перечисленное выше; 2 vCPU достаточно.
- **Storage 100 ГБ при реальных < 15 ГБ (§5) -- запас \*6** под рост `audit_log` / `ref_log` при инцидентах. Бонус: бесплатное backup storage в RDS равно provisioned size ([RDS Backup retention](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_WorkingWithAutomatedBackups.BackupRetention.html)), 28 ГБ PITR влезает -> **$0** за бэкапы.
- **`synchronous_commit = remote_apply` + `ANY 1`** -- кворум 2/3 (writer + любой один reader). `remote_apply` даёт RPO = 0, `ANY 1` не даёт "медленному" reader заблокировать writer.
- **35-day PITR -- максимум RDS** ([backup retention period 0-35](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_WorkingWithAutomatedBackups.BackupRetention.html)); дольше -- только manual snapshots. Берём максимум для типичных audit-запросов (SOX/GDPR).
- **Failover ~35 с -- published SLA** AWS для Multi-AZ DB Cluster ([Failing over a Multi-AZ DB cluster](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/multi-az-db-clusters-concepts-failover.html)); быстрее classic Multi-AZ (~60-120 с), потому что readers -- hot standby с применённым WAL.
- **`max_connections = 200`** -- расчёт §5: max ASG 12 \* pool 20 = 240, в нормальном режиме 3 \* 20 = 60. До 240 дойдём только при долгом CI-burst -- раньше сработает триггер на pgbouncer (§9).
- **`idle_in_transaction_session_timeout = 30 с`** -- защита от зависших Go-транзакций (забытый `defer tx.Rollback()`); 30 с покрывают долгие pre-receive hooks, но не дают зависшей транзакции блокировать VACUUM.
- **Writer-only routing на старте** -- при 10 HTTP RPS writer не загружен, а роутинг на reader создаёт risk read-after-write при репликационной задержке. Усложнение неоправданно до роста web-трафика.

### 3.3 S3

| Бакет              | Назначение                                          | Объём (1.5 года) | Класс       |
| ------------------ | --------------------------------------------------- | ---------------- | ----------- |
| `granite-pr-diffs` | highlighted HTML diff closed/merged PR (NFR §1.6.1) | ~100 ГБ          | Standard-IA |
| `granite-lfs`      | LFS objects (позднее, по требованию)                | 10-50 ГБ         | Standard-IA |
| `granite-archives` | repo archives, PR attachments                       | 1-5 ГБ           | Standard    |
| `granite-audit`    | append-only audit logs                              | 1 ГБ             | Glacier IR  |
| `granite-backups`  | EFS / DB long-term                                  | 50 ГБ            | Glacier     |

Trade-off классов: **цена storage <-> retrieval latency <-> min storage**. Цены -- eu-central-1, май 2026.

| Класс            | $/ГБ  | Min    | Latency | Retrieval $/ГБ |
| ---------------- | ----- | ------ | ------- | -------------- |
| Standard         | 0.024 | --     | ms      | 0              |
| Standard-IA      | 0.012 | 30 дн  | ms      | 0.01           |
| Glacier IR       | 0.004 | 90 дн  | ms      | 0.03           |
| Glacier Flexible | 0.004 | 90 дн  | мин-ч   | 0.025          |
| Deep Archive     | 0.001 | 180 дн | ~12 ч   | 0.0025         |

- **`pr-diffs`, `lfs` -> Standard-IA.** Write-once, read-rarely, но при чтении нужна ms-latency (открытие PR, `git lfs fetch`). -48% к Standard, штрафы (30 дн, 128 КБ) безболезненны.
- **`archives` -> Standard.** Ad-hoc download, latency-sensitive. На 1-5 ГБ экономия от IA копеечная, а min 128 КБ и 30-дневный штраф вредят (мелкие/короткоживущие архивы).
- **`audit` -> Glacier IR.** Append-only, читается редко, но нужна ms-latency при compliance-инциденте. Целевой use-case класса: -83% storage при сохранении ms-доступа.
- **`backups` -> Glacier Flexible.** DR-бэкапы за пределами 35-дневного PITR. RTO в часы приемлем. Deep Archive дешевле, но 12 ч retrieval избыточно медленно за разницу $0.13/мес на 50 ГБ.

### 3.4 ElastiCache Redis (позднее, по требованию)

| Параметр   | Значение                           |
| ---------- | ---------------------------------- |
| Тип        | cache.t4g.small (2 vCPU / 1.4 ГБ)  |
| Multi-AZ   | yes (replica + automatic failover) |
| Назначение | Sessions, advisory locks, hot meta |
| Объём      | < 100 МБ актуальный working set    |

**Pressure-release клапан на старте.** Если нагрузка вырастет раньше планового срока, в Redis уезжают в первую очередь **sessions** (чистый KV, тривиальная миграция) и **read-through кеш hot meta** (`orgs` / `repos` / `branch_protection` -- читаются почти каждым запросом). Достаточно того же `cache.t4g.small` (Multi-AZ replica), что заложен позднее -- просто поднимаем его раньше. `pg_advisory_lock` и `jobs`-poll остаются в PG до явного перехода по требованию (триггер "job queue lag > 5 мин", §9).

**Проверка запаса (binding constraint -- память):**

| Ресурс t4g.small | Текущий load (150 dev)                           | Лимит                               | Запас     |
| ---------------- | ------------------------------------------------ | ----------------------------------- | --------- |
| RAM working set  | 150 КБ sessions + <=100 МБ hot meta ~ **100 МБ** | ~1 ГБ usable (1.4 ГБ - overhead)    | **\*10**  |
| Ops/s            | 10 HTTP RPS \* ~5 Redis ops ~ **50 ops/с**       | ~20-30k ops/с устойчиво (t4g.small) | **\*400** |
| Connections      | 12 ASG \* 50 conn = **600**                      | ~65k (Redis лимит)                  | **\*100** |

Узкое место -- память. \*10 запас эквивалентен **~1500 активным пользователям** или **\*4 hot-meta cardinality** (рост числа репозиториев/орг) -- без апгрейда инстанса. Триггер "active users > 300" из §9 сработает на порядок раньше, чем мы упрёмся в потолок t4g.small.

---

## 4. Сеть

Цифры по egress -- из NFR §1.5: avg 2,7 МБ/с, peak-hour 8,3 МБ/с, CI-burst 83 МБ/с (50 shallow clone \* 50 МБ за 30 с). HTTP -- это только web UI + REST (~1,5 ГБ/день pageviews + 20 МБ webhooks), доля от общего egress < 1%.

### 4.1 Egress через load balancers

Два разных измерения пика: `peak-hour` -- устойчивый часовой пик (sizing baseline), `CI burst` -- 30-секундный всплеск при одновременном старте 50 clone'ов.

| Компонент   | Sustained peak-hour | CI burst (30 c) | Содержимое               |
| ----------- | ------------------- | --------------- | ------------------------ |
| ALB -> HTTP | ~85 КБ/с            | --              | web UI + REST + webhooks |
| NLB -> SSH  | ~8 МБ/с             | 83 МБ/с         | git clone / fetch / push |
| **Сумма**   | **~8,3 МБ/с**       | **83 МБ/с**     | сходится с NFR §1.5      |

Inbound на NLB при `git push` -- 1-2 МБ/с peak-hour (push'ы редки и мелки относительно clone'ов, см. NFR §1.5).

### 4.2 Внутренний трафик (app -> managed services)

| Канал             | Профиль                                         |
| ----------------- | ----------------------------------------------- |
| App -> EFS        | до 250 MiB/s burst (лимит EFS Elastic)          |
| App -> RDS        | < 1 МБ/с (метаданные)                           |
| App -> S3 PR-diff | бурст до 10 МБ/с (миграция diff на close/merge) |
| App -> S3 LFS     | бурст до 50 МБ/с (позднее, по требованию)       |

### 4.3 Запас по Network Interface Card (NIC) инстансу

c6i.2xlarge: baseline ~3,13 Gbps (~390 МБ/с), burst до 12,5 Gbps (~1562 МБ/с) за счёт network credits ([EC2 instance network bandwidth](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/ec2-instance-network-bandwidth.html)). CI-burst 83 МБ/с распределяется NLB по 3 инстансам (~28 МБ/с на инстанс) -- это **\*14 запаса по baseline**, network credits не расходуются. Даже в деградированном сценарии "1 AZ упал, весь burst на один инстанс" имеем 390 / 83 ~ **\*4,7 по baseline** -- sustained, без зависимости от credit-окна.

Sizing-критерий: NIC закрывается **по baseline**, burst (12,5 Gbps) держим как резерв на нештатные пики; credit-истощение при затяжном CI-flood'е не является риском для нашего профиля (CI-burst по NFR §1.5 длится 30 с, между волнами credits полностью восстанавливаются).

---

## 5. База данных (детально)

| Параметр                   | Значение       | Расчёт                                                                                                                                                                                                                                                                                                                                              |
| -------------------------- | -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| App pool size (на инстанс) | 20 connections | RPS \* queries \* duration; 20 \* 5 \* 0,05 = 5 -> 4\*                                                                                                                                                                                                                                                                                              |
| max_connections (RDS)      | 200            | 12 инстансов \* 20 = 240 -> headroom                                                                                                                                                                                                                                                                                                                |
| Tables                     | ~16            | users, ssh_keys, orgs, teams, repos, refs_current, ref_log, prs, comments, reviews, jobs, audit_log, sessions, branch_protection, hooks, webhook_deliveries                                                                                                                                                                                         |
| Volume (1.5 года)          | ~1,5 ГБ        | metadata 60 МБ + jobs 100 МБ + audit 150 МБ + ref_log 200 МБ + **diff blobs open PR <= 500 МБ** (NFR §1.6.1) + headroom до 1 ГБ                                                                                                                                                                                                                     |
| Index размер               | ~150 МБ        | ~30% от индексируемой части (510 МБ, без TOAST diff blobs): composite `(repo_id, ref, ts DESC)` на ref_log ~60 МБ + b-tree `(actor_id, ts DESC)` на audit_log ~35 МБ + partial `(run_after, id) WHERE status='ready'` на jobs ~10 МБ + BRIN на `ts` для audit_log/ref_log (append-only, <<1 МБ) + PK/FK на metadata ~25 МБ + PK на diff_blobs ~5 МБ |
| WAL on-disk (live)         | ~1 ГБ          | ограничен `max_wal_size`, обрезается checkpoint'ами; включено в Total disk                                                                                                                                                                                                                                                                          |
| PITR archive (35d)         | ~28 ГБ         | ~700 МБ WAL/день \* 35 + daily incremental snapshots; в managed AWS S3, free до 100 ГБ provisioned -> $0                                                                                                                                                                                                                                            |
| Total disk                 | < 15 ГБ        | 100 ГБ выделено с запасом \*6                                                                                                                                                                                                                                                                                                                       |

---

## 6. Итоговая таблица ресурсов (на старте)

| Компонент           | Count | vCPU | RAM   | Disk           | Обоснование                                         |
| ------------------- | ----- | ---- | ----- | -------------- | --------------------------------------------------- |
| EC2 app (+HPA)      | 3     | 8    | 16 ГБ | -              | §2.1: 18.5 cores нужно, baseline 30%                |
| ALB                 | 1     | -    | -     | -              | HTTPS:443, healthcheck `/api/healthz`               |
| NLB                 | 1     | -    | -     | -              | TCP:2222, preserve client IP                        |
| RDS cluster writer  | 1     | 2    | 16 ГБ | 100 ГБ gp3     | §3.2 Multi-AZ DB Cluster, max_conn 200              |
| RDS cluster readers | 2     | 2    | 16 ГБ | 100 ГБ gp3 \*2 | sync кворум 2/3, failover ~35 с                     |
| EFS                 | 1     | -    | -     | 60 ГБ Regional | §3.1 mount targets в 3 AZ                           |
| S3 (5 bucket)       | -     | -    | -     | ~170 ГБ        | PR-diffs ~100 ГБ + LFS + archives + audit + backups |
| Secrets Manager     | -     | -    | -     | -              | DB password, OAuth client secrets, JWT key          |
| CloudWatch + Logs   | -     | -    | -     | 30-day live    | log retention 30d, archive в S3                     |

**Суммарно: 6 EC2/RDS-нод, 30 vCPU, 80 ГБ RAM, 330 ГБ block disk + ~170 ГБ object storage**

### 6.1 Rationale: размер нод и модель закупки compute

#### Почему 3 жирные ноды, а не 6+ мелких при тех же 24 vCPU

| Фактор                                               | 3 × c6i.2xlarge (выбран)         | 6 × c6i.large                                       |
| ---------------------------------------------------- | -------------------------------- | --------------------------------------------------- |
| Floor от Multi-AZ (3 AZ × 1)                         | удовлетворён                     | удовлетворён                                        |
| Запас при потере 1 AZ vs 18.5 cores нужно (§2.1)     | 16 vCPU — небольшой дефицит      | 8 vCPU — collapse                                   |
| Per-instance overhead (OS+agent+GC floor ~700 МБ)    | ×3 ≈ 2.1 ГБ                      | ×6 ≈ 4.2 ГБ                                         |
| RDS conn pool (20/инстанс, `max_connections=200`)    | 60 baseline / 240 при max ASG=12 | 120 baseline / 480 — нужен pgbouncer                |
| NIC baseline под CI-burst 83 МБ/с (§4.3)             | 3.13 Gbps × 3 ноды               | 0.78 Gbps × 6 — credit-drain на затяжных burst      |
| Pack-build §2.1 (1 clone = 2–4 ядра, single process) | ~4 параллельных clone на ноду    | 1 clone саттурит ноду, блокирует SSH-сессии соседей |

Решающий фактор — **§2.1 SSH/Git serve**: `git-upload-pack` long-lived (30–60 с), CPU-bound, **single-process** (zlib + delta-walk не делятся между нодами). Размер инстанса должен покрывать несколько параллельных pack-build'ов на ноду (целим ≥4 при CI-burst 50/3 ≈ 17 на ноду в worst-case). Мелкая нода нарушает это ещё до scale-out.

"Cattle, not pets" применимо к **stateless коротким HTTP** — у нас это только 10 RPS web UI (§1.HTTP). Доминирующий трафик (SSH/Git) — stateful long-lived, требует pets-в-стаде: stateless относительно EFS, но per-connection state не мигрируется.

#### Почему не Spot Instances

| Условие выгодности spot           | granite                                                                                             |
| --------------------------------- | --------------------------------------------------------------------------------------------------- |
| Stateless, interruptible workload | прерванный `git push` = corrupted ref для клиента; крупный `git clone` не успевает за 2-мин warning |
| Большой diversified fleet         | baseline 3 ноды — correlated reclaim в одном capacity pool забирает 33%+                            |
| Стоимость простоя ≤ экономии      | 150 dev × $80/час × 15 мин ≈ $3 000 / инцидент vs ~$600/мес экономии                                |
| Нет realtime SLA                  | внутренний interactive tool, простой блокирует все 150 разработчиков                                |

Baseline на **on-demand → RI 1-yr (−35%, §7)** после стабилизации архитектуры (~6 мес работы в prod). Spot имеет смысл переоткрыть, когда появится отдельный пул batch-нагрузки (CI runners, async backfill, ML).

## 7. Ориентировочная стоимость инфры

> on-demand, ~AWS eu-central-1 (Frankfurt) prices, May 2026 estimates:
>
> EC2 3\*c6i.2xlarge ~ 3\*$285 = **$855**
> ALB ~ **$25** + $0.008/LCU-h
> NLB ~ **$25** + $0.006/NLCU-h
> RDS db.r6gd.large Multi-AZ DB Cluster (3 ноды) + 3\*100 GB gp3 ~ **$550**
> EFS Regional Elastic 60 ГБ ~ **$20** (storage) + ~$5 throughput
> S3 ~170 ГБ (Std-IA для PR-diffs/LFS + Std + Glacier) ~ **$10**
> Secrets / CloudWatch / DataTransfer ~ **$50**
>
> **Итого on-demand ~ $1 540 / мес.** (попадает в NFR-бюджет $1500-2500/мес)
> С 1-yr Reserved Instances экономия ~35% -> **~$1 000 / мес.**

Полный TCO с разработкой/ops/on-call -> см. [05-rom-tco-2y.md](./05-rom-tco-2y.md).

---

## 8. Нагрузочный тест (обязателен до prod cutover)

- [ ] T1: design RPS (10 HTTP) на 5 минут -> p99 < лимита из NFR §2.1
- [ ] T2: SSH-burst 50 параллельных fetch'ей -> все завершаются < 30 с, ошибок 0
- [ ] T3: clone 1 ГБ репо в 5 параллельных потоков -> bandwidth >= 50 Mbps на поток
- [ ] T4: 10k-line diff render -> p99 < 2 с; нет OOM
- [ ] T5: soak 1 час на design RPS -> RSS стабилен, нет goroutine leak
- [ ] T6: chaos -- kill одной AZ -> ASG самовосстанавливается <= 5 мин, request-loss = 0 после ALB drain

---

## 9. Триггеры пересмотра capacity

| Метрика                | Threshold         | Действие                                               |
| ---------------------- | ----------------- | ------------------------------------------------------ |
| EFS BurstCreditBalance | < 25%             | Поднять баланс / переключить на Provisioned            |
| RDS connections used   | > 70% от 200      | Bump max_connections / pgbouncer                       |
| App CPU avg (24h)      | > 60%             | Bump max ASG size                                      |
| Job queue lag          | > 5 минут         | Перейти на Redis Streams (см. ADR-0002)                |
| Storage EFS            | > 80% (по тренду) | Нет автоэкспансии -- следить, но не блокер             |
| Active users           | > 300             | 2 \* от baseline NFR (150) -> пересмотр следующей фазы |
| S3 PR-diffs            | > 200 ГБ          | Включить lifecycle Std-IA -> Glacier IR > 1 года       |
