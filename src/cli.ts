import { loadEnv } from "./env.js";
loadEnv();

import { resolveCorridorToken } from "./config.js";
import {
  executeBatchPayout,
  executeGuardedPayout,
  getFullStatus,
  grantScopedSession,
  inspectKeystoreSession,
  previewCorridorQuote,
  revokeActiveSession,
  runPolicyBreachDemo,
  transferCorridorBalance,
} from "./agent.js";
import { initOrLoadWallet } from "./wallet.js";

function getFlag(args: string[], name: string, fallback?: string): string | undefined {
  const idx = args.indexOf(`--${name}`);
  if (idx !== -1 && args[idx + 1] && !args[idx + 1].startsWith("--")) {
    return args[idx + 1];
  }
  return fallback;
}

async function main() {
  const [, , cmd = "wallet:status", ...args] = process.argv;

  switch (cmd) {
    case "wallet:init": {
      const res = initOrLoadWallet();
      console.log("\n=== BorderlessPay Guard Wallet ===");
      console.log(`Address (Celo Mainnet & Altana Smart Wallet): ${res.address}`);
      if (res.alreadyExisted) {
        console.log(`Status: Loaded existing wallet from ${res.envPath}`);
      } else {
        console.log(`12-Word Seed Phrase (SAVE THIS SECURELY — NEVER SHARE OR COMMIT):`);
        console.log(`\n  ${res.mnemonic}\n`);
        console.log(`Saved private key to ${res.envPath} (gitignored).`);
      }
      console.log("Next: Paste this address in Loops House 'Add your agent wallet' and fund it with CELO + USD₮.\n");
      break;
    }

    case "wallet:status": {
      const status = await getFullStatus();
      console.log(JSON.stringify(status, null, 2));
      break;
    }

    case "quote": {
      const corridor = args[0] ?? getFlag(args, "corridor", "wBRL")!;
      const amount = args[1] ?? getFlag(args, "amount", "2")!;
      const token = resolveCorridorToken(corridor);
      const quote = await previewCorridorQuote(token, amount);
      console.log(JSON.stringify(quote, null, 2));
      break;
    }

    case "session:grant": {
      const cap = getFlag(args, "cap", "3.5")!;
      const period = (getFlag(args, "period", "week") ?? "week") as "day" | "week" | "month";
      const hours = Number(getFlag(args, "hours", "48"));
      const res = await grantScopedSession({ spendCapUsdt: cap, period, expiryHours: hours });
      console.log("Session granted on Celo mainnet!");
      console.log("Public Key:", res.publicKey);
      console.log("TX Hash:", res.transactionHash);
      break;
    }

    case "payout": {
      const corridor = getFlag(args, "corridor", "wBRL")!;
      const amount = getFlag(args, "amount", "1.5")!;
      const to = getFlag(args, "to");
      const memo = getFlag(args, "memo", "Atlas Studio Contractor Payout");
      if (!to) {
        throw new Error("Missing --to 0xRecipientAddress");
      }
      const res = await executeGuardedPayout({
        corridor,
        usdtAmount: amount,
        recipient: to,
        memo,
      });
      console.log(JSON.stringify(res, null, 2));
      break;
    }

    case "payout:batch": {
      const corridor = getFlag(args, "corridor", "wBRL")!;
      const itemsRaw = getFlag(args, "items");
      if (!itemsRaw) {
        throw new Error("Missing --items 0xAddr1:1.2,0xAddr2:1.5");
      }
      const items = itemsRaw.split(",").map((entry, idx) => {
        const [to, amt] = entry.trim().split(":");
        return {
          corridor,
          recipient: to,
          usdtAmount: amt ?? "1.2",
          memo: `Atlas Studio Batch Payout #${idx + 1}`,
        };
      });
      const res = await executeBatchPayout(items);
      console.log(JSON.stringify(res, null, 2));
      break;
    }

    case "transfer": {
      const corridor = getFlag(args, "corridor", "wBRL")!;
      const to = getFlag(args, "to");
      const amount = getFlag(args, "amount");
      const memo = getFlag(args, "memo", "Atlas Studio Corridor Disbursement");
      if (!to) throw new Error("Missing --to 0xRecipientAddress");
      const res = await transferCorridorBalance({ corridor, recipient: to, amount, memo });
      console.log(JSON.stringify(res, null, 2));
      break;
    }

    case "demo:guard": {
      const res = await runPolicyBreachDemo();
      console.log(JSON.stringify(res, null, 2));
      break;
    }

    case "session:revoke": {
      const res = await revokeActiveSession();
      console.log("Session revoked on Celo mainnet!");
      console.log("TX Hash:", res.transactionHash);
      break;
    }

    case "keystore:verify": {
      const address = getFlag(args, "address") as `0x${string}` | undefined;
      const res = await inspectKeystoreSession(address);
      console.log(JSON.stringify(res, null, 2));
      break;
    }

    default:
      console.error(`Unknown command: ${cmd}`);
      process.exit(1);
  }
}

main().catch((err) => {
  console.error("ERROR:", err instanceof Error ? err.message : err);
  process.exit(1);
});
