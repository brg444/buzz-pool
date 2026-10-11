import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import {
  ARTIFACTS,
  claimMessage,
  deriveAccount,
  type EscrowTerms,
  escrowAccount,
  escrowArguments,
  escrowClaimTemplate,
  escrowVariables,
  sendMessages,
} from "@buzz-pool/ark";
import { faultCode, hex, localPath, writeJson } from "@buzz-pool/kit";
import {
  driveTreasurySpend,
  executeRefund,
  newSpendJournal,
  observeTreasury,
  planTreasurySend,
  refundEscrow,
  registerClaim,
  withdraw,
} from "@buzz-pool/pool";
import { escrowTermsFromQuote, signQuote, signReceipt } from "@buzz-pool/protocol";
import { approveWithdrawal, signWithPair } from "@buzz-pool/steward";
import { schnorr } from "@noble/curves/secp256k1.js";
import { poolFixture } from "../support/pool-v4.js";

/**
 * The v4 treasury against the in-memory network: a pair of stewards funds an
 * escrow by signing short messages, refuses what its policy does not allow,
 * and registers a provider's claim; the delegatee refunds at the deadline.
 */
const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return "ok";
  } catch (error) {
    return faultCode(error);
  }
};

const fund = (pool: Awaited<ReturnType<typeof poolFixture>>, escrow: { pkScript: string }, amount: number) =>
  planTreasurySend(pool.treasury, { pair: "01", amount, destination: escrow.pkScript, validSeconds: 600 });

test("a pair funds an escrow, a pair registers the provider's claim, and the treasury gets the rest", async (t) => {
  const pool = await poolFixture(t);
  pool.fake.mint(pool.account.pkScript, 50_000);
  const { quote, escrow: terms, secrets } = await pool.quote();
  const escrow = await pool.escrow(terms);

  const plan = await fund(pool, escrow, 20_000);
  const path = localPath("v4-test", hex(randomBytes(8)), "allocation.json");
  writeJson(path, newSpendJournal("first", { kind: "allocation", quote }, plan));
  const journal = await driveTreasurySpend(pool.treasury, path, { pollMs: 50 });
  assert.equal(journal.status, "done");
  assert.equal(pool.fake.balance(escrow.pkScript), 20_000);
  assert.equal(pool.fake.balance(pool.account.pkScript), 30_000);

  // The same quote is never funded twice.
  const again = await fund(pool, escrow, 20_000);
  writeJson(
    path.replace("allocation", "again"),
    newSpendJournal("again", { kind: "allocation", quote }, again),
  );
  assert.equal(
    await code(driveTreasurySpend(pool.treasury, path.replace("allocation", "again"))),
    "ESCROW_FUNDED",
  );

  // The provider claims 7,000 sats with the payer's receipt and its own signature.
  const receipt = signReceipt({ escrowId: quote.quoteId, amountSats: "7000" }, secrets.payer);
  const claimSignature = hex(schnorr.sign(claimMessage(quote.quoteId, 7000), secrets.workload));
  const escrowArtifact = escrow.artifactId;
  const claim = await registerClaim(
    pool.treasury,
    { quote, receipt, claimSignature },
    { pair: "12", escrowArtifactId: escrowArtifact },
  );
  const state = await pool.conn.delegatee.spendState(claim.spendId);
  assert.equal(state.delegation.status, "done");
  assert.equal(pool.fake.balance(`5120${terms.providerProgram}`), 7_000);
  assert.equal(pool.fake.balance(pool.account.pkScript), 43_000);
  assert.equal(pool.fake.balance(escrow.pkScript), 0);
});

test("stewards refuse a claim the provider did not sign, an unwatched escrow and a coin already promised", async (t) => {
  const pool = await poolFixture(t);
  pool.fake.mint(pool.account.pkScript, 50_000);
  const { quote, escrow: terms, secrets } = await pool.quote();

  // No refund watch: the escrow address is derived but never registered.
  const unwatched = deriveAccount(pool.conn, "escrow", escrowArguments(terms));
  const plan = await fund(pool, unwatched, 20_000);
  const base = localPath("v4-test", hex(randomBytes(8)));
  writeJson(`${base}/a.json`, newSpendJournal("a", { kind: "allocation", quote }, plan));
  assert.equal(await code(driveTreasurySpend(pool.treasury, `${base}/a.json`)), "REFUND_NOT_WATCHED");

  // Register it; the plan now passes, and a second purchase over the same coin is refused.
  const escrow = await pool.escrow(terms);
  const first = await fund(pool, escrow, 20_000);
  const attest = (quoteValue: typeof quote, plan: typeof first) =>
    signWithPair(
      pool.treasury.stewards,
      pool.stewardKeys,
      {
        id: hex(randomBytes(32)),
        pair: "01",
        purpose: { kind: "allocation", stage: "attest", quote: quoteValue, plan },
      },
      sendMessages(plan, pool.account.instance, pool.conn.operator.checkpointTapscript),
    );
  await attest(quote, first);
  const other = await pool.quote();
  const otherEscrow = await pool.escrow(other.escrow);
  const second = await fund(pool, otherEscrow, 20_000);
  assert.deepEqual(second.coins, first.coins);
  assert.equal(await code(attest(other.quote, second)), "RESERVED");

  // A claim signed by someone other than the provider never reaches the delegatee.
  pool.fake.mint(escrow.pkScript, 20_000);
  const receipt = signReceipt({ escrowId: quote.quoteId, amountSats: "7000" }, secrets.payer);
  const forged = hex(schnorr.sign(claimMessage(quote.quoteId, 7000), secrets.rfq));
  assert.equal(
    await code(
      registerClaim(
        pool.treasury,
        { quote, receipt, claimSignature: forged },
        { escrowArtifactId: escrow.artifactId },
      ),
    ),
    "CLAIM_INVALID",
  );
});

