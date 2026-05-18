# Design Doc: granite -- distributed VCS для внутренних команд

**Автор:** Марат Фаттахов
**Статус:** Approved
**Версия:** 0.2
**Дата:** 2026-05-13
**Целевая фаза:** старт (small-team production), горизонт 1.5 года, с заделом на дальнейшее развитие по требованию

> Этот документ -- **точка входа** в проект. Background, Goals и принципиальные
> решения живут здесь inline; полные обоснования, расчёты и таблицы -- в
> подчинённых файлах по ссылке. Структура соответствует чек-листу курса
> (Background / NFR / Capacity / C4 L2 / 2-3 ADR / отказоустойчивость / SLO /
> деплой / quality gates).

---

## 1. Background

### 1.1 Текущая ситуация

В компании ~150 разработчиков работают на внешнем SaaS git-хостинге
(GitHub Enterprise). Боль:

- **Стоимость растёт линейно по seats:** $4 350 / мес GitHub Enterprise vs
  бюджет на собственное решение ~$1 500-2 500 / мес инфры (см. §11 TCO).
- **Деградация стабильности у вендора:** в последние месяцы GitHub Enterprise
  показывает заметные просадки -- инциденты с git-операциями, Actions и PR UI,
  фактическая доступность падает до <90% в отдельные периоды. Контроля над
  recovery нет, SLA-кредиты не компенсируют простой 150 разработчиков.
- **Невозможно расширять workflow под нас:** хочется внедрить stacked
  branches (Graphite-like), native virtual branches поверх GitButler, свои
  merge-queue стратегии и кастомные политики ревью. В вендорском SaaS это
  принципиально не реализуется -- мы ограничены тем, что есть в продукте.

### 1.2 Что строим

**granite** -- distributed VCS "Forgejo-shape": один Go-бинарь, обслуживающий
HTTP (web UI + REST API), embedded SSH-сервер для git-операций
(smart-protocol -- **только по SSH**; git-over-HTTPS политикой запрещён),
PR / review / merge-queue. Метаданные в Postgres, bare-репозитории на EFS,
LFS / архивы в S3.

Целевая аудитория: **150 dev** на dogfood + пилотные команды, горизонт
1.5 года, с возможным ростом до 500. Не публичный SaaS.

### 1.3 Фазы и срок

| Фаза    | Срок          | Что включает                                       | Целевая нагрузка                   |
| ------- | ------------- | -------------------------------------------------- | ---------------------------------- |
| dogfood | 6-10 недель   | 1 EC2; SQLite/local PG; локальный диск             | 5-10 dev (себя)                    |
| старт   | +8-12 недель  | small-team production: ASG\*3AZ, ALB+NLB, RDS, EFS | **150 dev** <- целевая для проекта |
| далее   | до 18 месяцев | по требованию: OAuth, LFS, search, gc, опц. Redis  | 300-500 dev                        |

Главные документы (NFR, Capacity, Architecture, SLO) проектируются под
**стартовую фазу**. TCO считается **на 2 года** -- от dogfood до этапа "далее".

### 1.4 Принципиальные ограничения

- **Один регион** (AWS eu-central-1), 3 AZ; federation вне скоупа
- **Один Go-бинарь**, не микросервисы (см. ADR по форме решения)
- **Доступ только из корпоративной сети / VPN**; нет публичного signup --
  упрощает rate-limit и flood-mitigation
- 80% операций в 8 рабочих часах; 20% -- внутри 1 пикового часа

---

## 2. Goals

Все цели измеримые, проверяются на старте фазы "старт" (1 EC2 dogfood
исключён из SLO).

1. **Throughput:** обслужить 150 dev / 50 активных репо при HTTP design
   10 RPS и SSH design 25 RPS (CI-burst -- 50 параллельных shallow clone
   в окне 30 с). См. [01-nfr.md §1.3-1.4](./01-nfr.md).
2. **Latency git push:** p99 <= 3 с при diff <= 1 МБ; p99 <= 10 с при
   diff <= 10 МБ. См. [01-nfr.md §2.2](./01-nfr.md).
3. **Latency clone:** p99 <= 30 с для репо 200 МБ; p99 <= 3 мин для 1 ГБ.
4. **Availability:** 99,9% для HTTP API и git smart-protocol (<= 43 мин
   downtime / мес).
