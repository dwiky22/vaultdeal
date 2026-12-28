// End-to-end proof on Arc Testnet with two fresh wallets:
// seller creates deal -> buyer funds (escrow locked) -> seller delivers
// credentials ENCRYPTED to buyer (ECDH P-256 + AES-GCM, same scheme as UI)
// -> buyer decrypts -> buyer confirms -> seller paid minus 1% fee.
import { ethers } from "ethers";
import { readFileSync, writeFileSync } from "node:fs";

const RPC = "https://rpc.testnet.arc.io";
const EXPLORER = "https://explorer.testnet.arc.io";
const dep = JSON.parse(readFileSync(new URL("../deployment.json", import.meta.url), "utf8"));
const art = JSON.parse(readFileSync(new URL("../artifacts/contracts/ArcEscrow.sol/ArcEscrow.json", import.meta.url), "utf8"));

let key = JSON.parse(readFileSync(process.env.HOME + "/.ssh/genlayer-portal-agent.json", "utf8")).private_key;
if (!key.startsWith("0x")) key = "0x" + key;
const provider = new ethers.JsonRpcProvider(RPC);
const funder = new ethers.Wallet(key, provider);
const seller = ethers.Wallet.createRandom().connect(provider);
const buyer = ethers.Wallet.createRandom().connect(provider);
console.log("seller", seller.address, "\nbuyer ", buyer.address);

// fund both test wallets from agent testnet balance (gas + price)
for (const [w, amt] of [[seller, "0.2"], [buyer, "1.2"]]) {
  const tx = await funder.sendTransaction({ to: w.address, value: ethers.parseEther(amt) });
  await tx.wait();
}
const cs = new ethers.Contract(dep.contract, art.abi, seller);
const cb = new ethers.Contract(dep.contract, art.abi, buyer);
const price = ethers.parseEther("1"); // 1 test USDC

let tx = await cs.createDeal("Proof deal — game account", "End-to-end testnet proof", price, 3600, 3600);
let rc = await tx.wait();
const id = (await cs.dealsCount()) - 1n;
console.log("deal id", id.toString(), "create tx", EXPLORER + "/tx/" + rc.hash);

// buyer encryption keypair (WebCrypto, same as browser UI)
const subtle = globalThis.crypto.subtle;
const buyerKeys = await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveKey"]);
const buyerPubRaw = new Uint8Array(await subtle.exportKey("raw", buyerKeys.publicKey));

tx = await cb.fundDeal(id, buyerPubRaw, { value: price });
rc = await tx.wait();
console.log("funded (locked in escrow) tx", EXPLORER + "/tx/" + rc.hash);

// seller encrypts credentials to buyer
const creds = JSON.stringify({ login: "demo@example.com", password: "s3cret-demo", recovery: "demo-recovery-code" });
const eph = await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveKey"]);
const buyerPub = await subtle.importKey("raw", buyerPubRaw, { name: "ECDH", namedCurve: "P-256" }, false, []);
const aesKey = await subtle.deriveKey({ name: "ECDH", public: buyerPub }, eph.privateKey,
  { name: "AES-GCM", length: 256 }, false, ["encrypt"]);
const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
const ct = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv }, aesKey, new TextEncoder().encode(creds)));
const ephPubRaw = new Uint8Array(await subtle.exportKey("raw", eph.publicKey));
// payload: [65B ephemeral pub][12B iv][ciphertext]
const payload = new Uint8Array(65 + 12 + ct.length);
payload.set(ephPubRaw, 0); payload.set(iv, 65); payload.set(ct, 77);

tx = await cs.deliver(id, payload);
rc = await tx.wait();
console.log("delivered (ciphertext onchain) tx", EXPLORER + "/tx/" + rc.hash);

// buyer reads ciphertext from chain and decrypts
const deal = await cb.getDeal(id);
const onchain = ethers.getBytes(deal.cipher);
assertNoPlaintext(onchain);
const ephPub = await subtle.importKey("raw", onchain.slice(0, 65), { name: "ECDH", namedCurve: "P-256" }, false, []);
const decKey = await subtle.deriveKey({ name: "ECDH", public: ephPub }, buyerKeys.privateKey,
  { name: "AES-GCM", length: 256 }, false, ["decrypt"]);
const plain = new TextDecoder().decode(await subtle.decrypt(
  { name: "AES-GCM", iv: onchain.slice(77 - 12, 77) }, decKey, onchain.slice(77)));
console.log("buyer decrypted OK:", plain === creds);

const s0 = await provider.getBalance(seller.address);
tx = await cb.confirm(id);
rc = await tx.wait();
const s1 = await provider.getBalance(seller.address);
console.log("confirm tx", EXPLORER + "/tx/" + rc.hash);
console.log("seller received", ethers.formatEther(s1 - s0), "USDC (price 1, fee 1%)");
const rep = await cs.reputationOf(seller.address);
console.log("seller reputation successes", rep.successes.toString(), "volume", ethers.formatEther(rep.volume));
writeFileSync(new URL("../proof.json", import.meta.url), JSON.stringify({
  dealId: id.toString(), seller: seller.address, buyer: buyer.address,
  contract: dep.contract, explorerDeal: EXPLORER + "/address/" + dep.contract,
}, null, 2));

function assertNoPlaintext(bytes) {
  const s = Buffer.from(bytes).toString("latin1");
  if (s.includes("s3cret") || s.includes("demo@example")) throw new Error("PLAINTEXT LEAKED ONCHAIN");
  console.log("onchain ciphertext contains no plaintext: OK");
}
