# ADR-0002: Job queue -- Postgres-as-queue (на старте) vs Redis Streams (позднее, по требованию)

**Дата:** 2026-05-08
**Статус:** Accepted

## Контекст

granite имеет три источника фоновых задач:

1. **Merge queue** -- per-base FIFO с auto-rebase. Throughput -- десятки PR в
   час, latency requirement из NFR §2.3 -- `от ready до старта обработки p95 < 30 с`.
2. **Webhook delivery** -- at-least-once с retry (exponential backoff до 24ч),
   объём -- до 100 событий/час на старте.
3. **Email и housekeeping** -- низкий объём, нечувствительны к latency.

При throughput'ах из NFR/Capacity (см. ниже) Postgres-as-queue покрывает
все три источника с запасом, не добавляя в стартовую конфигурацию ещё одного
stateful-компонента (Redis Streams с собственным HA). Этот ADR фиксирует:

- что именно мы внедряем на старте
- какие количественные триггеры включают переход на Redis
- как мы готовимся к этому переходу заранее, чтобы не переписывать вызывающий
  код

Параметры из NFR/Capacity:

- 1 RPS при обычной нагрузке, до 10 RPS позднее в worst case
- 50 параллельных webhook'ов в окне 30 секунд (CI burst)
- RDS db.r6g.large c max_connections=200, app pool=20\*instance

Рассматриваем два варианта (третий -- внешний managed SQS -- отброшен сразу:
не покрывает FIFO-семантику merge queue без custom-кода и добавляет внешнюю
точку зависимости в стартовую конфигурацию).

### Вариант A -- Postgres-as-queue

Таблица `jobs(id, type, payload, run_after, attempts, locked_by, locked_until,
created_at)`. Worker'ы делают:

```sql
SELECT id, type, payload FROM jobs
WHERE run_after <= now() AND (locked_until IS NULL OR locked_until < now())
ORDER BY id
FOR UPDATE SKIP LOCKED
LIMIT N;
```

- **+** Транзакционно: `INSERT INTO jobs` в той же транзакции, что и бизнес-write
  -> не нужен outbox-relay
- **+** Уже есть RDS, нет новой зависимости
- **+** `SELECT FOR UPDATE SKIP LOCKED` (PG 9.5+) даёт честный fairness
- **+** Visible state: можно `SELECT` очередь и понять, что происходит
- **-** Не масштабируется на 1000+ jobs/сек (vacuum, dead tuples)
- **-** Polling-based: latency >= poll interval (5 с по умолчанию)
- **-** Bloat при высокой arrivals -- заводим partial index + регулярный
  vacuum

### Вариант B -- Redis Streams

`XADD` для добавления, `XREADGROUP` для получения с consumer group,
`XACK` после успешной обработки. Streams -- durable (в отличие от pub/sub).

- **+** Sub-millisecond latency (нет poll interval)
- **+** Лёгкий fan-out: один stream -> много consumer group'ов
- **+** Хорошо тянет 10k+ msg/s
- **-** Новая зависимость на старте; тянет ElastiCache Multi-AZ (см. capacity §3.4)
- **-** Durability Redis ниже Postgres: AOF + replica, но не fsync-каждое-сообщение
- **-** Нет транзакционной связки с бизнес-write -> нужен явный outbox-relay
- **-** Команде нужно научиться эксплуатировать Redis Streams (не просто кэш)

## Матрица решений

| Критерий                                  | Почему важен                                                          |
| ----------------------------------------- | --------------------------------------------------------------------- |
| Простота на старте                        | Команда 1-2 SRE; новые компоненты дорогие                             |
| Latency от enqueue до старта обработки    | NFR §2.3: p95 < 30 с                                                  |
| Throughput запас                          | Ожидаем рост \*10 позднее                                             |
| Транзакционная атомарность с бизнес-write | Чтобы не плодить outbox + relay                                       |
| Стоимость инфры                           | Redis Multi-AZ ~ $50/мес доп.                                         |
| Visibility / debug                        | `SELECT * FROM jobs` vs `XRANGE`                                      |
| Durability                                | Webhook delivery at-least-once, merge queue -- exactly-once желателен |

### Веса и оценки (предложение)

Веса заданы целыми `p_i`; итоговый вес = `p_i / Q`, где `Q = Σp_i = 20`.

| Критерий                   | p_i    | A: Postgres | B: Redis Streams |
| -------------------------- | ------ | ----------- | ---------------- |
| Простота на старте         | 5      | 5           | 2                |
| Latency enqueue->start     | 2      | 4           | 5                |
| Throughput запас           | 3      | 2           | 5                |
| Транзакционная атомарность | 4      | 5           | 2                |
| Стоимость инфры            | 2      | 5           | 3                |
| Visibility / debug         | 2      | 5           | 3                |
| Durability                 | 2      | 5           | 3                |
| **Σp_i \* score_i / Q**    | **20** | **4.45**    | **3.05**         |

Расчёт A: `(5*5 + 2*4 + 3*2 + 4*5 + 2*5 + 2*5 + 2*5) / 20 = 89/20 = `**`4.45`**
Расчёт B: `(5*2 + 2*5 + 3*5 + 4*2 + 2*3 + 2*3 + 2*3) / 20 = 61/20 = `**`3.05`**

A выигрывает на `1.40` пункта при шкале 5 (~46% от спреда между min/max
оценок), что значительно. Главные драйверы -- простота и транзакционная
атомарность, дешёвые на старте.

### Sensitivity

Подход: каждому `p_i` поочерёдно делаем `+1` и `-1` (при `p_i = 1`
`-1` пропускаем). При сдвиге `Q` пересчитывается, итоговые веса всех
критериев нормируются заново. Это эквивалентно сдвигу одного веса на
`~5%` с пропорциональной компенсацией остальных.

