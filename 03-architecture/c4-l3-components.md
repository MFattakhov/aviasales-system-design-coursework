# C4 L3 -- Components (внутри granite Go-бинаря)

**Версия:** 0.1
**Дата:** 2026-05-08

Внутренние модули единого Go-процесса. Один и тот же бинарь на всех инстансах
ASG; режим работы выбирается флагом (`--role=web|worker|all`). На старте
deploy'им только `--role=all` (по 1 процессу на инстанс).

Источник: [`c4-l3-components.d2`](./c4-l3-components.d2).
Рендер: `D2_LAYOUT=elk d2 c4-l3-components.d2 c4-l3-components.svg`
(ELK даёт более чистую разводку для плотных графов).

![C4 L3 Components](./c4-l3-components.svg)

## Компоненты

Группировка совпадает с namespace'ами на диаграмме: **Ingress** -- точки входа,
**Domain services** -- бизнес-логика, **Plumbing** -- инфраструктурные
адаптеры и фон-процессы.

### Ingress

| Компонент   | Ответственность                                              | Внешние зависимости |
| ----------- | ------------------------------------------------------------ | ------------------- |
| HTTP Server | Routing, middleware (auth, csrf, ratelimit), templ-render    | -                   |
| SSH Server  | Принять SSH, валидировать ключ, запустить `git-receive-pack` | -                   |

### Domain services

| Компонент          | Ответственность                                      | Внешние зависимости     |
| ------------------ | ---------------------------------------------------- | ----------------------- |
| Auth Service       | password / SSH key / session / 2FA / OAuth (позднее) | RDS                     |
| Repository Service | repo lifecycle, refs cache, permissions check        | RDS, Storage Adapter    |
| Git Smart Protocol | upload-pack (clone/fetch), receive-pack (push)       | Storage Adapter, Hooks  |
| Hooks Engine       | pre/post-receive: branch protection, event emit      | RDS, PR Service         |
| PR Service         | PR state machine, comments, reviews                  | RDS                     |
| Merge Queue        | per-base FIFO, auto-rebase, conflict-eviction        | RDS, Git Smart Protocol |

### Plumbing

| Компонент          | Ответственность                                    | Внешние зависимости      |
| ------------------ | -------------------------------------------------- | ------------------------ |
| Job Queue Client   | enqueue/dequeue в Postgres-as-queue (см. ADR-0002) | RDS                      |
| Background Worker  | polls jobs, выполняет webhook/email/gc             | RDS, SES, HTTP           |
| Webhook Dispatcher | сериализация события, retry, DLQ                   | RDS (outbox), HTTP       |
| Audit Logger       | append-only event sink                             | RDS                      |
| Storage Adapter    | EFS path layout: `/repos/{shard}/{org}/{repo}.git` | EFS                      |
| Metrics / Logger   | Prometheus `/metrics`, structured JSON в slog      | CloudWatch (через agent) |

## Принципиальные решения этого уровня

- **`git-receive-pack` запускается напрямую внутри Go-процесса**, не fork'ом
  на shell -- упрощает per-request observability и rate-limit (контролируем,
  сколько одновременно pack'ов CPU крутят)
- **Pre-receive hook исполняется in-process** (Go-функция), не shell-скриптом
  на диске. Это даёт ~10x быстрее, чем у Forgejo, ценой жесткой связности
  hook'ов с релизом бинаря
- **Мерж-кью читает Postgres каждые 5 секунд** (см. ADR-0002), позднее --
  в Redis Streams, когда станет узким местом
- **`templ` компилируется в Go-код** на этапе сборки -- никаких I/O для
  template-рендера в проде, что важно для p99
- **Нет внутренней RPC-сетки** -- все компоненты вызываются как Go-функции;
  любой компонент может быть вынесен в отдельный сервис позднее, но на старте
  этого не требуется

## Что выделено в худой контракт ради будущего разделения

Эти зависимости описаны как Go-интерфейсы (порты), чтобы при необходимости
вынести компонент в отдельный процесс не пришлось переписывать вызывающий код:

- `auth.Authenticator` -- мог бы стать выделенным auth-сервисом
- `mergequeue.Queue` -- мог бы стать отдельным процессом, например, при росте
  объёма очереди > 1k jobs/мин
- `webhook.Dispatcher` -- стандартный кандидат на вынесение в worker pool
