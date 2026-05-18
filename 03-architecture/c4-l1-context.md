# C4 L1 -- System Context

**Версия:** 0.1
**Дата:** 2026-05-08

granite как чёрный ящик и его внешние взаимодействия. Цель этого уровня --
зафиксировать границы продукта и кто с ним общается.

Источник: [`c4-l1-context.d2`](./c4-l1-context.d2).
Рендер: `d2 c4-l1-context.d2 c4-l1-context.svg`.

![C4 L1 Context](./c4-l1-context.svg)

## Акторы

| Актор             | Тип     | Сценарии                                                      | Объём       |
| ----------------- | ------- | ------------------------------------------------------------- | ----------- |
| Developer         | person  | git push/clone/fetch, открыть PR, ревью, комментарий          | 150 dev     |
| Org admin         | person  | создать org/team, выдать права, настроить branch protection   | ~5          |
| External CI       | system  | fetch latest на push, отправка статуса через webhook callback | до 50 burst |
| OAuth Provider    | system  | Single sign-on (позднее); до этого -- local password + 2FA    | -           |
| AWS SES           | system  | Outbound email: уведомления о ревью, mention'ах               | < 1k/мес    |
| Webhook consumers | system  | Инструменты команды (Slack, dashboards, custom CI)            | до 20       |

## Границы системы

В скоуп granite входит:

- HTTP-фасад (web UI + REST API)
- SSH-фасад (Git smart-protocol -- единственный транспорт для git)
- Хранение refs/objects/метаданных
- PR/review/merge queue логика
- Outbound webhook dispatch
- Audit log

В скоуп НЕ входит (внешние/несуществующие интеграции):

- CI/CD pipelines (granite отдаёт триггер, не запускает)
- Container/package registry
- Pages / static hosting
- Federation между granite-инстансами
