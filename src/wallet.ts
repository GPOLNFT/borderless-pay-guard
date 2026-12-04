import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { english, generateMnemonic, mnemonicToAccount, privateKeyToAccount } from "viem/accounts";
import { toHex, type Hex, type LocalAccount } from "viem";
import { signerFromPrivateKey, type Signer } from "@altananetwork/sdk";
import { DEFAULT_ATTRIBUTION_TAG } from "./config.js";
import { appendAudit, readState, writeState } from "./store.js";

export interface WalletInitResult {
  address: `0x${string}`;
  mnemonic?: string;
  alreadyExisted: boolean;
  envPath: string;
}

export function initOrLoadWallet(): WalletInitResult {
  const envPath = resolve(process.cwd(), ".env");
  const existingKey = process.env.AGENT_PRIVATE_KEY?.trim() as Hex | undefined;

  if (existingKey && existingKey.startsWith("0x")) {
    const account = privateKeyToAccount(existingKey);
    const state = readState();
    if (state.walletAddress !== account.address) {
      state.walletAddress = account.address;
      writeState(state);
    }
    return { address: account.address, alreadyExisted: true, envPath };
  }

  if (existsSync(envPath)) {
    const raw = readFileSync(envPath, "utf8");
    const match = raw.match(/^AGENT_PRIVATE_KEY=(.+)$/m);
    if (match?.[1]?.trim().startsWith("0x")) {
      const key = match[1].trim() as Hex;
      process.env.AGENT_PRIVATE_KEY = key;
      const account = privateKeyToAccount(key);
      return { address: account.address, alreadyExisted: true, envPath };
    }
  }

  const mnemonic = generateMnemonic(english);
  const account = mnemonicToAccount(mnemonic);
  const hdKey = account.getHdKey();
  if (!hdKey.privateKey) {
    throw new Error("Failed to derive private key from generated mnemonic");
  }
  const privateKey = toHex(hdKey.privateKey);

  const envContent = [
    "# BorderlessPay Guard — Local Secrets (NEVER commit .env to GitHub)",
    `AGENT_PRIVATE_KEY=${privateKey}`,
    `ATTRIBUTION_TAG=${DEFAULT_ATTRIBUTION_TAG}`,
    `CELO_RPC_URL=https://forno.celo.org`,
    `PORT=3420`,
    "",
  ].join("\n");

  writeFileSync(envPath, envContent, { mode: 0o600 });
  process.env.AGENT_PRIVATE_KEY = privateKey;

  const state = readState();
  state.walletAddress = account.address;
  writeState(state);

  appendAudit({
    action: "wallet_init",
    status: "success",
    summary: `Initialized EIP-7702 Altana/EOA wallet ${account.address}`,
  });

  return {
    address: account.address,
    mnemonic,
    alreadyExisted: false,
    envPath,
  };
}

export function requireAdminWallet(): {
  account: LocalAccount;
  signer: Signer;
  privateKey: Hex;
} {
  const key = process.env.AGENT_PRIVATE_KEY?.trim() as Hex | undefined;
  if (!key || !key.startsWith("0x")) {
    throw new Error("AGENT_PRIVATE_KEY is missing. Run `npm run wallet:init` first.");
  }
  const account = privateKeyToAccount(key);
  const signer = signerFromPrivateKey(key);
  return { account, signer, privateKey: key };
}
