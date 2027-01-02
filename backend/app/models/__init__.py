from __future__ import annotations

from . import discount_benefits as _discount_benefits  # noqa: F401
from .activation import Activation
from .activation_rate_budget import ActivationRateBudget
from .ai_chat import AIChatFeedback, AIChatMessage, AIChatSession
from .ai_config import (
    AIPromptTemplate,
    AIProvider,
    AIUsageLog,
)
from .appointment import Appointment
from .audit import AuditLog
from .authentication import (
    EmailVerificationToken,
    LoginAttempt,
    PasswordResetToken,
    RefreshToken,
    SecurityEvent,
    TokenBlacklist,
    UserActivity,
    UserSession,
)
from .cardio_blood_test import CardioBloodTest
from .cardio_ecg_record import CardioECGRecord
from .click_callback_receipt import ClickCallbackReceipt, ClickReceiptKeyVersion
from .click_prepare import (
    ClickIssuedAttempt,
    ClickPrepare,
    ClickReceiptReconciliationLink,
)
from .click_reconciliation_review import ClickReconciliationReview
from .clinic import (
    Backup,
    BackupStatus,
    BackupType,
    Branch,
    BranchStatus,
    ClinicSettings,
    Doctor,
    Equipment,
    EquipmentMaintenance,
    EquipmentStatus,
    EquipmentType,
    License,
    LicenseActivation,
    LicenseStatus,
    LicenseType,
    Schedule,
    ServiceCategory,
    SystemInfo,
)
from .department import (
    Department,
    DepartmentQueueSettings,
    DepartmentRegistrationSettings,
    DepartmentService,
)
from .derma_examination import DermaExamination
from .derma_history import DermaHistoryEntry  # noqa: F401
from .derma_procedure import DermaProcedure
from .diagnostic_study import (  # noqa: F401
    DiagnosticAcknowledgement,
    DiagnosticAssignment,
    DiagnosticReferral,
    DiagnosticResult,
)

# Временно отключены из-за проблем с relationships
# from .payment_invoice import PaymentInvoice, PaymentInvoiceVisit
# from .billing import Invoice, InvoiceItem, BillingPayment, InvoiceTemplate, BillingRule, PaymentReminder
# from .discount_benefits import Discount, Benefit, LoyaltyProgram
# from .dynamic_pricing import PricingRule, ServicePackage, PackagePurchase
# from .emr import EMR, Prescription
# from .emr_template import EMRTemplate
# from .emr_version import EMRVersion
# from .two_factor_auth import TwoFactorAuth, TwoFactorBackupCode, TwoFactorRecovery, TwoFactorSession, TwoFactorDevice
# from .user_profile import UserProfile, UserPreferences, UserNotificationSettings, UserAuditLog
# from .role_permission import Role, Permission, UserRole, UserGroup, GroupRole, UserPermissionOverride, RoleHierarchy, PermissionAuditLog
# from .authentication import UserSession, RefreshToken, PasswordResetToken, EmailVerificationToken, LoginAttempt, UserActivity, SecurityEvent
# from .clinic import ClinicSettings, Branch, License, Backup, SystemInfo, Equipment, EquipmentMaintenance
# from .file_system import FileStorage, FileFolder, FileQuota, File, FileAccessLog, FileShare, FileVersion
# from .queue_new import QueueEntry, QueueToken, QueueStatistics
# from .queue_old import QueueTicket
# from .online_queue import OnlineQueueEntry, OnlineQueueToken
# from .schedule import ScheduleTemplate
# from .doctor_price_override import DoctorPriceOverride
# from .webhook import Webhook, WebhookCall, WebhookEvent
# from .ai_config import AIProvider, AIProviderSettings
from .display_config import (
    DisplayAnnouncement,  # noqa: F401  # manual-review: re-export — add to __all__ or keep for external import
    DisplayBanner,  # noqa: F401  # manual-review: re-export — add to __all__ or keep for external import
    DisplayBoard,  # noqa: F401  # manual-review: re-export — add to __all__ or keep for external import
    DisplayBoardDevice,  # noqa: F401  # board-scoped public-TV credential
    DisplayTheme,  # noqa: F401  # manual-review: re-export — add to __all__ or keep for external import
)
from .doctor_phrase_history import DoctorPhraseHistory
from .doctor_price_intent import (
    DoctorPriceHmacKeyVersion,
    DoctorPriceIntent,
    DoctorPriceIntentKey,
    DoctorPriceIntentLine,
)
from .doctor_price_override import DoctorPriceOverride
from .doctor_templates import (
    DoctorTreatmentTemplate,
    DoctorTreatmentTemplateBase,
    DoctorTreatmentTemplateResponse,
    DoctorTreatmentTemplatesListResponse,
)
from .emergency_access_token import EmergencyAccessToken  # M4-P2-1: emergency recovery
from .emr import EMR, Prescription
from .emr_template import EMRTemplate
from .emr_v2 import (
    SYSTEM_USER_ID,
    EMRAuditLog,
    EMRMigrationLedger,
    EMRRecord,
    EMRRevision,
)
from .emr_version import EMRVersion
from .encounter import Encounter
from .encounter_benefit_ledger import (
    EncounterBenefitAllocation,
    EncounterBenefitApplication,
    EncounterBenefitEvent,
    EncounterBenefitQuotaAnchor,
    EncounterBenefitVisitSnapshot,
)
from .family_relation import FamilyRelation, RelationType
from .feature_flags import FeatureFlag, FeatureFlagHistory
from .file_system import (
    File,
    FileAccessLog,
    FileFolder,
    FilePermission,
    FileQuota,
    FileShare,
    FileStatus,
    FileStorage,
    FileType,
    FileVersion,
)
from .finance import FinanceTransaction
from .global_search_audit import GlobalSearchAudit

