import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

export interface StoredSessionRecord {
  keyId?: string;
  publicKey: `0x${string}`;
  privateKey?: `0x${string}`;
  sessionJson: string;
  spendCapUsdt: string;
  period: "day" | "week" | "month";
  expiresAt: number;
  allowlistedTargets: string[];
  grantTxHash: `0x${string}`;
  createdAt: string;
  revokedAt?: string;
  revokeTxHash?: `0x${string}`;
}

export interface AuditEntry {
  id: string;
  timestamp: string;
  action:
    | "wallet_init"
    | "session_grant"
    | "payout_executed"
    | "policy_breach_blocked"
    | "session_revoke"
    | "erc8004_registered";
  status: "success" | "blocked" | "failed";
  summary: string;
  txHash?: string;
  corridor?: string;
  recipient?: string;
  usdtSpent?: string;
  localReceived?: string;
  attributionCodes?: string[];
  details?: Record<string, unknown>;
}

export interface AppState {
  walletAddress?: `0x${string}`;
  agentId?: string;
  agentPageUrl?: string;
  activeSession?: StoredSessionRecord;
  auditLog: AuditEntry[];
}

const STATE_PATH = resolve(process.cwd(), "state", "agent-state.json");

export function readState(): AppState {
  if (!existsSync(STATE_PATH)) {
    return { auditLog: [] };
  }
  try {
    return JSON.parse(readFileSync(STATE_PATH, "utf8")) as AppState;
  } catch {
    return { auditLog: [] };
  }
}

export function writeState(state: AppState): void {
  mkdirSync(dirname(STATE_PATH), { recursive: true });
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2), "utf8");
}

export function appendAudit(entry: Omit<AuditEntry, "id" | "timestamp">): AuditEntry {
  const state = readState();
  const full: AuditEntry = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    timestamp: new Date().toISOString(),
    ...entry,
  };
  state.auditLog.unshift(full);
  state.auditLog = state.auditLog.slice(0, 100);
  writeState(state);
  return full;
}