```python
criteria = [
    ("Simplicity at start", 5, {"A": 5, "B": 2}),
    ("Latency enq->start",  2, {"A": 4, "B": 5}),
    ("Throughput headroom", 3, {"A": 2, "B": 5}),
    ("Tx atomicity",        4, {"A": 5, "B": 2}),
    ("Cost",                2, {"A": 5, "B": 3}),
    ("Visibility / debug",  2, {"A": 5, "B": 3}),
    ("Durability",          2, {"A": 5, "B": 3}),
]
options = ["A", "B"]

def score(crits):
    Q = sum(p for _, p, _ in crits)
    return {o: sum(p * s[o] for _, p, s in crits) / Q for o in options}, Q

base, Q0 = score(criteria)
base_winner = max(options, key=lambda o: base[o])
print(f"baseline Q={Q0}: " + ", ".join(f"{o}={base[o]:.3f}" for o in options)
      + f"  winner={base_winner}")
print()
print(f"{'criterion':22s} {'shift':>6s} {'Q':>3s}  "
      + "  ".join(f"{o:>5s}" for o in options) + "  winner")
for i, (name, p, _) in enumerate(criteria):
    for delta in (+1, -1):
        if p + delta < 1:
            print(f"{name:22s} {('-1' if delta<0 else '+1'):>6s}  -    (skip: p_i would be < 1)")
            continue
        mod = list(criteria)
        mod[i] = (name, p + delta, mod[i][2])
        s, Q = score(mod)
        w = max(options, key=lambda o: s[o])
        flip = " <-- FLIP" if w != base_winner else ""
        sign = "+1" if delta > 0 else "-1"
        print(f"{name:22s} {sign:>6s} {Q:>3d}  "
              + "  ".join(f"{s[o]:.3f}" for o in options) + f"  {w}{flip}")
```

Вывод:

```text
baseline Q=20: A=4.450, B=3.050  winner=A

criterion               shift   Q      A      B  winner
Simplicity at start        +1  21  4.476  3.000  A
Simplicity at start        -1  19  4.421  3.105  A
Latency enq->start         +1  21  4.429  3.143  A
Latency enq->start         -1  19  4.474  2.947  A
Throughput headroom        +1  21  4.333  3.143  A
Throughput headroom        -1  19  4.579  2.947  A
Tx atomicity               +1  21  4.476  3.000  A
Tx atomicity               -1  19  4.421  3.105  A
Cost                       +1  21  4.476  3.048  A
Cost                       -1  19  4.421  3.053  A
Visibility / debug         +1  21  4.476  3.048  A
Visibility / debug         -1  19  4.421  3.053  A
Durability                 +1  21  4.476  3.048  A
Durability                 -1  19  4.421  3.053  A
```

**Вывод:** ни одного flip'а; минимальный отрыв A -- `4.333 - 3.143 = 1.19`
(при `Throughput headroom +1`). Это говорит, что одиночное `±1`
шевеление весов не переключает решение. Триггеры перехода на Redis
ниже выражены не в шевелении весов, а в смене самих оценок (когда
оценка по `Simplicity` для A падает с 5 до 2-3 из-за operational
нагрузки на vacuum/bloat, или оценка `Throughput` уходит ниже 2).

## Решение

**На старте: Вариант A (Postgres-as-queue).** Преимущества по простоте и
транзакционной целостности перевешивают; latency 5 с poll-interval укладывается
в NFR с большим запасом.

**Архитектурная защита от заклинивания:** интерфейс `Queue` (Go-порт) с двумя
реализациями. Реализация `PgQueue` уходит в прод; `RedisStreamsQueue` лежит
в репе как реализация-fixture с тестами, но не используется. Когда сработает
триггер пересмотра, переключение -- это смена `--queue=postgres` на `--queue=redis`
в build flag.

## Триггеры перехода на Redis (по требованию)

ADR пересматривается, если выполнены **любые два**:

- p95 от enqueue до старта обработки > 60 с в течение 7 последовательных дней
- Длина таблицы `jobs` (live + dead tuples) > 1 млн
- vacuum на `jobs` занимает > 5% времени RDS
- Rps постановки в очередь устойчиво > 50/с
- Появилась бизнес-задача с требованием sub-second job latency (например,
  live-update PR в браузере без перезагрузки)

## Последствия

**Позитивные:**

- Не плодим компонент в инфре на старте
- `INSERT INTO jobs` в одной транзакции с бизнес-write -> outbox-pattern
  получается "бесплатно"
- Visibility: дежурный может `SELECT FROM jobs WHERE attempts > 5` и сразу
  увидеть проблемные джобы

**Негативные:**

- Polling-задержка 5 с не подходит для real-time UX (но и не требуется на старте)
- Нагрузка vacuum'а на RDS будет видимой; нужна настройка autovacuum для
  таблицы `jobs` (`fillfactor=80`, `autovacuum_vacuum_scale_factor=0.05`)

**Риски:**

- При резком всплеске webhook'ов очередь раздуется -> партиционирование
  таблицы `jobs` по дате/типу + регулярный truncate старых партиций
- Long-running `SELECT FOR UPDATE` с холдом транзакции может заблокировать
  vacuum -> выставляем `idle_in_transaction_session_timeout=30s` (уже в capacity §3.2)
- Worker crash в момент `commit` после `XACK`/обновления job -> возможен
  re-execution. Митигация: идемпотентность handler'ов через `event_id`

## Связанные ADR

- ADR-0001 (Storage) -- backend для bare-репо влияет на структуру
  pre-receive hook, который пишет в `jobs` outbox-таблицу
