# VaultDeal

**Onchain escrow for buying & selling accounts and digital goods delivered online — game and other accounts, in-game items, digital files, licenses and keys, domains, and digital services. No shipping, no COD — built on Arc.**

Live app (Arc Testnet): see deployment link in repo description.
Contract (Arc Testnet): `0xc1865AAC091dC718063b9739c15B59e036335474`
Explorer: https://explorer.testnet.arc.io/address/0xc1865AAC091dC718063b9739c15B59e036335474

> ⚠️ Currently on **Arc Testnet** — test USDC has no real value. Mainnet launches only after further review and explicit budget approval.

## What you can trade

Digital goods and services delivered online only — no shipping, no COD, no meetups. Accounts are the main use case:

- 🎮 Game accounts & in-game items
- 💼 Freelance work & services (design, writing, code, editing, consulting)
- 📁 Digital files & downloads (ebooks, presets, templates, courses, software)
- 🔑 Licenses, keys & codes (software licenses, game keys, gift cards)
- 🌐 Domains, websites & social handles
- 👤 Other online accounts (social, streaming, memberships)

## Site structure

- **Landing page** (`/`) — what VaultDeal is, how it works, security in plain words, FAQ, built by [dwiky22](https://github.com/dwiky22).
- **App** — **Open App / Launch App** button (or `/#app`) opens the live escrow app: create a deal, open a deal link, check seller reputation, my deals.
- **Deal links** (`/?deal=<id>#app`) open straight into the app on that deal, so buyers land on the transaction, not the marketing page.

## How it works

1. **Seller creates a deal** — title, price in USDC, delivery deadline, buyer confirm window, and a mandatory proof screenshot that the account/item is active (compressed, hashed, stored onchain). Gets one shareable link.
2. **Buyer locks payment** — USDC goes into the smart contract, not to the seller. The buyer also registers an encryption public key (generated in their browser).
3. **Seller delivers, encrypted** — delivery details (logins, license keys, download links, finished work) are encrypted in the seller's browser (ECDH P-256 + AES-GCM) for the buyer only. Only ciphertext is stored onchain; plaintext secrets never touch the chain or any server.
4. **Both confirm & get paid** — funds release only when **both** buyer and seller press Confirm deal; then the seller is paid minus a transparent **1% fee**. If either side won't confirm, funds stay locked and the dispute debate settles it (buyer can dispute after delivery; seller can appeal after the confirm window).

Protections:

- Seller never delivers → buyer claims a **100% refund** after the delivery deadline.
- Buyer can **cancel before delivery** for a full refund.
- Something wrong → buyer opens a **dispute** (evidence attachment mandatory); funds freeze. Buyer and seller argue within a **48-hour argument deadline** (silence loses) following an evidence checklist, in the deal's **encrypted dispute chat** with evidence attachments (screenshots compressed + encrypted in the browser for buyer/seller/arbiter only; attachment hashes recorded onchain so evidence can't be swapped; each message signed by its wallet). The arbiter reads both sides and rules with a mandatory written verdict reason recorded onchain: seller at fault → buyer refunded **100%**; fake dispute → seller paid minus 1% fee. The arbiter can never take funds, and the seller can refund voluntarily at any time. **Arbiter-timeout fallback:** the arbiter must rule within **7 days** after the 48-hour argument deadline; after that **anyone** can call `triggerArbiterTimeout` and the contract settles from who presented evidence — seller silent → buyer refunded 100%, buyer silent → seller paid minus 1% fee, both sides evidenced → seller paid minus 1% fee (burden of proof on the buyer who opened the dispute) — so funds can never stay locked forever.
- **Onchain reputation** for both sides: completed deals, volume, disputes lost as seller, and fake disputes lost as buyer — check any wallet before trading.

## Security model

- **No owner/admin withdrawal.** The contract has no function that lets anyone — including us — take user funds. Money moves only by deal rules: confirm, timeout, refund, dispute resolution.
- Checks-effects-interactions + reentrancy guard on every fund-moving function.
- Push payments with pull fallback (`pendingWithdrawals` + `withdraw()`) so a rejecting receiver can never trap funds.
- Fee is a fixed 1% constant in code, charged only on success. Refunds are always 100%.
- Delivery details: ECDH P-256 key agreement + AES-256-GCM, entirely client-side. The buyer's private key never leaves their browser (back it up when funding).
- Dispute chat: each party registers an encryption public key onchain (`registerEncPub`); messages + evidence images are encrypted in the browser for buyer+seller+arbiter (multi-recipient ECDH P-256 + AES-256-GCM) and only ciphertext + attachment hash go onchain. Only the three parties can post (contract-enforced, disputed deals only) and only they can decrypt. Evidence images are compressed client-side to fit the onchain message cap.

### Honest limits

- Escrow is for digital delivery only (no shipping/COD) and can't verify quality; it also can't stop a dishonest account seller from attempting recovery after the sale. Buyers check delivery before confirming (for accounts: change password/email/recovery immediately); seller reputation is the long-term deterrent.
- Dispute resolution requires a human arbiter (address fixed in the contract at deploy). That's a trust point, limited to choosing buyer vs seller on disputed deals only.
- If the buyer loses their browser decryption key, delivered details can't be opened — the UI shows a backup at funding time. Same for the dispute chat key: losing it means that device can't read dispute chats.
- A party who never registered a chat encryption key can't be sent readable dispute messages; the UI warns before posting. Never post plaintext passwords as evidence.

## Develop

```bash
npm install
npm test              # 16 Hardhat tests: happy path, two-confirmation, dispute chat/evidence, arbiter-timeout fallback (3 cases), refunds, guards
npm run deploy:testnet
npm run prove:testnet # end-to-end proof with two fresh wallets + real encryption round-trip
```

## Stack

- `contracts/ArcEscrow.sol` — Solidity 0.8.28, no external dependencies
- `index.html` — single-file app (ethers.js + WebCrypto), hosted on Vercel
- Arc Testnet: chain ID `5042002`, RPC `https://rpc.testnet.arc.io`, gas in native USDC

By [dwiky22](https://github.com/dwiky22).
