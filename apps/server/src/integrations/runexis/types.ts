export interface ProviderAccountInfo {
  name: string;
  email: string;
  type: string;
  firstName?: string;
  lastName?: string;
  midName?: string;
  createdAt?: string;
  tokenExpire?: string | null;
}

export interface ProviderNumberRecord {
  phoneNumber: string; // 11-digit 7XXXXXXXXXX
  regionCode: string;
  regionName: string;
  cityName: string;
  blockStatus: string;
  dataStatus: string;
  rawMeta: Record<string, unknown>;
}

export interface ProviderNumberSmsAccount {
  hookUrls: string[];
  dlrUrls: string[];
  in: boolean;
  domOut: boolean;
  intOut: boolean;
  inMass: boolean;
}

export interface ProviderSendSmsInput {
  fromNumber: string;
  toNumber: string;
  text: string;
}

export interface ProviderSendSmsResult {
  id: string;
  pdu: number;
  requestId?: string;
  rawResponse?: unknown;
}

export interface ProviderSmsStatQuery {
  from: string; // 'YYYY-MM-DD HH:mm:ss'
  to: string;
  senderNumbers?: string[];
  receiverNumbers?: string[];
  incoming?: boolean;
  page?: number;
  limit?: number;
}

export interface ProviderSmsStatItem {
  smsId: string;
  date: string;
  senderNumber: string;
  receiverNumber: string;
  message: string;
  incoming: boolean;
  pdu?: number;
  sent: boolean;
  delivered: boolean;
  rawItem?: Record<string, unknown>;
}

export interface ProviderSmsStatResponse {
  data: ProviderSmsStatItem[];
  meta: {
    total: number;
    page: number;
    limit: number;
  };
}

export interface ProviderSmsSettings {
  hookUrl: string | null;
  dlrUrl?: string | null;
  in: boolean;
  domOut: boolean;
  intOut: boolean;
}

export interface SmsProviderClient {
  testConnection(): Promise<ProviderAccountInfo>;
  listActiveNumbers(): Promise<ProviderNumberRecord[]>;
  getNumberSmsAccount(phoneNumber: string): Promise<ProviderNumberSmsAccount | null>;
  sendSms(input: ProviderSendSmsInput): Promise<ProviderSendSmsResult>;
  getSmsStatistic(query: ProviderSmsStatQuery): Promise<ProviderSmsStatResponse>;
  getSmsSettings(): Promise<ProviderSmsSettings>;
  setGlobalDlrUrl(url: string | null): Promise<void>;
  setGlobalHookUrl(url: string | null): Promise<void>;
  clearAuthCache(): void;
}
