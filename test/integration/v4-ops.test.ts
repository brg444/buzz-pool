import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { type TestContext, test } from "node:test";
import { accountCoins, arkAddress, connect, parseArkAddress, xOnly } from "@buzz-pool/ark";
import { faultCode, haltFile, haltReason, localPath, readJson, unhex } from "@buzz-pool/kit";
import { nostrTransport, type PoolView, readPurchase } from "@buzz-pool/pool";
import { claimEscrow, httpClaimDesk, QuoteDesk, startNostrSolver } from "@buzz-pool/provider";
import { quoteCostSats, signReceipt } from "@buzz-pool/protocol";
import { startLocalRelay } from "../../gates/support/relay.js";
import { signClaim } from "../../packages/provider/src/claim.js";
import {
  addProvider,
  approvePurchase,
  buyEscrow,
  haltNewWork,
  initPool,
  loadListing,
  opsPaths,
  renewalStatus,
  resumeNewWork,
  serveHost,
  servePool,
  withdrawPayout,
  withdrawTreasury,
  writeListing,
} from "../../tools/ops.js";
import { type FakeNetwork, startFakeNetwork } from "../support/fake-network.js";
import { frozenSidecar } from "../support/pool-v4.js";

/**
 * The operator tool on v4: a pool is created with its renewal watch, buys from
 * its provider over RFQ, takes the provider's claim at its desk, and returns
 * its funds through approved sends.
 */
const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return "ok";
  } catch (error) {
    return faultCode(error);
  }
};

async function setup(t: TestContext) {
  const fake = await startFakeNetwork({ batchLifetimeSeconds: 2 * 86_400 });
  t.after(() => fake.close());
  const pool = `ops-${randomUUID().slice(0, 8)}`;
  t.after(() => {
    rmSync(opsPaths(pool).local(), { recursive: true, force: true });
    rmSync(opsPaths(pool).secret(), { recursive: true, force: true });
  });
  const ctx = { transport: nostrTransport(5_000), inProcessStewards: true };
  const record = await initPool(pool, { network: "regtest", deployment: fake.deployment() }, ctx);
  return { fake, pool, ctx, record };
}

async function provider(t: TestContext, fake: FakeNetwork, pool: string, ctx: object) {
  const relay = await startLocalRelay();
  t.after(() => relay.close());
  const added = await addProvider(
    pool,
    "mesh",
    { model: "local-model", inputRate: "10000000000", outputRate: "10000000000", relay: relay.url },
    ctx,
  );
  const seed = readJson<{ rfq: string; workload: string }>(
    opsPaths(pool).secret("providers", "mesh", "seed.json"),
  );
  const solver = await startNostrSolver(
    new QuoteDesk({
      secretKey: unhex(seed.rfq),
      card: added.card,
      stateDirectory: opsPaths(pool).local("providers", "mesh", "solver"),
    }),
    unhex(seed.rfq),
  );
  t.after(() => solver.close());
  assert.equal(fake.watchesOf(added.payoutAddress).length, 1, "the payout wallet is watched for renewal");
  return added;
}

