// Arbiter-timeout fallback guard proof on Arc Testnet (new contract):
// create+fund+deliver+dispute, verify arbiterDeadlineOf = disputedAt+48h+7d,
// evidence state flags, and triggerArbiterTimeout reverts before the deadline.
// The three settlement outcomes after the deadline are proven by Hardhat
// time-travel tests (test/ArcEscrow.test.cjs) — testnet time cannot be
// fast-forwarded 9 days. Cleanup via seller voluntary refund; balance -> 0.
import { ethers } from "ethers";
import { readFileSync, writeFileSync } from "node:fs";

const RPC = "https://rpc.testnet.arc.io";
const dep = JSON.parse(readFileSync(new URL("../deployment.json", import.meta.url), "utf8"));
const art = JSON.parse(readFileSync(new URL("../artifacts/contracts/ArcEscrow.sol/ArcEscrow.json", import.meta.url), "utf8"));
let key = JSON.parse(readFileSync(process.env.HOME + "/.ssh/genlayer-portal-agent.json", "utf8")).private_key;
if (!key.startsWith("0x")) key = "0x" + key;
const provider = new ethers.JsonRpcProvider(RPC);
const funder = new ethers.Wallet(key, provider);
const seller = ethers.Wallet.createRandom().connect(provider);
const buyer = ethers.Wallet.createRandom().connect(provider);
const stranger = ethers.Wallet.createRandom().connect(provider);
const c = new ethers.Contract(dep.contract, art.abi, provider);
console.log("contract", dep.contract);

for (const w of [seller, buyer, stranger]) {
  const tx = await funder.sendTransaction({ to: w.address, value: ethers.parseEther("0.3") });
  await tx.wait();
}
const PRICE = ethers.parseEther("0.1");
const PUB = "0x04" + "11".repeat(64);
const PROOF = "0x" + "ff".repeat(200);
await (await c.connect(seller).createDeal("Timeout fallback proof", "test", PRICE, 3600, 3600, PROOF)).wait();
const id = (await c.dealsCount()) - 1n;
await (await c.connect(buyer).fundDeal(id, PUB, { value: PRICE })).wait();
await (await c.connect(seller).deliver(id, "0x" + "ab".repeat(80))).wait();
const evHash = ethers.keccak256(ethers.toUtf8Bytes("buyer-evidence"));
const disputeTx = await c.connect(buyer).dispute(id, evHash);
await disputeTx.wait();
console.log("deal", id.toString(), "dispute tx", disputeTx.hash);

const d = await c.getDeal(id);
const deadline = await c.arbiterDeadlineOf(id);
const expected = d.disputedAt + 48n * 3600n + 7n * 24n * 3600n;
console.log("disputedAt", d.disputedAt.toString(), "arbiterDeadline", deadline.toString(), "matches disputedAt+48h+7d:", deadline === expected);
const [buyerArgued, sellerArgued] = await c.disputeEvidenceState(id);
console.log("evidence state buyerArgued", buyerArgued, "sellerArgued", sellerArgued);

let reverted = false;
try { await c.connect(stranger).triggerArbiterTimeout.staticCall(id); }
catch (e) { reverted = true; console.log("trigger before deadline reverts:", (e.shortMessage || e.message).slice(0, 120)); }

await (await c.connect(seller).sellerRefund(id)).wait();
const bal = await provider.getBalance(dep.contract);
console.log("cleanup sellerRefund done, contract balance", ethers.formatEther(bal));

const proof = {
  contract: dep.contract, dealId: id.toString(), disputeTx: disputeTx.hash,
  disputedAt: d.disputedAt.toString(), arbiterDeadline: deadline.toString(),
  deadlineMatches48hPlus7d: deadline === expected,
  buyerArgued, sellerArgued, triggerBeforeDeadlineReverts: reverted,
  contractBalanceAfterCleanup: ethers.formatEther(bal),
  note: "Post-deadline outcomes (refund 100% / release -1% incl. both-sides-evidenced (burden of proof on buyer)) proven by Hardhat time-travel tests 16/16; testnet clock cannot fast-forward 9 days.",
};
writeFileSync(new URL("../proof-arbiter-timeout.json", import.meta.url), JSON.stringify(proof, null, 2));
console.log(JSON.stringify(proof, null, 2));
if (!(deadline === expected && buyerArgued && !sellerArgued && reverted && bal === 0n)) process.exit(1);
