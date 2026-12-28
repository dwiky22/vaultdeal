const assert = require("node:assert");
const { ethers } = require("hardhat");

const PRICE = ethers.parseEther("10"); // 10 USDC (18 decimals on Arc)
const PUB = "0x04" + "11".repeat(64); // dummy P-256 public key bytes
const CIPHER = "0x" + "ab".repeat(80); // dummy ciphertext

async function expectRevert(promise, label) {
  try { await promise; } catch { return; }
  assert.fail("expected revert: " + label);
}
async function increaseTime(sec) {
  await ethers.provider.send("evm_increaseTime", [sec]);
  await ethers.provider.send("evm_mine", []);
}

describe("ArcEscrow", function () {
  let c, seller, buyer, arbiter, feeTo, stranger;
  beforeEach(async function () {
    [seller, buyer, arbiter, feeTo, stranger] = await ethers.getSigners();
    const F = await ethers.getContractFactory("ArcEscrow");
    c = await F.deploy(feeTo.address, arbiter.address);
    await c.waitForDeployment();
  });

  async function createAndFund(confirmWindow = 3600, deliverWindow = 3600) {
    await c.connect(seller).createDeal("Game account LV80", "Full access", PRICE, confirmWindow, deliverWindow);
    const id = (await c.dealsCount()) - 1n;
    await c.connect(buyer).fundDeal(id, PUB, { value: PRICE });
    return id;
  }

  it("happy path: create -> fund -> deliver -> confirm -> seller paid minus 1% fee", async function () {
    const id = await createAndFund();
    await c.connect(seller).deliver(id, CIPHER);
    const s0 = await ethers.provider.getBalance(seller.address);
    const f0 = await ethers.provider.getBalance(feeTo.address);
    await c.connect(buyer).confirm(id);
    const s1 = await ethers.provider.getBalance(seller.address);
    const f1 = await ethers.provider.getBalance(feeTo.address);
    assert.equal(s1 - s0, ethers.parseEther("9.9"));
    assert.equal(f1 - f0, ethers.parseEther("0.1"));
    const d = await c.getDeal(id);
    assert.equal(Number(d.status), 4); // Completed
    const r = await c.reputationOf(seller.address);
    assert.equal(r.successes, 1n);
    assert.equal(r.volume, PRICE);
  });

  it("timeout: buyer silent after delivery -> anyone triggers payout", async function () {
    const id = await createAndFund(600, 3600);
    await c.connect(seller).deliver(id, CIPHER);
    await expectRevert(c.connect(stranger).claimAfterTimeout(id), "too early");
    await increaseTime(601);
    const s0 = await ethers.provider.getBalance(seller.address);
    await c.connect(stranger).claimAfterTimeout(id);
    const s1 = await ethers.provider.getBalance(seller.address);
    assert.equal(s1 - s0, ethers.parseEther("9.9"));
  });

  it("dispute -> arbiter refunds buyer, seller dispute loss recorded", async function () {
    const id = await createAndFund();
    await c.connect(seller).deliver(id, CIPHER);
    await c.connect(buyer).dispute(id, ethers.keccak256(ethers.toUtf8Bytes("evidence")));
    await expectRevert(c.connect(buyer).confirm(id), "confirm while disputed");
    await expectRevert(c.connect(stranger).resolveDispute(id, false), "only arbiter");
    const b0 = await ethers.provider.getBalance(buyer.address);
    await c.connect(arbiter).resolveDispute(id, false);
    const b1 = await ethers.provider.getBalance(buyer.address);
    assert.equal(b1 - b0, PRICE);
    const r = await c.reputationOf(seller.address);
    assert.equal(r.disputesLost, 1n);
  });

  it("dispute -> arbiter releases to seller", async function () {
    const id = await createAndFund();
    await c.connect(seller).deliver(id, CIPHER);
    await c.connect(buyer).dispute(id, ethers.ZeroHash);
    const s0 = await ethers.provider.getBalance(seller.address);
    await c.connect(arbiter).resolveDispute(id, true);
    const s1 = await ethers.provider.getBalance(seller.address);
    assert.equal(s1 - s0, ethers.parseEther("9.9"));
  });

  it("buyer cancels before delivery -> full refund", async function () {
    const id = await createAndFund();
    const b0 = await ethers.provider.getBalance(buyer.address);
    const tx = await c.connect(buyer).cancelBeforeDelivery(id);
    const rc = await tx.wait();
    const gas = rc.gasUsed * rc.gasPrice;
    const b1 = await ethers.provider.getBalance(buyer.address);
    assert.equal(b1 - b0 + gas, PRICE);
  });

  it("seller silent past deliver deadline -> buyer claims refund; late deliver reverts", async function () {
    const id = await createAndFund(3600, 600);
    await expectRevert(c.connect(buyer).claimRefundNoDelivery(id), "too early");
    await increaseTime(601);
    await expectRevert(c.connect(seller).deliver(id, CIPHER), "late deliver");
    await c.connect(buyer).claimRefundNoDelivery(id);
    const d = await c.getDeal(id);
    assert.equal(Number(d.status), 5); // Refunded
  });

  it("seller voluntary refund after delivery", async function () {
    const id = await createAndFund();
    await c.connect(seller).deliver(id, CIPHER);
    await c.connect(seller).sellerRefund(id);
    assert.equal(Number((await c.getDeal(id)).status), 5);
  });

  it("guards: wrong amount, seller self-buy, double fund, wrong actors, double confirm", async function () {
    await c.connect(seller).createDeal("Item", "", PRICE, 3600, 3600);
    const id = 0n;
    await expectRevert(c.connect(buyer).fundDeal(id, PUB, { value: PRICE - 1n }), "exact price");
    await expectRevert(c.connect(seller).fundDeal(id, PUB, { value: PRICE }), "self buy");
    await c.connect(buyer).fundDeal(id, PUB, { value: PRICE });
    await expectRevert(c.connect(stranger).fundDeal(id, PUB, { value: PRICE }), "double fund");
    await expectRevert(c.connect(buyer).deliver(id, CIPHER), "only seller delivers");
    await c.connect(seller).deliver(id, CIPHER);
    await expectRevert(c.connect(seller).confirm(id), "only buyer confirms");
    await expectRevert(c.connect(buyer).cancelBeforeDelivery(id), "no cancel after delivery");
    await c.connect(buyer).confirm(id);
    await expectRevert(c.connect(buyer).confirm(id), "double confirm");
    await expectRevert(c.connect(arbiter).resolveDispute(id, true), "not disputed");
  });

  it("no owner drain: contract balance only leaves via deal outcomes", async function () {
    const id = await createAndFund();
    const bal = await ethers.provider.getBalance(await c.getAddress());
    assert.equal(bal, PRICE);
    // arbiter/fee/stranger cannot move funds of a non-disputed deal
    await expectRevert(c.connect(arbiter).sellerRefund(id), "arbiter not seller");
    await expectRevert(c.connect(feeTo).cancelBeforeDelivery(id), "fee not buyer");
    assert.equal(await ethers.provider.getBalance(await c.getAddress()), PRICE);
  });

  it("reputation + user deal lists", async function () {
    const id = await createAndFund();
    await c.connect(seller).deliver(id, CIPHER);
    await c.connect(buyer).confirm(id);
    assert.deepEqual((await c.dealsOf(seller.address)).map(String), ["0"]);
    assert.deepEqual((await c.dealsOf(buyer.address)).map(String), ["0"]);
  });

  it("dispute chat: parties+arbiter post encrypted argument/evidence, outsiders cannot", async function () {
    const id = await createAndFund();
    await c.connect(seller).deliver(id, CIPHER);
    const msg = "0x" + "cd".repeat(120);
    const attHash = ethers.keccak256(ethers.toUtf8Bytes("screenshot-bytes"));
    await expectRevert(c.connect(buyer).postDisputeMessage(id, msg, attHash), "not disputed yet");
    await c.connect(buyer).dispute(id, attHash);
    await c.connect(seller).registerEncPub(PUB);
    assert.equal(await c.encPubOf(seller.address), PUB);
    await c.connect(buyer).postDisputeMessage(id, msg, attHash);
    await c.connect(seller).postDisputeMessage(id, msg, ethers.ZeroHash);
    await c.connect(arbiter).postDisputeMessage(id, msg, ethers.ZeroHash);
    await expectRevert(c.connect(stranger).postDisputeMessage(id, msg, ethers.ZeroHash), "outsider");
    await expectRevert(c.connect(buyer).postDisputeMessage(id, "0x" + "00".repeat(32769), ethers.ZeroHash), "oversize");
    const msgs = await c.disputeMessagesOf(id);
    assert.equal(msgs.length, 3);
    assert.equal(msgs[0].sender, buyer.address);
    assert.equal(msgs[0].attachmentHash, attHash);
    assert.equal(msgs[1].sender, seller.address);
    assert.equal(msgs[2].sender, arbiter.address);
    assert.ok(BigInt(msgs[0][1]) > 0n); // [1]=at timestamp
    // fake dispute: arbiter releases to seller, buyer loss recorded
    await c.connect(arbiter).resolveDispute(id, true);
    const rb = await c.reputationOf(buyer.address);
    assert.equal(rb.disputesLostAsBuyer, 1n);
    await expectRevert(c.connect(buyer).postDisputeMessage(id, msg, ethers.ZeroHash), "chat closed after resolve");
  });

  it("dispute chat evidence cannot be swapped: hash stored immutably per message", async function () {
    const id = await createAndFund();
    await c.connect(seller).deliver(id, CIPHER);
    await c.connect(buyer).dispute(id, ethers.ZeroHash);
    const h1 = ethers.keccak256(ethers.toUtf8Bytes("evidence-v1"));
    await c.connect(buyer).postDisputeMessage(id, "0x1234", h1);
    const msgs = await c.disputeMessagesOf(id);
    assert.equal(msgs[0].attachmentHash, h1);
    assert.equal(await c.disputeMessageCount(id), 1n);
  });
});
