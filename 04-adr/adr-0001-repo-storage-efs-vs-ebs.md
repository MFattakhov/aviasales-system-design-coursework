# ADR-0001: Хранилище bare-репозиториев -- EFS Regional vs EBS active/passive vs S3-backed

**Дата:** 2026-05-08
**Статус:** Accepted

## Контекст

granite обслуживает bare-репозитории на 150 разработчиков. Все три инстанса в
ASG (по одному на AZ) должны видеть одни и те же объекты git и refs;
ref-update в `git-receive-pack` обязан быть атомарным относительно других
параллельных push'ей в тот же ref на любом инстансе.

Параметры из NFR ([01-nfr.md](../01-nfr.md)) и Capacity ([02-capacity-planning.md](../02-capacity-planning.md)):

- 50 репо, медиана 200 МБ, max 1 ГБ; объём 1.5-летний ~60 ГБ
- 100 concurrent SSH (CI burst), 50 параллельных pack-build на сервере
- p99 push (10 МБ diff) <= 10 с -- включая `pre-receive` hook
- p99 clone 1 ГБ репо <= 3 мин
- Durability: RPO=0 для refs/objects (потеря коммита = катастрофа)
- Availability: 99,9% -- переживаем потерю одной AZ без simple downtime

Рассматриваем три варианта:

### Вариант A -- EFS Regional (Multi-AZ NFS)

Mount targets во всех трёх AZ; все инстансы ASG читают/пишут в одну ФС.
Ref-locking через `os.Rename` + `O_EXCL` -- атомарно на NFS v4.1, что мы
запросили в options (`hard,timeo=600,retrans=2,nfsvers=4.1`).

- **+** Никакой явной репликации в коде granite; AWS-управляемая
- **+** Все три AZ симметричны, нет ролей primary/standby
- **+** Хорошо тянет multi-writer на разные репо
- **-** NFS-семантика fsync медленнее локального диска: pre-receive bottleneck
- **-** Throughput регулируется burst credits / Elastic mode -> стоимость растёт
- **-** Известны жалобы Forgejo на NFS-`gc` (concurrent pack-files под NFS lock)

### Вариант B -- EBS active/passive (один writer)

Один EBS-том с репозиториями привязан к одному "active" инстансу. Остальные
инстансы redirect'ят git-операции через internal RPC к active. При отказе
AZ инстанс с EBS-attach теряется -> ручной/автоматический failover на другой
инстанс с реплицированным EBS (DRBD-style ("сетевой RAID-1") либо AWS asynchronous EBS replica).

- **+** Local SSD-семантика fsync -- самый быстрый pre-receive
- **+** Одиночный writer = простая атомарность ref-update
- **-** Кросс-AZ failover -- самостоятельная инженерия (replicate, promote,
  rebind)
- **-** При aware-failover RPO > 0 (async-replication EBS); при sync -- самим
  писать DRBD-like
- **-** Внутри-региональный SPOF: если active-инстанс up, но degraded, всё
  стоит
- **-** Documented escape hatch -- этот вариант фиксируется как fallback
  от EFS (см. секцию "Условия пересмотра")

### Вариант C -- S3-backed object storage + local cache

Хранить git objects в S3 (immutable content-addressable), refs -- в RDS
(transactional). Локальный диск каждого инстанса -- only cache.

- **+** Бесконечная durability/availability S3
- **+** Cross-AZ симметрично
- **-** Latency на cold-fetch: 50-100 мс на запрос, любая `pack-build`
  становится медленной
- **-** Это переписать git-нативный layer; ломаем совместимость с `git fsck`
  и стандартными инструментами
- **-** Не Forgejo-shape; уходит от единого Go-бинаря

## Матрица решений

**Шкала:** оценка 1 (плохо) -- 5 (отлично). Веса заданы целыми `p_i`;
итоговый вес критерия = `p_i / Q`, где `Q = Σp_i`. Это даёт явный
шаг чувствительности (`±1` к любому `p_i`) и убирает риск, что веса
"подогнаны вручную" к нужному ответу.

