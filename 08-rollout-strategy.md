# Стратегия выката

**Версия:** 0.1
**Дата:** 2026-05-08
**Статус:** Approved

---

## 1. Принципы

- **Один источник правды для деплоя:** Terraform для инфры + GitHub Actions
  pipeline для бинаря. Никаких ручных `aws cli` команд в проде.
- **Rolling update через ASG:** новые AMI поднимаются по одному, ALB drain'ит
  старые после health-check pass у новых.
- **Schema migrations и code deploys независимы**: миграция должна работать
  и на старом, и на новом коде (forward-compatible). См. §4.
- **Каждый выкат имеет однозначные критерии отката**, измеримые через 15 мин
  после первой партии. См. §6.

## 2. Окружения

| Окружение | Назначение                                            | Размер                                                 |
| --------- | ----------------------------------------------------- | ------------------------------------------------------ |
| dev       | Локальная разработка через docker-compose (как ДЗ-10) | 1 контейнер                                            |
| staging   | AWS-clone, осознанно сниженная надёжность (1 AZ)      | 1 EC2 + db.t4g.small Single-AZ + EFS One Zone          |
| prod      | Целевая стартовая конфигурация                        | 3 EC2 + RDS Multi-AZ DB Cluster (1W+2R) + EFS Regional |

**Staging-окружение -- детально:**

- **1 AZ:** ASG min=1, без Multi-AZ. AZ-loss на staging ожидаем и не алертит P1.
- **RDS Single-AZ** `db.t4g.small`: без synchronous replica, RPO у staging
  не SLO'шный.
- **EFS One Zone:** ~50% дешевле Regional, durability ниже. Для staging
  достаточно, т.к. данные восстановимы из weekly refresh (ниже).
- **Без ALB redundancy:** 1 target group, 1 instance.

**Weekly refresh состояния:** субботний job `staging-refresh` (02:00 UTC)
переносит prod-состояние на staging:

1. `pg_dump` prod RDS -> PII redact (custom filter,
   [10-testing-strategy.md §4](./10-testing-strategy.md)) -> restore на staging
2. EFS Regional (prod) -> EFS One Zone (staging) через AWS DataSync,
   window ~30 мин на 1 ТБ
3. Webhook destinations в anonymized dump переписываются на staging-only,
   чтобы prod-системы случайно не получили доставку

Refresh даёт реалистичный объём для e2e-сценариев и migration smoke на
реальных AMI / networking, а не на mock'ах в CI-раннере.

**Что НЕ делаем на staging:** load test (sizing != prod, p99 не
переносится), RDS failover drill (Single-AZ), AZ kill (1 AZ). Эти
проводятся на prod -- pre-launch и/или scheduled windows с on-call ready,
см. [10-testing-strategy.md §2.4-2.5](./10-testing-strategy.md).

> Допустимо: dry-run runbook'ов, не зависящих от Multi-AZ (например,
> `runbook-merge-queue-stuck`) -- отрабатываем команды и коммуникацию.

## 3. Стратегия выката кода

### 3.1 На v0 (dogfood)

- Простое `systemd reload` на единственной ноде
- Время на выкат: <= 2 минуты, downtime <= 30 с
- Откат: deploy предыдущего бинаря из артефактов

### 3.2 На prod (после dogfood)

**Стандарт: rolling deploy через ASG instance refresh.**

Pipeline:

1. Build статический Go-бинарь, запекание в AMI (Packer)
2. Запустить test suite + e2e + load test (10 минут)
3. Запустить `aws autoscaling start-instance-refresh` с
   `MinHealthyPercentage=66` -- это сохраняет 2 из 3 инстансов рабочими
   на любом моменте refresh'а
4. ALB drain старого инстанса 60 с (см. NFR / capacity §2.2 deregistration delay)
5. Новый инстанс приходит, healthcheck `/api/healthz` пройден за 60 с
6. После 1-го инстанса -- пауза 15 минут, проверка success-критериев (§6)
7. Если ОК -- refresh оставшихся двух
8. Через 30 минут полного refresh'а -- final smoke test