# КРИТИЧЕСКИ ВАЖНО: UserGroup и связанные модели ТОЛЬКО из role_permission.py!
from .lab import (
    LabCatalogAnalyte,
    LabCatalogReferenceRange,
    LabCatalogUnit,
    LabClinicalConfigurationVersion,
    LabEquipmentIntegrationProfile,
    LabEquipmentIntegrationProfileVersion,
    LabOrder,
    LabOrderTest,
    LabReportFieldDef,
    LabReportInstance,
    LabReportSection,
    LabReportTemplate,
    LabReportTemplateVersion,
    LabReportValue,
    LabResult,
    LabResultReview,  # noqa: F401  # manual-review: model registry re-export
    LabTemplateServiceBinding,
)
from .lab_critical_communication import (
    LabCriticalCommunication,
    LabCriticalCommunicationEvent,
)
from .lab_import import LabImportReceipt
from .lab_release import LabReportWorkflowEvent
from .lab_specimen import LabSpecimen, LabSpecimenAssignment, LabSpecimenEvent
from .medical_specialty import MedicalSpecialty  # noqa: F401
from .message import Message
from .notification import (
    NotificationDelivery,
    NotificationDeliveryStat,  # noqa: F401  # manual-review: model registry re-export
    NotificationEvent,
    NotificationHistory,
    NotificationTemplate,
)

# NURSE-V2 N2-2 (owner design-GO 2026-09-19): nurse workplace
# assignments + per-service execution facts.
from .nurse_workplace import NurseWorkplaceAssignment
from .online import OnlineDay
from .online_queue import (  # noqa: F401  # manual-review: registry re-export
    DailyQueue,
    OnlineQueueEntry,
    QueueResource,
    QueueToken,
)
from .passkey_credential import PasskeyCredential  # M4-P1-4: WebAuthn passkeys
from .patient import Patient
from .patient_access_audit import PatientAccessAuditLog  # M4-P0-1: PHI audit trail
from .patient_clinical import (
    PatientClinicalRevision,  # noqa: F401  # manual-review: model registry re-export
)
from .patient_relationship import (  # M4-P1-3: context roles
    PatientRelationship,
    RelationshipType,  # noqa: F401
)
from .payment import Payment, PaymentClientRequest
from .payment_invoice import PaymentInvoice, PaymentInvoiceVisit
from .payment_webhook import PaymentProvider, PaymentTransaction, PaymentWebhook
from .print_config import PrinterConfig, PrintJob, PrintTemplate
from .provider_attempt import (
    ProviderActiveVisitReservation,
    ProviderAttempt,
    ProviderAttemptVisit,
)
from .provider_reconciliation import (
    ProviderReconciliationConflict,
    ProviderReconciliationEvent,
)
from .public_booking_attempt_recovery import PublicBookingAttemptRecovery
from .public_booking_request import (
    PublicBookingRequest,
    PublicBookingRequestEvent,
    PublicBookingRequestNotificationOutbox,
)
from .public_site_analytics import PublicSiteDailyCount
from .public_site_media import PublicSiteMedia
from .push_device import PushDevice  # noqa: F401  # PR-6: registry re-export
from .queue_direction_public_address import (  # noqa: F401  # RQ-16.c: public-address registry re-export
    QueueDirectionPublicAddress,
)
from .queue_entry_transfer import QueueEntryTransfer
from .queue_profile import INITIAL_QUEUE_PROFILES, QueueProfile
from .refund_deposit import (
    DepositTransaction,
    DepositTransactionType,
    PatientDeposit,
    RefundRequest,
    RefundRequestStatus,
    RefundType,
)
from .role_permission import Permission, Role, UserGroup, UserPermissionOverride
from .salary_history import SalaryHistory, SalaryPayment  # noqa: F401

