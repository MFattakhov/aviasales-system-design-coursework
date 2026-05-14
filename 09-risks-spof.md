# SPOF / Risk-анализ: granite (стартовая фаза)

**Версия:** 0.1
**Дата:** 2026-05-08
**Статус:** Approved

> Выручка не применима (внутренний инструмент), вместо неё считаем
> "потерянные dev-часы": 150 dev \* 20 $/ч \* 30% (доля git-зависимой работы) \* процент blast radius = ущерб в долларах. Ставка $20/ч = средняя ЗП
> $2 500/мес \* 1.3 overhead \* 12 / 2 000ч. Коэффициент 30% -- эмпирическая
> оценка: остальное время dev'ы пишут код локально, читают доки, ходят на
> митинги -- granite им в этот момент не нужен.

---

## Архитектурная карта

```
[Developer]
     │
     ▼
[Route 53] (managed, multi-region)
     │
     ▼
[ALB] и [NLB] (3 AZ, managed)
     │
     ▼
[ASG granite x3 в 3 AZ]
     │
     ├──▶ [RDS Multi-AZ]
     ├──▶ [EFS Regional]
     ├──▶ [S3]
     └──▶ [Secrets Manager]
```

## Контекст

- Lost-productivity rate = 150 dev \* 20 $/ч \* 0.3 = 900 $/ч при полной недоступности granite
- MTBF = (MTTR \* A) / (1 - A)
- RiskScore = blast_radius \* (1 / MTBF_days) \* MTTR_min

---

## SPOF #1 -- Route 53

```
Компонент: Route 53 (managed by AWS, multi-region)
Тип SPOF: managed-service single dependency
Blast Radius:
  - Затронутых пользователей: 100% новых (резолв) + частично старых
  - Недоступные функции: всё (push/clone/web)
  - Lost productivity/час: $900
MTBF (исторически): 99.99% Route53 SLA -> ~70 дней
MTTR: 60 минут (из публичных постмортемов AWS)
RiskScore: 1.0 × (1/70) × 60 ~ 0.86
```

Митигация: использование multi-provider DNS (Cloudflare как secondary)
для критичных продов -- на старте не делаем (overkill для 150 dev).

## SPOF #2 -- ALB / NLB

```
Компонент: ALB + NLB (managed AWS, deployed across 3 AZ)
Тип SPOF: формально не SPOF -- управляется AWS, мульти-AZ
Blast Radius при отказе всего сервиса:
  - 100% доступа к granite
  - Lost productivity/час: $900
MTBF: 99.99% (ALB SLA) -> ~70 дней
MTTR: 30 минут (региональный AWS-инцидент, маловероятно)
RiskScore: 1.0 × (1/70) × 30 ~ 0.43
```

Митигация: на уровне кода ничего; на уровне регионального outage -- escape
plan на отдельный VPC/регион (вне скоупа стартовой фазы).

## SPOF #3 -- RDS Multi-AZ DB Cluster

```
Компонент: RDS PostgreSQL Multi-AZ DB Cluster (1 writer + 2 readers, кворум 2/3)
Тип SPOF: failover в течение ~35 с при потере writer
Blast Radius при failover:
  - Затронутых: 100% (in-flight writes; reads на readers продолжают работать)
  - Lost: ~35 с downtime + 5-15 мин для очистки stuck jobs
  - Lost productivity/инцидент: $900/ч \* 0.15ч = $135
MTBF: 99.99% Multi-AZ Cluster SLA -> ~115 дней
        (одиночный сбой ноды покрыт кворумом, нужны 2 одновременных)
MTTR: 1 минута (авто-promotion reader) + 10 мин на cleanup (см. runbook)
RiskScore: 0.3 (graceful) × (1/115) × 15 ~ 0.04
```

Митигация: `runbook-rds-failover.md`, app-side retry policy, idempotent
hooks. **RPO=0 для бизнес-данных при любом одиночном сбое** (sync кворум 2/3
гарантирует WAL в >= 2 AZ до 200 OK клиенту).

## SPOF #4 -- EFS Regional

```
Компонент: EFS Regional (3 AZ)
Тип SPOF: формально не SPOF, но deeper coupling -- сломанная FS = сломан git
Blast Radius при service-wide deg.:
  - 100% git-операций (push/clone/fetch)
  - Web UI частично работает (без рендера blob/diff)
  - Lost productivity/ч: $900 \* 0.7 = $630
MTBF: 99.9% EFS SLA -> ~30 дней
MTTR: 60+ минут (помощь AWS Support)
RiskScore: 0.7 × (1/30) × 60 ~ 1.4   <- наибольший
```

Митигация: `runbook-efs-throughput-saturation.md`, ADR-0001 с escape
hatch на EBS. Это самый рискованный компонент по RiskScore -- поэтому
ему уделяется внимание в ADR-0001.

## SPOF #5 -- Один инстанс ASG (если потеряем 2 из 3)