test("a pool is created with its renewal watch, buys over RFQ, and pays its provider's claim", async (t) => {
  const { fake, pool, ctx, record } = await setup(t);
  assert.equal(parseArkAddress(record.treasuryAddress).pkScript, record.treasuryScript);
  assert.equal(fake.watchesOf(record.treasuryAddress).length, 1);
  assert.deepEqual(await initPool(pool, { network: "regtest", deployment: fake.deployment() }, ctx), record);
  const { card, payoutAddress } = await provider(t, fake, pool, ctx);
  fake.mint(record.treasuryScript, 30_000);
  await approvePurchase(pool, "first", { provider: "mesh", capSats: "10000", timeoutSeconds: 3_600 }, ctx);
  const activation = await buyEscrow(pool, "first", { pair: "12" }, ctx);
  assert.equal(activation.coin.amountSats, 10_000);
  assert.equal(fake.balance(record.treasuryScript), 20_000);

  const served = await servePool(pool, {}, ctx);
  t.after(() => served.close());
  const quote = readPurchase(opsPaths(pool).local("purchases", "first")).quote;
  const agent = readJson<{ receiptSecret: string }>(opsPaths(pool).secret("agent.json"));
  const owed = quoteCostSats(quote.body, "200", "300");
  const sidecarUrl = await frozenSidecar(t, {
    latestReceipt: signReceipt(
      { escrowId: quote.quoteId, amountSats: owed.toString() },
      unhex(agent.receiptSecret),
    ),
    cumulativeInputTokens: "200",
    cumulativeOutputTokens: "300",
  });
  const providerConfig = opsPaths(pool).secret("providers", "mesh", "provider.json");
  const { connect } = await import("@buzz-pool/ark");
  const outcome = await claimEscrow(await connect(record.deployment), quote, {
    stateDirectory: opsPaths(pool).local("escrows", "first", "claim"),
    sidecarUrl,
    bearerToken: "token",
    signer: { signClaim: (request) => signClaim(providerConfig, request) },
    desk: httpClaimDesk(`${served.url}/api/claim`),
    pollMs: 50,
  });
  assert.equal(outcome.kind, "paid");
  assert.equal(fake.balance(card.body.providerPayoutScript), Number(owed));
  const view = (await (await fetch(`${served.url}/api/view`)).json()) as PoolView;
  assert.equal(view.treasury.balanceSats, 30_000 - Number(owed));
  assert.deepEqual(
    view.escrows.map((e) => [e.status, e.capSats, e.close?.providerSats]),
    [["claimed", 10_000, Number(owed)]],
  );
  assert.match(payoutAddress, /^tark1/);

  // The desk refuses a claim for an escrow this pool never bought.
  const response = await fetch(`${served.url}/api/claim`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ quote: { ...quote, quoteId: "00".repeat(32) }, receipt: {}, claimSignature: "" }),
  });
  assert.equal(response.status, 400);
});

test("a halted pool buys nothing new", async (t) => {
  const { fake, pool, ctx } = await setup(t);
  await provider(t, fake, pool, ctx);
  await approvePurchase(pool, "first", { provider: "mesh", capSats: "1000", timeoutSeconds: 3_600 }, ctx);
  const file = localPath("v4-test", randomUUID(), "HALT");
  process.env.BUZZ_HALT_FILE = file;
  t.after(() => {
    delete process.env.BUZZ_HALT_FILE;
    rmSync(dirname(file), { recursive: true, force: true });
  });
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "incident");
  assert.equal(await code(buyEscrow(pool, "first", {}, ctx)), "HALTED");
});

test("a hive halts on its own, and a host serves it under its keepers' signed listing", async (t) => {
  const { fake, pool, ctx } = await setup(t);
  await provider(t, fake, pool, ctx);
  await approvePurchase(pool, "first", { provider: "mesh", capSats: "1000", timeoutSeconds: 3_600 }, ctx);
  // Another hive's switch is not this hive's.
  const other = haltFile(`other-${pool}`);
  mkdirSync(dirname(other), { recursive: true });
  writeFileSync(other, "elsewhere");
  t.after(() => rmSync(other, { force: true }));
  assert.equal(haltReason(pool), undefined);
  haltNewWork("keepers investigating", pool);
  t.after(() => resumeNewWork(pool));
  assert.equal(haltReason(pool), "keepers investigating");
  assert.equal(await code(buyEscrow(pool, "first", {}, ctx)), "HALTED");
  resumeNewWork(pool);
  assert.equal(haltReason(pool), undefined);

  // A host needs the hive's listing, signed by its three keepers and naming its own treasury.
  assert.equal(await code(serveHost([pool], {}, ctx)), "NO_LISTING");
  const listing = writeListing(pool, { name: "Ops Hive", purpose: "Inference for the tests." });
  assert.equal(loadListing(pool).listingId, listing.listingId);
  const served = await serveHost([pool], {}, ctx);
  t.after(() => served.close());
  const { hives } = (await (await fetch(`${served.url}/api/hives`)).json()) as {
    hives: { hive: string; listing: { body: { name: string } }; halted: boolean }[];
  };
  assert.deepEqual(
    hives.map((h) => [h.hive, h.listing.body.name, h.halted]),
    [[pool, "Ops Hive", false]],
  );
  const status = (await (await fetch(`${served.url}/h/${pool}/api/status`)).json()) as { hive: string };
  assert.equal(status.hive, pool);
});