test("the delegatee returns an unclaimed escrow to the treasury at its deadline", async (t) => {
  const pool = await poolFixture(t);
  const { escrow: terms } = await pool.quote();
  const past: EscrowTerms = { ...terms, timeoutAt: Math.floor(Date.now() / 1000) - 5 };
  const escrow = await escrowAccount(pool.conn, past);
  pool.fake.mint(escrow.pkScript, 12_345);
  pool.fake.tick();
  assert.equal(pool.fake.balance(escrow.pkScript), 0);
  assert.equal(pool.fake.balance(pool.account.pkScript), 12_345);
});

test("a decoy watch registered first cannot keep an escrow from its refund: a pair registers it", async (t) => {
  const pool = await poolFixture(t);
  const now = Math.floor(Date.now() / 1000);
  // A deadline already passed: the escrow is due for its refund.
  const { quote, escrow: terms } = await pool.quote({
    timeoutAt: String(now - 5),
    quoteExpiresAt: String(now - 60),
  });
  // Someone who knows the quote watches the escrow first, with a template that never acts.
  const artifactId = await pool.conn.delegatee.registerArtifact(ARTIFACTS.escrow);
  const decoy = await pool.conn.delegatee.registerTemplate(escrowClaimTemplate(artifactId, false));
  const address = deriveAccount(pool.conn, "escrow", escrowArguments(terms)).address;
  await pool.conn.delegatee.watch(decoy, {
    ...escrowVariables(terms),
    amount: "01",
    receipt_sig: "00".repeat(64),
    claim_sig: "00".repeat(64),
  });
  const escrow = await pool.escrow(terms);
  assert.equal(escrow.address, address);
  pool.fake.mint(escrow.pkScript, Number(quote.body.capSats));
  pool.fake.tick();
  assert.equal(pool.fake.balance(escrow.pkScript), 20_000, "the pool's own watch is not the one acting");

  // The coordinator cannot reach the Emulator to execute the refund itself, so a pair registers it.
  pool.fake.emulatorUnavailable = true;
  const own = await executeRefund(pool.treasury, quote, { timeoutMs: 300 });
  assert.equal(own?.txid, undefined);
  assert.ok(own?.attempts.every((a) => a.result === "unavailable"));
  const refund = await refundEscrow(pool.treasury, quote, { escrowArtifactId: escrow.artifactId });
  assert.ok(refund);
  assert.equal(pool.fake.balance(escrow.pkScript), 0);
  assert.equal(pool.fake.balance(pool.account.pkScript), 20_000);
  const fetchOriginal = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    assert.notEqual(init?.method, "POST", "a completed refund resumes without another POST");
    return fetchOriginal(input, init);
  });
  assert.deepEqual(await refundEscrow(pool.treasury, quote, { escrowArtifactId: escrow.artifactId }), refund);
});

test("from its deadline the coordinator executes an escrow's refund itself, with no signature at all", async (t) => {
  const pool = await poolFixture(t);
  const now = Math.floor(Date.now() / 1000);
  const { quote, escrow: terms } = await pool.quote({
    timeoutAt: String(now + 2),
    quoteExpiresAt: String(now - 60),
  });
  const escrow = await pool.escrow(terms);
  pool.fake.mint(escrow.pkScript, Number(quote.body.capSats));
  assert.equal(await executeRefund(pool.treasury, quote).then(() => "ok", faultCode), "REFUND_EARLY");
  await new Promise((r) => setTimeout(r, 2_500));
  const own = await executeRefund(pool.treasury, quote);
  assert.ok(own?.txid);
  assert.deepEqual(
    own.attempts.map((a) => `${a.route}:${a.result}`),
    ["self:accepted"],
  );
  assert.equal(pool.fake.balance(escrow.pkScript), 0);
  assert.equal(pool.fake.balance(pool.account.pkScript), 20_000);
  const fetchOriginal = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    assert.notEqual(init?.method, "POST", "a completed refund resumes without another POST");
    return fetchOriginal(input, init);
  });
  assert.deepEqual(await executeRefund(pool.treasury, quote), own, "resume observes the same fixed refund");
});

