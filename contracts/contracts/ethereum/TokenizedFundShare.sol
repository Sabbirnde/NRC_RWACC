// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./IssuerAuthorityRegistry.sol";

/**
 * @title TokenizedFundShare
 * @notice Ethereum tokenized RWA fund share enforcing Policies A, B, or C on share transfers,
 *         plus optional per-trade share inventory reservation to prevent multi-buyer oversubscription.
 */
contract TokenizedFundShare {
    string public name;
    string public symbol;
    uint8 public constant decimals = 18;
    uint256 public totalSupply;

    address public issuerAdmin;
    IssuerAuthorityRegistry public immutable registry;

    struct ShareCommitRecord {
        bool committed;
        uint256 commitEpoch;
        uint256 blockNumber;
        address buyer;
        address seller;
        uint256 amount;
        uint8 policyMode;
    }

    mapping(address => uint256) public balanceOf;
    mapping(address => uint256) public reservedBalanceOf;
    mapping(bytes32 => uint256) public reservedByTrade;
    mapping(bytes32 => ShareCommitRecord) private tradeCommits;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event SharesReserved(bytes32 indexed tradeId, address indexed seller, uint256 amount);
    event SharesReservationReleased(bytes32 indexed tradeId, address indexed seller, uint256 amount);
    event ShareTransferred(
        bytes32 indexed tradeId,
        address indexed buyer,
        address indexed seller,
        uint256 amount,
        uint8 policyMode,
        uint256 commitEpoch,
        uint256 blockNumber
    );

    modifier onlyIssuer() {
        require(msg.sender == issuerAdmin, "TokenizedFundShare: caller is not issuerAdmin");
        _;
    }

    constructor(
        string memory _name,
        string memory _symbol,
        address _issuerAdmin,
        address _registry
    ) {
        require(_issuerAdmin != address(0) && _registry != address(0), "TokenizedFundShare: zero address");
        name = _name;
        symbol = _symbol;
        issuerAdmin = _issuerAdmin;
        registry = IssuerAuthorityRegistry(_registry);
    }

    function availableBalanceOf(address account) public view returns (uint256) {
        return balanceOf[account] - reservedBalanceOf[account];
    }

    function mint(address to, uint256 amount) external onlyIssuer {
        require(to != address(0), "TokenizedFundShare: zero mint target");
        totalSupply += amount;
        balanceOf[to] += amount;
        emit Transfer(address(0), to, amount);
    }

    function reserveSharesForTrade(bytes32 tradeId) external {
        require(!tradeCommits[tradeId].committed, "TokenizedFundShare: trade already committed");
        require(reservedByTrade[tradeId] == 0, "TokenizedFundShare: trade already reserved");

        IssuerAuthorityRegistry.OrderAuthorization memory order = registry.getOrderAuthorization(tradeId);
        require(order.exists, "TokenizedFundShare: unknown tradeId");
        require(
            msg.sender == order.seller || msg.sender == issuerAdmin,
            "TokenizedFundShare: unauthorized reserver"
        );
        require(
            availableBalanceOf(order.seller) >= order.shareAmount,
            "TokenizedFundShare: insufficient available shares"
        );

        reservedBalanceOf[order.seller] += order.shareAmount;
        reservedByTrade[tradeId] = order.shareAmount;
        assert(reservedBalanceOf[order.seller] <= balanceOf[order.seller]);
        emit SharesReserved(tradeId, order.seller, order.shareAmount);
    }

    function releaseTradeReservation(bytes32 tradeId) external {
        IssuerAuthorityRegistry.OrderAuthorization memory order = registry.getOrderAuthorization(tradeId);
        bool cancelledByTimeout = registry.orderCancelled(tradeId);
        require(
            msg.sender == order.seller || msg.sender == issuerAdmin || cancelledByTimeout,
            "TokenizedFundShare: unauthorized releaser"
        );
        uint256 reservedAmt = reservedByTrade[tradeId];
        require(reservedAmt > 0, "TokenizedFundShare: no active reservation");

        reservedByTrade[tradeId] = 0;
        reservedBalanceOf[order.seller] -= reservedAmt;
        assert(reservedByTrade[tradeId] == 0);
        emit SharesReservationReleased(tradeId, order.seller, reservedAmt);
    }

    function executeTradeTransfer(bytes32 tradeId) external returns (uint256 commitEpoch) {
        require(!tradeCommits[tradeId].committed, "TokenizedFundShare: trade already committed");
        require(!registry.orderCancelled(tradeId), "TokenizedFundShare: order cancelled by timeout");

        IssuerAuthorityRegistry.OrderAuthorization memory order = registry.getOrderAuthorization(tradeId);
        require(order.exists, "TokenizedFundShare: unknown tradeId");
        require(
            msg.sender == order.seller || msg.sender == issuerAdmin,
            "TokenizedFundShare: unauthorized executor"
        );

        if (order.policyMode == registry.POLICY_A_ORDER_TIME()) {
            // Policy A: relies solely on order-time eligibility snapshot (vulnerable to mid-flight revocation!)
            require(order.eligibleAtOrder, "PolicyA: buyer not eligible at order");
            commitEpoch = order.orderEpoch;
        } else if (order.policyMode == registry.POLICY_B_TRANSFER_RECHECK()) {
            // Policy B: re-checks live eligibility & freeze status at transfer time, without versioned trade decision lock
            require(
                registry.isEligible(order.buyer) && !registry.isFrozen(order.buyer),
                "PolicyB: buyer ineligible at transfer time"
            );
            require(!registry.isFrozen(order.seller), "PolicyB: seller frozen at transfer time");
            commitEpoch = registry.authorityEpoch();
        } else {
            // Policy C: enforces versioned trade decision record + monotonic epoch + symmetric actor compliance
            IssuerAuthorityRegistry.TradeDecisionRecord memory dec = registry.getTradeDecision(tradeId);
            require(dec.exists, "PolicyC: missing trade decision");
            require(
                dec.decision == registry.DECISION_COMMIT_AUTHORIZED(),
                "PolicyC: trade decision not COMMIT_AUTHORIZED"
            );
            require(dec.authorityEpoch >= order.orderEpoch, "PolicyC: stale decision epoch");
            require(
                registry.isEligible(order.buyer) && !registry.isFrozen(order.buyer),
                "PolicyC: buyer currently ineligible"
            );
            require(!registry.isFrozen(order.seller), "PolicyC: seller currently frozen");
            commitEpoch = registry.authorityEpoch();
            require(commitEpoch >= order.orderEpoch, "PolicyC: non-monotonic commitEpoch");
            assert(dec.authorityEpoch >= order.orderEpoch && commitEpoch >= order.orderEpoch);
        }

        uint256 tradeReserved = reservedByTrade[tradeId];
        uint256 spendable = availableBalanceOf(order.seller) + tradeReserved;
        require(spendable >= order.shareAmount, "TokenizedFundShare: insufficient seller shares");

        if (tradeReserved > 0) {
            reservedByTrade[tradeId] = 0;
            reservedBalanceOf[order.seller] -= tradeReserved;
        }

        balanceOf[order.seller] -= order.shareAmount;
        balanceOf[order.buyer] += order.shareAmount;

        tradeCommits[tradeId] = ShareCommitRecord({
            committed: true,
            commitEpoch: commitEpoch,
            blockNumber: block.number,
            buyer: order.buyer,
            seller: order.seller,
            amount: order.shareAmount,
            policyMode: order.policyMode
        });
        assert(tradeCommits[tradeId].committed && reservedByTrade[tradeId] == 0);

        emit Transfer(order.seller, order.buyer, order.shareAmount);
        emit ShareTransferred(
            tradeId,
            order.buyer,
            order.seller,
            order.shareAmount,
            order.policyMode,
            commitEpoch,
            block.number
        );
    }

    function getTradeCommit(bytes32 tradeId) external view returns (ShareCommitRecord memory) {
        return tradeCommits[tradeId];
    }
}