| Критерий                                     | Почему важен                                                   |
| -------------------------------------------- | -------------------------------------------------------------- |
| Operational complexity (setup)               | Команда 1-2 SRE, всё что сложнее AWS-managed -- это дорого     |
| Operational complexity (steady-state)        | Включает дежурства, отладку, миграции версий                   |
| Performance (fsync / pre-receive)            | Прямо влияет на p99 push из NFR §2.2                           |
| Performance (read throughput / clone)        | Влияет на p99 clone и CI burst                                 |
| Durability (RPO для refs)                    | RPO=0 -- жёсткое требование                                    |
| Availability при потере AZ                   | 99,9% требует прозрачного failover                             |
| Стоимость инфры на старте                    | $1 500-2 500/мес budget                                        |
| Совместимость с git-инструментами            | `git gc`, `git fsck`, hooks, third-party tools                 |
| Migration path на большую нагрузку (позднее) | Если решение "забетонировано", смена -- это перезапуск проекта |

### Логика весов

Веса распределены с явным приоритетом, а не равномерно. Три ключевых
фактора, доминирующих над остальными:

1. **Op steady-state (p=4)** -- команда 1-2 SRE, постоянная нагрузка на
   жизненный цикл проекта, не разовый расход на setup.
2. **Durability RPO (p=4)** -- в требованиях прямо: "потеря коммита =
   катастрофа". Это disqualifier, не оптимизация.
3. **Availability при потере AZ (p=3)** -- NFR 99.9% = ~43 мин/мес budget.

Средняя группа (p=2): Compatibility (ломать git-tools -- пожизненный
налог), Perf fsync (в NFR, но 10с/10МБ push -- нежёсткий бюджет), Cost (в
budget укладываются все, разница тактическая).

Низкие веса (p=1): Op setup (one-time), Perf read (page cache + clone не
на критическом пути), Migration path (учебный проект, lock-in терпим).

`Q = 1+4+2+1+4+3+2+2+1 = 20` -- т.е. `p=4` это 20% веса, `p=1` это 5%.

### Матрица

| Критерий                              | p_i    | A: EFS Regional | B: EBS active/passive | C: S3-backed |
| ------------------------------------- | ------ | --------------- | --------------------- | ------------ |
| Operational complexity (setup)        | 1      | 5               | 2                     | 1            |
| Operational complexity (steady-state) | 4      | 4               | 2                     | 2            |
| Performance (fsync / pre-receive)     | 2      | 2               | 5                     | 3            |
| Performance (read throughput / clone) | 1      | 3               | 5                     | 3            |
| Durability (RPO для refs)             | 4      | 5               | 2                     | 5            |
| Availability при потере AZ            | 3      | 5               | 2                     | 5            |
| Стоимость инфры на старте             | 2      | 3               | 4                     | 3            |
| Совместимость с git-инструментами     | 2      | 4               | 5                     | 1            |
| Migration path позднее                | 1      | 4               | 3                     | 2            |
| **Σp_i \* score_i / Q (Q=20)**        | **20** | **4.05**        | **3.00**              | **3.15**     |

Расчёт A: `(1*5 + 4*4 + 2*2 + 1*3 + 4*5 + 3*5 + 2*3 + 2*4 + 1*4) / 20 = 81/20 = `**`4.05`**
Расчёт B: `(1*2 + 4*2 + 2*5 + 1*5 + 4*2 + 3*2 + 2*4 + 2*5 + 1*3) / 20 = 60/20 = `**`3.00`**
Расчёт C: `(1*1 + 4*2 + 2*3 + 1*3 + 4*5 + 3*5 + 2*3 + 2*1 + 1*2) / 20 = 63/20 = `**`3.15`**

Промежуточное наблюдение: C обгоняет B. EBS active/passive проигрывает в
durability/availability (асинхронная репликация = RPO > 0, ручной failover),
а S3 силён именно там; B остаётся в игре только за счёт fsync/compatibility.

### Sensitivity analysis

Подход: каждому `p_i` поочерёдно делаем `+1` и `-1` (если `p_i = 1`,
`-1` пропускаем). Q при этом меняется, итоговый вес = `p_i / Q`
пересчитывается для всех критериев одновременно. Это эквивалентно
сдвигу одного веса на `~5%` с автоматической компенсацией по всем
остальным пропорционально их `p_i`.

