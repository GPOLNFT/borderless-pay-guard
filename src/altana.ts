import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { generatePrivateKey } from "viem/accounts";
import { parseUnits, type Address, type Hex } from "viem";
import {
  CELO,
  accountHasKey,
  createClient,
  deserializeSession,
  erc8004AgentCount,
  agentPageUrl,
  getKeys,
  keyHashForSessionOrKey,
  keyIdForSessionOrKey,
  parseAttribution,
  serializeSession,
  signerFromPrivateKey,
  type Client,
  type Session,
  type SerializedSession,
} from "@altananetwork/sdk";
import {
  APP_CODE,
  CELO_CHAIN_ID,
  CORRIDOR_KEYS,
  DEFAULT_ATTRIBUTION_TAG,
  TEXTILE_LIMIT_ORDER_REACTOR,
  TOKENS,
} from "./config.js";
import { appendAudit, readState, writeState } from "./store.js";
import { getCeloPublicClient } from "./textile.js";
import { requireAdminWallet } from "./wallet.js";

const SESSION_KEY_PATH = resolve(process.cwd(), "state", "session-secret.key");

export function createAltanaClient(): Client {
  return createClient({
    chains: [CELO],
    appCode: [APP_CODE, DEFAULT_ATTRIBUTION_TAG],
    agentIdentity: {
      name: "BorderlessPay Guard",
      description:
        "Policy-enforced cross-border contractor & supplier payout agent using Textile FX corridors and Altana scoped session keys on Celo mainnet.",
      endpoint: "https://github.com/celo-org/attribution-tags",
    },
  });
}

const CORRIDOR_SPEND_CAPS: Record<(typeof CORRIDOR_KEYS)[number], string> = {
  wBRL: "250",
  wARS: "50000",
  wMXN: "1000",
  wCOP: "200000",
  cNGN: "100000",
  IDRX: "1000000",
};

export function buildDefaultPermissions(spendCapUsdt: string, period: "day" | "week" | "month") {
  const corridorTransfers = CORRIDOR_KEYS.map((k) => ({
    to: TOKENS[k].address,
    signature: "transfer(address,uint256)",
  }));

  const corridorSpend = CORRIDOR_KEYS.map((k) => ({
    token: TOKENS[k].address,
    limit: parseUnits(CORRIDOR_SPEND_CAPS[k], TOKENS[k].decimals),
    period,
  }));

  return {
    calls: [
      { to: TOKENS.USDT.address, signature: "approve(address,uint256)" },
      { to: TEXTILE_LIMIT_ORDER_REACTOR },
      ...corridorTransfers,
    ],
    spend: [
      {
        token: TOKENS.USDT.address,
        limit: parseUnits(spendCapUsdt, TOKENS.USDT.decimals),
        period,
      },
      ...corridorSpend,
      {
        // Headroom for native CELO relay fees when paying fees in CELO
        limit: parseUnits("5", 18),
        period: "day" as const,
      },
    ],
  };
}