5. **Durability:** RPO = 0 для refs и committed PR-метаданных (потеря
   коммита = катастрофа); RTO <= 15 мин при single-AZ failure.
6. **Operational complexity:** на 1 SRE + 0,3 backend полной занятости.
7. **Бюджет инфры:** $1 500-2 500 / мес на фазе "старт", on-demand;
   с 1-yr Reserved -- ~$1 000 / мес. TCO 2 года -- см. §11.

---

## 3. Non-Goals

Что **не** входит в скоуп ни на одной фазе:

- CI/CD pipelines, releases page, package / container registry, pages
- Federation, multi-region, replicated git (Praefect-shape)
- Public SaaS с anti-abuse, multi-tenant billing, self-signup
- 99,99% availability -- стоит дорого, бизнес не требует
- p99 < 1 мин для clone больших репо -- bandwidth-bound у клиентов

Что **отложено** на фазу "далее" (добавляется по требованию):

- OAuth provider (Google / GitHub OIDC)
- LFS через S3
- Postgres Full Text Search на отдельной схеме
- ElastiCache Redis (sessions, advisory locks)
- Repo housekeeping worker (`git gc`, archive)

---

## 4. Design

### 4.1 Архитектурная диаграмма (C4 L2)

![C4 L2 Containers](./03-architecture/c4-l2-containers.svg)

Источник: [`03-architecture/c4-l2-containers.d2`](./03-architecture/c4-l2-containers.d2).
Полный набор уровней C4 (L1 context, L2 containers, L3 components) + sequence
для `git push` -- в [03-architecture/](./03-architecture/README.md).

### 4.2 Ключевые компоненты

| Контейнер        | Технология                 | Назначение                                    |
| ---------------- | -------------------------- | --------------------------------------------- |
| ALB              | AWS ALB + ACM              | TLS termination для HTTP / REST               |
| NLB              | AWS NLB                    | TCP pass-through для SSH (preserve client IP) |
| granite instance | Go 1.26+, distroless       | HTTP + SSH:2222 + git serve + worker          |
| RDS PostgreSQL   | PG 18, Multi-AZ DB Cluster | metadata, sessions, job queue                 |
| EFS Regional     | EFS, Elastic               | bare repos, hooks dir                         |
| S3 buckets       | Standard / IA / Glacier    | LFS (позднее), audit, archives, backups       |
| Secrets Manager  | AWS Secrets Manager        | DB password, JWT, OAuth secrets               |

Принципиальные решения:

- **Stateless app + ASG 3 AZ, min=3 / max=12.** State живёт в Postgres + EFS;
  sticky sessions не нужны.
- **RDS Multi-AZ DB Cluster (1W + 2R, кворум 2/3).** `synchronous_commit =
remote_apply` + `synchronous_standby_names = ANY 1 (reader1, reader2)`
  гарантирует WAL применён в >= 2 AZ до 200 OK клиенту -- отсюда RPO=0.
- **EFS Regional** для bare-репо: 3-AZ replication, симметричные writers,
  атомарность ref-update через `os.Rename` + `O_EXCL` на NFS v4.1.
- **In-process pre-receive hooks** (Go-функции в основном процессе, без
  отдельной RPC-сетки; см. [`c4-l3-components.md`](./03-architecture/c4-l3-components.md));
  packfile не ходит через RPC, лежит в quarantine-директории и валидируется
  in-process до atomic rename в репозиторий.
- **Postgres-as-queue на старте** для merge queue / webhook / housekeeping;
  переход на Redis Streams -- по триггерам [ADR-0002](./04-adr/adr-0002-job-queue-postgres-vs-redis.md).

### 4.3 NFR + capacity (выжимка)

| Метрика                    | Целевое          | Источник         |
| -------------------------- | ---------------- | ---------------- |
| HTTP design RPS            | 10 (spike\*3)    | NFR §1.3         |
| SSH design RPS             | 25 (CI-burst\*3) | NFR §1.4         |
| EFS объём за 1.5 года      | ~60 ГБ           | NFR §1.6         |
| Egress / день              | ~230 ГБ          | NFR §1.5         |
| HTTP p99 pageview          | < 800 мс         | NFR §2.1         |
| `git push` p99 (1 МБ)      | < 3 с            | NFR §2.2.2       |
| `git clone` p99 (1 ГБ)     | < 3 мин          | NFR §2.2.6       |
| Pre-receive hook           | < 500 мс         | NFR §2.2.7       |
| Инфра на старте, on-demand | ~$1 540 / мес    | Capacity (итого) |

