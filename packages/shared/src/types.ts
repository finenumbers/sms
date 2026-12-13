import type { PhoneDirection } from './phone.js';

// ============================================================================
// Common Domain Unions & Helpers
// ============================================================================

export type OutgoingMessageStatus =
  | 'queued'
  | 'sending'
  | 'sent'
  | 'delivered'
  | 'failed'
  | 'expired';

export type BillingStatus = 'held' | 'captured' | 'released';

export type CampaignStatus = 'processing' | 'completed' | 'partial' | 'cancelled';

export type BalanceTxType =
  | 'topup'
  | 'adjustment'
  | 'hold'
  | 'hold_adjust'
  | 'capture'
  | 'release';

export interface PaginatedResponse<T> {
  items: T[];
  total: number | null;
  page: number;
  limit: number;
  nextCursor?: string | null;
  hasMore?: boolean;
}

// ============================================================================
// Client Portal API DTOs (Strictly White-Label)
// ============================================================================

export interface ClientTariffDto {
  id: number;
  name: string;
  priceRuKopeks: number;
  priceIntlKopeks: number | null;
  allowIntl: boolean;
}

export interface ClientNumberDto {
  phoneNumber: string;
  assignedAt: string;
  smsIn: boolean;
  smsDomOut: boolean;
  smsIntOut: boolean;
}

export interface ClientUserDto {
  id: number;
  email: string;
  fullName: string;
  lastLoginAt: string | null;
}

export interface ClientAccountDto {
  id: number;
  companyName: string;
  contactName: string;
  balanceKopeks: number;
  heldKopeks: number;
  availableKopeks: number;
  tariff: ClientTariffDto;
}

export interface ClientImpersonationDto {
  adminId: number;
  adminEmail: string;
  adminFullName: string;
  expiresAt: string;
}

export interface ClientMeResponse {
  user: ClientUserDto;
  client: ClientAccountDto;
  numbers: ClientNumberDto[];
  csrfToken: string;
  appVersion: string;
  maxSmsPdu?: number;
  impersonation?: ClientImpersonationDto;
}

export interface ClientBalanceResponse {
  clientId?: number;
  balanceKopeks: number;
  heldKopeks: number;
  availableKopeks: number;
}

export interface PhoneCarrierInfoDto {
  phone: string;
  direction: PhoneDirection | null;
  operator: string | null;
  garTerritory: string | null;
  found: boolean;
}

export interface ClientOutgoingMessageDto {
  id: string;
  campaignId: number | null;
  campaignName: string | null;
  senderNumber: string;
  recipientNumber: string;
  recipientOperator: string | null;
  recipientGar: string | null;
  text: string;
  direction: PhoneDirection;
  estimatedPdu: number;
  actualPdu: number | null;
  pricePerPduKopeks: number;
  heldKopeks: number;
  chargedKopeks: number;
  status: OutgoingMessageStatus;
  billingStatus: BillingStatus;
  errorMessage: string | null;
  sentAt: string | null;
  deliveredAt: string | null;
  expiresAt: string | null;
  createdAt: string;
}

export interface SendSingleSmsRequest {
  senderNumber: string;
  recipientNumber: string;
  text: string;
}

export interface SendSingleSmsResponse {
  message: ClientOutgoingMessageDto;
  balance: ClientBalanceResponse;
}

export interface ParsedXlsxResponse {
  uploadId: string;
  filename: string;
  columns: string[];
  detectedPhoneColumn: string;
  totalRows: number;
  emptyRowsRemoved?: number;
  rows: Record<string, string>[];
  rowNumbers?: number[];
  maxSmsPdu?: number;
}

export interface LaunchCampaignRequest {
  uploadId: string;
  name?: string;
  senderNumber: string;
  phoneColumn: string;
  templateText: string;
}

export interface ClientCampaignDto {
  id: number;
  name: string;
  senderNumber: string;
  templateText: string;
  sourceFilename: string;
  hasSourceFile?: boolean;
  status: CampaignStatus;
  totalRows: number;
  validRows: number;
  skippedRows: number;
  totalPduEstimated: number;
  estimatedCostKopeks: number;
  queuedCount?: number;
  sentCount?: number;
  deliveredCount?: number;
  failedCount?: number;
  expiredCount?: number;
  createdAt: string;
  completedAt: string | null;
}

export interface ClientIncomingMessageDto {
  id: number;
  senderNumber: string;
  senderOperator: string | null;
  senderGar: string | null;
  receiverNumber: string;
  text: string;
  pdu: number;
  receivedAt: string;
}