export async function grantScopedSession(params: {
  spendCapUsdt: string;
  period: "day" | "week" | "month";
  expiryHours: number;
}) {
  const { account, signer } = requireAdminWallet();
  const client = createAltanaClient();
  const wallet = await client.createWallet({ signer });

  const sessionPrivateKey = generatePrivateKey();
  mkdirSync(dirname(SESSION_KEY_PATH), { recursive: true });
  writeFileSync(SESSION_KEY_PATH, sessionPrivateKey, { mode: 0o600 });
  const sessionSigner = signerFromPrivateKey(sessionPrivateKey);

  const expiry = Math.floor(Date.now() / 1000) + Math.max(1, params.expiryHours) * 3600;
  const permissions = buildDefaultPermissions(params.spendCapUsdt, params.period);

  const quoteTrue = await client.quoteGrantSession({
    wallet,
    signer,
    sessionSigner,
    permissions,
    expiry,
    register: true,
    chainId: CELO_CHAIN_ID,
  });

  const result = await client.grantSession({
    wallet,
    signer,
    sessionSigner,
    permissions,
    expiry,
    register: quoteTrue.complete,
    chainId: CELO_CHAIN_ID,
  });

  if (result.status !== "granted") {
    const failedReasons = result.legs
      .filter((l) => l.status === "FAILED")
      .map((l) => `${l.kind}: ${l.reason ?? "failed"}`)
      .join("; ");
    throw new Error(`grantSession failed (${result.status}): ${failedReasons}`);
  }

  const serialized = serializeSession(result);
  const state = readState();
  state.walletAddress = account.address;
  state.activeSession = {
    publicKey: result.publicKey,
    sessionJson: JSON.stringify(serialized),
    spendCapUsdt: params.spendCapUsdt,
    period: params.period,
    expiresAt: expiry,
    allowlistedTargets: [
      `USD₮ approve (${TOKENS.USDT.address})`,
      `Textile LimitOrderReactor (${TEXTILE_LIMIT_ORDER_REACTOR})`,
      ...CORRIDOR_KEYS.map((k) => `${k} transfer (${TOKENS[k].address})`),
    ],
    grantTxHash: result.transactionHash as Hex,
    createdAt: new Date().toISOString(),
  };

  if (result.agentIdentities) {
    const celoIdentity = result.agentIdentities[CELO_CHAIN_ID];
    if (celoIdentity && celoIdentity.status === "registered") {
      state.agentId = celoIdentity.agentId;
      state.agentPageUrl = agentPageUrl(CELO_CHAIN_ID, celoIdentity.agentId);
      appendAudit({
        action: "erc8004_registered",
        status: "success",
        summary: `Registered ERC-8004 Agent #${celoIdentity.agentId} on Celo mainnet`,
        txHash: celoIdentity.transactionHash,
      });
    }
  }

  writeState(state);

  appendAudit({
    action: "session_grant",
    status: "success",
    summary: `Granted Altana session key (${params.spendCapUsdt} USD₮/${params.period}, ${params.expiryHours}h expiry)`,
    txHash: result.transactionHash,
    details: { publicKey: result.publicKey, expiry },
  });

  return result;
}

export function loadActiveSession(): Session {
  const state = readState();
  if (!state.activeSession) {
    throw new Error("No active session found. Grant one first (`npm run session:grant`).");
  }
  if (state.activeSession.revokedAt) {
    throw new Error(`Session was already revoked on-chain (${state.activeSession.revokeTxHash}).`);
  }
  if (!existsSync(SESSION_KEY_PATH)) {
    throw new Error("Session secret key file missing (state/session-secret.key). Grant a new session.");
  }
  const sessionKey = readFileSync(SESSION_KEY_PATH, "utf8").trim() as Hex;
  const sessionSigner = signerFromPrivateKey(sessionKey);
  const parsed = JSON.parse(state.activeSession.sessionJson) as SerializedSession;
  return deserializeSession(parsed, sessionSigner);
}

export async function revokeActiveSession() {
  const { signer } = requireAdminWallet();
  const client = createAltanaClient();
  const wallet = await client.createWallet({ signer });
  const state = readState();

  if (!state.activeSession) {
    throw new Error("No session to revoke.");
  }
  if (state.activeSession.revokedAt) {
    throw new Error(
      `Active session is already revoked (at ${state.activeSession.revokedAt}, tx=${state.activeSession.revokeTxHash ?? "unknown"}).`,
    );
  }

  let sessionOrKey: Session | Hex = state.activeSession.publicKey;
  try {
    sessionOrKey = loadActiveSession();
  } catch {
    // Public key fallback works even if secret file was deleted
  }

  const result = await client.revokeSession({
    wallet,
    signer,
    session: sessionOrKey,
    chainId: CELO_CHAIN_ID,
  });

  state.activeSession.revokedAt = new Date().toISOString();
  state.activeSession.revokeTxHash = result.transactionHash;
  writeState(state);

  appendAudit({
    action: "session_revoke",
    status: "success",
    summary: `Revoked Altana session key on Celo mainnet`,
    txHash: result.transactionHash,
  });

  return result;
}

export async function verifyTxAttribution(txInput: Hex): Promise<string[]> {
  try {
    const parsed = parseAttribution(txInput);
    return parsed?.codes ?? [];
  } catch {
    return [];
  }
}

export async function readAgentIdentityCount(address: Address): Promise<number> {
  try {
    const count = await erc8004AgentCount(CELO, address);
    return Number(count);
  } catch {
    return 0;
  }
}