test("an approved request funds one quote, an approved withdrawal one plan", async (t) => {
  const pool = await poolFixture(t);
  pool.fake.mint(pool.account.pkScript, 30_000);
  pool.fake.mint(pool.account.pkScript, 30_000);
  const { quote, escrow: terms, secrets } = await pool.quote();
  const escrow = await pool.escrow(terms);
  const base = localPath("v4-test", hex(randomBytes(8)));
  const plan = await fund(pool, escrow, 20_000);
  writeJson(`${base}/first.json`, newSpendJournal("first", { kind: "allocation", quote }, plan));
  assert.equal((await driveTreasurySpend(pool.treasury, `${base}/first.json`)).status, "done");

  // The provider signs a second quote for the same request: a different escrow, refused.
  const { quoteNonce: _nonce, ...body } = quote.body;
  const twin = signQuote({ ...body, quoteNonce: hex(randomBytes(32)) }, secrets.rfq);
  const twinEscrow = await pool.escrow(escrowTermsFromQuote(twin) as EscrowTerms);
  const twinPlan = await fund(pool, twinEscrow, 20_000);
  writeJson(`${base}/twin.json`, newSpendJournal("twin", { kind: "allocation", quote: twin }, twinPlan));
  assert.equal(await code(driveTreasurySpend(pool.treasury, `${base}/twin.json`)), "REQUEST_ALREADY_QUOTED");

  // A withdrawal approval pays once; the same terms planned again are refused.
  const withdrawal = {
    label: "once",
    destination: `5120${hex(randomBytes(32))}`,
    amountSats: 1_000,
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
  };
  for (const path of [pool.configPaths[0]!, pool.configPaths[1]!]) await approveWithdrawal(path, withdrawal);
  const paid = await withdraw(pool.treasury, { withdrawal, journalPath: `${base}/w1.json`, pair: "01" });
  assert.equal(paid.status, "done");
  assert.equal(
    await code(withdraw(pool.treasury, { withdrawal, journalPath: `${base}/w2.json`, pair: "01" })),
    "WITHDRAWAL_USED",
  );
  assert.equal(pool.fake.balance(withdrawal.destination), 1_000);
});

test("a pair's signing session resumes after a lost answer, and a lapsed plan closes unsigned", async (t) => {
  const pool = await poolFixture(t);
  pool.fake.mint(pool.account.pkScript, 30_000);
  const { quote, escrow: terms } = await pool.quote();
  const escrow = await pool.escrow(terms);
  const plan = await fund(pool, escrow, 20_000);
  const session = {
    id: hex(randomBytes(32)),
    pair: "01" as const,
    purpose: { kind: "allocation" as const, stage: "attest" as const, quote, plan },
  };
  const messages = sendMessages(plan, pool.account.instance, pool.conn.operator.checkpointTapscript);
  const first = await signWithPair(pool.treasury.stewards, pool.stewardKeys, session, messages);
  assert.deepEqual(await signWithPair(pool.treasury.stewards, pool.stewardKeys, session, messages), first);

  const lapsed = { ...plan, validUntil: Math.floor(Date.now() / 1000) + 30 };
  const path = localPath("v4-test", hex(randomBytes(8)), "lapsed.json");
  writeJson(path, newSpendJournal("lapsed", { kind: "allocation", quote }, lapsed));
  assert.equal((await driveTreasurySpend(pool.treasury, path)).status, "expired");
});

test("renewed treasury coins are told from contributions by the indexer alone", async (t) => {
  const pool = await poolFixture(t, { renewalWindowSeconds: 600 });
  pool.fake.renewalFeeSats = 100;
  const original = pool.fake.mint(pool.account.pkScript, 10_000, { expiresInSeconds: 300 });
  pool.fake.tick();
  // A stranger's newer watch on the treasury changes nothing.
  await pool.conn.delegatee.watch(pool.account.watch.templateId, {});
  const { renewals, contributions } = await observeTreasury(pool.conn, {
    treasuryScript: pool.account.pkScript,
    internalTxids: new Set(),
    renewalMaxFeeSats: 500,
  });
  assert.deepEqual(
    renewals.map((r) => [r.amountSats, r.sources]),
    [[9_900, [`${original.txid}:${original.vout}`]]],
  );
  assert.deepEqual(
    contributions.map((c) => [c.txid, c.amountSats]),
    [[original.txid, 10_000]],
  );
});