export interface ClientLedgerTransactionDto {
  id: number;
  outgoingMessageId: string | null;
  txType: BalanceTxType;
  amountKopeks: number;
  balanceAfterKopeks: number;
  heldAfterKopeks: number;
  comment: string | null;
  createdAt: string;
}

// ============================================================================
// Admin Panel API DTOs
// ============================================================================

export interface AdminUserDto {
  id: number;
  email: string;
  fullName: string;
}

export interface AdminMeResponse {
  admin: AdminUserDto;
  csrfToken: string;
  appVersion: string;
}

export interface AdminTariffDto {
  id: number;
  name: string;
  priceRuKopeks: number;
  priceIntlKopeks: number | null;
  allowIntl: boolean;
  isActive: boolean;
  clientsCount?: number;
  createdAt: string;
  updatedAt: string;
}

export interface CreateTariffRequest {
  name: string;
  priceRuKopeks: number;
  priceIntlKopeks?: number | null;
  allowIntl?: boolean;
  isActive?: boolean;
}

export interface UpdateTariffRequest {
  name?: string;
  priceRuKopeks?: number;
  priceIntlKopeks?: number | null;
  allowIntl?: boolean;
  isActive?: boolean;
}

export interface AdminClientUserSummaryDto {
  id: number;
  email: string;
  fullName: string;
  isActive: boolean;
  lastLoginAt: string | null;
}

export interface AdminClientDto {
  id: number;
  companyName: string;
  contactName: string;
  tariffId: number;
  tariffName: string;
  priceRuKopeks: number;
  priceIntlKopeks: number | null;
  allowIntl: boolean;
  balanceKopeks: number;
  heldKopeks: number;
  availableKopeks: number;
  isActive: boolean;
  numbers: string[];
  users: AdminClientUserSummaryDto[];
  createdAt: string;
  updatedAt: string;
}

export interface CreateClientRequest {
  companyName: string;
  contactName: string;
  tariffId: number;
  email: string;
  password: string;
  fullName?: string;
  numbers?: string[];
  initialBalanceKopeks?: number;
  initialBalanceComment?: string;
}

export interface UpdateClientRequest {
  companyName?: string;
  contactName?: string;
  tariffId?: number;
  isActive?: boolean;
}

export interface AdminNumberDto {
  phoneNumber: string;
  regionCode: string | null;
  regionName: string | null;
  cityName: string | null;
  operator: string | null;
  garTerritory: string | null;
  blockStatus: string | null;
  dataStatus: string | null;
  smsIn: boolean;
  smsDomOut: boolean;
  smsIntOut: boolean;
  smsInMass: boolean;
  assignedClientId: number | null;
  assignedClientName: string | null;
  lastSyncedAt: string;
}

export interface AdminImpersonateResponse {
  ok: true;
  redirectUrl: string;
  clientId: number;
  companyName: string;
  expiresAt: string;
}

export interface AdminClientDeleteSummaryDto {
  clientId: number;
  companyName: string;
  contactName: string;
  balanceKopeks: number;
  heldKopeks: number;
  usersCount: number;
  assignedNumbers: string[];
  campaignsCount: number;
  outgoingMessagesCount: number;
  incomingMessagesCount: number;
  balanceTransactionsCount: number;
  procedureEventsCount: number;
  activeSessionsCount: number;
}

export interface AdminDeleteClientResponse {
  ok: true;
  deletedClientId: number;
  companyName: string;
  deleted: {
    users: number;
    sessions: number;
    clientNumbers: number;
    campaigns: number;
    outgoingMessages: number;
    incomingMessages: number;
    balanceTransactions: number;
    procedureEvents: number;
    webhookLogs: number;
    auditLogs: number;
    queueJobs: number;
    uploads: number;
  };
}

export interface AdminBillingSummaryDto {
  totalBalanceKopeks: number;
  totalHeldKopeks: number;
  totalAvailableKopeks: number;
  capturedTodayKopeks: number;
  capturedMonthKopeks: number;
  topupsMonthKopeks: number;
}

export interface AdminLedgerTransactionDto extends ClientLedgerTransactionDto {
  clientId: number;
  clientCompanyName: string;
  createdByAdminId: number | null;
  createdByAdminName: string | null;
}

export interface AdminBillingAdjustRequest {
  clientId: number;
  txType: 'topup' | 'adjustment';
  amountKopeks: number;
  comment: string;
}

export interface RemoteWebhooksStatusDto {
  runexisCurrentDlrUrl: string | null;
  runexisCurrentHookUrl: string | null;
  runexisWebhooksFetchError: string | null;
}