**Время полного выката:** ~50 минут (включая два checkpoint'а)

### 3.3 Тяжёлые миграции: read-only maintenance window

Для операций, которые нельзя сделать forward-compatible миграцией под нагрузкой
(major Postgres version upgrade, перестройка индексов на больших таблицах,
смена параметров EFS, требующих unmount всех клиентов), используем
**announced read-only window** вместо отдельной инфраструктуры.

Шаги:

1. За 7 дней -- анонс в status page + email рассылка
2. Окно: будний вечер 20:00-23:00 (после рабочего дня основной части dev'ов)
3. T-0: включаем флаг `maintenance_readonly_enabled` (см. §7) -- pre-receive
   hook отбивает все push'и с понятной ошибкой, web UI показывает баннер,
   clone/fetch и чтение продолжают работать
4. Выполняем операцию (например, `pg_upgrade` через RDS major version upgrade
   или `REINDEX CONCURRENTLY` на больших таблицах)
5. Validation: smoke test, проверка критериев §6 на read-traffic
6. Снимаем флаг, объявляем окончание окна
7. Post-mortem утром следующего дня

**Время:** 1-3 часа фактической операции в окне 3 часа. Запас на rollback --
30 минут до конца окна.

**Rollback:** если операция не уложилась или validation failed -- откатываем
через стандартный механизм (instance refresh на предыдущий AMI / RDS snapshot
restore), снимаем read-only, постмортем.

## 4. Стратегия миграций БД

> Forward-compatible миграции: новый код работает со старой и новой схемой.

Шаблон:

| Шаг | Что делает                                       | На каком коде совместимо |
| --- | ------------------------------------------------ | ------------------------ |
| 1   | Add nullable column / new table                  | both old and new         |
| 2   | Deploy code, который пишет и в старое, и в новое | new code only            |
| 3   | Backfill старых данных                           | new code only            |
| 4   | Deploy code, который читает только из нового     | new code only            |
| 5   | Drop старого field/table                         | new code only            |

Каждый шаг -- отдельный PR.

### Что нельзя делать в одной миграции

- rename column (нужно add+backfill+drop)
- NOT NULL без default + backfill
- change type без shadow column

### Инструмент

`goose` (pressly/goose) с миграциями, вкомпиленными через `embed.FS` в бинарь.
**Запуск миграций -- отдельный CLI-режим бинаря (`granite migrate up` /
`granite migrate down` / `granite migrate status`)**, не автоматически на
старте. Это даёт возможность:

- запускать миграцию **до** деплоя кода (для add-column'ов)
- запускать миграцию **после** деплоя кода (для drop-column'ов)
- оператору иметь полный контроль через runbook

Почему goose, а не golang-migrate:

- **Go-миграции из коробки** -- сложные backfill'ы (batched UPDATE с
  progress-логом, idempotent re-runs) пишутся как обычный Go-код в той же
  транзакции, без отдельного pipeline для data-миграций
- **Один формат версии (`YYYYMMDDHHMMSS_name.sql`)**, нет двух файлов
  `up`/`down` -- секции в одном файле через `-- +goose Up` / `-- +goose Down`
- **`goose status`** -- человекочитаемый вывод применённых/pending миграций
  для runbook'а; у golang-migrate только текущая версия
- Лицензия MIT, активный maintenance, нет dirty-state issue, который у
  golang-migrate требует ручного `force`-фикса при падении посреди миграции

## 5. Стратегия миграций EFS

EFS-миграции (изменение mount opts, переключение throughput mode) -- это
**мутация state'ов**, которые не очевидно атомарны.

| Сценарий                                     | Стратегия                                         |
| -------------------------------------------- | ------------------------------------------------- |
| NFS opts change                              | Rolling unmount/remount по одному инстансу за раз |
| Throughput mode (Burst->Provisioned)         | Online-операция, без даунтайма                    |
| Provisioned throughput change                | Online                                            |
| Структурное изменение layout репо (sharding) | Не делаем на текущем масштабе; вынесено в §10     |

## 6. Критерии отката (rollback)

После каждого этапа выката проверяем:

| Метрика                                        | Threshold (rollback если)          |
| ---------------------------------------------- | ---------------------------------- |
| HTTP 5xx rate                                  | > 1% за 15 мин (vs baseline 0.05%) |
| `git push` failure rate                        | > 0,5% за 15 мин                   |
| `granite_push_duration_seconds` p99            | > 5 с (vs SLO 3 с)                 |
| `granite_clone_duration_seconds` p99           | > 4 мин (vs SLO 3 мин)             |
| RDS connections используется > max_connections | > 90%                              |
| EFS PercentIOLimit                             | > 90%                              |
| Errors в app logs "panic", "fatal"             | > 0 в течение 5 мин                |
| Любой P1 alert                                 | trigger immediate rollback         |

Если **любая** из метрик нарушена -- rollback **автоматический** через
pipeline (instance refresh с предыдущим AMI).

### Авто-rollback не покрывает

- Логические бажные миграции (новый код пишет невалидные данные, но не падает)
  -> детектируется только pull-метриками бизнеса; решение -- manual rollback
  по команде дежурного
- Регрессии в edge-cases, которые не ловятся 15-минутным окном ->
  накапливаемые баги попадают в weekly retro

## 7. Feature flags

Использовать SSM Parameter Store с in-process polling каждые 30 с. Каждая
рискованная фича выкатывается под флагом `off` по умолчанию, включается
после deploy'а отдельным PR-ом.

Флаги, которые мы планируем на старте:

- `mergequeue_auto_rebase_enabled` -- позволит откатить mq в режим manual rebase
- `pre_receive_branch_protection_enabled` -- защита веток (можно временно ослабить)
- `webhook_dlq_alert_enabled` -- алёрт на DLQ (вкл. после стабилизации)
- `ssh_handshake_rate_limit` -- динамический лимит (см. EFS runbook)
- `maintenance_readonly_enabled` -- глобальный read-only режим на время тяжёлых
  миграций (см. §3.3); pre-receive hook отбивает push, web UI показывает баннер

## 8. Dogfood plan для cutover в prod

| Срок      | Действие                                                                |
| --------- | ----------------------------------------------------------------------- |
| Неделя -2 | Деплой prod-сборки на staging, перенос реальных репо команды на staging |
| Неделя -1 | Команда работает с staging вместо production GitHub                     |
| Неделя 0  | Cutover prod: rolling deploy на пустой prod (§3.2), затем миграция репо |
| Неделя +1 | Все 150 dev мигрируют по 30 в день; SRE на дежурстве 24/7               |
| Неделя +2 | Стабилизация, baseline'ы метрик, первый chaos-drill                     |

## 9. Versioning артефактов

- Бинарь: `granite-vX.Y.Z-{commit_sha}` (semver + git sha для traceability)
- AMI: `granite-{X.Y.Z}-{date}` с retention 5 последних
- Миграции: `YYYYMMDDHHMMSS_description.sql` (goose timestamp-формат, sort -n)
- Image build SBOM (cyclonedx) -- добавляем позднее, по требованию compliance

## 10. Открытые вопросы

- [ ] Автооткат при провале success-критериев первого инстанса (§6) -- или
      ручное решение on-call? Сейчас runbook'ом, при росте частоты релизов
      имеет смысл автоматизировать abort instance-refresh
- [ ] Политика ротации файлов миграций: при накоплении >500 файлов (через
      ~2 года) squash applied-миграций в baseline-снапшот или оставляем
      полную историю