Скрипт встроен в этот документ -- запускается как `python3` с
содержимым блока ниже; вывод сохранён под ним.

```python
criteria = [
    ("Op setup",          1, {"A": 5, "B": 2, "C": 1}),
    ("Op steady-state",   4, {"A": 4, "B": 2, "C": 2}),
    ("Perf fsync",        2, {"A": 2, "B": 5, "C": 3}),
    ("Perf read",         1, {"A": 3, "B": 5, "C": 3}),
    ("Durability RPO",    4, {"A": 5, "B": 2, "C": 5}),
    ("Availability AZ",   3, {"A": 5, "B": 2, "C": 5}),
    ("Cost",              2, {"A": 3, "B": 4, "C": 3}),
    ("Compatibility",     2, {"A": 4, "B": 5, "C": 1}),
    ("Migration path",    1, {"A": 4, "B": 3, "C": 2}),
]
options = ["A", "B", "C"]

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
baseline Q=20: A=4.050, B=3.000, C=3.150  winner=A

criterion               shift   Q      A      B      C  winner
Op setup                   +1  21  4.095  2.952  3.048  A
Op setup                   -1  -    (skip: p_i would be < 1)
Op steady-state            +1  21  4.048  2.952  3.095  A
Op steady-state            -1  19  4.053  3.053  3.211  A
Perf fsync                 +1  21  3.952  3.095  3.143  A
Perf fsync                 -1  19  4.158  2.895  3.158  A
Perf read                  +1  21  4.000  3.095  3.143  A
Perf read                  -1  -    (skip: p_i would be < 1)
Durability RPO             +1  21  4.095  2.952  3.238  A
Durability RPO             -1  19  4.000  3.053  3.053  A
Availability AZ            +1  21  4.095  2.952  3.238  A
Availability AZ            -1  19  4.000  3.053  3.053  A
Cost                       +1  21  4.000  3.048  3.143  A
Cost                       -1  19  4.105  2.947  3.158  A
Compatibility              +1  21  4.048  3.095  3.048  A
Compatibility              -1  19  4.053  2.895  3.263  A
Migration path             +1  21  4.048  3.000  3.095  A
Migration path             -1  -    (skip: p_i would be < 1)
```

**Вывод:** ни одного flip'а. A удерживает первое место на всех 16
шевелениях `±1`. Минимальный отрыв A от ближайшего конкурента --
`4.000 - 3.053 = 0.947` при `Durability RPO -1` или `Availability AZ -1`
(C поджимается ровно так, как и ожидаем -- его сильные стороны).
Чтобы C обогнал A, его сильным критериям нужно одновременно прибавить,
а слабому (Compatibility, оценка 1) одновременно убавить -- такое
изменение весов уже не "проверка устойчивости", а перепрошивка
приоритетов проекта.

## Решение

Принят **Вариант A -- EFS Regional**. Цифры (4.05 vs 3.00 / 3.15) -- победитель
устойчив в sensitivity к сдвигу веса самого тяжёлого критерия. **Escape hatch на B (EBS
active/passive)** фиксируется как fallback и активируется по триггерам из
секции "Условия пересмотра" -- т.е. когда веса `Perf fsync` и `Cost`
эффективно растут (NFS перестаёт держать p99 push, EFS throughput выходит
за бюджет), а вес `Op steady-state` падает (команда выросла и тянет
DRBD/replica-логику).

C (S3-backed) не выбираем: переписывание git-нативного слоя ломает
совместимость с `git gc`/`git fsck`/hooks и уводит от единого Forgejo-Go
бинаря (вес `Compatibility` 0.10, оценка 1 -- 0.10 потерь относительно A).

## Последствия

**Позитивные:**

- Симметричный кластер: любой инстанс ASG обслуживает любой push, нет
  split-brain и primary-rebind при потере AZ
- RPO=0 для refs/objects из коробки -- EFS Regional делает синхронную
  репликацию между AZ внутри региона
- Снятие операционной нагрузки: backup, durability, scale-out throughput --
  зона ответственности AWS, не SRE-команды