export interface SystemSettingsDto {
  runexisBaseUrl: string;
  runexisEmail: string;
  runexisPasswordSet: boolean;
  dlrTtlHours: number;
  sendRatePerSec: number;
  maxXlsxRows: number;
  maxSmsPdu: number;
  pollIntervalSec: number;
  numbersSyncIntervalMin: number;
  publicBaseUrl: string;
  webhookSecret: string;
  dlrWebhookUrl?: string;
  inboundWebhookUrl?: string;
  runexisCurrentDlrUrl?: string | null;
  runexisCurrentHookUrl?: string | null;
  runexisWebhooksFetchError?: string | null;
  lastNumbersSyncAt?: string | null;
  lastPollAt?: string | null;
  lastTtlCheckAt?: string | null;
  updatedAt?: string;
}

export interface UpdateSystemSettingsRequest {
  runexisBaseUrl?: string;
  runexisEmail?: string;
  runexisPassword?: string;
  clearRunexisPassword?: boolean;
  dlrTtlHours?: number;
  sendRatePerSec?: number;
  maxXlsxRows?: number;
  maxSmsPdu?: number;
  pollIntervalSec?: number;
  numbersSyncIntervalMin?: number;
  publicBaseUrl?: string;
}

export interface TestConnectionResponse {
  ok: boolean;
  accountEmail?: string;
  accountName?: string;
  tokenExpiresAt?: string | null;
  message: string;
}

export interface ProviderWebhookLogDto {
  id: number;
  hookType: 'delivery' | 'inbound';
  method: string;
  headers: Record<string, unknown>;
  payload: unknown;
  parsedOk: boolean;
  processingError: string | null;
  createdAt: string;
}

export interface QueueStatsDto {
  name: string;
  created: number;
  active: number;
  completed: number;
  failed: number;
}

export interface OutgoingStatusSummaryDto {
  queued: number;
  sending: number;
  sent: number;
  delivered: number;
  failed: number;
  expired: number;
}

export interface QueueHealthDto {
  queues: QueueStatsDto[];
  outgoingStatusSummary?: OutgoingStatusSummaryDto;
}

export type AdminSmsTaskKind = 'outgoing' | 'incoming';

export interface AdminSmsTaskDto {
  kind: AdminSmsTaskKind;
  id: string;
  clientId: number;
  clientCompanyName: string;
  campaignId: number | null;
  campaignName: string | null;
  senderNumber: string;
  senderOperator: string | null;
  senderGar: string | null;
  recipientNumber: string;
  recipientOperator: string | null;
  recipientGar: string | null;
  text: string;
  pdu: number;
  status: OutgoingMessageStatus | 'received';
  billingStatus: BillingStatus | null;
  heldKopeks: number;
  chargedKopeks: number;
  providerMessageId: string | null;
  providerErrorRaw: string | null;
  eventsCount: number;
  hasUndocumentedData: boolean;
  createdAt: string;
}

export interface AdminSmsProcedureEventDto {
  id: number;
  eventType: string;
  source: string;
  statusSummary: string;
  rawPayload: unknown;
  rawText: string | null;
  extraFields: Record<string, unknown> | null;
  createdAt: string;
}

export interface AdminQueueJobDto {
  id: string;
  name: string;
  state: string;
  retryCount: number;
  retryLimit: number;
  createdOn: string | null;
  startedOn: string | null;
  completedOn: string | null;
  data: unknown;
  output: unknown;
}

export interface AdminSmsTaskDetailDto {
  kind: AdminSmsTaskKind;
  id: string;
  clientId: number;
  clientCompanyName: string;
  clientContactName: string;
  campaignId: number | null;
  campaignName: string | null;
  senderNumber: string;
  senderOperator: string | null;
  senderGar: string | null;
  recipientNumber: string;
  recipientOperator: string | null;
  recipientGar: string | null;
  text: string;
  direction: PhoneDirection | null;
  estimatedPdu: number | null;
  actualPdu: number | null;
  pdu: number;
  pricePerPduKopeks: number | null;
  heldKopeks: number;
  chargedKopeks: number;
  status: OutgoingMessageStatus | 'received';
  billingStatus: BillingStatus | null;
  providerMessageId: string | null;
  providerSent: boolean | null;
  providerDelivered: boolean | null;
  clientErrorMessage: string | null;
  providerErrorRaw: string | null;
  createdAt: string;
  sentAt: string | null;
  deliveredAt: string | null;
  expiresAt: string | null;
  updatedAt: string | null;
  receivedAt: string | null;
  procedureEvents: AdminSmsProcedureEventDto[];
  relatedWebhooks: ProviderWebhookLogDto[];
  ledgerTransactions: ClientLedgerTransactionDto[];
  queueJobs: AdminQueueJobDto[];
}
