# Runbook: RDS Multi-AZ DB Cluster failover

**Severity:** P1
**Алёрт:** `RDS_failover` (CloudWatch event `failover started` или
`ReplicaLag > 60s` хотя бы на одной из 2 reader-реплик за 3 минуты)
**Защищает SLO:** HTTP API availability 99,9%, Git smart-protocol availability
**Owner:** SRE on-call

---

> **Топология.** granite использует **Multi-AZ DB Cluster** (1 writer + 2 reader
> replicas в 3 AZ, синхронный кворум 2/3 на commit, см. NFR §3.2 / ADR-0002),
> а не классический Multi-AZ Single-Instance с одним standby. Дальше по тексту
> "reader" / "replica" -- это одна из двух читающих реплик кластера, "primary" /
> "writer" -- текущий writer endpoint. Failover -- это промоушен одной из
> reader-реплик в новый writer; вторая reader продолжает обслуживать читающий
> трафик.

## Симптом

В CloudWatch event RDS: `RDS-EVENT-0073` (failover started) или одна из reader-
реплик отстаёт от writer'а > 60 с. На пользовательской стороне:

- HTTP 5xx spike в течение 30-120 с (окно failover'а)
- `granite_db_connections` -> 0 на пике
- `granite_db_query_errors_total{type="connection_lost"}` > 0

## Почему это P1

Failover Multi-AZ DB Cluster -- это промоушен одной из reader-реплик в новый
writer; AWS публикует ~35 с downtime на writer endpoint (read endpoint не
обрывается, обслуживается второй репликой). В этом окне все write-запросы
обрываются. Если приложение не handle'ит это (open connections, in-flight
transactions), мы теряем in-flight push'и и PR-операции.

## Диагностика (3 минуты)

```bash
# 1. Что говорит RDS Events
aws rds describe-events --source-identifier $RDS_INSTANCE \
  --source-type db-instance --duration 60

# 2. Сейчас primary где
aws rds describe-db-instances --db-instance-identifier $RDS_INSTANCE \
  --query 'DBInstances[0].AvailabilityZone'

# 3. App-side error rate
# Prometheus: rate(granite_db_query_errors_total[1m])
# CloudWatch logs: "connection lost"

# 4. Очередь jobs накопилась?
psql -c "SELECT count(*) FROM jobs WHERE attempts > 0;"
```

## Mitigation

### Сценарий 1 -- failover был автоматический и завершён успешно

Это нормальный режим. Действия:

1. Проверить, что app переподключился к новому primary:

   ```bash
   psql -c "SELECT inet_server_addr();"
   # Должен показать новый IP, отличающийся от того, что был
   ```

2. Проверить, что в `jobs` нет "застрявших" записей с `locked_by`,
   указывающим на оборванный коннект к старому writer'у:

   ```sql
   UPDATE jobs SET locked_until = NULL, locked_by = NULL
   WHERE locked_until > now() AND locked_until < (now() + interval '15 minutes');
   ```

3. Проверить, что pre-receive hooks не отвергли push'и из-за DB error;
   если есть `granite_pre_receive_db_error_total` > 0 -- оповестить разработчиков
   pushed retry'нуть.

### Сценарий 2 -- одна из reader-реплик отстаёт (replica lag растёт)

Это плохо: при кворуме 2/3 потеря одной реплики ещё переживается (writer
коммитит по второй), но если отстают **обе** -- writer начинает блокировать
commit'ы из-за `synchronous_commit = remote_apply` и
`synchronous_standby_names = ANY 1 (...)`. Auto-failover в такой ситуации
не сработает чисто, потому что промоутить нечего.

`ReplicaLag` в Multi-AZ DB Cluster публикуется per-replica -- проверяем обе:

```bash
# текущий лаг по обеим reader-репликам
for r in $RDS_READER_1 $RDS_READER_2; do
  aws cloudwatch get-metric-statistics --namespace AWS/RDS \
    --metric-name ReplicaLag --dimensions Name=DBInstanceIdentifier,Value=$r \
    --start-time $(date -u -d '10 min ago' +%FT%TZ) \
    --end-time $(date -u +%FT%TZ) --period 60 --statistics Maximum
done
```

Если хотя бы одна реплика lag > 5 минут и растёт:

1. Проверить, не захлёбывается ли primary в WAL: `pg_stat_wal`
2. Уменьшить write-нагрузку:
   - выключить autovacuum на больших таблицах временно
   - оповестить команду остановить bulk-импорты
3. Эскалация в AWS Support (Multi-AZ replica lag > 5 мин -- это инцидент)

### Сценарий 3 -- алёрт ложный (replica lag spike, но восстановился)

Это бывает после burst write. Просто проверить:

```bash
# короткий spike, потом восстановилось
# CloudWatch ReplicaLag: пик > 60 с, потом 0 в течение 5 мин
```

Закрыть алёрт; если повторится дважды за неделю -- рассмотреть тюнинг
`max_wal_size` и проверку CPU на primary.

### Manual failover (только если нужно срочно)

```bash
aws rds reboot-db-instance --db-instance-identifier $RDS_INSTANCE --force-failover
```

> **Внимание:** это вызывает 30-120 с downtime. Использовать только для
> chaos-drill'а или если primary сильно деградировал.

## Что делает приложение

granite сконфигурирован на:

- pgx connection pool с `MaxConnLifetime=30m` и `HealthCheckPeriod=30s`
- retry policy для transient errors (codes `08xxx`) -- 3 попытки с
  exponential backoff
- prepared statements re-prepared автоматически после reconnect

Если эти параметры не работают, см. issue в репе granite.

## Эскалация

- DBA / Backend lead если в течение 30 мин не восстановилось
- AWS Support -- серьёзность Production-down

## Post-incident checklist

- [ ] Записать timeline в `chaos-log.md`
- [ ] Проверить, прожжен ли error budget (HTTP availability)
- [ ] Если failover был неконтролируемым -- постмортем в течение 24 ч
- [ ] Проверить idempotency: не было ли двойных push событий из-за retry'я
- [ ] Если jobs застряли -- verify, что recovery скрипт всё разлокировал

## Chaos drill

Раз в квартал на **prod** (Multi-AZ DB Cluster -- staging Single-AZ
архитектурно не воспроизводит failover), в scheduled window с pre-announce
и on-call ready:

- инъекция: `aws rds reboot-db-instance --force-failover`
- ожидаем: app возобновляет работу за <= 120 с, queue lag < 5 мин,
  потеря committed bookings = 0 (это требование RPO=0 из NFR §3.2)