Полные расчёты: [01-nfr.md](./01-nfr.md), [02-capacity-planning.md](./02-capacity-planning.md).

### 4.4 SLO / SLI карточка (inline)

Семь SLO. Окно 30 дней для rate-based availability (стандарт Google SRE,
совпадает с биллинговым циклом, миллионы событий за окно). Окно 7 дней
для latency p99/p95 частых операций (push, pageview, merge queue):
недельный цикл нагрузки + быстрая реакция на регрессии. Для редкого
clone 1 ГБ p99 окно 30 дней -- иначе не наберётся выборка. Обоснование
выбора окон детально -- [06-slo-sli.md §1.1](./06-slo-sli.md). Полная
карточка с error budget и burn-rate alerts -- там же.

| #   | SLI                                    | SLO     | Окно    | Бюджет / мес |
| --- | -------------------------------------- | ------- | ------- | ------------ |
| 1   | HTTP 2xx/3xx rate                      | 99,9%   | 30 дней | 43,2 мин     |
| 2   | SSH git session exit 0                 | 99,9%   | 30 дней | 43,2 мин     |
| 3   | `git push` duration p99 (diff <= 1 МБ) | < 3 с   | 7 дней  | 1%           |
| 4   | Web pageview p99                       | < 2 с   | 7 дней  | 1%           |
| 5   | `git clone` 1 ГБ p99                   | < 180 с | 30 дней | 1%           |
| 6   | Merge queue p95 (ready -> старт)       | < 30 с  | 7 дней  | 5%           |
| 7   | Webhook delivery < 5 мин               | 99,5%   | 30 дней | ~30 событий  |

**Error budget policy** (см. [06-slo-sli.md §4](./06-slo-sli.md)):

- budget > 50% -- фичи идут, эксперименты допустимы
- budget < 50% -- заморозка рискованных миграций
- budget исчерпан -- стоп новых релизов, только reliability
- exhausted 2 окна подряд -- пересмотр SLO или архитектуры

### 4.5 Отказоустойчивость

Стратегия по уровням (полный SPOF-анализ -- [09-risks-spof.md](./09-risks-spof.md)):

- **Compute (ASG)**: stateless, 3 AZ, min=3. Потеря AZ -> health-check
  выводит targets, оставшиеся 2 AZ держат нагрузку. ASG поднимает замену
  ~5 мин.
- **RDS Multi-AZ DB Cluster**: кворум 2/3 sync; одиночный failover
  автоматический, ~35 с до возобновления writes. RPO=0 при single-node
  failure.
- **EFS Regional**: 3-AZ синхронная репликация; самый рискованный
  компонент по RiskScore (см. §6 ниже) -- mitigation через [ADR-0001](./04-adr/adr-0001-repo-storage-efs-vs-ebs.md)
  escape hatch на EBS.
- **App-side**: idempotency keys на write API, at-least-once webhook с
  retry / DLQ, advisory locks в Postgres для receive-pack per-repo.
- **Degradation modes**: EFS throughput saturated -> SSH handshake
  rate-limit (feature flag), web read-path продолжает работать; RDS
  failover -> 5xx 30-60 с, app retry.

**Три опорных runbook'а** в [07-alerts-runbooks/](./07-alerts-runbooks/README.md):
EFS throughput saturation, merge queue stuck, RDS failover.

### 4.6 Стратегия выката + критерии отката

Полная стратегия: [08-rollout-strategy.md](./08-rollout-strategy.md).

**Rolling deploy через ASG instance refresh** (стандарт на prod):

1. Build бинаря -> запекание в AMI (Packer)
2. Test suite + e2e + load test, 10 мин
3. `start-instance-refresh` с `MinHealthyPercentage=66` (2 из 3 живы)
4. Drain 60 с, новый инстанс healthcheck за 60 с
5. Пауза 15 мин после 1-го инстанса -- проверка success-критериев
6. Если ОК -- refresh оставшихся; полное время ~50 мин

**Тяжёлые миграции** (PG major version, перестройка индексов, EFS unmount-ops)
делаются в **announced read-only window** будним вечером 20:00-23:00: флаг
`maintenance_readonly_enabled` отбивает push, чтение продолжает работать.
Отдельной инфраструктуры (blue/green, второй кластер) не держим.

