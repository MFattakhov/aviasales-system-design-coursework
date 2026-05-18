# Алерты + runbook'и

**Версия:** 0.1
**Дата:** 2026-05-08

Каждый алёрт имеет:

- симптом (PromQL / CW expression)
- severity (P1/P2/P3)
- runbook (один-в-один файл)
- owner (команда + on-call ротация)
- защищаемое SLO (см. [06-slo-sli.md](../06-slo-sli.md))

## Scope этого документа

В рамках финального проекта детально проработаны **3 runbook'а** из 9 алертов
каталога ниже -- по одному на каждый ключевой класс инцидентов (storage,
queue, control-plane DB):

- `EFS_throughput_saturation` -- storage path / git smart-protocol latency
- `merge_queue_stuck` -- jobs/Postgres-queue (ADR-0002) / merge queue p95
- `RDS_failover` -- control plane / HTTP API availability

Остальные 6 алертов (`EFS_BurstCreditBalance_low`, `RDS_connections_high`,
`app_p99_push_above_3s`, `webhook_DLQ_nonzero`, `ssh_flood_detected`,
`error_budget_burn_fast`) включены в каталог и снабжены симптом/severity/SLO,
но детальный runbook вынесен в **backlog** -- закрываем до прод-выката
по приоритету. Это сознательное scope-решение, а не пробел: 3 готовых runbook'а
покрывают самые тяжёлые сценарии (P1) и демонстрируют единый шаблон, который
переиспользуется на остальные 6.

## Каталог алертов на старте

| Имя                          | Severity | Симптом (упрощённо)                                                               | Runbook                                           | SLO связь                     |
| ---------------------------- | -------- | --------------------------------------------------------------------------------- | ------------------------------------------------- | ----------------------------- |
| `EFS_throughput_saturation`  | P1       | EFS PercentIOLimit > 80% в течение 5 мин                                          | [runbook](./runbook-efs-throughput-saturation.md) | git smart-protocol latency    |
| `merge_queue_stuck`          | P2       | `merge_queue_wait_seconds` p95 > 5 мин в течение 10 мин                           | [runbook](./runbook-merge-queue-stuck.md)         | merge queue p95               |
| `RDS_failover`               | P1       | RDS event `failover started` или standby не догоняет primary                      | [runbook](./runbook-rds-failover.md)              | HTTP API availability         |
| `EFS_BurstCreditBalance_low` | P2       | `BurstCreditBalance` < 25% from baseline                                          | symptom of saturation; см. EFS runbook            | leading: git latency          |
| `RDS_connections_high`       | P2       | `DatabaseConnections` > 70% от max_connections                                    | TODO: расширить runbook                           | leading: HTTP latency         |
| `app_p99_push_above_3s`      | P2       | `histogram_quantile(0.99, granite_push_duration_seconds_bucket)` > 3 with for=10m | TODO                                              | push p99 SLO                  |
| `webhook_DLQ_nonzero`        | P3       | `granite_webhook_dlq_size > 0` (см. ADR-0002)                                     | TODO                                              | webhook freshness             |
| `ssh_flood_detected`         | P3       | `granite_ssh_handshake_total{result="rejected"}` rate > 10/s                      | TODO                                              | abuse / capacity drift        |
| `error_budget_burn_fast`     | P1       | burn-rate 14.4\* over 1h (см. SLO §6)                                             | TODO                                              | (любой) HTTP/Git availability |

## Severity matrix

| Уровень | Реакция                                                         | Канал                       |
| ------- | --------------------------------------------------------------- | --------------------------- |
| P1      | будит дежурного 24/7, ack <= 5 мин, mitigation начато <= 15 мин | PagerDuty + #granite-alerts |
| P2      | в рабочее время, ack <= 30 мин, fix в этот же день              | Slack #granite-alerts       |
| P3      | в течение недели, ticket в трекер                               | Email digest                |

## Конвенции runbook'ов

Каждый runbook:

1. начинается с **одной строки симптома** (как пользователь увидит)
2. содержит **диагностические команды** copy-paste
3. предлагает **mitigation** с явным "escalate если ..."
4. заканчивается **post-incident checklist** (ticket, retro, ADR-update?)
5. ссылается на тестируемость через chaos-experiment (см. шаблон [chaos-exp.md](../../chaos-exp.md))

## Тестирование runbook'ов

Каждый runbook должен быть пройден хотя бы раз в квартал в виде
chaos-experiment. Где -- зависит от того, требует ли drill prod-конфигурации
(Multi-AZ RDS / 3-AZ ASG). На staging Single-AZ их физически не воспроизвести.

| Runbook                   | Метод инъекции                                          | Cron   | Где                     |
| ------------------------- | ------------------------------------------------------- | ------ | ----------------------- |
| EFS throughput saturation | Запустить параллельный `dd` на EFS до выхода в throttle | Q1, Q3 | prod (scheduled window) |
| Merge queue stuck         | Заморозить worker через SIGSTOP                         | Q2, Q4 | staging dry-run + prod  |
| RDS failover              | `aws rds reboot-db-instance --force-failover`           | Q1, Q3 | prod (Multi-AZ)         |
| AZ kill / ALB unhealthy   | `aws ec2 terminate-instances` на 1 EC2                  | Q2, Q4 | prod (3-AZ)             |

## Что НЕ алертим (намеренно)

- 4xx HTTP -- клиентские ошибки, не симптом сервиса
- Single ASG instance unhealthy -- ASG автозамена самостоятельно работает
- Slow web page (> p99 single time) -- алёрт только на нарушение SLO в окне
