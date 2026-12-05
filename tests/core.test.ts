import test from "node:test";
import assert from "node:assert/strict";
import { attributionCodes, attributionTag, parseAttribution } from "@altananetwork/sdk";
import { encodeFunctionData, erc20Abi, verifyTypedData, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  APP_CODE,
  buildRipioRampUrl,
  CELO_CHAIN_ID,
  DEFAULT_ATTRIBUTION_TAG,
  resolveCorridorToken,
  TOKENS,
} from "../src/config.js";
import { buildDefaultPermissions } from "../src/altana.js";
import { requestFirmQuote, signTakerProof } from "../src/textile.js";
import { assertAllowedRecipient, executeGuardedPayout, runPolicyBreachDemo } from "../src/agent.js";

test("ERC-8021 attribution tag roundtrip includes celo_6c45c5df7df6", () => {
  const codes = attributionCodes([APP_CODE, DEFAULT_ATTRIBUTION_TAG]);
  assert.deepEqual(codes, ["altana", APP_CODE, DEFAULT_ATTRIBUTION_TAG]);

  const suffix = attributionTag(codes);
  const baseCalldata = encodeFunctionData({
    abi: erc20Abi,
    functionName: "transfer",
    args: ["0x000000000000000000000000000000000000dEaD", 1000n],
  });
  const tagged = `${baseCalldata}${suffix.slice(2)}` as Hex;
  const parsed = parseAttribution(tagged);
  assert.ok(parsed);
  assert.deepEqual(parsed.codes, ["altana", APP_CODE, DEFAULT_ATTRIBUTION_TAG]);
});

test("Corridor resolution and Ripio ramp URL builder", () => {
  const brl = resolveCorridorToken("wBRL");
  assert.equal(brl.address, TOKENS.wBRL.address);

  const ramp = buildRipioRampUrl(brl, "0x000000000000000000000000000000000000dEaD", "10");
  assert.ok(ramp?.includes("chain=42220"));
  assert.ok(ramp?.includes("token=WBRL"));
});

test("Altana default session permissions scope contracts and USD₮ + corridor caps", () => {
  const perms = buildDefaultPermissions("3.5", "week");
  assert.ok(perms.calls.length >= 8);
  assert.equal(perms.spend[0].limit, 3_500_000n);
  assert.equal(perms.spend[0].period, "week");
  assert.ok(perms.spend.some((s) => s.token === TOKENS.wBRL.address));
});

test("signTakerProof produces valid EIP-712 TakerControl signature", async () => {
  const account = privateKeyToAccount(("0x" + "11".repeat(32)) as Hex);
  const proof = await signTakerProof(account);
  const valid = await verifyTypedData({
    address: account.address,
    domain: { name: "Textile Taker Control", version: "1", chainId: CELO_CHAIN_ID },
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
      nonce: proof.nonce as Hex,
      issuedAt: BigInt(proof.issuedAt),
    },
    signature: proof.signature,
  });
  assert.equal(valid, true);
});

