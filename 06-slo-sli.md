# SLO / SLI: granite

**Версия:** 0.1
**Дата:** 2026-05-08
**Основан на NFR:** [01-nfr.md](./01-nfr.md)
**Статус:** Approved

---

## 1. Принципы

- **SLI измеряет, SLO описывает целевую долю успешных измерений, error budget
  привязан к SLO.** Не ставим SLO на 100% и не ставим SLO выше, чем NFR
  требуют -- это тратит budget без бизнес-выгоды.
- **Multi-dimensional SLO**: для VCS бессмысленно делать одну единственную
  "availability granite"; разделяем по видам операций.
- **Error budget per quarter** (90 дней) -- у нас не такая большая команда,
  чтобы считать ежемесячно.

## 1.1 Выбор окна SLO

Окно влияет на (а) статистическую значимость SLI, (б) скорость, с которой
свежая регрессия размывается в общем счёте, (в) удобство отчётности.
Берём два окна и явно объясняем, что куда идёт.

**30 дней -- для rate-based SLO** (availability, durability proxy, webhook
freshness):

- объём событий за 30 дней даёт достаточно выборки для расчёта 99,9%
  (нужно >= 10^4 событий, у нас миллионы запросов / месяц);
- совпадает с биллинговым/отчётным циклом -- легко коммуницировать
  стейкхолдерам ("в этом месяце SLO держим");
- error budget 43,2 мин / 30 дней -- человекочитаемое число, удобное
  для error budget policy (см. §4).
- Это дефолт Google SRE workbook для availability SLO.

**7 дней -- для latency p99/p95 быстрых частых операций** (push p99,
web pageview p99, merge queue p95):

- нагрузка цикличная по неделе (рабочие дни vs выходные); кратное 7
  окно захватывает полный цикл без перекоса;
- короткое окно быстрее реагирует на регрессию -- p99 на 30-дневном
  окне размывает свежий деплой с плохой производительностью среди
  массы старых хороших точек;
- percentile-based SLI на частой операции (push -- сотни в минуту в
  пике) набирает достаточно точек за неделю.

**30 дней -- для latency редких операций** (clone 1 ГБ p99): за 7 дней
больших clone'ов могут быть единицы, p99 не считается -- нужно более
длинное окно для накопления.

**Burn-rate alerts (§6)** работают на собственных коротких окнах (5 мин,
30 мин, 1 ч, 6 ч) поверх 30-дневного бюджета -- это independent measure
для paging, не замена основному окну.

## 2. Каталог SLI/SLO

### 2.1 Доступность HTTP API

| SLI                                                          | SLO   | Окно    | Источник        |
| ------------------------------------------------------------ | ----- | ------- | --------------- |
| `% запросов к /api/* и /repo/*/+ с HTTP 2xx или 3xx ответом` | 99,9% | 30 дней | ALB access logs |
| Исключения: 4xx (клиентские ошибки), `/api/healthz`          |       |         |                 |

> Read-only maintenance window (см. [`08-rollout-strategy.md`](./08-rollout-strategy.md) §3.3)
> не исключается: web UI и read-traffic продолжают работать, поэтому окно
> попадает в SLI на общих основаниях и должно укладываться в error budget.

### 2.2 Доступность Git smart-protocol

| SLI                                            | SLO   | Окно    | Источник                               |
| ---------------------------------------------- | ----- | ------- | -------------------------------------- |
| `% завершённых SSH git-сессий с exit code 0`   | 99,9% | 30 дней | app metric `granite_git_session_total` |
| Исключения: `permission denied`, аборт клиента |       |         |                                        |

> **Maintenance window exemption.** Сессии `git push`, отбитые pre-receive
> hook'ом из-за активного флага `maintenance_readonly_enabled`
> (см. [`08-rollout-strategy.md`](./08-rollout-strategy.md) §3.3), исключаются
> из числителя и знаменателя SLI. Reasoning: окно анонсируется за 7 дней,
> укладывается в 3 часа максимум и относится к плановой работе, а не
> деградации сервиса; без exemption одно окно сжигает ~180 мин при бюджете
> 43,2 мин/мес и превращает SLO в формальность. Read-операции (fetch/clone)
> в окне работают и из SLI не исключаются.

### 2.3 Latency `git push` (small diff <= 1 МБ)

| SLI                                 | SLO              | Окно   | Источник             |
| ----------------------------------- | ---------------- | ------ | -------------------- |
| p99 `granite_push_duration_seconds` | < 3 с (NFR §2.2) | 7 дней | Prometheus histogram |
| p95 `granite_push_duration_seconds` | < 1,5 с          | 7 дней | Prometheus histogram |

### 2.4 Latency Web pageview

| SLI                                                                         | SLO              | Окно   |
| --------------------------------------------------------------------------- | ---------------- | ------ |
| p99 `granite_http_request_duration_seconds{path=/repo/*/blob,/diff,/pulls}` | < 800 мс (NFR §2.1) | 7 дней |

### 2.5 Latency clone large repo (1 ГБ)

