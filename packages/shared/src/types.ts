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
  total: number;
  page: number;
  limit: number;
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

export interface ClientMeResponse {
  user: ClientUserDto;
  client: ClientAccountDto;
  numbers: ClientNumberDto[];
  csrfToken: string;
  appVersion: string;
}

export interface ClientBalanceResponse {
  balanceKopeks: number;
  heldKopeks: number;
  availableKopeks: number;
}

export interface ClientOutgoingMessageDto {
  id: string;
  campaignId: number | null;
  campaignName: string | null;
  senderNumber: string;
  recipientNumber: string;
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
  rows: Record<string, string>[];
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
  lastNumbersSyncAt?: string | null;
  lastPollAt?: string | null;
}

export interface UpdateSystemSettingsRequest {
  runexisBaseUrl?: string;
  runexisEmail?: string;
  runexisPassword?: string;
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

export interface QueueHealthDto {
  queues: QueueStatsDto[];
}