**Авто-rollback** триггерится, если **любая** метрика нарушена в окне 15 мин:

| Метрика                              | Threshold                  |
| ------------------------------------ | -------------------------- |
| HTTP 5xx rate                        | > 1% (vs baseline 0,05%)   |
| `git push` failure rate              | > 0,5%                     |
| `granite_push_duration_seconds` p99  | > 5 с (vs SLO 3 с)         |
| `granite_clone_duration_seconds` p99 | > 4 мин (vs SLO 3 мин)     |
| RDS connections used                 | > 90% от max               |
| EFS PercentIOLimit                   | > 90%                      |
| Errors `panic` / `fatal`             | > 0 за 5 мин               |
| Любой P1 alert                       | trigger immediate rollback |

**Forward-compatible migrations**: добавление через шаги
add-nullable -> dual-write -> backfill -> read-new -> drop-old; каждый шаг --
отдельный PR. `granite migrate up` -- отдельный CLI-режим, не на старте бинаря.

### 4.7 Quality gates и тестирование

Полная стратегия: [10-testing-strategy.md](./10-testing-strategy.md).

Четыре уровня пирамиды + три гейта в CI:

| Уровень     | Покрытие                                             | Где запускается                                                   |
| ----------- | ---------------------------------------------------- | ----------------------------------------------------------------- |
| Unit        | Бизнес-логика, hook'и, ref-update locking            | PR (CI)                                                           |
| Integration | RDS + EFS + git smart-protocol на dockerized стеке   | PR (CI)                                                           |
| E2E (smoke) | Полный flow `push -> hook -> merge queue -> webhook` | pipeline на staging (post-merge / pre-release) + post-deploy prod |
| Soak / load | NFR-числа (10 / 25 RPS) на staging \* 2 ч            | nightly + pre-release                                             |

E2E гоняется не в docker-compose внутри CI-раннера, а на реальном
**staging-окружении** (см. §4.8) -- это даёт честную проверку networking
(ALB / SSH NLB / EFS mount targets) и реальной AMI до prod.

**Quality gates** (блокируют merge / deploy):

- **PR gate:** unit + integration зелёные, coverage >= 70%, линтер, no
  high-severity vuln (govulncheck), forward-compat migration check
- **Pre-release gate:** E2E на staging (5/5 сценариев); load test 2 ч --
  pre-launch на prod до публичного доступа, далее continuous synthetic +
  канареечные метрики post-deploy gate'а (§4.6); chaos drill на prod не
  старше квартала
- **Post-deploy gate:** 15-минутное окно метрик из §4.6, авто-rollback при нарушении

### 4.8 Staging-окружение

Полная конфигурация: [08-rollout-strategy.md §2](./08-rollout-strategy.md).

Staging -- AWS-clone prod с осознанно сниженной надёжностью (и стоимостью):

- **1 AZ** вместо 3 (ASG min=1, без Multi-AZ failover)
- **RDS Single-AZ** `db.t4g.small` вместо Multi-AZ DB Cluster
- **EFS One Zone** вместо Regional (~50% дешевле, durability ниже)
- **1 EC2** инстанс приложения, без ALB redundancy

Назначение -- три задачи:

1. **E2E в pipeline** после merge в `main` -- post-merge job деплоит билд
   на staging и гоняет bats-сценарии против реальных endpoint'ов до
   cut-to-prod (см. §4.7). Покрывает бизнес-логику, frontend regression,
   git smart-protocol поверх реальной AMI / networking.
2. **Smoke миграций на realistic данных** -- weekly refresh даёт объём,
   сравнимый с prod; `granite migrate up` прогоняется на staging до prod.
3. **Тренировка runbook'а merge-queue-stuck** -- сценарий не зависит от
   Multi-AZ, прогоняется на staging квартально
   ([07-alerts-runbooks/](./07-alerts-runbooks/README.md)).

**Что НЕ делаем на staging** (и почему):

- **Load test** -- sizing staging (1 EC2 t3.large, RDS small) != prod, p99
  не переносится. Load test -- на prod в pre-launch (до публичного
  доступа) и квартально в off-hours окне (см. [10-testing-strategy.md §2.4](./10-testing-strategy.md)).
- **RDS failover drill** -- staging Single-AZ, failover архитектурно
  невозможен. Drill -- на prod Multi-AZ DB Cluster по runbook'у
  ([07-alerts-runbooks/runbook-rds-failover.md](./07-alerts-runbooks/runbook-rds-failover.md)).
