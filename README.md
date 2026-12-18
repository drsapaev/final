# 🏥 Система управления клиникой

Современная система управления медицинской клиникой с полным функционалом для записи пациентов, управления очередями, обработки платежей и ведения медицинских карт.

## ⚠️ ВАЖНО ДЛЯ РАЗРАБОТЧИКОВ И ИИ-АГЕНТОВ

**ПЕРЕД ЛЮБЫМ ДЕПЛОЕМ ИЛИ ЗАЯВКОЙ "СИСТЕМА РАБОТАЕТ" — ОБЯЗАТЕЛЬНО:**
- 📖 [Матрица приёмки](docs/runbooks/STAGING_VALIDATION.md#release-checklist) задаёт обязательные проверки и условия для Telegram.
- 🤖 `bash scripts/smoke_test_staging.sh --strict` выполняет часть проверок. Сначала [подготовьте изолированный стенд](docs/runbooks/STAGING_VALIDATION.md#automated-smoke-test-script). Для допуска нужны результаты всей применимой матрицы.
- 📖 `AGENTS.md` — операционные правила для ИИ-агентов (читать первым)

**ПЕРЕД РАБОТОЙ С СИСТЕМОЙ АУТЕНТИФИКАЦИИ ОБЯЗАТЕЛЬНО ПРОЧИТАТЬ:**
- 📖 `docs/AUTHENTICATION_LAWS_FOR_AI.md` - **ЗАКОНЫ для ИИ-агентов (КРИТИЧЕСКИ ВАЖНО!)**
- 📖 `docs/AUTHENTICATION_SYSTEM_FINAL_GUIDE.md` - Полное руководство по системе
- 📖 `docs/ROLE_SYSTEM_PROTECTION.md` - Правила защиты системы

**СИСТЕМА ЗАЩИЩЕНА СТРОГИМИ ПРАВИЛАМИ - СОБЛЮДАЙТЕ ИХ!** 🛡️

## 🚀 Основные возможности

- **👥 Управление пациентами** - регистрация, поиск, ведение карт
- **📅 Система записи** - онлайн и офлайн запись к врачам
- **🎯 Управление очередями** - реальное время, уведомления
- **💳 Платежная система** - интеграция с PayMe, обработка платежей
- **📋 Медицинские карты** - EMR, рецепты, история лечения
- **📊 Аналитика и отчеты** - статистика, аналитика доходов
- **🔐 Система ролей** - Admin, Doctor, Registrar, Lab, Cashier, специализированные роли (cardio, derma, dentist)
- **📱 Адаптивный интерфейс** - работает на всех устройствах
- **🧩 Расширяемые специальности** - новые специальности (неврология, УЗИ и т.д.) добавляются через admin UI без изменения кода
- **👥 Многоврачебные очереди** - каждый врач имеет свою очередь с независимой нумерацией
- **📱 QR-самозапись** - пациенты выбирают конкретного врача через QR-код

## 🏗️ Архитектура

### Backend (FastAPI + SQLAlchemy)
- **API**: RESTful API с автоматической документацией
- **База данных**: PostgreSQL + миграции Alembic (single source of truth)
- **Аутентификация**: JWT токены с системой ролей
- **WebSocket**: Реальное время для очередей и уведомлений

### Frontend (React + Vite + TypeScript)
- **TypeScript**: strict:true, 0 tsc ошибок, 0 `@ts-nocheck`, полная JS→TS миграция
- **UI**: Современный интерфейс с темной/светлой темой
- **Роутинг**: React Router с защищенными маршрутами, динамическая маршрутизация по `Doctor.specialty`
- **Состояние**: AsyncState<T> для async ресурсов, ChatSessionState для WebSocket, useReducer для workflow state machines
- **Type Safety**: Branded IDs (PatientId, AppointmentId, etc.), Zod schemas на границе DTO→Domain, domain invariants
- **Тестирование**: Playwright для E2E тестов, Vitest для unit/contract тестов

## 🛠️ Технологический стек

### Backend
- **Python 3.11** - основной язык
- **FastAPI** - веб-фреймворк
- **SQLAlchemy** - ORM для работы с БД
- **Alembic** - миграции базы данных
- **Pydantic** - валидация данных
- **WebSocket** - реальное время

### Frontend
- **React 19** - UI библиотека (TypeScript, strict)
- **Vite** - сборщик и dev сервер
- **React Router** - маршрутизация
- **Axios** - HTTP клиент
- **Lucide React** - иконки

### DevOps
- **Docker** - контейнеризация
- **GitHub Actions** - CI/CD
- **Playwright** - E2E тестирование
- **Ruff/Black/Isort** - качество кода

## 📦 Установка и запуск

### Требования
- Python 3.11+
- Node.js 20+
- PostgreSQL 17+
- Docker (опционально)

### Локальная разработка

1. **Клонирование репозитория**
   ```bash
   git clone <repository-url>
   cd final
   ```

2. **Backend**
   ```bash
   cd backend
   pip install -r requirements.txt
   # PostgreSQL DSN example:
   # postgresql+psycopg://clinic:<password>@localhost:5432/clinicdb
   alembic upgrade head
   python run_server.py
   ```

3. **Frontend**
   ```bash
   cd frontend
   npm install
   npm run dev
   ```

   Internal demo/test routes are hidden by default, including legacy aliases such as `/payment/test`, `/css-test`, and `/buttons`. For a local debug session only, copy `frontend/.env.example` and set `VITE_ENABLE_INTERNAL_DEMO=1`; do not enable it in production-like environments.

### Docker

```bash
# Запуск всех сервисов
docker-compose -f ops/docker-compose.yml up

# Или отдельно
docker build -f ops/backend.Dockerfile -t clinic-backend .
docker build -f ops/frontend.Dockerfile -t clinic-frontend .
```

## 🔧 Конфигурация

### Переменные окружения

```bash
# Backend
DATABASE_URL=postgresql+psycopg://clinic:<password>@localhost:5432/clinicdb
CORS_DISABLE=1
WS_DEV_ALLOW=1

# Frontend
VITE_API_URL=http://localhost:18000
```

### База данных

Все изменения схемы БД выполняются только через Alembic:

```bash
cd backend
alembic upgrade head
alembic current
```

Ожидаемый результат: `0001_baseline (head)` или более новая head-ревизия.

## 🧪 Тестирование

### Backend тесты
```bash
cd backend
pytest tests/
pytest tests/test_openapi_contract.py -q
```

### Frontend тесты
```bash
cd frontend
npm run test
npx playwright test
```
В CI фронтенд gate дополнительно включает `frontend/e2e/registrar-time.spec.ts` для проверки времени регистрации пациента в `Asia/Tashkent`.

### CI/CD
Система включает полный CI/CD пайплайн с:
- Проверкой качества кода (Ruff, Black, Isort)
- Unit тестами
- Сканированием безопасности
- Docker сборкой и тестированием
- E2E тестами
- Проверкой документации

### Branch protection для `main`

Проверяйте обязательные статусы для текущего SHA в GitHub. Параметры защиты ветки определяет репозиторий. [Основной процесс CI](.github/workflows/ci-cd-unified.yml) объединяет применимые проверки в `PR Required Gate`. Для фронтенда есть отдельные задачи `Frontend lint`, `Frontend unit tests`, `Frontend build` и `Frontend e2e`. [Проверка ролей](.github/workflows/role-system-check.yml) запускается по своим условиям.

Перед слиянием следуйте [порядку ревью](docs/runbooks/AGENT_CYCLIC_WORKFLOW.md#codex-review-and-merge). Проверьте текущую версию PR, обязательные статусы и подтверждение запуска проверок агента, когда оно требуется.

Не делать обязательными:

- `Vercel` и `Vercel Preview Comments` — это внешний preview/deploy signal, а не repository-owned CI gate
- `🔒 Security сканирование` — выполняется на `push` в `main` и `workflow_dispatch`
- `🐳 Docker сборка` — выполняется на `push` в `main` и `workflow_dispatch`
- `🔗 Интеграционные тесты` — тяжелая проверка для `push` в `main` и ручных запусков

## 📚 Документация

### Архитектурные решения (ADR)

| ADR | Тема | Статус |
|-----|------|--------|
| [ADR-0013](docs/adr/ADR-0013-state-management-boundaries.md) | State Management Boundaries (AsyncState vs useReducer vs useState vs ChatSessionState) | ✅ Accepted |
| [ADR-0014](docs/adr/ADR-0014-state-pattern-matrix.md) | State Pattern Matrix — decision flowchart for choosing the right state pattern | ✅ Accepted |
| [ADR-0015](docs/adr/ADR-0015-domain-boundary-matrix.md) | Domain Boundary Matrix — import rules for DTO↔Domain↔Hook↔Component layers | ✅ Accepted |
| [ADR-0016](docs/adr/ADR-0016-error-taxonomy.md) | Error Taxonomy — HttpApiError / ChatError / WorkflowError hierarchy | ✅ Accepted |
| [ADR-0017](docs/adr/ADR-0017-transition-verification.md) | Transition Verification — finite state machine property tests for ChatSessionState | ✅ Accepted |
| [ADR-0018](docs/adr/ADR-0018-runtime-validation-strategy.md) | Runtime Validation Strategy — Zod at the mapper layer as single validation boundary | ✅ Accepted |

### Reliability infrastructure

- [Reliability Dashboard](docs/RELIABILITY.md) — исторические тренды: mutation scores, load p95, chaos, security
- [Mutation Testing Guide](docs/mutation-testing.md) — mutmut (Python ≥80%) + Stryker (TS ≥70%)
- [Runtime Correctness Roadmap](docs/architecture/ROADMAP-runtime-correctness.md) — 3-track plan: boundary/domain/workflow correctness

### CI/CD архитектура

```
PR CI → lint + tsc + unit (314) + integration + contracts + type-debt + regression (31) + [critical: incremental Stryker]
  ↓
Nightly → mutmut (Python ≥80%) + Stryker (TS ≥70%) — artifacts: mutation-reports/
  ↓
Weekly → k6 load (baseline × 1.15 gate) + chaos (failure → recovery → verification)
  ↓
Release → k6 baseline + incremental mutation + regression 31/31
  ↓
Dashboard → docs/RELIABILITY.md (исторические тренды)
```

### Основные документы
- [ADR-001: Queue Ownership & Specialty Architecture](docs/adr/ADR-001-queue-ownership-and-specialty-architecture.md) — архитектурное решение: очередь принадлежит врачу, специальность определяется по `Doctor.specialty`
- [Developer Guide: Adding a New Specialty](docs/developer-guides/adding-a-new-specialty.md) — пошаговое руководство по добавлению новой специальности (без кода)
- [Документация API](docs/README.md) - подробное описание API
- [Система ролей](docs/ROLES_AND_ROUTING.md) - управление доступом
- [CI Guardrails](docs/CI_GUARDRAILS.md) - какие проверки реально блокируют merge в `main`
- [CI/CD](CI-CD-README.md) - настройка и использование
- [Специализированные панели](SPECIALIZED_PANELS_README.md) - панели врачей

### Архитектурные принципы
- **Владелец очереди:** `DailyQueue.specialist_id` → `Doctor.id` (каждый врач имеет свою очередь)
- **Специальность:** `Doctor.specialty` — canonical source (не `User.role`)
- **Отображение специальности:** `QueueProfile` (name, icon, color, visibility)
- **Новые специальности:** добавляются через admin UI, без изменения кода
- **Маршрутизация:** `getRoleHomeRoute()` использует `profile.specialty` для направления врача на нужную панель

## 🤝 Вклад в проект

1. Форкните репозиторий
2. Создайте ветку для новой функции
3. Внесите изменения
4. Добавьте тесты
5. Создайте Pull Request

## 📄 Лицензия

Проект разработан для медицинских учреждений с соблюдением стандартов безопасности и конфиденциальности данных.

## 🆘 Поддержка

Для получения помощи:
- Создайте Issue в репозитории
- Обратитесь к документации в папке `docs/`
- Проверьте логи CI/CD для диагностики проблем

---

**Система управления клиникой** - современное решение для медицинских учреждений 🏥✨