const KEYSTORE_VIEW_ABI = [
  {
    name: "getKeys",
    type: "function",
    stateMutability: "view",
    inputs: [{ name: "user", type: "address" }],
    outputs: [{ type: "bytes32[]" }],
  },
  {
    name: "isValidKey",
    type: "function",
    stateMutability: "view",
    inputs: [
      { name: "user", type: "address" },
      { name: "keyId", type: "bytes32" },
    ],
    outputs: [{ type: "bool" }],
  },
] as const;

export async function inspectKeystoreSession(walletOverride?: Address) {
  const state = readState();
  const walletAddress =
    walletOverride ?? state.walletAddress ?? requireAdminWallet().account.address;
  const pub = getCeloPublicClient();

  const code = await pub.getCode({ address: walletAddress });
  const smartAccountCodePresent = Boolean(code && code !== "0x");

  let smartAccountKeys: Array<{
    keyHash: Hex;
    keyType: number;
    expiry: number;
    expiryIso: string | null;
    isSuperAdmin: boolean;
    publicKey: Hex;
  }> = [];

  try {
    const accountKeys = await getKeys(pub as unknown as Parameters<typeof getKeys>[0], walletAddress);
    smartAccountKeys = accountKeys.keys.map((k, idx) => ({
      keyHash: accountKeys.keyHashes[idx]!,
      keyType: k.keyType,
      expiry: k.expiry,
      expiryIso: k.expiry > 0 ? new Date(k.expiry * 1000).toISOString() : null,
      isSuperAdmin: k.isSuperAdmin,
      publicKey: k.publicKey,
    }));
  } catch {
    smartAccountKeys = [];
  }

  let keyStoreKeyIds: Hex[] = [];
  try {
    keyStoreKeyIds = (await pub.readContract({
      address: CELO.keyStore,
      abi: KEYSTORE_VIEW_ABI,
      functionName: "getKeys",
      args: [walletAddress],
    })) as Hex[];
  } catch {
    keyStoreKeyIds = [];
  }

  const keyStoreEntries = await Promise.all(
    keyStoreKeyIds.map(async (keyId) => {
      const isValidKey = await pub.readContract({
        address: CELO.keyStore,
        abi: KEYSTORE_VIEW_ABI,
        functionName: "isValidKey",
        args: [walletAddress, keyId],
      });
      return { keyId, isValidKey: Boolean(isValidKey) };
    }),
  );

  let localSession: Record<string, unknown> | null = null;
  if (state.activeSession) {
    let sessionOrKey: Session | Hex = state.activeSession.publicKey;
    try {
      sessionOrKey = loadActiveSession();
    } catch {
      // Public key fallback works even if secret file is absent
    }
    const keyHash = keyHashForSessionOrKey(sessionOrKey);
    const keyId = keyIdForSessionOrKey(sessionOrKey);
    const [onAccount, onKeyStore] = await Promise.all([
      accountHasKey(pub as unknown as Parameters<typeof accountHasKey>[0], walletAddress, keyHash),
      pub.readContract({
        address: CELO.keyStore,
        abi: KEYSTORE_VIEW_ABI,
        functionName: "isValidKey",
        args: [walletAddress, keyId],
      }),
    ]);

    localSession = {
      keyId,
      keyHash,
      publicKey: state.activeSession.publicKey,
      accountHasKey: onAccount,
      keyStoreIsValid: Boolean(onKeyStore),
      spendCapUsdt: state.activeSession.spendCapUsdt,
      period: state.activeSession.period,
      expiresAt: state.activeSession.expiresAt,
      expiresAtIso: new Date(state.activeSession.expiresAt * 1000).toISOString(),
      allowlistedTargets: state.activeSession.allowlistedTargets,
      grantTxHash: state.activeSession.grantTxHash,
      revokedAt: state.activeSession.revokedAt ?? null,
      revokeTxHash: state.activeSession.revokeTxHash ?? null,
    };
  }

  return {
    chainId: CELO_CHAIN_ID,
    walletAddress,
    keyStoreAddress: CELO.keyStore,
    smartAccountCodePresent,
    smartAccountKeys,
    keyStoreEntries,
    localSession,
  };
}
