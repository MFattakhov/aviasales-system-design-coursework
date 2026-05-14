# Архитектура granite

**Подход:** C4 model, уровни 1-3 + sequence-диаграммы для ключевых потоков.
Все диаграммы -- d2: источник в `*.d2`, рендер в `*.svg` командой
`d2 <file>.d2 <file>.svg` (для sequence-диаграмм используется
`D2_LAYOUT=elk`).

| Документ                                         | Уровень / тип         | Что показывает                                         |
| ------------------------------------------------ | --------------------- | ------------------------------------------------------ |
| [c4-l1-context.md](./c4-l1-context.md)           | C4 L1: System Context | granite и внешние акторы / системы                     |
| [c4-l2-containers.md](./c4-l2-containers.md)     | C4 L2: Containers     | физические артефакты в AWS: ASG, ALB/NLB, RDS, EFS, S3 |
| [c4-l3-components.md](./c4-l3-components.md)     | C4 L3: Components     | модули внутри Go-бинаря                                |
| [data-flow-git-push.md](./data-flow-git-push.md) | Sequence              | поток `git push` через protected branch + merge queue  |

## Что осознанно не делаем

- **L4 (Code-level)** -- для финального проекта избыточно; кода в этой репе нет
- **Deployment diagram отдельно** -- слит с L2 (контейнеры = AWS-сервисы)
- **Multi-region** -- вне скоупа (см. [00-design-doc.md](../00-design-doc.md))

## Конвенции

- Цвета задаются через d2 `classes` в начале каждого файла:
  - `ext` -- серый: всё что вне AWS-аккаунта granite
  - `compute` -- синий: app-инстансы, worker'ы
  - `data` -- зелёный: stateful (RDS, EFS, S3)
  - `edge` -- оранжевый: ALB/NLB/Route 53
  - `mgmt` -- светло-синий: служебные сервисы (Secrets, CloudWatch)
  - `person` -- тёмно-синий: люди (Developer, Admin)
- Стрелки: сплошная -- синхронный вызов; `style.stroke-dash: 4` -- async / "позднее"
- Класс `later` (пунктир + opacity) -- для компонентов, добавляемых позднее
  по требованию (Redis, OAuth, S3 lfs, ...)
- Sequence-диаграммы для потоков: `shape: sequence_diagram`, один файл на фазу
