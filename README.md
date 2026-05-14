# granite -- финальный проект "Системный дизайн"

**Автор:** Марат Фаттахов
**Курс:** Системный дизайн для разработчиков (OTUS)
**Дата старта:** 2026-05-08

---

## Точка входа

[**00-design-doc.md**](./00-design-doc.md) -- единый дизайн-док по шаблону
курса (Background / Goals / Non-Goals / Design / Alternatives / Risks).
Остальные файлы -- детализация по разделам design doc'а.

## Что это

Distributed VCS в духе Forgejo/GitLab: один Go-бинарь, который объединяет
HTTP, embedded SSH, git smart-protocol, PR/review/merge-queue,
server-rendered HTML (templ + HTMX) и Postgres-backed job queue.
Развёртывается на AWS (eu-central-1, 3 AZ) ASG-ом за ALB+NLB, с RDS Multi-AZ
DB Cluster (кворум 2/3), EFS Regional, S3 для LFS.

Основа архитектурных решений -- [`00-design-doc.md`](./00-design-doc.md);
NFR и Capacity ([`01-nfr.md`](./01-nfr.md), [`02-capacity-planning.md`](./02-capacity-planning.md))
задают количественный baseline, от которого выбираются конкретные инстансы и параметры.

## Структура документов

| #   | Документ                                              | Назначение                                          | Статус   |
| --- | ----------------------------------------------------- | --------------------------------------------------- | -------- |
| 00  | [Design Doc](./00-design-doc.md)                      | **точка входа**: шаблон курса + ссылки на детали    | approved |
| 01  | [NFR](./01-nfr.md)                                    | требования + back-of-envelope                       | approved |
| 02  | [Capacity Planning](./02-capacity-planning.md)        | расчёт ресурсов из NFR                              | approved |
| 03  | [Архитектура (C4)](./03-architecture/README.md)       | L1/L2/L3 + sequence diagrams                        | approved |
| 04  | [ADR](./04-adr/)                                      | ключевые решения (storage, queue)                   | approved |
| 05  | [ROM/TCO 2 года](./05-rom-tco-2y.md)                  | стоимость dogfood -> старт -> далее                 | approved |
| 06  | [SLO/SLI](./06-slo-sli.md)                            | производные от NFR с error budget                   | approved |
| 07  | [Алерты + runbook'и](./07-alerts-runbooks/README.md)  | минимум 3 + связь с SLO                             | approved |
| 08  | [Стратегия выката](./08-rollout-strategy.md)          | rolling через ASG, read-only window, критерии отката | approved |
| 09  | [SPOF / Risk-анализ](./09-risks-spof.md)              | покомпонентный SPOF под текущую архитектуру         | approved |
| 10  | [Quality gates / тестирование](./10-testing-strategy.md) | пирамида тестов, три gate'а, chaos drills           | approved |

## Ключевые входные параметры

- **Аудитория:** 150 разработчиков (dogfood + пилотные команды), горизонт 1.5 года
- **Репозитории:** медиана 200 МБ, max ~1 ГБ, ожидаем ~50 активных репо
- **Diff:** медиана 1000 строк, tail (PR-merge) 10k строк
- **Регион:** AWS eu-central-1, все 3 AZ
- **Целевая фаза:** старт -- small-team production; OAuth/LFS/Full Text Search добавляем
  позднее по требованию (план на горизонт 18 мес).

## Покрытие чек-листа курса

Сводка в [00-design-doc.md, Приложение B](./00-design-doc.md). Все 10
пунктов чек-листа закрыты либо inline в design doc, либо ссылкой на
подчинённый файл.

## Конвенции

- Все цифры из NFR и Capacity тянутся в TCO и SLO **по ссылке**, не дублируем
- Диаграммы C4 и data-flow -- d2 (источники `*.d2` + рендер в `*.svg`)
- ADR номера сквозные, статусы: `Proposed | Accepted | Superseded by ADR-XXXX`
- Для каждого алерта в `07-alerts-runbooks/` обязательны: симптом, severity, runbook, owner