test("requestFirmQuote attaches takerProof when TEXTILE_API_KEY is unset", async () => {
  const account = privateKeyToAccount(("0x" + "22".repeat(32)) as Hex);
  const prevFetch = globalThis.fetch;
  const prevKey = process.env.TEXTILE_API_KEY;
  delete process.env.TEXTILE_API_KEY;
  let capturedBody: Record<string, unknown> | undefined;

  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response(
      JSON.stringify({
        data: {
          rfqId: "rfq_test",
          claimToken: "claim_test",
          status: "quoted",
          quote: {
            takerPays: "1200000",
            buyAmount: "6500000000000000000",
            feeAmount: "200",
            spender: "0xa9AA0a64769cBed4d3B1Ceb4Df01CdE915C235b3",
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          },
          transactions: {
            swap: { to: "0xa9AA0a64769cBed4d3B1Ceb4Df01CdE915C235b3", data: "0x1234" },
          },
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    const firm = await requestFirmQuote({ account, buyToken: TOKENS.wBRL, usdtAmountDisplay: "1.2" });
    assert.equal(firm.rfqId, "rfq_test");
    assert.ok(capturedBody?.takerProof);
  } finally {
    globalThis.fetch = prevFetch;
    if (prevKey !== undefined) process.env.TEXTILE_API_KEY = prevKey;
  }
});

test("executeGuardedPayout enforces self-guard, zero-delta abort, and swap+transfer attribution", async () => {
  const account = privateKeyToAccount(("0x" + "33".repeat(32)) as Hex);
  const externalRecipient = "0xcef6fb52a38dad35f4b6ba4f9062a62cc16c1ebc" as Address;
  const fakeSwapHash = ("0x" + "aa".repeat(32)) as Hex;
  const fakeTransferHash = ("0x" + "bb".repeat(32)) as Hex;
  const tagSuffix = attributionTag(attributionCodes([APP_CODE, DEFAULT_ATTRIBUTION_TAG])).slice(2);

  // 1. Self-recipient must be rejected
  await assert.rejects(
    executeGuardedPayout(
      { corridor: "wBRL", usdtAmount: "1.2", recipient: account.address },
      { getAdmin: () => ({ account, signer: {} as never, privateKey: ("0x" + "33".repeat(32)) as Hex }) },
    ),
    /external recipient/i,
  );

  // 2. Zero balance delta must abort instead of falling back to quote.buyAmount
  let wbrlReadCount = 0;
  const makeMockDeps = (buyAfter: bigint) => ({
    getAdmin: () => ({ account, signer: {} as never, privateKey: ("0x" + "33".repeat(32)) as Hex }),
    readStateFn: () => ({ auditLog: [] }),
    appendAuditFn: () => {},
    loadSession: () => ({} as never),
    createClient: () =>
      ({
        execute: async ({ calls }: { calls: unknown[] }) => ({
          status: "CONFIRMED",
          transactionHash: calls.length >= 1 && wbrlReadCount === 1 ? fakeSwapHash : fakeTransferHash,
        }),
      }) as never,
    getPublicClient: () =>
      ({
        readContract: async ({ address, functionName }: { address: Address; functionName: string }) => {
          if (functionName === "decimals") return 18;
          if (functionName === "allowance") return 10_000_000n;
          if (address === TOKENS.USDT.address) return 5_000_000n;
          if (address === TOKENS.wBRL.address) {
            wbrlReadCount += 1;
            return wbrlReadCount === 1 ? 0n : buyAfter;
          }
          return 0n;
        },
        getTransaction: async ({ hash }: { hash: Hex }) => ({
          input: `0x12345678${tagSuffix}` as Hex,
          hash,
        }),
      }) as never,
    requestQuote: async () => ({
      rfqId: "rfq_1",
      claimToken: "claim_1",
      quote: {
        takerPays: "1200000",
        buyAmount: "6500000000000000000",
        feeAmount: "200",
        spender: "0xa9AA0a64769cBed4d3B1Ceb4Df01CdE915C235b3" as Address,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
      transactions: {
        swap: { to: "0xa9AA0a64769cBed4d3B1Ceb4Df01CdE915C235b3" as Address, data: "0xabcd" as Hex },
      },
    }),
    reportSwap: async () => ({ status: "submitted", raw: {} }),
  });

  wbrlReadCount = 0;
  await assert.rejects(
    executeGuardedPayout(
      { corridor: "wBRL", usdtAmount: "1.2", recipient: externalRecipient },
      makeMockDeps(0n),
    ),
    /balance delta was 0/i,
  );

  // 3. Valid swap + transfer verifies attribution on both swap and transfer TXs
  wbrlReadCount = 0;
  let execCall = 0;
  const okDeps = makeMockDeps(6_500_000_000_000_000_000n);
  okDeps.createClient = () =>
    ({
      execute: async () => {
        execCall += 1;
        return {
          status: "CONFIRMED",
          transactionHash: execCall === 1 ? fakeSwapHash : fakeTransferHash,
        };
      },
    }) as never;

  const res = await executeGuardedPayout(
    { corridor: "wBRL", usdtAmount: "1.2", recipient: externalRecipient, memo: "Test Payout" },
    okDeps,
  );
  assert.equal(res.swapTxHash, fakeSwapHash);
  assert.equal(res.txHash, fakeTransferHash);
  assert.deepEqual(res.swapAttributionCodes, ["altana", APP_CODE, DEFAULT_ATTRIBUTION_TAG]);
  assert.deepEqual(res.attributionCodes, ["altana", APP_CODE, DEFAULT_ATTRIBUTION_TAG]);
  // 4. App-side cap pre-check rejects amount above active session cap
  const cappedDeps = makeMockDeps(6_500_000_000_000_000_000n);
  cappedDeps.readStateFn = () => ({
    auditLog: [],
    activeSession: {
      publicKey: "0x0411" as Hex,
      sessionJson: "{}",
      spendCapUsdt: "3.5",
      period: "week",
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      allowlistedTargets: [],
      grantTxHash: fakeSwapHash,
      createdAt: new Date().toISOString(),
    },
  });
  await assert.rejects(
    executeGuardedPayout(
      { corridor: "wBRL", usdtAmount: "4.0", recipient: externalRecipient },
      cappedDeps,
    ),
    /exceeds active session cap/i,
  );

  // 5. App-side reactor guard rejects unexpected swap.to contract
  const unsafeDeps = makeMockDeps(6_500_000_000_000_000_000n);
  unsafeDeps.requestQuote = async () => ({
    rfqId: "rfq_bad",
    claimToken: "claim_bad",
    quote: {
      takerPays: "1200000",
      buyAmount: "6500000000000000000",
      feeAmount: "200",
      spender: "0xa9AA0a64769cBed4d3B1Ceb4Df01CdE915C235b3" as Address,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    },
    transactions: {
      swap: { to: "0x000000000000000000000000000000000000dEaD" as Address, data: "0xabcd" as Hex },
    },
  });
  await assert.rejects(
    executeGuardedPayout(
      { corridor: "wBRL", usdtAmount: "1.2", recipient: externalRecipient },
      unsafeDeps,
    ),
    /unsafe swap target/i,
  );

  // 6. Unconfirmed transfer must throw instead of falling back to swap TX hash
  const badTransferDeps = makeMockDeps(6_500_000_000_000_000_000n);
  let transferExecIdx = 0;
  badTransferDeps.createClient = () =>
    ({
      execute: async () => {
        transferExecIdx += 1;
        return transferExecIdx === 1
          ? { status: "CONFIRMED", transactionHash: fakeSwapHash }
          : { status: "REVERTED", transactionHash: undefined };
      },
    }) as never;
  wbrlReadCount = 0;
  await assert.rejects(
    executeGuardedPayout(
      { corridor: "wBRL", usdtAmount: "1.2", recipient: externalRecipient },
      badTransferDeps,
    ),
    /transfer did not confirm/i,
  );

  // 7. Missing ERC-8021 attribution tag on swap TX must reject
  const noTagDeps = makeMockDeps(6_500_000_000_000_000_000n);
  noTagDeps.verifyAttribution = async () => ["altana", APP_CODE];
  await assert.rejects(
    executeGuardedPayout(
      { corridor: "wBRL", usdtAmount: "1.2", recipient: externalRecipient },
      noTagDeps,
    ),
    /Attribution verification failed/i,
  );
});

test("assertAllowedRecipient enforces RECIPIENT_ALLOWLIST and REQUIRE_ALLOWLIST", () => {
  const self = "0xc633A4acD4581B6d619f991d29Fb25f1e6d621Da" as Address;
  const approved = "0xFA0Bdb05348eaA61E79d3D08B32095287dF1FAC0" as Address;
  const outsider = "0x000000000000000000000000000000000000dEaD" as Address;

  const prevList = process.env.RECIPIENT_ALLOWLIST;
  const prevReq = process.env.REQUIRE_ALLOWLIST;
  try {
    process.env.REQUIRE_ALLOWLIST = "true";
    delete process.env.RECIPIENT_ALLOWLIST;
    assert.throws(() => assertAllowedRecipient(approved, self), /REQUIRE_ALLOWLIST=true/i);

    process.env.RECIPIENT_ALLOWLIST = approved;
    assert.doesNotThrow(() => assertAllowedRecipient(approved, self));
    assert.throws(() => assertAllowedRecipient(outsider, self), /not in RECIPIENT_ALLOWLIST/i);
  } finally {
    if (prevList !== undefined) process.env.RECIPIENT_ALLOWLIST = prevList;
    else delete process.env.RECIPIENT_ALLOWLIST;
    if (prevReq !== undefined) process.env.REQUIRE_ALLOWLIST = prevReq;
    else delete process.env.REQUIRE_ALLOWLIST;
  }
});

test("runPolicyBreachDemo separates policy/revert blocks from network errors", async () => {
  await assert.rejects(
    runPolicyBreachDemo({
      loadSession: () => ({} as never),
      appendAuditFn: () => {},
      createClient: () => ({ execute: async () => ({ status: "CONFIRMED" }) }) as never,
    }),
    /Unexpectedly succeeded/i,
  );

  await assert.rejects(
    runPolicyBreachDemo({
      loadSession: () => ({} as never),
      appendAuditFn: () => {},
      createClient: () =>
        ({
          execute: async () => {
            throw new Error("fetch failed: ECONNREFUSED");
          },
        }) as never,
    }),
    /non-policy\/network error/i,
  );

  const revertedHash = ("0x" + "cc".repeat(32)) as Hex;
  const reverted = await runPolicyBreachDemo({
    loadSession: () => ({} as never),
    appendAuditFn: () => {},
    createClient: () =>
      ({
        execute: async () => ({ status: "REVERTED", transactionHash: revertedHash }),
      }) as never,
  });
  assert.equal(reverted?.blocked, true);
  assert.equal(reverted?.enforcementLayer, "onchain_revert");
  assert.equal(reverted?.txHash, revertedHash);

  const blocked = await runPolicyBreachDemo({
    loadSession: () => ({} as never),
    appendAuditFn: () => {},
    createClient: () =>
      ({
        execute: async () => {
          throw new Error("This session key is not allowed to make this call.");
        },
      }) as never,
  });
  assert.equal(blocked?.blocked, true);
  assert.equal(blocked?.enforcementLayer, "altana_relay_policy");
});
