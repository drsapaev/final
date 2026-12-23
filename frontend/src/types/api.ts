// src/types/api.ts
// Phase 0.5 — Re-export + aliases from generated/api.ts.
// Plan: JS-to-TS-Migration-Plan v3, section 0.5.2
//
// Frontend code should import from '@/types/api' (this file), NOT from
// '@/types/generated/api' directly. ESLint rule `no-restricted-imports`
// will be added in Phase 9 to enforce this.
//
// SSOT: backend/openapi.json (auto-generated via openapi-typescript)
//
// ============================================================================
// ARCHITECTURE — DTO vs Domain types (per code review 2026-07-17)
// ============================================================================
//
// This file re-exports the RAW transport shapes from OpenAPI as `*Raw` aliases
// (LoginResponseRaw, TwoFactorVerifyResponseRaw, etc.). They reflect the
// backend's transport contract one-to-one — including all nullable fields
// and the flat superset shape that Pydantic produces.
//
// For DOMAIN types that encode business invariants (e.g. the 2FA-flow
// invariant from AUTHENTICATION_LAWS_FOR_AI.md ЗАКОН 2), see:
//   - src/types/auth.ts        — domain types (discriminated unions)
//   - src/types/auth-mapper.ts — runtime validators that convert DTO → domain
//
// Rule: generated files in src/types/generated/ are READ-ONLY. Domain
// invariants are NEVER baked into generated types — they are enforced by
// mappers at the boundary.
// ============================================================================

import type { components } from './generated/api';

type Schemas = components['schemas'];

// ============================================================================
// Transport DTOs (from OpenAPI)
// ============================================================================
// NOTE (Wave 3): Domain entity names (Patient, Doctor, Appointment, etc.) are
// suffixed with `Dto` here to avoid collision with the canonical domain
// types in src/types/domain/*.ts. Components MUST consume the domain types,
// not these DTOs — mapping happens at the API boundary (Wave 4 will
// formalize this with src/types/api-mapper.ts).
//
// The `*Dto` suffix is a deliberate signal: "this is the raw transport shape,
// a mapper must convert it to the domain type before the UI sees it".

export type UserDto = Schemas['UserResponse'];
export type PatientDto = Schemas['Patient'];
export type PatientCreateDto = Schemas['PatientCreate'];
export type PatientUpdateDto = Schemas['PatientUpdate'];
export type PatientProfileOutDto = Schemas['PatientProfileOut'];
export type PatientSearchResultDto = Schemas['PatientSearchResult'];

export type AppointmentDto = Schemas['Appointment'];
export type CalendarRescheduledVisitDto = Schemas['CalendarRescheduledVisit'];
export type AppointmentCreateDto = Schemas['AppointmentCreate'];
export type AppointmentUpdateDto = Schemas['AppointmentUpdate'];
export type AppointmentUpcomingOutDto = Schemas['AppointmentUpcomingOut'];
export type AppointmentDoctorInfoResponseDto = Schemas['AppointmentDoctorInfoResponse'];

export type ServiceDto = Schemas['ServiceOut'];
export type ServiceCreateDto = Schemas['ServiceCreate'];
export type ServiceUpdateDto = Schemas['ServiceUpdate'];

// Admin-managed public booking calendar (annual holiday dates).
export type PublicSiteAnalyticsReportDto = Schemas['PublicSiteAnalyticsReportOut'];

export type PublicBookingHolidayDto = Schemas['PublicBookingHoliday'];
export type PublicBookingCalendarUpdateDto = Schemas['PublicBookingCalendarUpdate'];
export type PublicBookingCalendarConfirmDto = Schemas['PublicBookingCalendarConfirm'];
export type PublicBookingCalendarYearDto = Schemas['PublicBookingCalendarYearOut'];
export type PublicBookingCalendarErrorDto = Schemas['PublicBookingCalendarErrorOut'];

