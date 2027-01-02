# Правила Редактирования QR-Записей (SSOT)

Этот документ описывает строгие правила обработки и редактирования QR-записей (записей онлайн-очереди) в системе, направленные на предотвращение дублирования и поддержание целостности данных.

---

## 🏗️ SSOT Architecture (Single Source of Truth)

### Принцип: Backend — единственный источник истины

**Frontend НИКОГДА НЕ:**
- ❌ **Угадывает** — выводит данные, которые должен предоставить backend
- ❌ **Агрегирует бизнес-сущности** — объединяет/дедуплицирует domain объекты
- ❌ **Компенсирует кривые данные** — исправляет несоответствия на клиенте
- ❌ **Содержит domain-логику** — реализует бизнес-правила

**Frontend МОЖЕТ содержать:**
- ✅ **Presentation logic** — форматирование, сортировка, визуальная группировка
- ✅ **Временные адаптеры** — явно помечены `// ⚠️ TEMPORARY ADAPTER`

---

## 1. Как определить запись

[AppointmentWizardV2.tsx](../frontend/src/components/wizard/AppointmentWizardV2.tsx) выбирает полное обновление, когда тип записи равен `online_queue`, вычисленный источник равен `online` и найден идентификатор талона.

`resolveOnlineQueueEntryId` из [wizardUtils.ts](../frontend/src/components/wizard/wizardUtils.ts) проверяет поля записи, затем первый элемент `queue_numbers`. Приоритет имеют `original_queue_id`, `queue_entry_id`, `doctor_queue_entry_id`. Для старых данных допустим `id`, если нет `queue_id`. Сам `queue_id` обозначает очередь. Подставлять его в адрес талона нельзя.

## 2. Как сохранить изменения

`PUT /api/v1/queue/online-entry/{entry_id}/full-update`

[Маршрутизатор](../backend/app/api/v1/api.py) подключает `qr_queue.router` с префиксом `/queue`. Обработчик [full_update_online_entry](../backend/app/api/v1/endpoints/qr_queue/_online_entries.py) обновляет данные пациента, тип визита, скидку и услуги. Сервер определяет, каким услугам нужны отдельные талоны.

## 3. Что делает мастер записи

1. Мастер запрашивает расчёт стоимости всей корзины в режиме `full_update`.
2. [updateOnlineQueueEntry](../frontend/src/api/queue.ts) отправляет данные пациента и полную корзину с `service_id` и `quantity`. При наличии подтверждённого расчёта передаёт `quote_token`.
3. После ответа мастер завершает обработку и при успехе, и при ошибке. При HTTP 409 он сбрасывает расчёт и запрашивает новый. Нельзя автоматически повторять сохранение через `POST /api/v1/registrar/cart` — это может создать дубликат.

## 4. Группировка записей

[Таблица регистратора](../frontend/src/utils/registrarAggregation.ts) группирует строки по подтверждённому `patient_id` с учётом даты, когда она известна. Без такого идентификатора каждая запись остаётся отдельной карточкой, даже при совпадении ФИО и телефона.

При сохранении сервер сам определяет связанные талоны. Для визита он проверяет `visit_id` и пациента. Без визита поиск активных талонов ограничен днём и сессией, а при отсутствии `session_id` — очередью. В этой области сервер сверяет пациента, при отсутствии его идентификатора — телефон. Переданные клиентом `aggregated_ids` используются только при пустом вычисленном списке: сервер проверяет принадлежность визиту и пациенту; без визита и при известном `patient_id` — совпадение пациента и отсутствие визита; без `patient_id` — совпадение телефона и сессии либо очереди. Эта резервная проверка идентичности не повторяет все ограничения вычисляемой группы (в том числе день).

## 5. Услуги и время в очереди

| Действие | Результат |
|---|---|
| Первое заполнение пустого QR-талона с известным временем и без ранее найденных услуг | Первая услуга с `is_consultation` сохраняет время QR-регистрации. Для дополнительных услуг сервер создаёт отдельные талоны с текущим временем, в том числе в той же очереди. |
| Повторное редактирование сегодняшней записи | Исходный талон сохраняет время. Для новых услуг сервер выделяет отдельные номера на момент добавления. |
| Исправление данных пациента за прошлый день с прежним набором услуг | Можно исправить данные, сохранив день, номер и время исходного талона. |
| Добавление новой услуги к записи за прошлый день (`entry.queue.day < clinic_today(db)`) | Сервер возвращает HTTP 409 до изменения данных. Регистратор отдельно выбирает «Добавить услугу на сегодня». |

Регрессионные проверки охватывают [первое заполнение, границы группы и повторный отказ без изменения старой записи](../backend/tests/integration/test_qr_queue_full_update.py), [совпадение режимов расчёта и сохранения](../frontend/src/components/wizard/__tests__/wizardTrustedPricing.test.tsx) и [разделение карточек без идентификатора пациента](../frontend/src/utils/__tests__/registrarAggregation.test.ts).

## 6. SSOT для Service Code Mappings (Декабрь 2024)

Для унификации обработки услуг и кодов создан централизованный модуль:

[serviceCodeResolver.ts](../frontend/src/utils/serviceCodeResolver.ts)

### Экспортируемые константы:
```javascript
export const SPECIALTY_TO_CODE = { ... };    // specialty → service code
export const CODE_TO_NAME = { ... };          // code → display name
export const LEGACY_CODE_TO_NAME = { ... };   // legacy codes
export const ID_TO_NAME = { ... };            // numeric ID → name
```