- granite остаётся stateless по диску -- горизонтальное масштабирование
  через ASG без stickiness и без миграции данных

**Негативные:**

- p99 push близко к верхней границе NFR §2.2: NFS fsync медленнее
  локального диска, запас по 10-с бюджету ~30% (см. capacity §2.2)
- Cost растёт нелинейно при выходе из BurstCreditBalance: Elastic mode и
  Provisioned throughput дороже EBS gp3 в 2-4 раза
- `git gc` под NFS требует distributed-lock на уровне приложения (только
  один инстанс делает gc для конкретного репо в каждый момент); это
  усложняет деплой и тестирование

**Риски:**

- NFS lock contention под `git gc` -- mitigation: сериализация через
  Postgres advisory lock в job-queue (см. ADR-0002); фактически делаем gc
  фоновой задачей с per-repo lease
- EFS BurstCreditBalance drain под CI-вспышками -- алерт + runbook
  ([runbook-efs-throughput-saturation](../07-alerts-runbooks/runbook-efs-throughput-saturation.md))
- Forgejo-issue с concurrent pack-files под NFS lock -- mitigation:
  `pack.threads=1`, `core.packedGitLimit` ограничен, мониторинг ошибок
  `pre-receive`/`post-receive` hooks
- Скрытая regression p99 push при росте числа refs (>10k в одном репо) --
  смотрим histogram `git-receive-pack` duration; при срабатывании ->
  ref-format v2 или sharding

## Условия пересмотра

ADR пересматривается, если выполнен **хотя бы один** из квантифицированных
триггеров ниже (мониторим по дашборду SLO + EFS):

| #   | Триггер (измеримый)                                                                                    | Окно наблюдения | Источник метрики                                  | Действие                                                                                                                            |
| --- | ------------------------------------------------------------------------------------------------------ | --------------- | ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| T1  | `git push` p99 (1 МБ) >= 4 с (133% от NFR §2.2 = 3 с) при условии EFS PercentIOLimit < 60%             | 4 недели подряд | Prometheus `granite_push_duration_seconds` + CW   | revisit: bottleneck не в EFS throughput -- проверяем fsync; если fsync -- готовим миграцию на B (EBS) или прокладку из local cache  |
| T2  | EFS BurstCreditBalance просаживается до 0 чаще 2 раз / неделю и **Provisioned Throughput** уже включён | 4 недели подряд | CW `BurstCreditBalance`, billing tag granite-efs  | revisit: EFS не тянет даже в Provisioned -- считаем стоимость B vs дальнейший рост Provisioned                                      |
| T3  | EFS-строка в monthly bill > 25% от total infra spend granite                                           | 2 месяца подряд | AWS Cost Explorer (tag `Project=granite`)         | revisit: экономика разъезжается с capacity-планом, B становится дешевле даже с учётом DRBD-оверхеда                                 |
| T4  | Объём одного репо > 500 ГБ или суммарный объём EFS > 5x от capacity-плана (60 ГБ -> 300 ГБ)             | разово          | `df -h` на mount, CW `StorageBytes`               | revisit: уходим из green zone EFS Bursting baseline -- считаем sharded layout либо EBS                                              |
| T5  | NFS lock contention (`granite_git_lock_wait_seconds` p99 > 1 с) при выключенном параллельном `git gc`   | 2 недели подряд | Prometheus app-метрика                            | revisit: NFS-семантика не выдерживает нашу нагрузку, B даёт локальный fcntl -- считаем миграцию                                     |

> **Owner.** SRE on-call lead делает quarterly review дашборда; срабатывание
> любого триггера T1-T5 заводит ADR-update ticket. Срабатывание T1 **и** T3
> одновременно поднимает приоритет до P1 (явная degradation + cost).

> **Escape hatch B (EBS active/passive)** уже описан в §"Альтернативы"; при
> срабатывании триггера запускаем спайк (1-2 недели) для оценки DRBD/async
> replica, и -- если спайк удачный -- планируем миграцию в окно из
> [`08-rollout-strategy.md`](../08-rollout-strategy.md) §3.3 (read-only window).
