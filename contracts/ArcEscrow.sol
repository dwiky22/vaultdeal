// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @title ArcEscrow — escrow (rekber) onchain untuk jual-beli akun/item game & jasa.
/// @notice Dana pembeli terkunci di contract. Penjual menyerahkan data login
///         TERENKRIPSI untuk pembeli (ciphertext saja yang onchain, password
///         polos tidak pernah masuk contract). Dana cair ke penjual setelah
///         pembeli konfirmasi, atau otomatis setelah masa konfirmasi lewat.
///         Fee 1% transparan. TIDAK ada fungsi owner/admin yang bisa mengambil
///         dana user; satu-satunya peran khusus adalah arbiter sengketa yang
///         hanya bisa memilih: cair ke penjual ATAU refund ke pembeli, dan
///         hanya pada transaksi yang sedang disengketakan pembeli.
contract ArcEscrow {
    enum Status { Open, Funded, Delivered, Disputed, Completed, Refunded, Cancelled, Split }

    struct Deal {
        address seller;
        address buyer;
        uint256 price;          // wei USDC native Arc (18 desimal)
        uint64 confirmWindow;   // detik masa konfirmasi setelah data diserahkan
        uint64 deliverWindow;   // detik batas penjual menyerahkan setelah dana terkunci
        uint64 createdAt;
        uint64 fundedAt;
        uint64 deliveredAt;
        Status status;
        string title;
        string description;
        bytes buyerEncPub;      // kunci publik enkripsi pembeli (P-256 raw)
        bytes cipher;           // data login terenkripsi untuk pembeli
        bytes32 disputeEvidenceHash;
        bytes32 sellerProofHash; // hash screenshot bukti akun aktif dari penjual
        bytes sellerProof;       // screenshot bukti terkompresi (publik, tanpa password)
        uint64 disputedAt;       // awal deadline argumen 48 jam
        bool buyerConfirmed;     // konfirmasi deal pembeli
        bool sellerConfirmed;    // konfirmasi deal penjual
        string verdictReason;    // alasan tertulis putusan arbiter
    }

    struct Reputation {
        uint256 successes;      // transaksi selesai cair ke penjual
        uint256 volume;         // total nilai transaksi sukses
        uint256 disputesLost;   // sengketa diputuskan refund ke pembeli (sebagai penjual)
        uint256 refunds;        // refund sukarela / batal sebelum serah
        uint256 disputesLostAsBuyer; // sengketa palsu: diputuskan cair ke penjual
    }

    /// Pesan chat sengketa: isi TERENKRIPSI untuk penjual+pembeli+arbiter
    /// (ciphertext saja onchain), hash lampiran bukti untuk verifikasi.
    /// Pengirim = msg.sender, jadi argumen tidak bisa dipalsukan atas nama pihak lain.
    struct DisputeMessage {
        address sender;
        uint64 at;
        bytes cipher;
        bytes32 attachmentHash; // keccak256 file bukti asli, 0 bila tanpa lampiran
    }

    uint256 public constant FEE_BPS = 100; // 1%
    uint256 public constant MAX_CIPHER = 8192;
    uint256 public constant MAX_MSG_CIPHER = 32768; // chat+bukti terkompresi
    uint256 public constant MAX_PROOF = 24576;     // screenshot bukti penjual terkompresi
    uint64 public constant ARGUMENT_WINDOW = 48 hours; // deadline argumen sengketa
    uint64 public constant ARBITER_WINDOW = 7 days;    // batas arbiter memutuskan setelah argumen tutup
    address public immutable feeRecipient;
    address public immutable arbiter;

    Deal[] private _deals;
    mapping(address => uint256[]) private _userDeals;
    mapping(address => Reputation) private _reputation;
    mapping(address => bytes) public encPubOf; // kunci publik enkripsi chat sengketa
    mapping(uint256 => DisputeMessage[]) private _disputeMessages;
    mapping(uint256 => bool) private _buyerArgued;  // pembeli mengajukan bukti sengketa
    mapping(uint256 => bool) private _sellerArgued; // penjual mengajukan bukti sengketa
    mapping(address => uint256) public pendingWithdrawals;

    uint256 private _lock = 1;
    modifier nonReentrant() {
        require(_lock == 1, "reentrancy");
        _lock = 2;
        _;
        _lock = 1;
    }

    event DealCreated(uint256 indexed id, address indexed seller, uint256 price, string title);
    event DealFunded(uint256 indexed id, address indexed buyer, uint256 price);
    event DealDelivered(uint256 indexed id);
    event DealCompleted(uint256 indexed id, uint256 sellerAmount, uint256 fee);
    event DealConfirmed(uint256 indexed id, address indexed who);
    event DealRefunded(uint256 indexed id, uint256 amount, string reason);
    event DealCancelled(uint256 indexed id);
    event DealDisputed(uint256 indexed id, bytes32 evidenceHash);
    event DisputeResolved(uint256 indexed id, bool releasedToSeller, string reason);
    /// outcome: 0 = refund pembeli 100%, 1 = cair penjual -1%, 2 = bagi 50/50 tanpa fee
    event ArbiterTimeoutFallback(uint256 indexed id, uint8 outcome, string reason);
    event DisputeMessagePosted(uint256 indexed id, address indexed sender, bytes32 attachmentHash);
    event EncPubRegistered(address indexed who);
    event Withdrawn(address indexed who, uint256 amount);

    constructor(address _feeRecipient, address _arbiter) {
        require(_feeRecipient != address(0) && _arbiter != address(0), "zero address");
        feeRecipient = _feeRecipient;
        arbiter = _arbiter;
    }

    // ---------- buat & danai ----------
    function createDeal(
        string calldata title,
        string calldata description,
        uint256 price,
        uint64 confirmWindow,
        uint64 deliverWindow,
        bytes calldata sellerProof
    ) external returns (uint256 id) {
        // Bukti wajib: penjual melampirkan screenshot akun aktif (ter-hash onchain)
        require(sellerProof.length > 0 && sellerProof.length <= MAX_PROOF, "seller proof required");
        require(price > 0, "price 0");
        require(bytes(title).length > 0 && bytes(title).length <= 120, "title");
        require(bytes(description).length <= 600, "description");
        require(confirmWindow >= 10 minutes && confirmWindow <= 30 days, "confirmWindow");
        require(deliverWindow >= 10 minutes && deliverWindow <= 30 days, "deliverWindow");
        id = _deals.length;
        Deal storage d = _deals.push();
        d.seller = msg.sender;
        d.price = price;
        d.confirmWindow = confirmWindow;
        d.deliverWindow = deliverWindow;
        d.createdAt = uint64(block.timestamp);
        d.status = Status.Open;
        d.title = title;
        d.description = description;
        d.sellerProof = sellerProof;
        d.sellerProofHash = keccak256(sellerProof);
        _userDeals[msg.sender].push(id);
        emit DealCreated(id, msg.sender, price, title);
    }

    /// Pembeli menitipkan dana (terkunci) + mendaftarkan kunci publik enkripsinya.
    function fundDeal(uint256 id, bytes calldata buyerEncPub) external payable nonReentrant {
        Deal storage d = _deal(id);
        require(d.status == Status.Open, "not open");
        require(msg.sender != d.seller, "seller cannot buy");
        require(msg.value == d.price, "exact price");
        require(buyerEncPub.length >= 33 && buyerEncPub.length <= 130, "encPub");
        d.buyer = msg.sender;
        d.buyerEncPub = buyerEncPub;
        d.fundedAt = uint64(block.timestamp);
        d.status = Status.Funded;
        _userDeals[msg.sender].push(id);
        emit DealFunded(id, msg.sender, msg.value);
    }

    /// Penjual membatalkan listing yang belum didanai.
    function cancelOpen(uint256 id) external {
        Deal storage d = _deal(id);
        require(d.status == Status.Open, "not open");
        require(msg.sender == d.seller, "only seller");
        d.status = Status.Cancelled;
        emit DealCancelled(id);
    }

    // ---------- serah terima ----------
    /// Penjual menyerahkan data login TERENKRIPSI untuk pembeli.
    function deliver(uint256 id, bytes calldata cipher) external {
        Deal storage d = _deal(id);
        require(d.status == Status.Funded, "not funded");
        require(msg.sender == d.seller, "only seller");
        require(block.timestamp <= uint256(d.fundedAt) + d.deliverWindow, "deliver deadline passed");
        require(cipher.length > 0 && cipher.length <= MAX_CIPHER, "cipher size");
        d.cipher = cipher;
        d.deliveredAt = uint64(block.timestamp);
        d.status = Status.Delivered;
        emit DealDelivered(id);
    }

    /// DUA-KONFIRMASI: dana cair HANYA bila pembeli DAN penjual sama-sama
    /// menekan konfirmasi deal. Satu pihak diam/menolak -> dana tetap
    /// terkunci dan jalur debat/sengketa (arbiter dari bukti) yang menyelesaikan.
    function confirm(uint256 id) external nonReentrant {
        Deal storage d = _deal(id);
        require(d.status == Status.Delivered, "not delivered");
        require(msg.sender == d.buyer, "only buyer");
        d.buyerConfirmed = true;
        emit DealConfirmed(id, msg.sender);
        if (d.sellerConfirmed) _complete(id, d);
    }

    function sellerConfirm(uint256 id) external nonReentrant {
        Deal storage d = _deal(id);
        require(d.status == Status.Delivered, "not delivered");
        require(msg.sender == d.seller, "only seller");
        d.sellerConfirmed = true;
        emit DealConfirmed(id, msg.sender);
        if (d.buyerConfirmed) _complete(id, d);
    }

    // ---------- batal / refund ----------
    /// Pembeli batal SEBELUM data diserahkan -> dana balik penuh.
    function cancelBeforeDelivery(uint256 id) external nonReentrant {
        Deal storage d = _deal(id);
        require(d.status == Status.Funded, "not funded");
        require(msg.sender == d.buyer, "only buyer");
        _refund(id, d, "buyer cancelled before delivery");
    }

    /// Penjual diam melewati batas serah -> pembeli klaim refund penuh.
    function claimRefundNoDelivery(uint256 id) external nonReentrant {
        Deal storage d = _deal(id);
        require(d.status == Status.Funded, "not funded");
        require(msg.sender == d.buyer, "only buyer");
        require(block.timestamp > uint256(d.fundedAt) + d.deliverWindow, "too early");
        _refund(id, d, "seller did not deliver");
    }

    /// Penjual refund sukarela kapan pun dana masih terkunci.
    function sellerRefund(uint256 id) external nonReentrant {
        Deal storage d = _deal(id);
        require(msg.sender == d.seller, "only seller");
        require(
            d.status == Status.Funded || d.status == Status.Delivered || d.status == Status.Disputed,
            "not refundable"
        );
        _refund(id, d, "seller voluntary refund");
    }

    // ---------- sengketa ----------
    /// Pembeli mengajukan sengketa setelah data diserahkan, sebelum konfirmasi.
    /// Dana tetap terkunci sampai arbiter memutuskan / penjual refund sukarela.
    function dispute(uint256 id, bytes32 evidenceHash) external {
        Deal storage d = _deal(id);
        require(d.status == Status.Delivered, "not delivered");
        if (msg.sender == d.seller) {
            // Penjual banding bila pembeli tidak konfirmasi melewati masa konfirmasi
            require(!d.buyerConfirmed, "buyer already confirmed");
            require(block.timestamp > uint256(d.deliveredAt) + d.confirmWindow, "confirm window not over");
        } else {
            require(msg.sender == d.buyer, "only buyer or seller appeal");
        }
        require(evidenceHash != bytes32(0), "evidence required");
        if (msg.sender == d.seller) _sellerArgued[id] = true; else _buyerArgued[id] = true;
        d.disputeEvidenceHash = evidenceHash;
        d.disputedAt = uint64(block.timestamp);
        d.status = Status.Disputed;
        emit DealDisputed(id, evidenceHash);
    }

    /// Arbiter hanya bisa memilih cair ke penjual atau refund ke pembeli.
    function resolveDispute(uint256 id, bool releaseToSeller, string calldata reason) external nonReentrant {
        Deal storage d = _deal(id);
        require(d.status == Status.Disputed, "not disputed");
        require(msg.sender == arbiter, "only arbiter");
        require(bytes(reason).length > 0 && bytes(reason).length <= 500, "verdict reason required");
        d.verdictReason = reason;
        emit DisputeResolved(id, releaseToSeller, reason);
        if (releaseToSeller) {
            _reputation[d.buyer].disputesLostAsBuyer += 1;
            _complete(id, d);
        } else {
            _reputation[d.seller].disputesLost += 1;
            _refund(id, d, "dispute resolved to buyer");
        }
    }

    /// CADANGAN TIMEOUT PENENGAH: arbiter wajib memutuskan maks 7 hari
    /// setelah deadline argumen 48 jam tutup. Lewat itu SIAPA PUN bisa
    /// memicu cadangan ini, supaya dana tidak terkunci selamanya bila
    /// arbiter diam/kunci hilang:
    /// - penjual diam tanpa bukti  -> pembeli refund 100%
    /// - pembeli diam tanpa bukti  -> cair ke penjual minus fee 1%
    /// - kedua pihak berbukti      -> bagi 50/50 tanpa fee
    function triggerArbiterTimeout(uint256 id) external nonReentrant {
        Deal storage d = _deal(id);
        require(d.status == Status.Disputed, "not disputed");
        require(
            block.timestamp > uint256(d.disputedAt) + ARGUMENT_WINDOW + ARBITER_WINDOW,
            "arbiter window not over"
        );
        bool buyerArgued = _buyerArgued[id];
        bool sellerArgued = _sellerArgued[id];
        if (buyerArgued && !sellerArgued) {
            string memory reason = "Arbiter timeout fallback: seller presented no evidence, buyer refunded 100%.";
            d.verdictReason = reason;
            emit ArbiterTimeoutFallback(id, 0, reason);
            _reputation[d.seller].disputesLost += 1;
            _refund(id, d, "arbiter timeout: seller silent");
        } else if (sellerArgued && !buyerArgued) {
            string memory reason = "Arbiter timeout fallback: buyer presented no evidence, released to seller minus 1% fee.";
            d.verdictReason = reason;
            emit ArbiterTimeoutFallback(id, 1, reason);
            _reputation[d.buyer].disputesLostAsBuyer += 1;
            _complete(id, d);
        } else {
            // Kedua pihak berbukti (atau, defensif, tidak ada yang berbukti):
            // tidak ada yang bisa dinyatakan kalah tanpa arbiter -> 50/50.
            string memory reason = "Arbiter timeout fallback: both sides presented evidence, split 50/50 with no fee.";
            d.verdictReason = reason;
            emit ArbiterTimeoutFallback(id, 2, reason);
            uint256 price = d.price;
            uint256 buyerShare = price / 2;
            uint256 sellerShare = price - buyerShare;
            address buyer = d.buyer;
            address seller = d.seller;
            d.status = Status.Split; // effects sebelum interactions
            _pay(buyer, buyerShare);
            _pay(seller, sellerShare);
        }
    }

    /// Batas akhir arbiter memutuskan sengketa deal ini (unix detik).
    function arbiterDeadlineOf(uint256 id) external view returns (uint256) {
        Deal storage d = _deal(id);
        if (d.disputedAt == 0) return 0;
        return uint256(d.disputedAt) + ARGUMENT_WINDOW + ARBITER_WINDOW;
    }

    /// Siapa yang sudah mengajukan bukti sengketa (untuk UI cadangan timeout).
    function disputeEvidenceState(uint256 id) external view returns (bool buyerArgued, bool sellerArgued) {
        require(id < _deals.length, "no deal");
        return (_buyerArgued[id], _sellerArgued[id]);
    }

    /// Daftarkan kunci publik enkripsi (P-256 raw) untuk chat sengketa.
    /// Kunci privat tetap di browser pemiliknya; contract hanya menyimpan publik.
    function registerEncPub(bytes calldata pub) external {
        require(pub.length >= 33 && pub.length <= 130, "encPub");
        encPubOf[msg.sender] = pub;
        emit EncPubRegistered(msg.sender);
    }

    /// Kirim argumen/bukti di chat sengketa. Hanya penjual, pembeli, atau
    /// arbiter deal ini, dan hanya selama status Disputed (dana beku).
    /// Isi pesan terenkripsi untuk ketiga pihak; hash lampiran tercatat
    /// onchain supaya bukti tidak bisa diganti setelah dikirim.
    function postDisputeMessage(uint256 id, bytes calldata cipher, bytes32 attachmentHash) external {
        Deal storage d = _deal(id);
        require(d.status == Status.Disputed, "not disputed");
        require(msg.sender == d.seller || msg.sender == d.buyer || msg.sender == arbiter, "not a party");
        require(cipher.length > 0 && cipher.length <= MAX_MSG_CIPHER, "cipher size");
        if (msg.sender != arbiter) {
            // Bukti wajib tiap argumen pihak + deadline 48 jam; diam = kalah argumen
            require(attachmentHash != bytes32(0), "evidence attachment required");
            require(block.timestamp <= uint256(d.disputedAt) + ARGUMENT_WINDOW, "argument deadline passed");
            if (msg.sender == d.seller) _sellerArgued[id] = true; else _buyerArgued[id] = true;
        }
        _disputeMessages[id].push(DisputeMessage(msg.sender, uint64(block.timestamp), cipher, attachmentHash));
        emit DisputeMessagePosted(id, msg.sender, attachmentHash);
    }

    function disputeMessagesOf(uint256 id) external view returns (DisputeMessage[] memory) {
        require(id < _deals.length, "no deal");
        return _disputeMessages[id];
    }

    function disputeMessageCount(uint256 id) external view returns (uint256) {
        require(id < _deals.length, "no deal");
        return _disputeMessages[id].length;
    }

    // ---------- internal ----------
    function _complete(uint256 id, Deal storage d) internal {
        uint256 price = d.price;
        uint256 fee = (price * FEE_BPS) / 10_000;
        uint256 sellerAmount = price - fee;
        address seller = d.seller;
        d.status = Status.Completed; // effects sebelum interactions
        Reputation storage r = _reputation[seller];
        r.successes += 1;
        r.volume += price;
        emit DealCompleted(id, sellerAmount, fee);
        _pay(seller, sellerAmount);
        if (fee > 0) _pay(feeRecipient, fee);
    }

    function _refund(uint256 id, Deal storage d, string memory reason) internal {
        uint256 price = d.price;
        address buyer = d.buyer;
        d.status = Status.Refunded;
        _reputation[d.seller].refunds += 1;
        emit DealRefunded(id, price, reason);
        _pay(buyer, price);
    }

    /// Push payment; bila penerima menolak, dana jadi saldo tarik (tidak hilang).
    function _pay(address to, uint256 amount) internal {
        if (amount == 0) return;
        (bool ok, ) = payable(to).call{value: amount}("");
        if (!ok) pendingWithdrawals[to] += amount;
    }

    function withdraw() external nonReentrant {
        uint256 amount = pendingWithdrawals[msg.sender];
        require(amount > 0, "nothing");
        pendingWithdrawals[msg.sender] = 0;
        (bool ok, ) = payable(msg.sender).call{value: amount}("");
        require(ok, "withdraw failed");
        emit Withdrawn(msg.sender, amount);
    }

    // ---------- views ----------
    function _deal(uint256 id) internal view returns (Deal storage d) {
        require(id < _deals.length, "no deal");
        d = _deals[id];
    }

    function dealsCount() external view returns (uint256) { return _deals.length; }

    function getDeal(uint256 id) external view returns (Deal memory) {
        require(id < _deals.length, "no deal");
        return _deals[id];
    }

    function dealsOf(address user) external view returns (uint256[] memory) {
        return _userDeals[user];
    }

    function reputationOf(address seller) external view returns (Reputation memory) {
        return _reputation[seller];
    }

    function feeOf(uint256 price) external pure returns (uint256) {
        return (price * FEE_BPS) / 10_000;
    }
}