// Admin-managed clinic-wide public booking configuration.
export type PublicBookingModeDto = Schemas['PublicBookingMode'];
export type PublicBookingOptionOutDto = Schemas['PublicBookingOptionOut'];
export type PublicBookingSettingsUpdateDto = Schemas['PublicBookingSettingsUpdate'];
export type PublicBookingSettingsOutDto = Schemas['PublicBookingSettingsOut'];

// Public patient booking selection and non-reserving request contracts.
export type PublicBookingCatalogOptionDto = Schemas['PublicBookingCatalogOptionOut'];
export type PublicBookingCompatiblePairDto = Schemas['PublicBookingCompatiblePairOut'];
export type PublicBookingOptionsDto = Schemas['PublicBookingOptionsOut'];
export type PublicBookingAvailabilityDto = Schemas['PublicBookingAvailabilityOut'];
export type PublicBookingRequestCreateDto = Schemas['PublicBookingRequestCreate'];
export type PublicBookingAttemptRecoveryOperationDto = Schemas['PublicBookingAttemptOperation'];
export type PublicBookingAttemptRecoveryCreateDto = Schemas['PublicBookingAttemptRecoveryCreate'];
export type PublicBookingAttemptRecoveryOutDto = Schemas['PublicBookingAttemptRecoveryOut'];
export type PublicBookingRequestOutDto = Schemas['PublicBookingRequestOut'];
export type PublicBookingRequestListOutDto = Schemas['PublicBookingRequestListOut'];

// Staff worklist for non-reserving public booking requests.
export type PublicBookingRequestStatusDto = Schemas['PublicBookingRequestStatus'];
export type PublicBookingRequestActionDto = Schemas['PublicBookingRequestAction'];
export type PublicBookingRequestPatientOutDto = Schemas['PublicBookingRequestPatientOut'];
export type PublicBookingRequestStaffListOutDto = Schemas['PublicBookingRequestStaffListOut'];

export type DepartmentDto = Schemas['DepartmentInfoResponse'];
export type DepartmentListResponseDto = Schemas['DepartmentListResponse'];
export type DepartmentUpdateDto = Schemas['DepartmentUpdate'];

export type DoctorDto = Schemas['app__schemas__clinic__DoctorOut'];
export type DoctorInfoResponseDto = Schemas['DoctorInfoResponse'];
export type DoctorListResponseDto = Schemas['DoctorListResponse'];

export type VisitDto = Schemas['VisitOut'];
export type VisitCreateDto = Schemas['VisitCreate'];
export type VisitWithServicesDto = Schemas['VisitWithServices'];
// Public PWA visit-confirmation endpoints (visit_confirmation.py)
export type VisitConfirmationResponseDto = Schemas['ConfirmationResponse'];
export type PWAConfirmRequestDto = Schemas['PWAConfirmRequest'];

export type EMRDto = Schemas['EMR'];
export type EMRCreateDto = Schemas['EMRCreate'];
export type EMRSaveRequestDto = Schemas['EMRSaveRequest'];
export type EMRRecordOutDto = Schemas['EMRRecordOut'];
export type EMRHistoryOutDto = Schemas['EMRHistoryOut'];
export type EMRVersionOutDto = Schemas['EMRVersionOut'];

export type LabReportDto = Schemas['LabReportInstanceOut'];
export type LabReportCreateDto = Schemas['LabReportInstanceCreate'];
export type LabReportUpdateDto = Schemas['LabReportInstanceUpdate'];
export type LabOrderDto = Schemas['LabOrderOut'];
export type LabOrderCreateDto = Schemas['LabOrderCreate'];
export type LabResultDto = Schemas['LabResultOut'];

// ============================================================================
// Auth (raw shapes from OpenAPI — see auth.ts for 2FA-discriminated wrappers)
// ============================================================================

export type LoginRequest = Schemas['LoginRequest'];
export type LoginResponseRaw = Schemas['LoginResponse'];
export type JSONLoginRequest = Schemas['JSONLoginRequest'];
export type JSONLoginResponse = Schemas['JSONLoginResponse'];

