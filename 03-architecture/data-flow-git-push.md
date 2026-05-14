# Data flow -- `git push` через protected branch

**Версия:** 0.1
**Дата:** 2026-05-08

Сценарий: разработчик пушит в `feature/x`, открывает PR в `main`,
который защищён branch protection (требуются 2 апрува). После апрувов
PR ставится в merge queue и автоматически вмердживается.

Источник: [`data-flow-git-push.d2`](./data-flow-git-push.d2).
Рендер: `D2_LAYOUT=elk d2 data-flow-git-push.d2 data-flow-git-push.svg`.

![Data flow](./data-flow-git-push.svg)

Фазы на диаграмме:

- **Phase 1a -- TCP, аутентификация, spawn.** SSH-подключение через NLB,
  валидация ключа в Auth, spawn `receive-pack` под uid пользователя.
- **Phase 1b -- pack stream, хуки, ref-update.** Стрим пакета на EFS,
  `pre-receive` проверяет branch protection, атомарный CAS ref-update,
  `post-receive` пишет событие в outbox.
- **Phase 2 -- открытие PR через web.** Отдельная HTTPS-сессия через ALB,
  `INSERT pull_request (state=open)`, редирект на страницу PR.
- **Phase 3 -- апрувы и попадание в merge queue.** Два апрува от ревьюеров,
  проверка protection rules, `INSERT merge_queue`.
- **Phase 4 -- обработка merge queue.** Worker'ы опрашивают очередь каждые
  5 с. На каждый тик возможны два исхода (`ok` / `conflict`), показанные как
  alt-ветки с общим prologue (`pop row` + `rebase`).
  - **Ok (happy path):** `pop row` (`SELECT ... FOR UPDATE SKIP LOCKED`,
    минимальный `position`) -> `rebase feature/x на main HEAD` в рабочей
    копии на EFS -> атомарный CAS `refs/heads/main` -> `INSERT outbox`
    события `pr.merged` в той же транзакции, что и обновление `PR.state`.
  - **Conflict:** PR выгоняется из очереди (`pr.eviction` в outbox), автор
    получает уведомление и должен сделать локальный rebase вручную.
- **Phase 5 -- outbound события.** Outbox worker читает недоставленные
  события, шлёт webhooks и email через SES, помечает `delivered_at`.

## Что фиксирует эта диаграмма

1. **Git smart-protocol -- только по SSH.** Git-over-HTTPS политикой запрещён
   (см. NFR §6); ALB не маршрутизирует `/repo/*.git/...`. Поэтому push/fetch/
   clone идут исключительно через NLB->SSH-сервер; HTTPS остаётся для web UI и
   REST API.
2. **`pre-receive` синхронен с `git push`** -- это место, где работает
   политика branch protection и где появляется задержка в бюджете NFR §2.2
   (`pre-receive hook latency budget < 500 мс`).
3. **Ref-update -- атомарный** на уровне файловой системы (`compare-and-swap`
   через rename + fsync). Это нерасширяемый инвариант git'а; его ломать
   нельзя ни при каких оптимизациях.
4. **PR создаётся отдельной HTTP-сессией** -- push сам по себе не открывает
   PR (как и в Forgejo). Связь push'а с PR -- через ссылку "откройте PR
   по адресу..." в ответе receive-pack.
5. **Merge Queue -- pull-модель** через `SELECT FOR UPDATE SKIP LOCKED`,
   что даёт honest fairness и без специальной координации между worker'ами.
   См. [ADR-0002](../04-adr/adr-0002-job-queue-postgres-vs-redis.md).

## Failure paths

| Точка отказа                  | Поведение                                                                  |
| ----------------------------- | -------------------------------------------------------------------------- |
| SSH soft-fail (auth)          | NLB пропустил, SSH server отказал -> разработчик видит `Permission denied` |
| EFS NFS stall                 | timeout 600 (см. NFR), git клиент даст `Connection reset`; retry-able      |
| Pre-receive hook DB-timeout   | hook возвращает "temporarily unavailable"; push отклонён, retry-able       |
| Worker crash после ref-update | `merge_queue` row осталась, другой worker подхватит после lock TTL         |
| Webhook target down           | retry в outbox с backoff; через 24ч -> DLQ + алерт                         |

## Метрики, которые этот flow генерирует

- `granite_push_total{result="ok|denied|error"}` -- counter
- `granite_push_duration_seconds{phase="auth|pack|hook|ref-update"}` -- histogram
- `granite_merge_queue_depth{base_branch}` -- gauge
- `granite_merge_queue_wait_seconds` -- histogram (от enqueue до старта обработки)
- `granite_outbox_age_seconds` -- gauge (max age недоставленного события)
