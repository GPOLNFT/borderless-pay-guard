import { randomBytes } from "node:crypto";
import {
  createPublicClient,
  erc20Abi,
  formatUnits,
  http,
  parseUnits,
  toHex,
  type Address,
  type Hex,
  type LocalAccount,
} from "viem";
import { celo } from "viem/chains";
import {
  CELO_CHAIN_ID,
  CELO_RPC_URL,
  TEXTILE_API_BASE,
  TOKENS,
  type TokenInfo,
} from "./config.js";

export interface PreviewQuoteResult {
  corridor: string;
  sellToken: TokenInfo;
  buyToken: TokenInfo;
  sellAmountRaw: string;
  sellAmountDisplay: string;
  buyAmountRaw: string;
  buyAmountDisplay: string;
  feeAmountRaw: string;
  effectiveRate: string;
  status: string;
  reason?: string;
}

export interface FirmQuoteResult {
  rfqId: string;
  claimToken: string;
  quote: {
    takerPays: string;
    buyAmount: string;
    feeAmount: string;
    spender: Address;
    expiresAt: string;
  };
  transactions: {
    approval?: { to: Address; data: Hex; value?: string | number | bigint };
    swap: { to: Address; data: Hex; value?: string | number | bigint };
  };
}

export function getCeloPublicClient() {
  return createPublicClient({
    chain: celo,
    transport: http(CELO_RPC_URL),
  });
}

async function textileApi<T>(
  path: string,
  opts: { method?: string; body?: unknown; claim?: string } = {},
): Promise<T> {
  const apiKey = process.env.TEXTILE_API_KEY?.trim();
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    ...(opts.claim ? { "X-Rfq-Claim": opts.claim } : {}),
  };

  const res = await fetch(`${TEXTILE_API_BASE}${path}`, {
    method: opts.method ?? "GET",
    headers,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
    signal: AbortSignal.timeout(75_000),
  });

  const json = (await res.json()) as { data?: T; error?: { code?: string; message?: string; details?: Record<string, unknown> } };
  if (!res.ok) {
    const err = json.error ?? {};
    const detailMsg = err.details?.reason ? ` (${String(err.details.reason)})` : "";
    throw Object.assign(
      new Error((err.message ?? `Textile API HTTP ${res.status}`) + detailMsg),
      { status: res.status, code: err.code, details: err.details },
    );
  }
  return json.data as T;
}

export async function getTokenDecimals(tokenAddress: Address, fallback: number): Promise<number> {
  try {
    const pub = getCeloPublicClient();
    const dec = await pub.readContract({
      address: tokenAddress,
      abi: erc20Abi,
      functionName: "decimals",
    });
    return Number(dec);
  } catch {
    return fallback;
  }
}

export async function previewCorridorQuote(
  buyTokenInfo: TokenInfo,
  usdtAmountDisplay: string,
): Promise<PreviewQuoteResult> {
  const sellToken = TOKENS.USDT;
  const sellAmount = parseUnits(usdtAmountDisplay, sellToken.decimals);
  const buyDecimals = await getTokenDecimals(buyTokenInfo.address, buyTokenInfo.decimals);

  const data = await textileApi<{
    status: string;
    sellAmount?: string;
    buyAmount?: string;
    feeAmount?: string;
    reason?: string;
  }>("/rfq/preview", {
    method: "POST",
    body: {
      chainId: CELO_CHAIN_ID,
      sellToken: sellToken.address,
      buyToken: buyTokenInfo.address,
      sellAmount: sellAmount.toString(),
    },
  });

  const buyRaw = data.buyAmount ?? "0";
  const buyDisplay = formatUnits(BigInt(buyRaw), buyDecimals);
  const sellFloat = Number(usdtAmountDisplay);
  const buyFloat = Number(buyDisplay);
  const effectiveRate = sellFloat > 0 ? (buyFloat / sellFloat).toFixed(4) : "0";

  return {
    corridor: `${sellToken.symbol} -> ${buyTokenInfo.symbol}`,
    sellToken,
    buyToken: { ...buyTokenInfo, decimals: buyDecimals },
    sellAmountRaw: sellAmount.toString(),
    sellAmountDisplay: usdtAmountDisplay,
    buyAmountRaw: buyRaw,
    buyAmountDisplay: buyDisplay,
    feeAmountRaw: data.feeAmount ?? "0",
    effectiveRate,
    status: data.status,
    reason: data.reason,
  };
}

export async function signTakerProof(account: LocalAccount) {
  const nonce = toHex(randomBytes(32));
  const issuedAt = Date.now();
  const signature = await account.signTypedData({
    domain: {
      name: "Textile Taker Control",
      version: "1",
      chainId: CELO_CHAIN_ID,
    },
    types: {
      TakerControl: [
        { name: "taker", type: "address" },
        { name: "chainId", type: "uint256" },
        { name: "nonce", type: "bytes32" },
        { name: "issuedAt", type: "uint256" },
      ],
    },
    primaryType: "TakerControl",
    message: {
      taker: account.address,
      chainId: BigInt(CELO_CHAIN_ID),
      nonce,
      issuedAt: BigInt(issuedAt),
    },
  });
  return { nonce, issuedAt, signature };
}

export async function requestFirmQuote(params: {
  account: LocalAccount;
  buyToken: TokenInfo;
  usdtAmountDisplay: string;
}): Promise<FirmQuoteResult> {
  const sellToken = TOKENS.USDT;
  const sellAmount = parseUnits(params.usdtAmountDisplay, sellToken.decimals);
  const useApiKey = Boolean(process.env.TEXTILE_API_KEY?.trim());

  const body: Record<string, unknown> = {
    chainId: CELO_CHAIN_ID,
    sellToken: sellToken.address,
    buyToken: params.buyToken.address,
    sellAmount: sellAmount.toString(),
    taker: params.account.address,
  };

  if (!useApiKey) {
    body.takerProof = await signTakerProof(params.account);
  }

  const firm = await textileApi<FirmQuoteResult & { status: string; reason?: string }>("/rfq/request", {
    method: "POST",
    body,
  });

  if (firm.status === "no_quote") {
    throw new Error(`No firm quote available for ${params.buyToken.symbol}: ${firm.reason ?? "liquidity unavailable"}`);
  }

  return firm;
}

export async function reportSwapToTextile(params: {
  rfqId: string;
  claimToken: string;
  txHash: Hex;
}): Promise<{ status: string; raw: unknown }> {
  try {
    await textileApi(`/rfq/${params.rfqId}/submit`, {
      method: "POST",
      body: { txHash: params.txHash },
      claim: params.claimToken,
    });
    const status = await textileApi<{ status?: string }>(`/rfq/${params.rfqId}`, {
      claim: params.claimToken,
    });
    return { status: status?.status ?? "submitted", raw: status };
  } catch (err) {
    // Reporting is advisory once tx is mined onchain; log warning instead of failing settled payout.
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`[Textile FX] Fill report warning for ${params.rfqId}: ${message}`);
    return { status: "submit_warning", raw: message };
  }
}