export type TwoFactorVerifyRequestRaw = Schemas['TwoFactorVerifyRequest'];
export type TwoFactorVerifyResponseRaw = Schemas['TwoFactorVerifyResponse'];
export type TwoFactorSetupRequest = Schemas['TwoFactorSetupRequest'];
export type TwoFactorSetupResponse = Schemas['TwoFactorSetupResponse'];
export type TwoFactorStatusResponse = Schemas['TwoFactorStatusResponse'];
export type TwoFactorSuccessResponse = Schemas['TwoFactorSuccessResponse'];
export type TwoFactorDisableRequest = Schemas['TwoFactorDisableRequest'];
export type TwoFactorBackupCodesResponse = Schemas['TwoFactorBackupCodesResponse'];
export type TwoFactorRecoveryRequest = Schemas['TwoFactorRecoveryRequest'];
export type TwoFactorRecoveryResponse = Schemas['TwoFactorRecoveryResponse'];

export type RefreshTokenRequestRaw = Schemas['RefreshTokenRequest'];
export type RefreshTokenResponseRaw = Schemas['RefreshTokenResponse'];
export type AuthStatusResponse = Schemas['AuthStatusResponse'];
export type CSRFTokenResponse = Schemas['CSRFTokenResponse'];

// ============================================================================
// Patient portal access (Phase 0 PR-A1 login + PR-A2 activation)
// ============================================================================
// NOTE: `/patient-access/request-otp`, `/verify-otp` and `/login` are typed on
// the backend as `dict[str, Any]` (anti-enum uniform responses), so the
// generated operations carry untyped 200 payloads. The typed aliases below
// mirror the backend service payload shapes (patient_otp_service /
// patient_activation_service); the activation endpoints have concrete pydantic
// response models and are fully typed in generated/api.ts.

export type PatientOtpRequestDto = Schemas['PatientOtpRequest'];
export type PatientOtpVerifyRequestDto = Schemas['PatientOtpVerifyRequest'];
export type PatientLoginRequestDto = Schemas['PatientLoginRequest'];
export type PatientActivationOtpRequestDto = Schemas['PatientActivationOtpRequest'];
export type PatientActivationOtpResponseDto = Schemas['PatientActivationOtpResponse'];
export type PatientActivationConfirmRequestDto = Schemas['PatientActivationConfirmRequest'];
export type PatientActivationConfirmResponseDto = Schemas['PatientActivationConfirmResponse'];
export type PatientActivationTokenResponseDto = Schemas['PatientActivationTokenResponse'];
export type PatientActivationSessionUserDto = Schemas['PatientActivationSessionUser'];

// ============================================================================
// Queue (online queue + clinic queue)
// ============================================================================

export type PublicAddressProvisionResponseDto = Schemas['PublicAddressProvisionResponse'];
export type PublicDirectionAddressInfoDto = Schemas['PublicDirectionAddressInfo'];
export type PublicDirectionStartResponseDto = Schemas['PublicDirectionStartResponse'];
export type DirectionEntryMethodsResponseDto = Schemas['DirectionEntryMethodsResponse'];
export type AdminQueueDirectionsResponseDto = Schemas['AdminQueueDirectionsResponse'];
export type AdminQueueDirectionDto = Schemas['AdminQueueDirection'];
export type AdminDirectionActionDto = Schemas['AdminDirectionAction'];
export type AdminDirectionReasonDto = Schemas['AdminDirectionReason'];
export type QueueProfileParentRepairPreviewDto = Schemas['QueueProfileParentRepairPreview'];
export type QueueEntryResponse = Schemas['QueueEntryResponse'];
export type QueueGroupInfo = Schemas['QueueGroupInfo'];
export type QueueGroupsResponse = Schemas['QueueGroupsResponse'];
export type QueuePositionResponse = Schemas['QueuePositionResponse'];
export type QueueTokenResponse = Schemas['QueueTokenResponse'];
export type QueueStatusNotificationRequest = Schemas['QueueStatusNotificationRequest'];
export type QueueJoinRequest = Schemas['app__api__v1__endpoints__queue__QueueJoinRequest'];
export type QueueJoinResponse = Schemas['app__api__v1__endpoints__queue__QueueJoinResponse'];

// ============================================================================
// Payments
// ============================================================================

