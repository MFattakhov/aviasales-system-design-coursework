# Runbook: EFS throughput saturation

**Severity:** P1
**Алёрт:** `EFS_throughput_saturation` (`PercentIOLimit > 80% for 5m`)
**Защищает SLO:** Git smart-protocol latency, push p99 < 3 с
**Owner:** SRE on-call

---

## Симптом

"granite стал медленным": `git push` зависает на 10-60 с, `git clone` -- на минуты.
В метриках:

- `granite_push_duration_seconds` p99 > 5 c
- `granite_clone_duration_seconds` p99 > 60 с
- EFS CloudWatch: `PercentIOLimit > 80%`, `BurstCreditBalance` падает

## Почему это P1

EFS -- единая точка для всех git-операций (push, fetch, clone). Saturation
ломает SLO для push и clone сразу, что блокирует разработку всем 150 dev.

## Диагностика (5 минут)

```bash
# 1. Подтвердить EFS bottleneck
aws cloudwatch get-metric-statistics \
  --namespace AWS/EFS --metric-name PercentIOLimit \
  --dimensions Name=FileSystemId,Value=$EFS_ID \
  --start-time $(date -u -d '15 min ago' +%FT%TZ) \
  --end-time $(date -u +%FT%TZ) --period 60 --statistics Maximum

# 2. Проверить BurstCreditBalance
aws cloudwatch get-metric-statistics \
  --namespace AWS/EFS --metric-name BurstCreditBalance \
  --dimensions Name=FileSystemId,Value=$EFS_ID \
  --start-time $(date -u -d '1 hour ago' +%FT%TZ) \
  --end-time $(date -u +%FT%TZ) --period 60 --statistics Average

# 3. Кто грузит EFS -- идентифицировать репо/пользователя
# По логам приложения:
# `slog source=git-receive-pack` отсортировать по duration desc за последние 15 мин

# 4. Активные pack-build процессы
# на каждом инстансе:
ssh app-aza "ps -ef | grep -E 'git-(upload|receive)-pack' | wc -l"
```

## Mitigation

### Шаг 1 -- определить тип saturation

| Сценарий                         | Сигнал                                                                  | Действие                           |
| -------------------------------- | ----------------------------------------------------------------------- | ---------------------------------- |
| CI burst (50 fetch разом)        | rate handshake spike + repo concentration > 80% (из app-логов, шаг 3)   | rate-limit на CI fetch (см. шаг 3) |
| Один тяжёлый клиент              | One repo / user dominates request log (app-логи `git-(upload\|receive)-pack`) | временно остановить (шаг 2)  |
| Постоянный рост базовой нагрузки | BurstCreditBalance тренд вниз > сутки (CloudWatch)                      | переход на Provisioned Throughput  |
| `git gc` worker зашёл в zilch    | gc job в `jobs` таблице active > 10 минут                               | kill worker (шаг 4)                |

> **Пояснение про "repo concentration".** CloudWatch у EFS отдаёт метрики
> только filesystem-wide (`PercentIOLimit`, `TotalIOBytes`, `BurstCreditBalance`)
> -- per-repo breakdown EFS-сервис не публикует. Distribution по репозиториям
> и пользователям берём из app-логов `granite` (поля `repo_id`, `user_id`,
> `op`, `duration_ms`) -- см. шаг 3 диагностики выше: топ-N репо по сумме
> `duration_ms` за последние 15 минут; если один репо набрал > 80% времени --
> это и есть "concentration".

### Шаг 2 -- отключить тяжёлого клиента (если виден)

> Только после согласования с командой пользователя.

```bash
# Найти fingerprint его SSH key:
psql -c "SELECT fingerprint FROM ssh_keys WHERE user_id=$USER_ID;"
# Временно деактивировать:
psql -c "UPDATE ssh_keys SET active=false WHERE user_id=$USER_ID;"
# В Slack #granite-alerts: "Временно блокирую <user> до выяснения причин"
```

### Шаг 3 -- включить rate-limit на handshake

Через feature-flag на уровне приложения:

```bash
# Поднять rate-limit на 5 SSH handshake/сек на одного клиента
aws ssm put-parameter --name /granite/rate_limit_ssh_handshake_per_ip --value "5" --overwrite
# rolling restart ASG:
aws autoscaling start-instance-refresh --auto-scaling-group-name granite-asg
```

### Шаг 4 -- перевести EFS в Provisioned Throughput

Если BurstCreditBalance падает > часа подряд:

```bash
aws efs update-file-system --file-system-id $EFS_ID \
  --throughput-mode provisioned \
  --provisioned-throughput-in-mibps 100
```

> **Стоимость:** ~$60/мес на 100 MiB/s. Это операционное изменение, оповестить
> финансы / руководителя проекта.

### Эскалация

Если за 30 минут не легче и push-метрика остаётся >5 с p99:

- эскалация в #granite-leadership
- развёртывание escape-hatch на EBS (см. ADR-0001) -- это > 4 часа работы,
  считаем как plan B

## Post-incident checklist

- [ ] Создать ticket в трекер инцидентов
- [ ] Записать timeline в `chaos-log.md`
- [ ] Если burst > 2 раза в неделю -- пересмотреть [02-capacity-planning.md](../02-capacity-planning.md) §9 trigger "BurstCreditBalance < 25%"
- [ ] Обновить runbook'и шероховатостями, найденными во время инцидента
- [ ] Проверить, не сожгли ли error budget (см. [06-slo-sli.md](../06-slo-sli.md))
- [ ] Решить, нужен ли ADR-update для [ADR-0001](../04-adr/adr-0001-repo-storage-efs-vs-ebs.md)

## Связанный chaos experiment

Этот runbook должен раз в квартал тестироваться через chaos-эксперимент по
шаблону `chaos-exp.md`:

- инъекция: параллельный `dd if=/dev/zero of=/repos/_chaos bs=1M count=10000`
  на одном инстансе
- ожидаем: алёрт сработал <= 5 мин, runbook прошёл по шагам без сюрпризов
