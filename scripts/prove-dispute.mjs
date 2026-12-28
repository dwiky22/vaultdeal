// End-to-end dispute proof on Arc Testnet:
// Deal A (fake dispute): buyer disputes, both argue in encrypted chat with
// evidence hash, arbiter decrypts both, rules for seller -> seller paid -1%,
// buyer disputesLostAsBuyer recorded.
// Deal B (seller scam): buyer disputes with evidence, arbiter rules for
// buyer -> 100% refund, seller disputesLost recorded.
// Arbiter chat keypair persists in ~/.ssh/vaultdeal-arbiter-chatkey.json (0600)
// so the arbiter can decrypt future dispute chats; only its public key is onchain.
import { ethers } from "ethers";
import { readFileSync, writeFileSync, existsSync, chmodSync } from "node:fs";

const RPC = "https://rpc.testnet.arc.io";
const EXPLORER = "https://explorer.testnet.arc.io";
const dep = JSON.parse(readFileSync(new URL("../deployment.json", import.meta.url), "utf8"));
const art = JSON.parse(readFileSync(new URL("../artifacts/contracts/ArcEscrow.sol/ArcEscrow.json", import.meta.url), "utf8"));
const subtle = globalThis.crypto.subtle;

let key = JSON.parse(readFileSync(process.env.HOME + "/.ssh/genlayer-portal-agent.json", "utf8")).private_key;
if (!key.startsWith("0x")) key = "0x" + key;
const provider = new ethers.JsonRpcProvider(RPC);
const arbiter = new ethers.Wallet(key, provider);
const seller = ethers.Wallet.createRandom().connect(provider);
const buyer = ethers.Wallet.createRandom().connect(provider);
console.log("contract", dep.contract, "\narbiter", arbiter.address, "\nseller", seller.address, "\nbuyer", buyer.address);

async function chatKeypair(persistPath) {
  if (persistPath && existsSync(persistPath)) {
    const j = JSON.parse(readFileSync(persistPath, "utf8"));
    const priv = await subtle.importKey("jwk", j.priv, { name: "ECDH", namedCurve: "P-256" }, true, ["deriveKey"]);
    return { priv, pubRaw: ethers.getBytes(j.pub) };
  }
  const kp = await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveKey"]);
  const pubRaw = new Uint8Array(await subtle.exportKey("raw", kp.publicKey));
  if (persistPath) {
    writeFileSync(persistPath, JSON.stringify({ priv: await subtle.exportKey("jwk", kp.privateKey), pub: ethers.hexlify(pubRaw) }), { mode: 0o600 });
    chmodSync(persistPath, 0o600);
  }
  return { priv: kp.privateKey, pubRaw };
}
// same v1 multi-recipient format as the web UI
async function encryptForParties(recipients, plaintext) {
  const rawKey = globalThis.crypto.getRandomValues(new Uint8Array(32));
  const aes = await subtle.importKey("raw", rawKey, { name: "AES-GCM" }, false, ["encrypt"]);
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv }, aes, new TextEncoder().encode(plaintext)));
  const parts = [new Uint8Array([1, recipients.length])];
  for (const r of recipients) {
    const pub = await subtle.importKey("raw", r.pubRaw, { name: "ECDH", namedCurve: "P-256" }, false, []);
    const eph = await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveKey"]);
    const wrapKey = await subtle.deriveKey({ name: "ECDH", public: pub }, eph.privateKey, { name: "AES-GCM", length: 256 }, false, ["encrypt"]);
    const wiv = globalThis.crypto.getRandomValues(new Uint8Array(12));
    const wrapped = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv: wiv }, wrapKey, rawKey));
    const ephPub = new Uint8Array(await subtle.exportKey("raw", eph.publicKey));
    const head = new Uint8Array(145);
    head.set(ethers.getBytes(r.addr), 0); head.set(ephPub, 20); head.set(wiv, 85); head.set(wrapped, 97);
    parts.push(head);
  }
  parts.push(iv, ct);
  const out = new Uint8Array(parts.reduce((a, b) => a + b.length, 0));
  let off = 0; for (const part of parts) { out.set(part, off); off += part.length; }
  return out;
}
async function decryptChat(cipherBytes, myAddr, myPriv) {
  const count = cipherBytes[1];
  let wrap = null;
  for (let i = 0; i < count; i++) {
    const base = 2 + i * 145;
    if (ethers.hexlify(cipherBytes.slice(base, base + 20)).toLowerCase() === myAddr.toLowerCase())
      wrap = cipherBytes.slice(base, base + 145);
  }
  if (!wrap) throw new Error("not recipient");
  const ephPub = await subtle.importKey("raw", wrap.slice(20, 85), { name: "ECDH", namedCurve: "P-256" }, false, []);
  const wrapKey = await subtle.deriveKey({ name: "ECDH", public: ephPub }, myPriv, { name: "AES-GCM", length: 256 }, false, ["decrypt"]);
  const rawKey = await subtle.decrypt({ name: "AES-GCM", iv: wrap.slice(85, 97) }, wrapKey, wrap.slice(97, 145));
  const aes = await subtle.importKey("raw", rawKey, { name: "AES-GCM" }, false, ["decrypt"]);
  const ivOff = 2 + count * 145;
  const pt = await subtle.decrypt({ name: "AES-GCM", iv: cipherBytes.slice(ivOff, ivOff + 12) }, aes, cipherBytes.slice(ivOff + 12));
  return JSON.parse(new TextDecoder().decode(pt));
}

