// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * @title IssuerAuthorityRegistry
 * @notice Ethereum-side compliance and versioned authority-epoch registry for tokenized RWA fund shares.
 *         Supports Policies A (order-time), B (transfer-time re-check), and C (versioned epoch decision record).
 */
contract IssuerAuthorityRegistry {
    uint8 public constant POLICY_A_ORDER_TIME = 0;
    uint8 public constant POLICY_B_TRANSFER_RECHECK = 1;
    uint8 public constant POLICY_C_VERSIONED_EPOCH = 2;

    uint8 public constant DECISION_HOLD_REVIEW = 0;
    uint8 public constant DECISION_COMMIT_AUTHORIZED = 1;
    uint8 public constant DECISION_ABORT_FINAL = 2;

    struct OrderAuthorization {
        address buyer;
        address seller;
        uint8 policyMode;
        bool eligibleAtOrder;
        bool exists;
        uint256 shareAmount;
        uint256 usdcAmount;
        uint256 orderEpoch;
    }

    struct TradeDecisionRecord {
        uint256 authorityEpoch;
        uint8 decision;
        string reason;
        bool exists;
    }

    address public issuerAdmin;
    uint256 public authorityEpoch;

    mapping(address => bool) public isEligible;
    mapping(address => bool) public isFrozen;
    mapping(address => uint256) public lastEligibilityEpoch;
    mapping(bytes32 => OrderAuthorization) private orderAuthorizations;
    mapping(bytes32 => TradeDecisionRecord) private tradeDecisions;
    mapping(bytes32 => bool) public orderCancelled;
    mapping(bytes32 => uint256) public orderExpiryBlock;
    uint256 public defaultOrderExpiryBlocks;

    event OrderAuthorized(
        bytes32 indexed tradeId,
        address indexed buyer,
        address indexed seller,
        uint256 shareAmount,
        uint256 usdcAmount,
        uint8 policyMode,
        uint256 authorityEpoch,
        bool eligibleAtOrder
    );

    event EligibilityChanged(
        address indexed account,
        bool eligible,
        uint256 authorityEpoch,
        string reason
    );

    event AccountFreezeChanged(
        address indexed account,
        bool frozen,
        uint256 authorityEpoch,
        string reason
    );

    event TradeDecisionRecorded(
        bytes32 indexed tradeId,
        uint8 decision,
        uint256 authorityEpoch,
        string reason
    );

    event OrderCancelledByTimeout(
        bytes32 indexed tradeId,
        uint256 authorityEpoch,
        string reason
    );
    event OrderExpiryConfigured(
        bytes32 indexed tradeId,
        uint256 expiryBlock
    );

    modifier onlyIssuer() {
        require(msg.sender == issuerAdmin, "IssuerAuthorityRegistry: caller is not issuerAdmin");
        _;
    }

    constructor(address _issuerAdmin) {
        require(_issuerAdmin != address(0), "IssuerAuthorityRegistry: zero admin");
        issuerAdmin = _issuerAdmin;
        authorityEpoch = 1;
    }

    function setEligibility(
        address account,
        bool eligible,
        string calldata reason
    ) external onlyIssuer returns (uint256 newEpoch) {
        require(account != address(0), "IssuerAuthorityRegistry: zero account");
        authorityEpoch += 1;
        newEpoch = authorityEpoch;
        isEligible[account] = eligible;
        lastEligibilityEpoch[account] = newEpoch;
        assert(isEligible[account] == eligible && lastEligibilityEpoch[account] == newEpoch);
        emit EligibilityChanged(account, eligible, newEpoch, reason);
    }

    function setAccountFrozen(
        address account,
        bool frozen,
        string calldata reason
    ) external onlyIssuer returns (uint256 newEpoch) {
        require(account != address(0), "IssuerAuthorityRegistry: zero account");
        authorityEpoch += 1;
        newEpoch = authorityEpoch;
        isFrozen[account] = frozen;
        lastEligibilityEpoch[account] = newEpoch;
        assert(isFrozen[account] == frozen && lastEligibilityEpoch[account] == newEpoch);
        emit AccountFreezeChanged(account, frozen, newEpoch, reason);
    }

    function areActorsCompliant(address buyer, address seller) external view returns (bool) {
        return isEligible[buyer] && !isFrozen[buyer] && !isFrozen[seller];
    }

    function setDefaultOrderExpiryBlocks(uint256 _expiryBlocks) external onlyIssuer {
        defaultOrderExpiryBlocks = _expiryBlocks;
    }

    function _authorizeOrder(
        bytes32 tradeId,
        address buyer,
        address seller,
        uint256 shareAmount,
        uint256 usdcAmount,
        uint8 policyMode,
        uint256 expiryDelayBlocks
    ) internal returns (uint256 epochUsed) {
        require(!orderAuthorizations[tradeId].exists, "IssuerAuthorityRegistry: order exists");
        require(buyer != address(0) && seller != address(0), "IssuerAuthorityRegistry: zero party");
        require(policyMode <= POLICY_C_VERSIONED_EPOCH, "IssuerAuthorityRegistry: invalid policy");
        require(shareAmount > 0 && usdcAmount > 0, "IssuerAuthorityRegistry: zero amount");

        bool eligibleNow = isEligible[buyer] && !isFrozen[buyer] && !isFrozen[seller];
        epochUsed = authorityEpoch;

        orderAuthorizations[tradeId] = OrderAuthorization({
            buyer: buyer,
            seller: seller,
            shareAmount: shareAmount,
            usdcAmount: usdcAmount,
            policyMode: policyMode,
            orderEpoch: epochUsed,
            eligibleAtOrder: eligibleNow,
            exists: true
        });

        if (expiryDelayBlocks > 0) {
            uint256 expiryBlk = block.number + expiryDelayBlocks;
            orderExpiryBlock[tradeId] = expiryBlk;
            emit OrderExpiryConfigured(tradeId, expiryBlk);
        }

        emit OrderAuthorized(
            tradeId,
            buyer,
            seller,
            shareAmount,
            usdcAmount,
            policyMode,
            epochUsed,
            eligibleNow
        );

        uint8 initialDecision = eligibleNow ? DECISION_COMMIT_AUTHORIZED : DECISION_ABORT_FINAL;
        string memory reason = eligibleNow ? "Initial order authorization granted" : "Buyer or seller ineligible/frozen at order placement";
        tradeDecisions[tradeId] = TradeDecisionRecord({
            authorityEpoch: epochUsed,
            decision: initialDecision,
            reason: reason,
            exists: true
        });
        assert(
            orderAuthorizations[tradeId].exists &&
            tradeDecisions[tradeId].exists &&
            orderAuthorizations[tradeId].orderEpoch == authorityEpoch
        );
        emit TradeDecisionRecorded(tradeId, initialDecision, epochUsed, reason);
    }

    function authorizeOrder(
        bytes32 tradeId,
        address buyer,
        address seller,
        uint256 shareAmount,
        uint256 usdcAmount,
        uint8 policyMode
    ) external onlyIssuer returns (uint256 epochUsed) {
        return _authorizeOrder(
            tradeId,
            buyer,
            seller,
            shareAmount,
            usdcAmount,
            policyMode,
            defaultOrderExpiryBlocks
        );
    }

    function authorizeOrderWithExpiry(
        bytes32 tradeId,
        address buyer,
        address seller,
        uint256 shareAmount,
        uint256 usdcAmount,
        uint8 policyMode,
        uint256 expiryDelayBlocks
    ) external onlyIssuer returns (uint256 epochUsed) {
        require(expiryDelayBlocks > 0, "IssuerAuthorityRegistry: zero expiry");
        return _authorizeOrder(
            tradeId,
            buyer,
            seller,
            shareAmount,
            usdcAmount,
            policyMode,
            expiryDelayBlocks
        );
    }

    function recordTradeDecision(
        bytes32 tradeId,
        uint8 decision,
        string calldata reason
    ) external onlyIssuer returns (uint256 newEpoch) {
        require(orderAuthorizations[tradeId].exists, "IssuerAuthorityRegistry: unknown tradeId");
        require(decision <= DECISION_ABORT_FINAL, "IssuerAuthorityRegistry: invalid decision");

        authorityEpoch += 1;
        newEpoch = authorityEpoch;
        tradeDecisions[tradeId] = TradeDecisionRecord({
            authorityEpoch: newEpoch,
            decision: decision,
            reason: reason,
            exists: true
        });
        assert(tradeDecisions[tradeId].exists && tradeDecisions[tradeId].authorityEpoch == newEpoch);

        emit TradeDecisionRecorded(tradeId, decision, newEpoch, reason);
    }

    function cancelOrderOnTimeout(
        bytes32 tradeId,
        string calldata reason
    ) external onlyIssuer returns (uint256 newEpoch) {
        require(orderAuthorizations[tradeId].exists, "IssuerAuthorityRegistry: unknown tradeId");
        require(!orderCancelled[tradeId], "IssuerAuthorityRegistry: already cancelled");
        authorityEpoch += 1;
        newEpoch = authorityEpoch;
        orderCancelled[tradeId] = true;
        assert(orderCancelled[tradeId] && authorityEpoch == newEpoch);
        emit OrderCancelledByTimeout(tradeId, newEpoch, reason);
    }

    /**
     * @notice Permissionless L1 timeout cancellation once `orderExpiryBlock[tradeId]` is reached.
     *         Ensures silent issuers cannot permanently trap seller share reservations or leave L1 uncommitted.
     */
    function expireOrderOnTimeout(bytes32 tradeId) external returns (uint256 newEpoch) {
        require(orderAuthorizations[tradeId].exists, "IssuerAuthorityRegistry: unknown tradeId");
        require(!orderCancelled[tradeId], "IssuerAuthorityRegistry: already cancelled");
        uint256 expiry = orderExpiryBlock[tradeId];
        require(expiry > 0, "IssuerAuthorityRegistry: no expiry configured");
        require(block.number >= expiry, "IssuerAuthorityRegistry: order expiry active");
        authorityEpoch += 1;
        newEpoch = authorityEpoch;
        orderCancelled[tradeId] = true;
        assert(orderCancelled[tradeId] && authorityEpoch == newEpoch);
        emit OrderCancelledByTimeout(tradeId, newEpoch, "Permissionless order expiry timeout");
    }

    function getOrderAuthorization(bytes32 tradeId) external view returns (OrderAuthorization memory) {
        return orderAuthorizations[tradeId];
    }

    function getTradeDecision(bytes32 tradeId) external view returns (TradeDecisionRecord memory) {
        return tradeDecisions[tradeId];
    }
}
