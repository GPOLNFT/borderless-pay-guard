import type { Address } from "viem";

export const CELO_CHAIN_ID = 42220;
export const CELO_RPC_URL = process.env.CELO_RPC_URL ?? "https://forno.celo.org";
export const CELOSCAN_TX_URL = "https://celoscan.io/tx/";
export const CELOSCAN_ADDRESS_URL = "https://celoscan.io/address/";

export const DEFAULT_ATTRIBUTION_TAG = process.env.ATTRIBUTION_TAG ?? "celo_6c45c5df7df6";
export const APP_CODE = "borderless_pay_guard";

export const TEXTILE_API_BASE = process.env.TEXTILE_API ?? "https://api.textilecredit.com/v2";
export const TEXTILE_LIMIT_ORDER_REACTOR = "0xa9AA0a64769cBed4d3B1Ceb4Df01CdE915C235b3" as Address;

export interface TokenInfo {
  symbol: string;
  name: string;
  country: string;
  currency: string;
  address: Address;
  decimals: number;
  ripioRampCode?: string;
}

export const TOKENS: Record<string, TokenInfo> = {
  USDT: {
    symbol: "USD₮",
    name: "Tether USD (Celo)",
    country: "Global",
    currency: "USD",
    address: "0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e",
    decimals: 6,
  },
  wBRL: {
    symbol: "wBRL",
    name: "Ripio Wrapped BRL",
    country: "Brazil",
    currency: "BRL",
    address: "0xD76f5Faf6888e24D9F04Bf92a0c8B921FE4390e0",
    decimals: 18,
    ripioRampCode: "BR",
  },
  wARS: {
    symbol: "wARS",
    name: "Ripio Wrapped ARS",
    country: "Argentina",
    currency: "ARS",
    address: "0x0DC4F92879B7670e5f4e4e6e3c801D229129D90D",
    decimals: 18,
    ripioRampCode: "AR",
  },
  wMXN: {
    symbol: "wMXN",
    name: "Ripio Wrapped MXN",
    country: "Mexico",
    currency: "MXN",
    address: "0x337E7456B420bD3481e7FA61fA9850343d610d34",
    decimals: 18,
    ripioRampCode: "MX",
  },
  wCOP: {
    symbol: "wCOP",
    name: "Ripio Wrapped COP",
    country: "Colombia",
    currency: "COP",
    address: "0x8a1D45e102e886510e891d2Ec656a708991e2D76",
    decimals: 18,
    ripioRampCode: "CO",
  },
  cNGN: {
    symbol: "cNGN",
    name: "Compliant Naira",
    country: "Nigeria",
    currency: "NGN",
    address: "0xF6829D7393dAe24509eb1E52eE8e572e2E271a4f",
    decimals: 6,
  },
  IDRX: {
    symbol: "IDRX",
    name: "Indonesian Rupiah Token",
    country: "Indonesia",
    currency: "IDR",
    address: "0x18Bc5bcC660cf2B9cE3cd51a404aFe1a0cBD3C22",
    decimals: 2,
  },
};

export const CORRIDOR_KEYS = ["wBRL", "wARS", "wMXN", "wCOP", "cNGN", "IDRX"] as const;
export type CorridorKey = (typeof CORRIDOR_KEYS)[number];

export function resolveCorridorToken(input: string): TokenInfo {
  const match = Object.entries(TOKENS).find(
    ([key, val]) =>
      key.toLowerCase() === input.trim().toLowerCase() ||
      val.symbol.toLowerCase() === input.trim().toLowerCase(),
  );
  if (!match) {
    throw new Error(
      `Unsupported corridor token "${input}". Supported: ${CORRIDOR_KEYS.join(", ")}`,
    );
  }
  return match[1];
}

export function buildRipioRampUrl(token: TokenInfo, recipient: Address, amountDisplay: string): string | null {
  if (!token.ripioRampCode) return null;
  const params = new URLSearchParams({
    country: token.ripioRampCode,
    chain: String(CELO_CHAIN_ID),
    token: token.symbol.toUpperCase(),
    amount: amountDisplay,
    address: recipient,
  });
  return `https://ramp.ripio.com/?${params.toString()}`;
}