export type PaymentHistoryItem = Schemas['PaymentHistoryItem'];
export type BillingPaymentListItem = Schemas['BillingPaymentListItem'];
export type PaymentInvoiceCreateDto = Schemas['PaymentInvoiceCreateRequest'];
export type RegistrarBenefitApprovalDto = Schemas['ApproveRegistrarBenefitRequest'];
export type RegistrarBenefitDecisionDto = Schemas['EncounterBenefitDecision'];
export type PaymentInitRequest = Schemas['PaymentInitRequest'];
export type PaymentInitResponse = Schemas['PaymentInitResponse'];
export type PaymentStatusResponse = Schemas['PaymentStatusResponse'];
export type PaymentMethodDto = Schemas['PaymentMethod'];
export type PayMeConfig = Schemas['PayMeConfig'];
export type ClickConfig = Schemas['ClickConfig'];
export type PaymentProviderOut = Schemas['PaymentProviderOut'];
export type PaymentProviderSettings = Schemas['PaymentProviderSettings'];

// ============================================================================
// Notifications
// ============================================================================

export type NotificationInboxItem = Schemas['NotificationInboxItem'];
export type NotificationInboxResponse = Schemas['NotificationInboxResponse'];
export type NotificationResponse = Schemas['NotificationResponse'];
export type NotificationUnreadCountResponse = Schemas['NotificationUnreadCountResponse'];
export type NotificationTemplate = Schemas['NotificationTemplate'];

// ============================================================================
// Chat / Messages
// ============================================================================

export type ChatMessageResponse = Schemas['ChatMessageResponse'];
export type ChatSessionResponse = Schemas['ChatSessionResponse'];
export type MessageOut = Schemas['MessageOut'];
export type ConversationOut = Schemas['ConversationOut'];

// ============================================================================
// Generic helpers (re-export from generated; consumers can also import directly)
// ============================================================================

export type PaginatedResponse<T> = {
  data: T[];
  total: number;
  page: number;
  page_size: number;
  total_pages: number;
};

export type HTTPValidationError = Schemas['HTTPValidationError'];
export type ValidationError = Schemas['ValidationError'];

// Re-export the full components/paths/operations types for advanced consumers
// (e.g. when a hook needs to type an axios response with the full operation shape).
export type { components, paths, operations } from './generated/api';

// ============================================================================
// NURSE-V2 serving plane (N2-3 API contract + the N2-3 follow-up
// drain-recovery discovery) — consumed by the N2-5 tablet (NurseTabletPage).
// ============================================================================

export type NurseServingWorkplaceDto = Schemas['NurseServingWorkplaceResponse'];
export type NurseServingWorkplaceListDto = Schemas['NurseServingWorkplaceListResponse'];
export type NurseServingStationDto = Schemas['NurseServingStationResponse'];
export type NurseServingEntryDto = Schemas['NurseServingEntryResponse'];
export type NurseServingStationServiceDto = Schemas['NurseServingStationServiceState'];
export type NurseServingExecutionDto = Schemas['NurseServingExecutionResponse'];
export type NurseServingCallNextDto = Schemas['NurseServingCallNextResponse'];
export type NurseServingStartDto = Schemas['NurseServingStartResponse'];
export type NurseServingEntryActionDto = Schemas['NurseServingEntryActionResponse'];
export type NurseServingExecutionCreateRequestDto = Schemas['NurseServingExecutionCreateRequest'];
export type NurseServingReasonRequestDto = Schemas['NurseServingExecutionIncompleteRequest'];
export type NurseServingDrainingExecutionItemDto = Schemas['NurseServingDrainingExecutionItem'];
export type NurseServingDrainingExecutionListDto = Schemas['NurseServingDrainingExecutionListResponse'];

export type TelegramMiniAppTokenResponseDto = Schemas['TelegramMiniAppTokenResponse'];
export type TelegramMiniAppSessionItemDto = Schemas['TelegramMiniAppSessionItem'];
export type TelegramMiniAppSessionListResponseDto = Schemas['TelegramMiniAppSessionListResponse'];