- **AZ kill drill** -- staging 1 AZ. Drill -- на prod 3-AZ ASG.

**Weekly refresh состояния:** каждую субботу 02:00 UTC job
`staging-refresh` тянет на staging snapshot prod-состояния:

- `pg_dump` prod RDS -> anonymize (PII redact через custom filter,
  см. [10-testing-strategy.md §4](./10-testing-strategy.md)) -> restore в
  staging RDS
- EFS replication snapshot prod -> новый EFS One Zone на staging (через
  AWS DataSync, time window ~30 мин на 1 ТБ)
- Webhook endpoints в anonymized dump переписываются на staging-only
  destinations (предотвращение случайной доставки в prod-системы)

Refresh даёт реалистичный объём данных для load test'ов и e2e (см.
[10-testing-strategy.md §4](./10-testing-strategy.md)), но фиксирует
"низкую надёжность" staging как **фичу**, а не баг -- AZ-loss на staging
ожидаем и не алертит P1.

---

## 5. ADR (ключевые решения)

На старте фиксируем два ADR. Дополнительные ADR (форма решения, auth-модель)
вводятся по мере дизайн-ревью.

| ADR                                                                                     | Решение                                           | Статус   |
| --------------------------------------------------------------------------------------- | ------------------------------------------------- | -------- |
| [ADR-0001: Storage backend для bare-репо](./04-adr/adr-0001-repo-storage-efs-vs-ebs.md) | EFS Regional (escape hatch на EBS)                | Accepted |
| [ADR-0002: Job queue](./04-adr/adr-0002-job-queue-postgres-vs-redis.md)                 | Postgres-as-queue (переход на Redis по триггерам) | Accepted |

> На старте достаточно двух. По мере ревью могут добавиться ADR-0003
> (структура merge queue), ADR-0004 (форма решения: monolith vs services),
> ADR-0005 (auth: local vs OIDC-only).

---

## 6. Alternatives Considered

Альтернативы **на уровне всей системы**. Решение -- собственный VCS
(вариант "build"), обоснование по совокупности (стоимость + контроль +
учебный смысл проекта).

| Вариант                               | За                                                            | Против                                                                                      |
| ------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| **A. Build (granite)**                | Полный контроль, кастомная branch protection, $1-2k/мес инфры | Operational complexity на нашей стороне; нужно поддерживать                                 |
| B. GitLab Enterprise self-hosted      | Зрелый продукт, фичи "из коробки", CI/CD интегрирован         | Лицензия от $4 350/мес, тяжёлый Ruby-стек, > 10 ГБ RAM на инстанс, plugin hell              |
| C. GitHub Enterprise (cloud / Server) | Стандарт индустрии, отличный UX                               | От $3 150/мес, vendor lock-in, compliance ограничения, нет полного контроля policies        |
| D. Forgejo / Gitea as-is              | Open-source, тот же shape, что мы строим                      | Нет merge queue в нужной форме, ограниченная customization branch protection, чужой roadmap |
| E. Bare git + nginx + статика         | Минимально, нулевая operational complexity                    | Нет PR / review / merge queue / webhooks -- ядро workflow отсутствует                       |

Решающие критерии в пользу A: **не** стоимостные (granite TCO 2 года
~$167k против $76k у GitHub Enterprise Cloud и $104k у GitLab SaaS --
build дороже buy для 150 dev, см.
[05-rom-tco-2y.md §9, §11](./05-rom-tco-2y.md)), а полный контроль над
политиками, отсутствие vendor lock-in / data-residency ограничений и
**образовательная ценность** как основная цель проекта.

---

## 7. Risks

Топ-7 рисков (полный SPOF / risk-анализ -- [09-risks-spof.md](./09-risks-spof.md)).
RiskScore = blast_radius \* (1 / MTBF_days) \* MTTR_min; blast в "lost
dev-hours" = 150 dev \* $50/ч \* impact.

