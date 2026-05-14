# C4 L2 -- Containers

**Версия:** 0.1
**Дата:** 2026-05-08

Физическое развёртывание granite на AWS eu-central-1 (3 AZ). Каждый "container"
здесь -- это AWS-сервис или отдельный процесс/VM.

Источник: [`c4-l2-containers.d2`](./c4-l2-containers.d2).
Рендер: `d2 c4-l2-containers.d2 c4-l2-containers.svg`.

![C4 L2 Containers](./c4-l2-containers.svg)

## Контейнеры (детально)

| Контейнер         | Технология                 | Назначение                                    | Связи (см. NFR §3)                           |
| ----------------- | -------------------------- | --------------------------------------------- | -------------------------------------------- |
| ALB               | AWS ALB + ACM              | TLS termination, HTTP/1.1 -> app, healthcheck | в каждой AZ                                  |
| NLB               | AWS NLB                    | TCP pass-through SSH, preserve client IP      | в каждой AZ, cross-zone                      |
| granite instance  | Go 1.26+, distroless       | HTTP + SSH:2222 + Git serve + worker          | min=3, max=12 (см. capacity)                 |
| RDS PostgreSQL    | PG 18, Multi-AZ DB Cluster | metadata, sessions (на старте), job queue     | 1 writer + 2 readers, sync кворум 2/3, RPO=0 |
| EFS Regional      | EFS, Elastic               | bare repos, hooks dir                         | mount targets во всех AZ                     |
| ElastiCache Redis | Redis 8, Multi-AZ          | sessions, advisory locks (позднее)            | replica + auto failover                      |
| S3 buckets        | Standard / IA / Glacier    | LFS, audit, archives, backups                 | versioning on, lifecycle policies            |
| Secrets Manager   | AWS Secrets Manager        | DB password, JWT secrets, OAuth client secret | rotation 90 days                             |
| CloudWatch        | CW Logs + Metrics          | log aggregation, alerts                       | retention 30 days, archive в S3              |

## Сетевые границы

- **Публичная подсеть:** только ALB и NLB
- **Приватная подсеть:** granite instances; outbound через NAT GW (для S3 -- VPC endpoint)
- **Database subnet:** RDS и ElastiCache, не доступны из интернета вообще
- **VPC endpoints:** S3 (gateway), Secrets Manager (interface) -- чтобы не платить за NAT-трафик

## Базовые параметры инфраструктуры

Зафиксированы здесь как единая точка правды, на которую ссылаются NFR
([`01-nfr.md`](../01-nfr.md)), Capacity ([`02-capacity-planning.md`](../02-capacity-planning.md))
и ADR ([`04-adr/`](../04-adr/)):

- ALB idle 3600 с (для длинных clone'ов)
- ALB deregistration delay 60 с (in-flight clones)
- NLB cross-zone on, preserve client IP
- RDS db.r6gd.large Multi-AZ DB Cluster (1W+2R), gp3, max_connections ~ 200/ноду, idle_in_transaction_session_timeout = 30 с
- EFS Regional, GP, Elastic Throughput, mount в 3 AZ; NFS-опции зафиксированы
  в [`04-adr/adr-0001-repo-storage-efs-vs-ebs.md`](../04-adr/adr-0001-repo-storage-efs-vs-ebs.md)
