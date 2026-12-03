// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./MockUSDC.sol";

/**
 * @title CrossChainSettlementEscrowCore
 * @notice Core state-machine, exclusive sink settlement (`_settlePay` / `_settleRefund`),
 *         and formal SMT assertion base contract for `CrossChainSettlementEscrow`.
 *         Separated from assembly/precompile crypto verifiers so `solc` Z3 SMTChecker
 *         directly verifies every transition assertion without verifier-loop blowup.
 */
contract CrossChainSettlementEscrowCore {
    enum EscrowState {
        UNFUNDED,
        HELD,
        PAID,
        REFUNDED
    }

    uint8 public constant RECEIPT_PAID = 1;
    uint8 public constant RECEIPT_REFUNDED = 2;

    uint8 public constant POLICY_A_ORDER_TIME = 0;
    uint8 public constant POLICY_B_TRANSFER_RECHECK = 1;
    uint8 public constant POLICY_C_VERSIONED_EPOCH = 2;

    uint8 public constant DECISION_HOLD_REVIEW = 0;
    uint8 public constant DECISION_COMMIT_AUTHORIZED = 1;
    uint8 public constant DECISION_ABORT_FINAL = 2;

    bytes32 public constant EIP712_DOMAIN_TYPEHASH = keccak256(
        "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"
    );
    bytes32 public constant ISSUER_DECISION_TYPEHASH = keccak256(
        "VersionedTradeDecision(bytes32 tradeId,address buyer,address seller,uint256 usdcAmount,uint256 authorityEpoch,uint8 decision)"
    );
    bytes32 public constant COMMIT_ATTESTATION_TYPEHASH = keccak256(
        "EthereumCommitAttestation(bytes32 tradeId,uint256 commitEpoch,uint256 commitBlock,bytes32 commitBlockHash)"
    );
    bytes32 public constant NON_COMMIT_ATTESTATION_TYPEHASH = keccak256(
        "EthereumNonCommitAttestation(bytes32 tradeId,uint256 checkedBlock,bytes32 checkedBlockHash,bool committed)"
    );
    bytes32 public constant STATE_ROOT_ATTESTATION_TYPEHASH = keccak256(
        "L1StateRootAttestation(uint256 ethBlockNumber,bytes32 blockHash,bytes32 stateRoot,uint256 attestedHeadBlock,bytes32 attestedHeadBlockHash)"
    );
    bytes32 public constant POSEIDON_ROOT_ATTESTATION_TYPEHASH = keccak256(
        "L1PoseidonStateRootAttestation(uint256 ethBlockNumber,bytes32 blockHash,bytes32 stateRoot,bytes32 poseidonStateRoot,uint256 attestedHeadBlock,bytes32 attestedHeadBlockHash)"
    );

    struct L1CheckpointMeta {
        bytes32 blockHash;
        uint256 recordedPolBlock;
    }

    struct L1FinalityStateView {
        uint256 ethFinalityDepthBlocks;
        uint256 polFinalityDepthBlocks;
        uint256 minCheckpointAgePolBlocks;
        address l1LightClient;
        bool requireLightClientOnly;
        uint256 l1HeadBlock;
        uint256 l1FinalizedBlock;
    }

    error EscrowInvalidFinalityConfig();
    error EscrowLightClientRequired();
    error EscrowInvalidL1Checkpoint();
    error EscrowConflictingL1Checkpoint();
    error EscrowPolygonFinalityLag();
    error EscrowL1BlockNotFinalized();
    error EscrowL1FinalityDepthNotMet();
    error EscrowCheckpointMaturityLag();
    error EscrowPoseidonRootMismatch();
    error EscrowInvalidPolicyMode();
    error EscrowInvalidHoldInput();
    error EscrowUnauthorized();
    error EscrowInvalidInput();
    error EscrowInvalidSigner();
    error EscrowTransferFailed();

    struct MptCommitProof {
        uint256 ethBlockNumber;
        bytes[] accountProof;
        bytes[] committedSlotProof;
        bytes[] commitEpochSlotProof;
    }

    struct ZkCommitProof {
        uint256 ethBlockNumber;
        uint256 decisionEpoch;
        uint256 commitEpoch;
        uint256 poseidonStateRoot;
        uint256[2] a;
        uint256[2][2] b;
        uint256[2] c;
    }

    struct HoldReviewRecord {
        bool active;
        address recorder;
        uint48 recordedBlock;
        uint32 holdCount;
        uint256 holdEpoch;
        bytes32 ruleIdHash;
        bytes32 evidenceHash;
    }

    struct EscrowPosition {
        address buyer;
        address seller;
        uint8 policyMode;
        bool escalated;
        EscrowState state;
        uint256 amount;
        uint256 orderEpoch;
        uint256 settledEpoch;
        bytes32 evidenceHash;
        uint256 fundedBlock;
    }

    struct ReceiptRecord {
        uint8 outcome;
        address recipient;
        uint256 amount;
        uint256 authorityEpoch;
        bytes32 evidenceHash;
        uint256 blockNumber;
        bool exists;
    }

    MockUSDC public immutable usdc;
    bytes32 public immutable domainSeparator;
    address public settlementGuard;
    address public custodianArbitrator;
    uint256 public holdTimeoutBlocks;
    address public trustedIssuerSigner;
    address public trustedCheckpointWitness;
    address public owner;

    address[] public issuerCommittee;
    mapping(address => bool) public isIssuerMember;
    uint256 public issuerThreshold;

    address[] public witnessCommittee;
    mapping(address => bool) public isWitnessMember;
    uint256 public witnessThreshold;

    address public ethFundShareContract;
    uint256 public tradeCommitsStorageSlot = 7;
    address public zkStateVerifier;
    mapping(uint256 => bytes32) public l1StateRoots;
    mapping(uint256 => bytes32) public l1PoseidonRoots;

    uint256 internal ethFinalityDepthBlocks = 3;
    uint256 internal polFinalityDepthBlocks = 1;
    uint256 internal minCheckpointAgePolBlocks;
    address internal l1LightClient;
    bool internal requireLightClientOnly;
    uint256 internal l1HeadBlock;
    uint256 internal l1FinalizedBlock;
    mapping(uint256 => L1CheckpointMeta) internal l1Checkpoints;

    mapping(bytes32 => EscrowPosition) internal escrows;
    mapping(bytes32 => ReceiptRecord) internal receipts;
    mapping(bytes32 => HoldReviewRecord) internal holdReviews;

    event HoldReviewRecorded(
        bytes32 indexed tradeId,
        uint256 indexed holdEpoch,
        bytes32 ruleIdHash,
        bytes32 evidenceHash,
        uint256 holdCount,
        address indexed recorder,
        uint256 blockNumber
    );

    event L1PoseidonRootSubmitted(
        uint256 indexed ethBlockNumber,
        bytes32 indexed blockHash,
        bytes32 indexed poseidonStateRoot,
        address submitter
    );

    event EscrowFunded(
        bytes32 indexed tradeId,
        address indexed buyer,
        address indexed seller,
        uint256 amount,
        uint8 policyMode,
        uint256 orderEpoch
    );

    event HoldEscalated(
        bytes32 indexed tradeId,
        address indexed caller,
        uint256 fundedBlock,
        uint256 escalatedBlock
    );

    event CustodianRecoveryExecuted(
        bytes32 indexed tradeId,
        uint8 outcome,
        address indexed custodian,
        uint256 blockNumber
    );

    event OnChainReceipt(
        bytes32 indexed tradeId,
        uint8 outcome,
        address indexed recipient,
        uint256 amount,
        uint256 authorityEpoch,
        bytes32 evidenceHash,
        uint256 blockNumber
    );

    event IssuerCommitteeUpdated(address[] members, uint256 threshold);
    event WitnessCommitteeUpdated(address[] members, uint256 threshold);
    event L1ProofConfigUpdated(address ethFundShareContract, uint256 tradeCommitsSlot, address zkStateVerifier);
    event L1FinalityConfigUpdated(
        uint256 ethFinalityDepthBlocks,
        uint256 polFinalityDepthBlocks,
        uint256 minCheckpointAgePolBlocks,
        address l1LightClient,
        bool requireLightClientOnly
    );
    event L1StateRootSubmitted(
        uint256 indexed ethBlockNumber,
        bytes32 indexed blockHash,
        bytes32 indexed stateRoot,
        uint256 attestedHeadBlock,
        address submitter
    );

    modifier onlyGuard() {
        require(msg.sender == settlementGuard, "Escrow: caller is not settlementGuard");
        _;
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert EscrowUnauthorized();
        _;
    }

    modifier onlyCustodian() {
        if (msg.sender != custodianArbitrator) revert EscrowUnauthorized();
        _;
    }

    constructor(address _usdc, address _settlementGuard) {
        if (_usdc == address(0) || _settlementGuard == address(0)) revert EscrowInvalidInput();
        usdc = MockUSDC(_usdc);
        settlementGuard = _settlementGuard;
        custodianArbitrator = msg.sender;
        holdTimeoutBlocks = 20;
        owner = msg.sender;

        trustedIssuerSigner = _settlementGuard;
        issuerCommittee.push(_settlementGuard);
        isIssuerMember[_settlementGuard] = true;
        issuerThreshold = 1;

        trustedCheckpointWitness = _settlementGuard;
        witnessCommittee.push(_settlementGuard);
        isWitnessMember[_settlementGuard] = true;
        witnessThreshold = 1;

        assert(ethFinalityDepthBlocks >= 1 && polFinalityDepthBlocks >= 1);

        domainSeparator = keccak256(
            abi.encode(
                EIP712_DOMAIN_TYPEHASH,
                keccak256(bytes("RWACrossChainSettlementEscrow")),
                keccak256(bytes("1")),
                block.chainid,
                address(this)
            )
        );
    }

    function fundEscrow(
        bytes32 tradeId,
        address seller,
        uint256 amount,
        uint8 policyMode,
        uint256 orderEpoch
    ) external {
        require(escrows[tradeId].state == EscrowState.UNFUNDED, "Escrow: funded");
        require(seller != address(0) && seller != msg.sender, "Escrow: seller");
        require(policyMode <= POLICY_C_VERSIONED_EPOCH, "Escrow: policyMode");
        require(amount > 0 && orderEpoch >= 1, "Escrow: params");

        bool ok = usdc.transferFrom(msg.sender, address(this), amount);
        require(ok, "Escrow: xfer");

        escrows[tradeId] = EscrowPosition({
            buyer: msg.sender,
            seller: seller,
            amount: amount,
            policyMode: policyMode,
            orderEpoch: orderEpoch,
            settledEpoch: 0,
            evidenceHash: bytes32(0),
            fundedBlock: block.number,
            escalated: false,
            state: EscrowState.HELD
        });
        assert(
            escrows[tradeId].state == EscrowState.HELD &&
            escrows[tradeId].policyMode <= POLICY_C_VERSIONED_EPOCH &&
            escrows[tradeId].orderEpoch >= 1 &&
            escrows[tradeId].fundedBlock == block.number
        );

        emit EscrowFunded(tradeId, msg.sender, seller, amount, policyMode, orderEpoch);
    }

    function escalateHoldTimeout(bytes32 tradeId) external {
        EscrowPosition storage pos = escrows[tradeId];
        require(pos.state == EscrowState.HELD, "Escrow: position not HELD");
        require(!pos.escalated, "Escrow: escalated");
        require(
            block.number >= pos.fundedBlock + holdTimeoutBlocks,
            "Escrow: hold window active"
        );
        pos.escalated = true;
        assert(pos.state == EscrowState.HELD && pos.escalated);
        emit HoldEscalated(tradeId, msg.sender, pos.fundedBlock, block.number);
    }

    function recordHoldReview(
        bytes32 tradeId,
        uint256 holdEpoch,
        bytes32 ruleIdHash,
        bytes32 evidenceHash
    ) external onlyGuard {
        _recordHoldReview(tradeId, holdEpoch, ruleIdHash, evidenceHash, msg.sender);
    }

    function _recordHoldReview(
        bytes32 tradeId,
        uint256 holdEpoch,
        bytes32 ruleIdHash,
        bytes32 evidenceHash,
        address recorder
    ) internal {
        EscrowPosition storage pos = escrows[tradeId];
        HoldReviewRecord storage hr = holdReviews[tradeId];
        require(pos.state == EscrowState.HELD, "Escrow: position not HELD");
        require(holdEpoch >= pos.orderEpoch && holdEpoch >= hr.holdEpoch, "Escrow: hold epoch");
        require(ruleIdHash != bytes32(0) && evidenceHash != bytes32(0), "Escrow: hold meta");

        uint32 nextCount = hr.holdCount + 1;
        hr.active = true;
        hr.recorder = recorder;
        hr.recordedBlock = uint48(block.number);
        hr.holdCount = nextCount;
        hr.holdEpoch = holdEpoch;
        hr.ruleIdHash = ruleIdHash;
        hr.evidenceHash = evidenceHash;

        assert(
            pos.state == EscrowState.HELD &&
            hr.active &&
            hr.holdEpoch >= pos.orderEpoch &&
            hr.holdCount == nextCount
        );

        emit HoldReviewRecorded(
            tradeId,
            holdEpoch,
            ruleIdHash,
            evidenceHash,
            nextCount,
            recorder,
            block.number
        );
    }

    function paySeller(
        bytes32 tradeId,
        uint256 authorityEpoch,
        bytes32 evidenceHash
    ) external onlyGuard {
        _settlePay(tradeId, authorityEpoch, evidenceHash);
    }

    function refundBuyer(
        bytes32 tradeId,
        uint256 authorityEpoch,
        bytes32 evidenceHash
    ) external onlyGuard {
        _settleRefund(tradeId, authorityEpoch, evidenceHash);
    }

    function _settlePay(
        bytes32 tradeId,
        uint256 authorityEpoch,
        bytes32 evidenceHash
    ) internal {
        EscrowPosition storage pos = escrows[tradeId];
        require(pos.state == EscrowState.HELD, "Escrow: position not HELD");
        require(authorityEpoch >= pos.orderEpoch, "Escrow: stale authorityEpoch");
        require(evidenceHash != bytes32(0), "Escrow: empty ev");

        pos.state = EscrowState.PAID;
        pos.settledEpoch = authorityEpoch;
        pos.evidenceHash = evidenceHash;
        holdReviews[tradeId].active = false;

        receipts[tradeId] = ReceiptRecord({
            outcome: RECEIPT_PAID,
            recipient: pos.seller,
            amount: pos.amount,
            authorityEpoch: authorityEpoch,
            evidenceHash: evidenceHash,
            blockNumber: block.number,
            exists: true
        });
        assert(
            pos.state == EscrowState.PAID &&
            !holdReviews[tradeId].active &&
            receipts[tradeId].outcome == RECEIPT_PAID &&
            receipts[tradeId].exists &&
            pos.settledEpoch >= pos.orderEpoch
        );

        bool ok = usdc.transfer(pos.seller, pos.amount);
        require(ok, "Escrow: xfer");

        emit OnChainReceipt(
            tradeId,
            RECEIPT_PAID,
            pos.seller,
            pos.amount,
            authorityEpoch,
            evidenceHash,
            block.number
        );
    }

    function _settleRefund(
        bytes32 tradeId,
        uint256 authorityEpoch,
        bytes32 evidenceHash
    ) internal {
        EscrowPosition storage pos = escrows[tradeId];
        require(pos.state == EscrowState.HELD, "Escrow: position not HELD");
        require(authorityEpoch >= pos.orderEpoch, "Escrow: stale authorityEpoch");
        require(evidenceHash != bytes32(0), "Escrow: empty ev");

        pos.state = EscrowState.REFUNDED;
        pos.settledEpoch = authorityEpoch;
        pos.evidenceHash = evidenceHash;
        holdReviews[tradeId].active = false;

        receipts[tradeId] = ReceiptRecord({
            outcome: RECEIPT_REFUNDED,
            recipient: pos.buyer,
            amount: pos.amount,
            authorityEpoch: authorityEpoch,
            evidenceHash: evidenceHash,
            blockNumber: block.number,
            exists: true
        });
        assert(
            pos.state == EscrowState.REFUNDED &&
            !holdReviews[tradeId].active &&
            receipts[tradeId].outcome == RECEIPT_REFUNDED &&
            receipts[tradeId].exists &&
            pos.settledEpoch >= pos.orderEpoch
        );

        bool ok = usdc.transfer(pos.buyer, pos.amount);
        require(ok, "Escrow: xfer");

        emit OnChainReceipt(
            tradeId,
            RECEIPT_REFUNDED,
            pos.buyer,
            pos.amount,
            authorityEpoch,
            evidenceHash,
            block.number
        );
    }

    function getEscrow(bytes32 tradeId) external view returns (EscrowPosition memory) {
        return escrows[tradeId];
    }

    function getReceipt(bytes32 tradeId) external view returns (ReceiptRecord memory) {
        return receipts[tradeId];
    }

    function getHoldReview(bytes32 tradeId) external view returns (HoldReviewRecord memory) {
        return holdReviews[tradeId];
    }
}