test("a pool returns its funds through an approved withdrawal and a provider payout sweep", async (t) => {
  const { fake, pool, ctx, record } = await setup(t);
  const { card } = await provider(t, fake, pool, ctx);
  for (let i = 0; i < 18; i++) fake.mint(record.treasuryScript, 1_000);
  const to = arkAddress("regtest", fake.serverKey, `5120${randomBytes(32).toString("hex")}`);
  const sweep = await withdrawTreasury(pool, "out", { to, amount: "all", pair: "02" }, ctx);
  assert.equal(sweep.complete, true);
  assert.deepEqual(
    sweep.parts.map((p) => [p.status, p.plan.amount]),
    [
      ["done", 16_000],
      ["done", 2_000],
    ],
    "16 coins per send, then the rest",
  );
  assert.equal(fake.balance(parseArkAddress(to).pkScript), 18_000);
  assert.equal(fake.balance(record.treasuryScript), 0);

  // A withdrawal to another Operator's address is refused before any steward is asked.
  const foreign = arkAddress("regtest", fake.emulatorKey, `5120${randomBytes(32).toString("hex")}`);
  assert.equal(
    await code(withdrawTreasury(pool, "away", { to: foreign, amount: "1000" }, ctx)),
    "INVALID_DESTINATION",
  );

  fake.mint(card.body.providerPayoutScript, 4_000);
  const payout = await withdrawPayout(pool, "mesh", "earnings", { to, amount: "all" }, ctx);
  assert.equal(payout.complete, true);
  assert.equal(fake.balance(card.body.providerPayoutScript), 0);
  assert.equal(fake.balance(parseArkAddress(to).pkScript), 22_000);
  assert.equal(xOnly(fake.serverKey).length, 32);
});

test("coins waiting for their renewal stay out of withdrawals, and a disabled renewal template is reported", async (t) => {
  const { fake, pool, ctx, record } = await setup(t);
  assert.equal((await renewalStatus(record, ctx)).template, "active");
  fake.mint(record.treasuryScript, 3_000);
  fake.mint(record.treasuryScript, 5_000, { expiresInSeconds: 60 });
  const to = arkAddress("regtest", fake.serverKey, `5120${randomBytes(32).toString("hex")}`);
  assert.equal(
    await code(withdrawTreasury(pool, "early", { to, amount: "6000", pair: "01" }, ctx)),
    "COINS_RENEWING",
  );
  // An "all" sweep sends what it may and reports what waits.
  const sweep = await withdrawTreasury(pool, "rest", { to, amount: "all", pair: "01" }, ctx);
  assert.deepEqual(
    [sweep.complete, sweep.parts.map((p) => p.plan.amount), sweep.remainingSats, sweep.renewingSats],
    [false, [3_000], 5_000, 5_000],
  );
  // A template the delegatee disabled renews nothing, and the operator sees why.
  fake.disabledTemplates.add(record.renewalWatch.templateId);
  fake.tick();
  assert.equal(fake.balance(record.treasuryScript), 5_000, "the coin was not renewed");
  assert.equal((await renewalStatus(record, ctx)).template, "disabled");
  fake.disabledTemplates.clear();
  fake.tick();
  assert.equal(fake.balance(record.treasuryScript), 5_000, "renewed for no fee");
  assert.equal(
    (await accountCoins(await connect(record.deployment), record.treasuryScript, 1_200)).renewing.length,
    0,
  );
});

test("mainnet is refused: no delegatee is pinned for it", async (t) => {
  const pool = `ops-${randomUUID().slice(0, 8)}`;
  t.after(() => rmSync(opsPaths(pool).secret(), { recursive: true, force: true }));
  assert.equal(await code(initPool(pool, { network: "bitcoin" })), "MAINNET_DISABLED");
  process.env.BUZZ_MAINNET = "enabled";
  t.after(() => delete process.env.BUZZ_MAINNET);
  assert.equal(await code(initPool(pool, { network: "bitcoin" })), "NO_DELEGATEE");
});