# from .dermatology_photos import DermatologyPhoto
# from .telegram import TelegramConfig, TelegramUser, TelegramMessage, TelegramTemplate
# from .notification import NotificationTemplate, NotificationHistory, NotificationSettings
# from .payment import Payment
# from .payment_webhook import PaymentWebhook, PaymentProvider, PaymentTransaction
# QueueTicket заменен на новые модели в queue.py
from .schedule import ScheduleTemplate
from .service import Service, ServiceCatalog
from .service_audit import ServiceAuditLog
from .service_execution import (  # noqa: F401  # NURSE-V2 N2-2 registry re-export
    SERVICE_EXECUTION_STATUSES,
    ServiceExecution,
)
from .setting import Setting
from .telegram_config import (
    PatientOnboardingRequest,
    TelegramConfig,
    TelegramMessage,
    TelegramPatientFormSubmission,
    TelegramTemplate,
    TelegramUser,
)
from .telegram_mini_app_session import TelegramMiniAppSession
from .telegram_webhook_dedup import TelegramWebhookDedup  # noqa: F401
from .two_factor_auth import (
    TwoFactorAuth,
    TwoFactorBackupCode,
    TwoFactorDevice,
    TwoFactorRecovery,
    TwoFactorSession,
    TwoFactorVerificationCode,
)

# Import all models to ensure they are registered with SQLAlchemy
from .user import User
from .user_profile import (
    UserAuditLog,
    UserNotificationSettings,
    UserPreferences,
    UserProfile,
)
from .visit import Visit, VisitService

# Package marker for app.models