for (const [w, amt] of [[seller, "0.3"], [buyer, "0.6"]]) {
  const tx = await arbiter.sendTransaction({ to: w.address, value: ethers.parseEther(amt) });
  await tx.wait();
}
const cs = new ethers.Contract(dep.contract, art.abi, seller);
const cb = new ethers.Contract(dep.contract, art.abi, buyer);
const ca = new ethers.Contract(dep.contract, art.abi, arbiter);

const sellerChat = await chatKeypair(null);
const buyerChat = await chatKeypair(null);
const arbiterChat = await chatKeypair(process.env.HOME + "/.ssh/vaultdeal-arbiter-chatkey.json");
await (await cs.registerEncPub(sellerChat.pubRaw)).wait();
await (await cb.registerEncPub(buyerChat.pubRaw)).wait();
const arbOnchain = await ca.encPubOf(arbiter.address);
if (arbOnchain.toLowerCase() !== ethers.hexlify(arbiterChat.pubRaw).toLowerCase()) {
  const tx = await ca.registerEncPub(arbiterChat.pubRaw); await tx.wait();
  console.log("arbiter chat key registered tx", EXPLORER + "/tx/" + tx.hash);
}
const recipients = [
  { addr: buyer.address, pubRaw: buyerChat.pubRaw },
  { addr: seller.address, pubRaw: sellerChat.pubRaw },
  { addr: arbiter.address, pubRaw: arbiterChat.pubRaw },
];
const price = ethers.parseEther("0.1");

async function makeDisputedDeal(title) {
  await (await cs.createDeal(title, "dispute proof", price, 3600, 3600, ethers.randomBytes(400))).wait();
  const id = (await cs.dealsCount()) - 1n;
  const buyerDealKeys = await chatKeypair(null);
  await (await cb.fundDeal(id, buyerDealKeys.pubRaw, { value: price })).wait();
  await (await cs.deliver(id, ethers.randomBytes(120))).wait();
  return id;
}
const proof = { contract: dep.contract };

// --- Deal A: fake dispute, arbiter rules for seller ---
{
  const id = await makeDisputedDeal("Proof A — fake dispute");
  const evidence = ethers.toUtf8Bytes("fake-screenshot-bytes-A");
  const attHash = ethers.keccak256(evidence);
  let tx = await cb.dispute(id, attHash); await tx.wait();
  console.log("A dispute tx", EXPLORER + "/tx/" + tx.hash);
  const bBundle = JSON.stringify({ text: "Login does not work, see screenshot.", img: null, imgName: "proof.png" });
  tx = await cb.postDisputeMessage(id, await encryptForParties(recipients, bBundle), attHash); await tx.wait();
  console.log("A buyer argument tx", EXPLORER + "/tx/" + tx.hash);
  const sBundle = JSON.stringify({ text: "Account works; buyer already changed the password. Delivery proof attached.", img: null, imgName: null });
  tx = await cs.postDisputeMessage(id, await encryptForParties(recipients, sBundle), ethers.keccak256(ethers.toUtf8Bytes("seller-proof-A"))); await tx.wait();
  console.log("A seller argument tx", EXPLORER + "/tx/" + tx.hash);
  const msgs = await ca.disputeMessagesOf(id);
  const dec0 = await decryptChat(ethers.getBytes(msgs[0].cipher), arbiter.address, arbiterChat.priv);
  const dec1 = await decryptChat(ethers.getBytes(msgs[1].cipher), arbiter.address, arbiterChat.priv);
  console.log("A arbiter decrypted both:", dec0.text === JSON.parse(bBundle).text && dec1.text === JSON.parse(sBundle).text);
  console.log("A evidence hash onchain matches:", msgs[0].attachmentHash === attHash);
  const s0 = await provider.getBalance(seller.address);
  tx = await ca.resolveDispute(id, true, "Buyer evidence contradicted by seller delivery proof; fake dispute."); await tx.wait();
  const s1 = await provider.getBalance(seller.address);
  console.log("A ruled for seller tx", EXPLORER + "/tx/" + tx.hash, "seller received", ethers.formatEther(s1 - s0));
  const rb = await ca.reputationOf(buyer.address);
  console.log("A buyer disputesLostAsBuyer", rb.disputesLostAsBuyer.toString());
  proof.dealA = { id: id.toString(), resolveTx: tx.hash };
}
// --- Deal B: seller scam, arbiter refunds buyer 100% ---
{
  const id = await makeDisputedDeal("Proof B — seller scam");
  const attHash = ethers.keccak256(ethers.toUtf8Bytes("evidence-B"));
  await (await cb.dispute(id, attHash)).wait();
  const bBundle = JSON.stringify({ text: "Delivered login is fake, account does not exist.", img: null, imgName: "proof.png" });
  await (await cb.postDisputeMessage(id, await encryptForParties(recipients, bBundle), attHash)).wait();
  const b0 = await provider.getBalance(buyer.address);
  const tx = await ca.resolveDispute(id, false, "Delivered login proven fake by buyer evidence; seller at fault."); await tx.wait();
  const b1 = await provider.getBalance(buyer.address);
  console.log("B ruled for buyer tx", EXPLORER + "/tx/" + tx.hash, "buyer refunded", ethers.formatEther(b1 - b0));
  const rs = await ca.reputationOf(seller.address);
  console.log("B seller disputesLost", rs.disputesLost.toString());
  proof.dealB = { id: id.toString(), resolveTx: tx.hash };
}
console.log("contract balance", ethers.formatEther(await provider.getBalance(dep.contract)));
writeFileSync(new URL("../proof-dispute.json", import.meta.url), JSON.stringify(proof, null, 2));
