// Deploy ArcEscrow to Arc TESTNET only. Mainnet is real money and needs
// explicit user budget approval (ALLOW_MAINNET=1) — do not set it casually.
import { ethers } from "ethers";
import { readFileSync, writeFileSync } from "node:fs";

const NETWORK = process.env.ARC_NETWORK || "testnet";
if (NETWORK === "mainnet" && process.env.ALLOW_MAINNET !== "1") {
  console.error("Mainnet = real money. Refusing without ALLOW_MAINNET=1 + user approval.");
  process.exit(3);
}
const RPC = NETWORK === "mainnet" ? "https://rpc.mainnet.arc.io" : "https://rpc.testnet.arc.io";
const EXPECT = NETWORK === "mainnet" ? 5042n : 5042002n;
const EXPLORER = NETWORK === "mainnet" ? "https://explorer.arc.io" : "https://explorer.testnet.arc.io";

let key = process.env.DEPLOYER_PRIVATE_KEY;
if (!key) key = JSON.parse(readFileSync(process.env.HOME + "/.ssh/genlayer-portal-agent.json", "utf8")).private_key;
if (!key.startsWith("0x")) key = "0x" + key;

const provider = new ethers.JsonRpcProvider(RPC);
const wallet = new ethers.Wallet(key, provider);
const net = await provider.getNetwork();
console.log("chainId", net.chainId.toString(), "deployer", wallet.address);
if (net.chainId !== EXPECT) { console.error("chain mismatch"); process.exit(1); }
console.log("balance", ethers.formatEther(await provider.getBalance(wallet.address)), "USDC", NETWORK);

const art = JSON.parse(readFileSync(new URL("../artifacts/contracts/ArcEscrow.sol/ArcEscrow.json", import.meta.url), "utf8"));
// feeRecipient = arbiter = deployer for testnet (documented trust point for disputes)
const factory = new ethers.ContractFactory(art.abi, art.bytecode, wallet);
const contract = await factory.deploy(wallet.address, wallet.address);
console.log("deploy tx", contract.deploymentTransaction().hash);
await contract.waitForDeployment();
const address = await contract.getAddress();
console.log("CONTRACT", address);
console.log("explorer", EXPLORER + "/address/" + address);
writeFileSync(new URL("../deployment.json", import.meta.url), JSON.stringify({
  network: "arc-" + NETWORK, chainId: Number(EXPECT), contract: address,
  deployTx: contract.deploymentTransaction().hash,
  feeRecipient: wallet.address, arbiter: wallet.address, feeBps: 100,
  explorer: EXPLORER + "/address/" + address,
}, null, 2));