# Make sure all models are available
__all__ = [
    "DiagnosticAcknowledgement", "DiagnosticAssignment", "DiagnosticReferral", "DiagnosticResult",
    "ActivationRateBudget",
    "User",
    "Patient",
    "PatientAccessAuditLog",  # M4-P0-1: PHI access audit trail
    "PatientRelationship",  # M4-P1-3: context roles (guardian/heir/caregiver)
    "PasskeyCredential",  # M4-P1-4: WebAuthn passkeys
    "EmergencyAccessToken",  # M4-P2-1: emergency recovery
    "Visit",
    "VisitService",
    "Service",
    "ServiceCatalog",
    "ServiceAuditLog",
    "Payment",
    "PaymentClientRequest",
    "PaymentWebhook",
    "PaymentProvider",
    "PaymentTransaction",
    "FinanceTransaction",
    "PrinterConfig",
    "PrintTemplate",
    "PrintJob",
    "Appointment",
    # "QueueTicket", # заменен на DailyQueue, QueueEntry, QueueToken
    "ScheduleTemplate",
    "EMR",
    "Prescription",
    "EMRTemplate",
    "EMRVersion",
    # EMR v2 Models
    "EMRRecord",
    "EMRRevision",
    "EMRAuditLog",
    "EMRMigrationLedger",
    "SYSTEM_USER_ID",
    "TwoFactorAuth",
    "TwoFactorBackupCode",
    "TwoFactorRecovery",
    "TwoFactorSession",
    "TwoFactorDevice",
    "TwoFactorVerificationCode",
    "RefreshToken",
    "UserSession",
    "PasswordResetToken",
    "EmailVerificationToken",
    "LoginAttempt",
    "UserActivity",
    "SecurityEvent",
    "TokenBlacklist",
    "UserProfile",
    "UserPreferences",
    "UserNotificationSettings",
    "UserAuditLog",
    # Роли и разрешения ТОЛЬКО из role_permission.py:
    "Role",
    "Permission",
    "UserGroup",
    "UserPermissionOverride",
    "LabCatalogUnit",
    "LabClinicalConfigurationVersion",
    "LabEquipmentIntegrationProfile",
    "LabEquipmentIntegrationProfileVersion",
    "LabCatalogAnalyte",
    "LabCatalogReferenceRange",
    "LabOrder",
    "LabOrderTest",
    "LabReportTemplate",
    "LabTemplateServiceBinding",
    "LabReportTemplateVersion",
    "LabReportSection",
    "LabReportFieldDef",
    "LabReportInstance",
    "LabReportValue",
    "LabResult",
    "LabCriticalCommunication",
    "LabCriticalCommunicationEvent",
    "LabImportReceipt",
    "LabReportWorkflowEvent",
    "LabSpecimen",
    "LabSpecimenAssignment",
    "LabSpecimenEvent",
    "AuditLog",
    "NotificationEvent",
    "NotificationDelivery",
    "NotificationTemplate",
    "NotificationHistory",
    "Message",
    "Setting",
    "Activation",
    "OnlineDay",
    "ClinicSettings",
    "Doctor",
    "Schedule",
    "ServiceCategory",
    "CardioBloodTest",
    "CardioECGRecord",
    "DermaExamination",
    "DermaProcedure",
    "Branch",
    "BranchStatus",
    "Equipment",
    "EquipmentStatus",
    "EquipmentType",
    "EquipmentMaintenance",
    "License",
    "LicenseStatus",
    "LicenseType",
    "LicenseActivation",
    "Backup",
    "BackupStatus",
    "BackupType",
    "SystemInfo",
    "DailyQueue",
    "OnlineQueueEntry",
    "QueueEntryTransfer",
    # NURSE-V2 N2-2
    "NurseWorkplaceAssignment",
    "ServiceExecution",
    "SERVICE_EXECUTION_STATUSES",
    "QueueToken",
    "QueueProfile",
    "INITIAL_QUEUE_PROFILES",
    "TelegramConfig",
    "TelegramTemplate",
    "TelegramUser",
    "TelegramMessage",
    "TelegramPatientFormSubmission",
    "PatientOnboardingRequest",
    "DoctorPriceOverride",
    "Encounter",
    "EncounterBenefitAllocation",
    "EncounterBenefitApplication",
    "EncounterBenefitEvent",
    "EncounterBenefitQuotaAnchor",
    "EncounterBenefitVisitSnapshot",
    "DoctorPhraseHistory",
    "DoctorTreatmentTemplate",
    "DoctorTreatmentTemplateBase",
    "DoctorTreatmentTemplateResponse",
    "DoctorTreatmentTemplatesListResponse",
    "PaymentInvoice",
    "PaymentInvoiceVisit",
    "ProviderActiveVisitReservation",
    "DoctorPriceHmacKeyVersion",
    "DoctorPriceIntent",
    "DoctorPriceIntentKey",
    "DoctorPriceIntentLine",
    "ProviderReconciliationConflict",
    "ProviderReconciliationEvent",
    "ProviderAttempt",
    "ProviderAttemptVisit",
    "PublicBookingAttemptRecovery",
    "PublicBookingRequest",
    "PublicBookingRequestEvent",
    "PublicBookingRequestNotificationOutbox",
    "PublicSiteDailyCount",
    "PublicSiteMedia",
    "Department",
    "DepartmentService",
    "DepartmentQueueSettings",
    "DepartmentRegistrationSettings",
    "File",
    "FileAccessLog",
    "FileFolder",
    "FilePermission",
    "FileQuota",
    "FileShare",
    "FileStatus",
    "FileStorage",
    "FileType",
    "FileVersion",
    # Refund and Deposit models
    "RefundRequest",
    "RefundRequestStatus",
    "RefundType",
    "PatientDeposit",
    "DepositTransaction",
    "DepositTransactionType",
    # Family Relations
    "FamilyRelation",
    "RelationType",
    # Global Search Audit
    "GlobalSearchAudit",
    # Feature Flags
    "FeatureFlag",
    "FeatureFlagHistory",
    # AI Chat
    "AIChatSession",
    "AIChatMessage",
    "AIChatFeedback",
    "AIPromptTemplate",
    "AIProvider",
    "AIUsageLog",
    "TelegramMiniAppSession",
    "VisitInvitationDelivery",
    "VisitInvitationIssuerAuth",
    "VisitInvitationPriceApprovalAuth",
    "VisitInvitationApprovalRecovery",
    "ClickCallbackReceipt",
    "ClickReceiptKeyVersion",
    "ClickIssuedAttempt",
    "ClickPrepare",
    "ClickReconciliationReview",
    "ClickReceiptReconciliationLink",
]

from .visit_invitation_delivery import (
    VisitInvitationApprovalRecovery,
    VisitInvitationDelivery,
    VisitInvitationIssuerAuth,
    VisitInvitationPriceApprovalAuth,
)
