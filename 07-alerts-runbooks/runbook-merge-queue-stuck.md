# Runbook: Merge queue stuck

**Severity:** P2
**Алёрт:** `merge_queue_stuck` (`merge_queue_wait_seconds p95 > 5m for 10m`)
**Защищает SLO:** Merge queue p95 < 30 с (NFR §2.3)
**Owner:** SRE on-call

---

## Симптом

Разработчики жалуются: "PR в merge queue висит". Метрики:

- `granite_merge_queue_wait_seconds` p95 > 5 минут
- `granite_merge_queue_depth{base_branch}` > 20
- В Slack #granite-alerts: автомат "merge queue stuck on base=main"

## Почему P2 (не P1)

Не блокирует push/clone и не нарушает основной workflow. Но сотрудники на
финале спринта это заметят и звонок на P2 уровне всё равно нужен.

## Диагностика (5 минут)

```bash
# 1. Посмотреть очередь
psql -c "
  SELECT id, pr_id, base_branch, position, created_at, locked_until
  FROM merge_queue
  WHERE locked_until IS NULL OR locked_until < now()
  ORDER BY created_at LIMIT 20;
"

# 2. Посмотреть, есть ли "застрявшие" (locked_by NOT NULL)
psql -c "
  SELECT id, pr_id, locked_by, locked_until, attempts
  FROM merge_queue
  WHERE locked_until > now()
  ORDER BY locked_until;
"

# 3. Активны ли worker'ы вообще
# По метрикам: `rate(granite_jobs_processed_total[5m])` -- должен быть > 0
# По логам: ищем `worker_id=... processing job=...` в последние 5 мин

# 4. Не залип ли на одном PR (rebase conflict?)
psql -c "
  SELECT pr_id, attempts, last_error
  FROM merge_queue
  WHERE attempts > 3 ORDER BY attempts DESC LIMIT 5;
"
```

## Mitigation

### Шаг 1 -- определить категорию проблемы

| Категория                                       | Сигнал                                           | Идём в шаг |
| ----------------------------------------------- | ------------------------------------------------ | ---------- |
| Worker'ы не работают (живы, но не берут задачи) | `rate(granite_jobs_processed_total)=0` за 5+ мин | 2          |
| Worker'ы крашатся                               | restart-loop в логах                             | 3          |
| Один PR блокирует очередь                       | `attempts > 5` на head записи                    | 4          |
| Postgres-as-queue под bloat                     | autovacuum running > 10 мин на `jobs`            | 5          |

### Шаг 2 -- рестарт worker'а

```bash
# rolling restart pod-ов / инстансов:
aws autoscaling start-instance-refresh \
  --auto-scaling-group-name granite-asg \
  --preferences MinHealthyPercentage=66
```

### Шаг 3 -- найти панику в логах

```bash
# CloudWatch logs:
aws logs filter-log-events --log-group-name /granite/app \
  --filter-pattern '"panic"' --start-time $(($(date +%s) - 1800))000
```

Если найдена паника на конкретный PR, перейти к шагу 4.

### Шаг 4 -- выкинуть проблемный PR из очереди (eviction)

```bash
psql -c "
  UPDATE pull_requests
  SET state='needs_rebase', merge_queue_evicted_at=now()
  WHERE id=$PR_ID;
  DELETE FROM merge_queue WHERE pr_id=$PR_ID;
"
```

Уведомить автора PR в Slack/email с просьбой rebase локально.

### Шаг 5 -- проблема в Postgres-as-queue

Если `autovacuum` бежит на `jobs` и блокирует SELECT FOR UPDATE:

```sql
-- увидеть текущие autovacuum'ы
SELECT pid, query_start, state, query
FROM pg_stat_activity WHERE query LIKE 'autovacuum%';

-- если очень нужно -- убить (не любит, но иногда надо)
SELECT pg_cancel_backend(<pid>);

-- агрессивный VACUUM руками
VACUUM (VERBOSE, ANALYZE) jobs;
```

После -- обязательно tune autovacuum параметры (см.
[02-capacity-planning.md](../02-capacity-planning.md) §3.2 раздел "Параметры
под queue"):

```sql
ALTER TABLE jobs SET (
  autovacuum_vacuum_scale_factor = 0.05,
  autovacuum_vacuum_cost_limit = 1000,
  fillfactor = 80
);
```

### Эскалация

Если за час алёрт не снят:

- эскалация в #granite-leadership
- проверить триггеры перехода на Redis Streams (см. [ADR-0002](../04-adr/adr-0002-job-queue-postgres-vs-redis.md) §"Триггеры перехода")

## Post-incident checklist

- [ ] Записать timeline в `chaos-log.md`
- [ ] Проверить, не сожгли ли error budget на merge queue p95
- [ ] Если eviction'ов > 1 в неделю -- пересмотреть auto-rebase стратегию
- [ ] Обновить runbook найденными шагами
- [ ] Решить, нужен ли ADR-update [ADR-0002](../04-adr/adr-0002-job-queue-postgres-vs-redis.md)

## Chaos drill для этого runbook

Раз в квартал. Drill не требует Multi-AZ, поэтому делаем dry-run на
staging (отработать команды и коммуникацию), затем боевой прогон на prod
в scheduled window:

- инъекция: SIGSTOP на background worker процесс
- ожидаем: алёрт за <= 10 мин, рестарт через шаг 2 поднимает worker, очередь
  догоняет за <= 5 мин после возобновления