### Ключевые функции:
```javascript
// Извлечение услуг из initialData (5 источников → 1 формат)
export function normalizeServicesFromInitialData(initialData, servicesData);

// Получение отображаемого имени
export function getServiceDisplayName(code);

// Преобразование specialty → service code
export function toServiceCode(value);
```

### Использование в AppointmentWizardV2:
```javascript
import { normalizeServicesFromInitialData } from '../../utils/serviceCodeResolver';

// Вместо 130 строк разбора — одна функция:
const items = normalizeServicesFromInitialData(initialData, servicesData);
```

## 7. Batch API для групповых операций (Декабрь 2024)

Для атомарных операций над всеми записями пациента за день:

**Backend:** `/api/v1/registrar/batch/patients/{patient_id}/entries/{date}`

[registrarBatch.ts](../frontend/src/api/registrarBatch.ts)

```javascript
import { cancelAllPatientEntries, batchUpdatePatientEntries } from '../api/registrarBatch';

// Отмена всех записей пациента
await cancelAllPatientEntries(patientId, date, reason);

// Batch-обновление
await batchUpdatePatientEntries(patientId, date, {
  entries: [
    { id: 123, action: 'update', status: 'called' },
    { id: 124, action: 'cancel', reason: 'no show' }
  ]
});
```

**Документация:** `docs/BATCH_UPDATE_ARCHITECTURE.md`

---

## 8. Правила отображения кодов услуг (Декабрь 2024)

### Проблема
Ранее система неправильно отображала коды услуг: вместо правильных кодов (K11 для ЭхоКГ, L02 для Гемоглобин) показывались fallback-коды (K01, L01).

### Решение: Приоритет API-данных

**ПРАВИЛО:** `appointment.services` из API всегда имеют приоритет над fallback-логикой.

```javascript
// ✅ ПРАВИЛЬНО: Используем данные из API
if (appointment.services && appointment.services.length > 0) {
  return appointment.services; // ["K11", "L02"]
}

// ❌ НЕПРАВИЛЬНО: Генерация из specialty (приводит к K01)
const code = toServiceCode(specialty); // Fallback на K01
```

### Маппинг отделов и кодов услуг

| Вкладка | Коды услуг | Примеры |
|---------|-----------|---------|
| **Кардиолог** | K (кроме K10) | K01 (консультация), K11 (ЭхоКГ) |
| **ЭКГ** | K10 (новые записи), ECG* (legacy read-only) | K10 (ЭКГ); ECG01 только для старых записей |
| **Дерматолог** | D | D01 (консультация) |
| **Стоматолог** | S | S01 (консультация), S10 (рентген зубов) |
| **Лаборатория** | L | L01, L02, L11, L20, L23, L65 |
| **Процедуры** | P, C, D_PROC | P01-P05, C01-C12, D_PROC01-D_PROC04 |

### Где проверять отображение услуг

[registrarServiceFilter.ts](../frontend/src/pages/registrar/registrarServiceFilter.ts) учитывает сведения об отделении из API перед переходом к устаревшему сопоставлению по префиксам кодов. [registrarWorklistRows.ts](../frontend/src/pages/registrar/registrarWorklistRows.ts) применяет фильтр при подготовке строк.

## 9. История изменений

Ранние исправления перечислены для справки. Действующие правила заполнения и назначения времени приведены в разделе 5. Маршруты описаны в [архитектуре очередей](QUEUE_SYSTEM_ARCHITECTURE.md).

| Дата | Изменение |
|------|-----------|
| 2026-12-23 | Уточнены маршрут полного обновления, выбор талона, группировка, время услуг и работа с прошлыми датами. |
| 2025-12-24 | **SSOT Cleanup:** `mergeAppointments` удалена, `isInDepartment` упрощена (465→11 строк) |
| 2025-12-22 | **Fix 11: Сортировка по времени (Oldest First) для Scenarios 2B & 3** |
| 2025-12-20 | **Fix 10: Агрегация пациентов для вкладок отделений** |
| 2025-12-20 | **Fix 7 улучшен: source='confirmation' тоже показывает QR badge** |
| 2025-12-19 | **Fix 6-9: Дубли очередей, source preservation, service codes** |
| 2025-12-19 | Fix 6: Услуги той же очереди добавляются к существующей entry |
| 2025-12-19 | Fix 7: source='online' сохраняется при агрегации |
| 2025-12-19 | Fix 8: Правильное извлечение кодов из объектов услуг |
| 2025-12-19 | Fix 9: Нет генерации кириллических кодов (О01) |
| 2025-12-19 | **Добавлены критические фиксы QR-очередей (секция 9)** |
| 2025-12-19 | Fix 1-5: patient_id, visit_id, aggregated_ids, queue_time |
| 2024-12-18 | Добавлена секция 8: Правила отображения кодов услуг |
| 2024-12-18 | Исправлено: K11 теперь правильно отображается вместо K01 |
| 2024-12-18 | Исправлено: filterServicesByDepartment использует API-данные |
| 2024-12-17 | Добавлена секция SSOT (serviceCodeResolver) |
| 2024-12-17 | Добавлена секция Batch API |
| 2024-12-17 | Исправлена дедупликация по entry.id вместо specialty |