```
Компонент: ASG capacity при двух одновременных AZ outage
Тип SPOF: capacity SPOF, а не availability
Blast Radius:
  - Один инстанс не вытянет 50 параллельных SSH (NFR §1.4)
  - Latency деградирует, p99 push > 5 с
  - Lost productivity: $900/ч \* 0.3 (медленный, но работающий) = $270
MTBF: 99% (одна AZ down) × 99% (второй) = ~99.99% -> ~70 дней
MTTR: 5 минут (ASG поднимет в живой AZ из шаблона)
RiskScore: 0.3 × (1/70) × 5 ~ 0.02
```

Не рассматриваем как первоочередной риск.

## SPOF #6 -- Secrets Manager (cold dependency)

```
Компонент: AWS Secrets Manager
Тип SPOF: cold dependency -- нужен только при старте/restart инстанса
Blast Radius:
  - Существующие инстансы продолжают работать
  - Новые инстансы (после restart, scale-out) не запустятся
  - Это manifests как "не можем восстановиться после AZ failure"
MTBF: 99.999% -> ~70 дней
MTTR: AWS-side, обычно <= 30 мин
RiskScore: cold dependency, не считаем в обычной формуле
```

Митигация: caching секретов на старте + memoization, ротация по расписанию,
а не on-demand.

## SPOF #7 -- Postgres-as-queue (при росте)

```
Компонент: jobs таблица в RDS
Тип SPOF: shared resource для merge queue + webhook + background
Blast Radius при bloat / vacuum block:
  - Merge queue stuck (P2)
  - Webhook delivery delayed (P3)
  - Lost productivity: minimal в моменте, но snowballs
RiskScore: low currently, см. ADR-0002 триггеры на пересмотр
```

## SPOF #8 -- Внешний CI runner (cold-path)

```
Компонент: внешний CI ходит через NLB SSH
Тип: не SPOF granite'а, но coupling точка для пользователей
Blast Radius при abuse / handshake flood:
  - SSH handshake quota исчерпывается, реальные dev-операции отклоняются
  - Lost productivity: до 50% (см. NFR §1.4 -- 50 параллельных SSH burst)
MTBF: зависит от CI-системы пользователей
RiskScore: leading indicator, см. runbook EFS / ssh_flood алёрт
```

## Сводная таблица

| #   | Компонент               | Тип             | Blast | MTBF (дни) | MTTR (мин) | Score   | Mitigation                      |
| --- | ----------------------- | --------------- | ----- | ---------- | ---------- | ------- | ------------------------------- |
| 1   | Route 53                | external dep    | 100%  | 70         | 60         | 0.86    | accept (managed, vendored)      |
| 2   | ALB / NLB               | external dep    | 100%  | 70         | 30         | 0.43    | accept (managed)                |
| 3   | RDS MAZ DB Cluster      | failover        | 50%\* | 115        | 11         | 0.04    | runbook + app-retry, кворум 2/3 |
| 4   | EFS Regional            | shared FS       | 70%   | 30         | 60         | **1.4** | runbook, ADR-0001 escape hatch  |
| 5   | ASG 2-of-3 down         | capacity        | 30%   | 70         | 5          | 0.02    | accept (rare)                   |
| 6   | Secrets Manager         | cold dep        | -     | 70         | 30         | -       | cache locally                   |
| 7   | Postgres-as-queue bloat | shared resource | 20%   | -          | -          | leading | ADR-0002 monitoring triggers    |
| 8   | SSH flood / abuse       | leading         | 50%   | -          | -          | leading | rate limit + runbook            |

## Что NOT SPOF (намеренно)

- **granite Go-бинарь сам по себе**: stateless, ASG self-heals
- **Audit S3 bucket**: hook пишет в локальный WAL (fsync на EFS), отдельный
  shipper батчами уезжает в S3. При S3 outage WAL растёт, алёрт
  `audit_wal_lag > 5min` -> P2. Fail-closed (granite возвращает 503 "audit
  unavailable") включается только при `wal_disk_used > 80%` -- двойной
  отказ, оценочно <1 раз/5 лет. События не теряем.
- **Backup S3 bucket**: используется только при disaster recovery
- **CloudWatch Logs**: degraded observability, не блокирует пользователей

## Нерасследованные риски (TODO для следующей итерации)

- [ ] AWS region-wide outage (eu-central-1) -- что делаем? Нужен DR-план?
- [ ] Compromise of single SSH key -- какой blast radius? (audit log + rotation)
- [ ] Data integrity bug в pre-receive hook (битый коммит попал в protected branch)
- [ ] DNS hijack / certificate expiry (ACM auto-renew надёжность)

## Связь с chaos-experiment'ами

Каждый из топ-3 компонентов (по Score) должен иметь chaos-эксперимент:

- EFS saturation -- Q1, Q3
- RDS failover -- Q1, Q3 (см. runbook chaos drill)
- ALB target unhealthy -- Q2, Q4 (просто kill инстанса)
