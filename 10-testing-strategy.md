# Quality gates и стратегия тестирования

**Версия:** 0.1
**Дата:** 2026-05-13
**Автор:** Марат Фаттахов
**Статус:** Approved

---

## 1. Принципы

- **Пирамида тестов с акцентом на integration:** в VCS бизнес-ценность создают
  взаимодействия (git smart-protocol + RDS + EFS + hook'и), а не отдельные
  функции. Unit'ы дешёвые и быстрые, но integration ловит больше реальных
  багов.
- **Каждый quality gate блокирует продвижение артефакта** на следующую
  стадию; нет "passed with warnings".
- **Тесты -- источник правды для SLO**: pre-release load test проверяет
  именно те цифры, что зафиксированы в [01-nfr.md](./01-nfr.md) и
  [06-slo-sli.md](./06-slo-sli.md).
- **Forward-compatible migrations проверяются автоматически**: shadow-run
  старого кода против новой схемы и наоборот.

## 2. Пирамида тестов

| Уровень     | Что покрывает                                                              | Tool                               | Время / запуск  | Где                                                                                      |
| ----------- | -------------------------------------------------------------------------- | ---------------------------------- | --------------- | ---------------------------------------------------------------------------------------- |
| Unit        | Бизнес-логика, парсинг payload'ов, авторизация, ref-update locking algo    | `go test`                          | < 30 с на пакет | CI-раннер                                                                                |
| Integration | `granite` + RDS + EFS на dockerized стеке, реальный git-протокол через SSH | `go test -tags=integration`        | ~5 мин на job   | CI-раннер (docker-compose)                                                               |
| E2E (smoke) | Полный flow `push -> hook -> branch protection -> merge queue -> webhook`  | `bats` против реальных endpoint'ов | ~10 мин на job  | **staging** (post-merge + pre-release) + post-deploy prod                                |
| Soak / load | NFR-числа (HTTP 10 RPS, SSH 25 RPS, CI burst 50 conn) \* 2 ч               | `k6` + custom git scenarios        | 2 ч на запуск   | **prod**: pre-launch + квартальный в off-hours окне                                      |
| Chaos       | EFS saturation, RDS failover, AZ kill -- по runbook'у                      | `chaos-mesh` или `aws-fis`         | 30 мин на drill | **prod** (RDS failover / AZ kill требуют Multi-AZ); merge-queue-stuck dry-run -- staging |

### 2.1 Unit (PR-gate)

Обязательное coverage **>= 70%** на пакеты:

- `internal/auth` -- permission resolver, branch protection
- `internal/git/refs` -- ref-update + lock + ref_log
- `internal/hooks` -- pre-receive stages 1-3 (mock'и для зависимостей)
- `internal/mergequeue` -- FIFO + dedup + conflict-eviction state machine
- `internal/webhook` -- retry / backoff / DLQ logic

Coverage на пакеты UI / тонкие handlers -- не обязателен (там покрытие
через integration).

### 2.2 Integration (PR-gate)

Поднимается dockerized стек:

- granite-binary (текущий PR)
- postgres:18 с применёнными миграциями
- localstack (S3) для archive-flow
- mock SSH client (`golang.org/x/crypto/ssh`) для git-операций

Покрытие:

- Push happy-path -- ref-update, hook fires, outbox event записан
- Push с branch protection -- reject с понятным сообщением
- Force-push при protected branch -- reject + audit log
- Push -> merge queue -- end-to-end, до post-receive webhook
- Concurrent push в один ref -- сериализация, оба либо успели, либо
  один из них получил `non-fast-forward`
- `git clone` 200 МБ репо -- pack корректен, checkout идентичный
- Migration up -> код пишет -> migration down -> код всё ещё работает
  (forward-compat smoke)

### 2.3 E2E (pipeline на staging + post-deploy smoke)

Сценарии в `bats` гоняются против **реального staging-окружения**
(описание -- [08-rollout-strategy.md §2](./08-rollout-strategy.md)), а не
docker-compose в CI-раннере. Это даёт честную проверку networking
(ALB / SSH NLB / EFS mount targets, реальная AMI) до выката на prod.

Запуски:

- **Post-merge в `main`** -- pipeline деплоит билд на staging,
  гоняет 5 сценариев. Зелёный e2e -- условие pre-release gate (§3.2).
- **Post-deploy на prod** -- те же 5 сценариев smoke'ом после instance
  refresh.

На PR e2e не гоняем, чтобы не сериализовать PR'ы через единственное
staging-окружение: integration на dockerized стеке покрывает основную
часть рисков, а полный e2e срабатывает сразу после merge.

Список сценариев:

1. New user signs up -> SSH key -> `git push` -> PR -> review -> approve -> merge
2. Force-push в protected branch -- отклонён
3. Merge queue: 3 PR одновременно ready -- порядок FIFO, eviction конфликта
4. Webhook delivery: external server отвечает 500 -> retry до DLQ
5. RDS failover during push: client retry, ref-update успешен

### 2.4 Soak / load -- на prod, не на staging

**Почему не staging:** sizing staging (1 EC2 t3.large, RDS db.t4g.small,
EFS One Zone) != prod (3 c6i.2xlarge, RDS r6gd.large Multi-AZ, EFS
Regional). Цифры p99 на staging не переносятся в SLO prod, тест становится
"проверкой что k6 запустился", а не валидацией NFR.

**Когда запускаем:**

- **Pre-launch на prod** -- до публичного доступа (фаза "старт",
  до cut-to-team), полный 2-часовой прогон.
- **Квартально на prod** -- в off-hours окне (02:00-06:00 UTC, низкий
  трафик), с rate-limit fallback на синтетику если ошибки растут.
- **Continuous synthetic** -- 1 RPS push / clone из отдельного VPC, 24/7,
  baseline для regression detection.

**Сценарий:**

- 10 HTTP RPS sustained \* 2 ч -- проверка memory-leak'ов, RDS connection
  pool stability
- 25 SSH RPS sustained \* 2 ч с CI-burst pattern (50 conn в окне 30 с
  каждые 15 мин) -- проверка EFS BurstCredit drain, EFS PercentIOLimit
- Mix push (100 КБ) + clone (200 МБ) -- проверка fairness, нет одного
  типа операции, забивающего всё

**Принимается**, если в окне теста:

- p99 push < 3 с (NFR §2.2.2)
- p99 clone 200 МБ < 30 с (NFR §2.2.5)
- HTTP 5xx rate < 0,1%
- Нет growth RSS / FD / goroutines на инстансе
- RDS connections used < 70% max

### 2.5 Chaos drills (calendar-driven)

Drill'ы требуют prod-конфигурации (Multi-AZ RDS, 3-AZ ASG), на staging
архитектурно невозможны. Прогоняем на prod в scheduled windows с on-call
ready и pre-announce'ом.

- Q1, Q3 -- EFS throughput saturation на prod (по runbook'у `runbook-efs-throughput-saturation.md`)
- Q1, Q3 -- RDS failover на prod Multi-AZ DB Cluster (по `runbook-rds-failover.md`)
- Q2, Q4 -- ALB target unhealthy / AZ kill на prod 3-AZ ASG

**Dry-run на staging** допустим для runbook'ов, не зависящих от Multi-AZ
(merge-queue-stuck, generic ops sequences) -- отрабатываем команды и
коммуникацию, не сам failover.

Каждый drill -- запись в `chaos-log.md` с timeline и пройденными
ожиданиями: alert fired в N минут, runbook сработал, error budget не
прожжён.

---

## 3. Quality gates

Три гейта, каждый блокирует продвижение артефакта. Bypass только с
письменным разрешением (`OWNERS` файл, формат "временный bypass до даты X").

### 3.1 PR gate (блокирует merge в `main`)

| Проверка                      | Tool                              | Пороговое значение                 |
| ----------------------------- | --------------------------------- | ---------------------------------- |
| Unit + integration зелёные    | `go test`                         | 100% pass                          |
| Coverage на критичных пакетах | `go test -cover`                  | >= 70%                             |
| Линтер                        | `golangci-lint run`               | 0 issues уровня error              |
| Static analysis               | `staticcheck`, `gosec`            | 0 high / medium severity           |
| Vulnerability scan            | `govulncheck`                     | 0 high severity                    |
| Migration forward-compat      | `migrate-shadow-run.sh`           | старый код работает с новой схемой |
| Diff size                     | -                                 | warning > 500 LOC, не блокирует    |
| Branch protection             | требует 1 approval, no force-push | enforced на server-side            |

### 3.2 Pre-release gate (блокирует deploy на prod)

| Проверка                          | Tool                            | Пороговое значение                                     |
| --------------------------------- | ------------------------------- | ------------------------------------------------------ |
| Все PR gate проверки              | -                               | passed на target commit                                |
| E2E smoke на staging              | bats против staging endpoint'ов | 5/5 сценариев (запускается post-merge, §2.3)           |
| Load test 2 ч                     | k6 на prod (off-hours)          | p99 push / clone в SLO (§2.4); pre-launch + квартально |
| Chaos drill последний раз пройден | `chaos-log.md`                  | не старше 1 квартала, на prod (см. §2.5)               |
| Migration plan reviewed           | manual checklist                | подписан SRE on-call                                   |
| Rollback plan документирован      | в release notes                 | для каждой миграции                                    |
| Release notes                     | CHANGELOG.md обновлён           | -                                                      |

### 3.3 Post-deploy gate (триггер авто-rollback)

Окно 15 мин после instance refresh (см.
[08-rollout-strategy.md §6](./08-rollout-strategy.md)):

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

Если **любая** метрика нарушена -- `aws autoscaling start-instance-refresh`
с предыдущим AMI, без подтверждения человека.

---

## 4. Test data и окружения

- **Unit / integration:** synthetic fixtures, генерируются в `testdata/`
- **E2E:** seed.sh скрипт поднимает 3 user'а, 5 репо, 10 PR'ов, известный
  набор SSH-ключей
- **Soak / load:** anonymized snapshot из prod (раз в квартал, redact PII
  через `pg_dump` + custom filter) на staging
- **Chaos:** играем на staging-clone'е prod-конфигурации, не на prod

---

## 5. Observability в тестах

Каждый интеграционный / E2E тест экспортирует:

- Trace (через OpenTelemetry) -- видно, какой запрос упал
- Логи granite -- сохраняются как artifact в CI
- Метрики Prometheus -- сравниваем с baseline предыдущего release-билда
  (regression detection вне SLA, но в release notes)

---

## 6. Что осознанно НЕ покрыто

- **Mutation testing** -- избыточно для текущей зрелости проекта, добавим
  позднее по требованию
- **Property-based testing** для git-внутренностей -- кода git'а не пишем,
  используем `git` бинарь как референс
- **Fuzz** на handler'ы -- ограниченная польза (доступ только из VPN), а
  govulncheck покрывает supply chain
- **UI visual regression** -- web UI -- server-rendered HTML, хватит
  ручного тестирования при изменениях шаблонов

---

## 7. Открытые вопросы (backlog)

Эти пункты сознательно остаются открытыми на финальной защите -- закрываются
в первом квартале после прод-выката, ответственный -- SRE on-call lead.

- [ ] **BL-1.** Где хранить anonymized snapshot prod-данных (S3 IA + KMS?)
- [ ] **BL-2.** Abort criteria для квартального load test'а на prod (§2.4
      говорит про fallback на синтетику "если ошибки растут" -- нужен
      конкретный порог по 5xx / p99, при котором on-call останавливает прогон).
      Драфт-цифры на обсуждение: 5xx > 2% за 1 мин **или** push p99 > 6 с
      за 5 мин -> abort и откат на синтетику; финализируем после первого
      реального прогона
- [ ] **BL-3.** Нужен ли отдельный canary deploy на 1 instance перед instance
      refresh
- [ ] Где предел integration vs e2e -- сейчас граница "real SSH" vs "mock"