| SLI                                                           | SLO                | Окно    |
| ------------------------------------------------------------- | ------------------ | ------- |
| p99 `granite_clone_duration_seconds{size_bucket="500MB-1GB"}` | < 180 с (NFR §2.2) | 30 дней |

### 2.6 Merge queue latency

| SLI                                                            | SLO               | Окно   |
| -------------------------------------------------------------- | ----------------- | ------ |
| p95 `granite_merge_queue_wait_seconds` (от ready до старта)    | < 30 с (NFR §2.3) | 7 дней |
| p95 `granite_merge_queue_processing_seconds` (без CI ожидания) | < 120 с           | 7 дней |

### 2.7 Webhook delivery freshness

| SLI                                                    | SLO              | Окно    |
| ------------------------------------------------------ | ---------------- | ------- |
| `% webhooks доставленных за < 5 минут`                 | 99,5% (NFR §3.1) | 30 дней |
| `% webhooks доставленных за < 24 часа` (включая retry) | 99,99%           | 30 дней |

### 2.8 Durability proxy

| SLI                                                  | SLO  | Окно    |
| ---------------------------------------------------- | ---- | ------- |
| `EFS Backup success rate`                            | 100% | 30 дней |
| `RDS automated backup success rate`                  | 100% | 30 дней |
| `dropped/missed events.push_received` (audit replay) | 0    | 30 дней |

## 3. Error budgets

| SLO                              | Budget / 30 дней            | Budget / quarter |
| -------------------------------- | --------------------------- | ---------------- |
| HTTP API 99,9%                   | 43,2 минут                  | 129,6 минут      |
| Git smart-protocol 99,9%         | 43,2 минут                  | 129,6 минут      |
| Webhook freshness 99,5% in 5 min | 0,5% событий = ~30/мес      | ~90/quarter      |
| Push p99 < 3 с                   | 1% запросов > 3 с = ~50/нед | ~600/quarter     |

## 4. Error budget policy

| Состояние budget               | Действие команды                                                      |
| ------------------------------ | --------------------------------------------------------------------- |
| budget > 50%                   | разработка фич идёт; рискованные эксперименты допустимы               |
| 50% > budget > 0%              | заморозка рискованных миграций; обзор текущих инцидентов              |
| budget исчерпан до конца окна  | стоп новых релизов фич; только bugfix и reliability работ             |
| budget exhausted 2 окна подряд | пересмотр SLO или архитектуры; формальный postmortem'ный gap analysis |

## 5. Связь алертов с SLO

| Алёрт (см. [07-alerts-runbooks](./07-alerts-runbooks/README.md)) | Защищает SLO               | Тип     |
| ---------------------------------------------------------------- | -------------------------- | ------- |
| `EFS_throughput_saturation`                                      | git smart-protocol latency | symptom |
| `merge_queue_stuck`                                              | merge queue p95            | symptom |
| `RDS_failover`                                                   | HTTP API availability      | cause   |
| `RDS_connections_high`                                           | HTTP API availability      | leading |
| `webhook_DLQ_nonzero`                                            | webhook freshness          | symptom |
| `EFS_BurstCreditBalance_low`                                     | git smart-protocol latency | leading |
| `app_p99_push_above_3s`                                          | push p99 SLO               | symptom |

> "Symptom" -- алёрт прямо на SLI; "Leading" -- индикатор, который позволит
> вмешаться до прожига error budget; "Cause" -- конкретная неисправность,
> требующая действия независимо от SLI.

## 6. Burn-rate alerts

Для двух главных SLO (HTTP availability и push p99) используем multi-window
multi-burn-rate alerts по Google SRE workbook:

| Burn rate | Окно short | Окно long | Что значит                                      |
| --------- | ---------- | --------- | ----------------------------------------------- |
| 14,4\*    | 5 мин      | 1 ч       | за час прожгём 2% бюджета 30-дневного -- paging |
| 6\*       | 30 мин     | 6 ч       | за 6 часов прожгём 5% -- paging                 |
| 1\*       | 24 ч       | 3 дня     | стабильное прожигание выше плана -- ticket      |

Для остальных SLO достаточно классических threshold-алёртов в окне 5-15 мин.

## 7. Что осознанно НЕ покрыто SLO на старте

- LFS-specific SLO -- фича появляется позднее, по требованию
- Full Text Search query latency -- там добавим SLO, когда будет нагрузка
- Email delivery -- внешний сервис (SES), их SLA + наш retry
- 2FA delay -- security UX, не дет.measurable

## 8. Дашборд: layout

1. Top: текущий статус всех 7 SLO (зелёный/жёлтый/красный, % бюджета осталось)
2. Latency panel: 4 графика -- push p99, clone p99, merge queue p95, web pageview p99
3. Availability panel: 2 графика -- HTTP, Git
4. Capacity sigs: EFS BurstCredit, RDS connections, ASG CPU, queue depth
5. Errors: top 5 endpoints by 5xx, top 5 webhook targets by failure rate