| #   | Риск                                 | Вероятность | RiskScore | Митигация                                                                                                                            |
| --- | ------------------------------------ | ----------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | EFS throughput saturation            | Medium      | **1,4**   | Runbook, alarm на BurstCreditBalance, escape hatch на EBS ([ADR-0001](./04-adr/adr-0001-repo-storage-efs-vs-ebs.md)), rate-limit SSH |
| 2   | Route 53 / ALB outage (managed dep)  | Low         | 0,86      | Accept (managed AWS, multi-AZ); region-wide DR -- вне скоупа стартовой фазы                                                          |
| 3   | RDS failover / cascade-failure       | Low         | 0,04      | Runbook, app retry, кворум 2/3, idempotency keys                                                                                     |
| 4   | Postgres-as-queue bloat при росте    | Leading     | -         | [ADR-0002](./04-adr/adr-0002-job-queue-postgres-vs-redis.md) триггеры на переход к Redis, partial index + vacuum schedule            |
| 5   | SSH flood / abuse от CI runner'ов    | Leading     | -         | Rate-limit handshake, отдельный quota-bucket для CI keys, runbook ssh_flood                                                          |
| 6   | Data integrity bug в pre-receive     | Medium      | -         | Quality gate "forward-compat migration check", e2e на hook, audit log replay                                                         |
| 7   | Сожжённый error budget 2 окна подряд | Medium      | -         | Error budget policy -- стоп фич, форсированный postmortem gap analysis                                                               |

Нерасследованные риски (TODO следующей итерации): AWS region-wide outage
(DR-план), compromise одиночного SSH-ключа, DNS hijack / certificate expiry.

---

## 8. Стоимость

См. [05-rom-tco-2y.md](./05-rom-tco-2y.md) -- ROM/TCO на 2 года
(dogfood -> старт -> далее) с разбивкой по фазам, инфра/люди/скрытые
расходы, sensitivity analysis.

Краткая цифра: **~$167k ML за 2 года** (PERT ~$181k), из них $94k --
люди, $39k -- разработка, $26k -- инфра (вкл. staging $4,1k), $6k --
infra-setup, $2k -- скрытые. Точность ROM -50% / +100%.

---

## 9. Open Questions

- Подтвердить параметры EFS NFS под реальной CI-нагрузкой (нагрузочный тест T2)
- Решить, нужны ли inter-AZ data transfer оптимизации (VPC endpoint для EFS)
- Решить судьбу Redis: перенести сессии позднее или оставить в Postgres
- Определить formal SLA для webhook delivery (внутренние заказчики)
- Нужен ли отдельный canary AZ при scale >= 6 инстансов?

---

## 10. Что добавим позднее (по требованию)

- ElastiCache Redis (sessions, advisory locks)
- S3 LFS bucket + handlers
- Postgres Full Text Search на отдельной схеме
- OAuth provider встроен в Auth Service
- Repo housekeeping (`git gc`, archive) -- отдельный worker
- DR-план на cross-region restore

Соответствующие пометки -- в [02-capacity-planning.md](./02-capacity-planning.md)
и [05-rom-tco-2y.md](./05-rom-tco-2y.md).

---

## Приложение A. Версионирование документов

- `0.x` -- draft, активные правки
- `1.0` -- accepted, обсуждено на дизайн-ревью
- `1.x` -- incremental updates после accept'а
- `2.0` -- major change, требует нового ревью

## Приложение B. Покрытие чек-листа курса

| Пункт                                            | Где                                                         |
| ------------------------------------------------ | ----------------------------------------------------------- |
| Background: описание системы и задачи            | §1                                                          |
| NFR с конкретными числами (Зан. 2)               | §4.3 + [01-nfr.md](./01-nfr.md)                             |
| Capacity estimate (Зан. 3)                       | §4.3 + [02-capacity-planning.md](./02-capacity-planning.md) |
| Архитектурная диаграмма C4 L2                    | §4.1 + [03-architecture/](./03-architecture/README.md)      |
| ADR для 2-3 ключевых решений (Зан. 5)            | §5 + [04-adr/](./04-adr/)                                   |
| Стратегии отказоустойчивости (Зан. 6-7)          | §4.5 + [09-risks-spof.md](./09-risks-spof.md)               |
| SLO/SLI карточка (Зан. 11)                       | §4.4 + [06-slo-sli.md](./06-slo-sli.md)                     |
| Стратегия деплоя с метриками (Зан. 16)           | §4.6 + [08-rollout-strategy.md](./08-rollout-strategy.md)   |
| Quality gates и стратегия тестирования (Зан. 17) | §4.7 + [10-testing-strategy.md](./10-testing-strategy.md)   |
| Design doc структура (это занятие)               | весь документ                                               |
