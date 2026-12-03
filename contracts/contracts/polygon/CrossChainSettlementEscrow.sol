// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./CrossChainSettlementEscrowCore.sol";
import "./EthereumMptProofVerifier.sol";
import "./ZkStateProofVerifier.sol";

interface IEthereumL1LightClient {
    function getFinalizedStateRootInfo(uint256 ethBlockNumber)
        external
        view
        returns (
            bool finalized,
            bytes32 blockHash,
            bytes32 stateRoot,
            uint256 recordedPolBlock,
            uint256 headBlock
        );
}

/**
 * @title CrossChainSettlementEscrow
 * @notice Polygon PoS USDC escrow contract supporting:
 *         1. Settlement Guard execution (`paySeller` / `refundBuyer`),
 *         2. Single-signer EIP-712 proof settlement (`paySellerWithProof` / `refundBuyerWithProof`),
 *         3. Threshold t-of-n multi-sig Issuer & Witness Quorum settlement (`paySellerWithQuorum` / `refundBuyerWithQuorum`), and
 *         4. Bounded Hold-Timeout Escalation & Custodian Arbitration Recovery (`escalateHoldTimeout` / `resolveEscalatedHold`)
 *            gated by `holdTimeoutBlocks` (`maxHoldReviewWindowBlocks`) and Witness Quorum state attestation.
 */
contract CrossChainSettlementEscrow is CrossChainSettlementEscrowCore {
    constructor(address _usdc, address _settlementGuard)
        CrossChainSettlementEscrowCore(_usdc, _settlementGuard)
    {}

    function setSettlementGuard(address _newGuard) external onlyOwner {
        if (_newGuard == address(0)) revert EscrowInvalidFinalityConfig();
        settlementGuard = _newGuard;
    }

    function setCustodianConfig(address _custodian, uint256 _holdTimeoutBlocks) external onlyOwner {
        if (_custodian == address(0) || _holdTimeoutBlocks == 0) revert EscrowInvalidFinalityConfig();
        custodianArbitrator = _custodian;
        holdTimeoutBlocks = _holdTimeoutBlocks;
    }

    function setTrustedSigners(address _issuerSigner, address _checkpointWitness) external onlyOwner {
        if (_issuerSigner == address(0) || _checkpointWitness == address(0)) revert EscrowInvalidFinalityConfig();
        address[] memory one = new address[](1);
        one[0] = _issuerSigner;
        _setCommittee(issuerCommittee, isIssuerMember, one, 1);
        issuerThreshold = 1;
        trustedIssuerSigner = _issuerSigner;
        one[0] = _checkpointWitness;
        _setCommittee(witnessCommittee, isWitnessMember, one, 1);
        witnessThreshold = 1;
        trustedCheckpointWitness = _checkpointWitness;
    }

    function setL1ProofConfig(
        address _ethFundShareContract,
        uint256 _tradeCommitsSlot,
        address _zkStateVerifier
    ) external onlyOwner {
        ethFundShareContract = _ethFundShareContract;
        tradeCommitsStorageSlot = _tradeCommitsSlot;
        zkStateVerifier = _zkStateVerifier;
        emit L1ProofConfigUpdated(_ethFundShareContract, _tradeCommitsSlot, _zkStateVerifier);
    }

    function getL1FinalityState() external view returns (L1FinalityStateView memory) {
        return L1FinalityStateView({
            ethFinalityDepthBlocks: ethFinalityDepthBlocks,
            polFinalityDepthBlocks: polFinalityDepthBlocks,
            minCheckpointAgePolBlocks: minCheckpointAgePolBlocks,
            l1LightClient: l1LightClient,
            requireLightClientOnly: requireLightClientOnly,
            l1HeadBlock: l1HeadBlock,
            l1FinalizedBlock: l1FinalizedBlock
        });
    }

    function getL1Checkpoint(uint256 ethBlockNumber)
        external
        view
        returns (bytes32 blockHash, bytes32 stateRoot, uint256 recordedPolBlock)
    {
        L1CheckpointMeta storage m = l1Checkpoints[ethBlockNumber];
        return (m.blockHash, l1StateRoots[ethBlockNumber], m.recordedPolBlock);
    }

    function setL1FinalityConfig(
        uint256 _ethFinalityDepthBlocks,
        uint256 _polFinalityDepthBlocks,
        uint256 _minCheckpointAgePolBlocks,
        address _l1LightClient,
        bool _requireLightClientOnly
    ) external onlyOwner {
        if (_ethFinalityDepthBlocks == 0 || _polFinalityDepthBlocks == 0) revert EscrowInvalidFinalityConfig();
        if (_requireLightClientOnly && _l1LightClient == address(0)) revert EscrowLightClientRequired();
        ethFinalityDepthBlocks = _ethFinalityDepthBlocks;
        polFinalityDepthBlocks = _polFinalityDepthBlocks;
        minCheckpointAgePolBlocks = _minCheckpointAgePolBlocks;
        l1LightClient = _l1LightClient;
        requireLightClientOnly = _requireLightClientOnly;
        emit L1FinalityConfigUpdated(
            _ethFinalityDepthBlocks,
            _polFinalityDepthBlocks,
            _minCheckpointAgePolBlocks,
            _l1LightClient,
            _requireLightClientOnly
        );
    }

    function _validateAndVerifyCheckpointQuorum(
        uint256 ethBlockNumber,
        bytes32 blockHash,
        bytes32 stateRoot,
        uint256 attestedHeadBlock,
        bytes32 attestedHeadBlockHash,
        bytes32 structHash,
        bytes[] calldata witnessSigs
    ) internal {
        if (
            ethBlockNumber == 0 ||
            blockHash == bytes32(0) ||
            stateRoot == bytes32(0) ||
            attestedHeadBlockHash == bytes32(0)
        ) revert EscrowInvalidL1Checkpoint();
        if (attestedHeadBlock < ethBlockNumber || (attestedHeadBlock - ethBlockNumber + 1) < ethFinalityDepthBlocks) {
            revert EscrowL1FinalityDepthNotMet();
        }
        _verifyQuorum(_hashTypedData(structHash), witnessSigs, witnessThreshold, isWitnessMember);
        _recordFinalizedL1Checkpoint(ethBlockNumber, blockHash, stateRoot, attestedHeadBlock, msg.sender);
    }

    function submitL1StateRootWithQuorum(
        uint256 ethBlockNumber,
        bytes32 blockHash,
        bytes32 stateRoot,
        uint256 attestedHeadBlock,
        bytes32 attestedHeadBlockHash,
        bytes[] calldata witnessSigs
    ) external {
        if (requireLightClientOnly) revert EscrowLightClientRequired();
        _validateAndVerifyCheckpointQuorum(
            ethBlockNumber,
            blockHash,
            stateRoot,
            attestedHeadBlock,
            attestedHeadBlockHash,
            keccak256(
                abi.encode(
                    STATE_ROOT_ATTESTATION_TYPEHASH,
                    ethBlockNumber,
                    blockHash,
                    stateRoot,
                    attestedHeadBlock,
                    attestedHeadBlockHash
                )
            ),
            witnessSigs
        );
    }

    function submitL1PoseidonRootWithQuorum(
        uint256 ethBlockNumber,
        bytes32 blockHash,
        bytes32 stateRoot,
        bytes32 poseidonStateRoot,
        uint256 attestedHeadBlock,
        bytes32 attestedHeadBlockHash,
        bytes[] calldata witnessSigs
    ) external {
        if (poseidonStateRoot == bytes32(0)) revert EscrowInvalidL1Checkpoint();
        if (requireLightClientOnly) {
            (bool lcFin, bytes32 lcHash, bytes32 lcRoot, , ) =
                IEthereumL1LightClient(l1LightClient).getFinalizedStateRootInfo(ethBlockNumber);
            if (!lcFin || lcHash != blockHash || lcRoot != stateRoot) {
                revert EscrowLightClientRequired();
            }
        }
        _validateAndVerifyCheckpointQuorum(
            ethBlockNumber,
            blockHash,
            stateRoot,
            attestedHeadBlock,
            attestedHeadBlockHash,
            keccak256(
                abi.encode(
                    POSEIDON_ROOT_ATTESTATION_TYPEHASH,
                    ethBlockNumber,
                    blockHash,
                    stateRoot,
                    poseidonStateRoot,
                    attestedHeadBlock,
                    attestedHeadBlockHash
                )
            ),
            witnessSigs
        );
        bytes32 existingPos = l1PoseidonRoots[ethBlockNumber];
        if (existingPos != bytes32(0) && existingPos != poseidonStateRoot) {
            revert EscrowConflictingL1Checkpoint();
        }
        l1PoseidonRoots[ethBlockNumber] = poseidonStateRoot;
        emit L1PoseidonRootSubmitted(ethBlockNumber, blockHash, poseidonStateRoot, msg.sender);
    }

    function _recordFinalizedL1Checkpoint(
        uint256 ethBlockNumber,
        bytes32 blockHash,
        bytes32 stateRoot,
        uint256 attestedHeadBlock,
        address submitter
    ) internal {
        L1CheckpointMeta storage meta = l1Checkpoints[ethBlockNumber];
        if (meta.blockHash != bytes32(0) && (meta.blockHash != blockHash || l1StateRoots[ethBlockNumber] != stateRoot)) {
            revert EscrowConflictingL1Checkpoint();
        }
        meta.blockHash = blockHash;
        l1StateRoots[ethBlockNumber] = stateRoot;
        if (meta.recordedPolBlock == 0) {
            meta.recordedPolBlock = block.number;
        }
        if (attestedHeadBlock > l1HeadBlock) {
            l1HeadBlock = attestedHeadBlock;
        }
        if (ethBlockNumber > l1FinalizedBlock) {
            l1FinalizedBlock = ethBlockNumber;
        }
        emit L1StateRootSubmitted(ethBlockNumber, blockHash, stateRoot, attestedHeadBlock, submitter);
    }

    function _requireL1Finalized(
        uint256 fundedBlock,
        uint256 targetBlock,
        bytes32 expectedBlockHash
    ) internal view returns (bytes32 stateRoot) {
        if (block.number + 1 < fundedBlock + polFinalityDepthBlocks) revert EscrowPolygonFinalityLag();

        uint256 recordedPolBlk;
        if (l1LightClient != address(0)) {
            (bool lcFin, bytes32 lcHash, bytes32 lcRoot, uint256 lcPolBlk, ) =
                IEthereumL1LightClient(l1LightClient).getFinalizedStateRootInfo(targetBlock);
            if (lcFin && (expectedBlockHash == bytes32(0) || lcHash == expectedBlockHash)) {
                stateRoot = lcRoot;
                recordedPolBlk = lcPolBlk;
            }
        }
        if (stateRoot == bytes32(0)) {
            if (requireLightClientOnly) revert EscrowLightClientRequired();
            L1CheckpointMeta storage meta = l1Checkpoints[targetBlock];
            stateRoot = l1StateRoots[targetBlock];
            if (
                meta.blockHash == bytes32(0) ||
                (expectedBlockHash != bytes32(0) && meta.blockHash != expectedBlockHash)
            ) revert EscrowL1BlockNotFinalized();
            if (l1HeadBlock < targetBlock || (l1HeadBlock - targetBlock + 1) < ethFinalityDepthBlocks) {
                revert EscrowL1FinalityDepthNotMet();
            }
            recordedPolBlk = meta.recordedPolBlock;
        }
        if (minCheckpointAgePolBlocks > 0 && block.number < recordedPolBlk + minCheckpointAgePolBlocks) {
            revert EscrowCheckpointMaturityLag();
        }
    }

    function _requireL1HashFinalized(
        uint256 fundedBlock,
        uint256 targetBlock,
        bytes32 expectedBlockHash
    ) internal view {
        if (expectedBlockHash == bytes32(0)) revert EscrowL1BlockNotFinalized();
        _requireL1Finalized(fundedBlock, targetBlock, expectedBlockHash);
    }

    function _setCommittee(
        address[] storage committee,
        mapping(address => bool) storage memberMap,
        address[] memory members,
        uint256 threshold
    ) internal {
        require(members.length > 0, "Escrow: empty committee");
        require(threshold >= 1 && threshold <= members.length, "Escrow: invalid threshold");
        while (committee.length > 0) {
            memberMap[committee[committee.length - 1]] = false;
            committee.pop();
        }
        for (uint256 i = 0; i < members.length; i++) {
            address m = members[i];
            if (m == address(0)) revert EscrowInvalidSigner();
            require(!memberMap[m], "Escrow: duplicate member");
            memberMap[m] = true;
            committee.push(m);
        }
    }

    function setIssuerCommittee(address[] calldata members, uint256 threshold) external onlyOwner {
        _setCommittee(issuerCommittee, isIssuerMember, members, threshold);
        issuerThreshold = threshold;
        trustedIssuerSigner = members[0];
        emit IssuerCommitteeUpdated(members, threshold);
    }

    function setWitnessCommittee(address[] calldata members, uint256 threshold) external onlyOwner {
        _setCommittee(witnessCommittee, isWitnessMember, members, threshold);
        witnessThreshold = threshold;
        trustedCheckpointWitness = members[0];
        emit WitnessCommitteeUpdated(members, threshold);
    }

    function getIssuerCommittee() external view returns (address[] memory members, uint256 threshold) {
        return (issuerCommittee, issuerThreshold);
    }

    function getWitnessCommittee() external view returns (address[] memory members, uint256 threshold) {
        return (witnessCommittee, witnessThreshold);
    }

    /**
     * @notice Custodian / Arbitration recovery for an escalated hold (RQ5 conditional liveness backup).
     *         Verifies Witness Quorum attestation of Ethereum's canonical share commit state so recovery
     *         cannot refund after canonical share transfer (preserving S2 & S3).
     */
    function _requireEscalatedHeld(bytes32 tradeId) internal view returns (EscrowPosition storage pos) {
        pos = escrows[tradeId];
        require(pos.state == EscrowState.HELD, "Escrow: position not HELD");
        if (!pos.escalated) revert EscrowInvalidInput();
    }

    function resolveEscalatedHold(
        bytes32 tradeId,
        uint8 outcome,
        uint256 proofEpoch,
        uint256 ethBlockNumber,
        bytes32 ethBlockHash,
        bytes32 evidenceHash,
        bytes[] calldata witnessSigs
    ) external onlyCustodian {
        EscrowPosition storage pos = _requireEscalatedHeld(tradeId);
        if (proofEpoch < pos.orderEpoch) revert EscrowInvalidInput();
        _requireL1HashFinalized(pos.fundedBlock, ethBlockNumber, ethBlockHash);

        if (outcome == RECEIPT_PAID) {
            bytes32 commitDigest = _buildCommitDigest(
                tradeId,
                proofEpoch,
                ethBlockNumber,
                ethBlockHash
            );
            _verifyQuorum(commitDigest, witnessSigs, witnessThreshold, isWitnessMember);
            emit CustodianRecoveryExecuted(tradeId, RECEIPT_PAID, msg.sender, block.number);
            _settlePay(tradeId, proofEpoch, evidenceHash);
        } else if (outcome == RECEIPT_REFUNDED) {
            bytes32 nonCommitDigest = _buildNonCommitDigest(
                tradeId,
                ethBlockNumber,
                ethBlockHash
            );
            _verifyQuorum(nonCommitDigest, witnessSigs, witnessThreshold, isWitnessMember);
            emit CustodianRecoveryExecuted(tradeId, RECEIPT_REFUNDED, msg.sender, block.number);
            _settleRefund(tradeId, proofEpoch, evidenceHash);
        } else {
            revert EscrowInvalidInput();
        }
    }

    function recordHoldReviewWithProof(
        bytes32 tradeId,
        uint256 holdEpoch,
        bytes32 ruleIdHash,
        bytes32 evidenceHash,
        bytes calldata issuerSig
    ) external {
        EscrowPosition storage pos = _requireHeldPos(tradeId);
        _verifyDecisionSingle(tradeId, pos, holdEpoch, DECISION_HOLD_REVIEW, issuerSig);
        _recordHoldReview(tradeId, holdEpoch, ruleIdHash, evidenceHash, msg.sender);
    }

    function recordHoldReviewWithQuorum(
        bytes32 tradeId,
        uint256 holdEpoch,
        bytes32 ruleIdHash,
        bytes32 evidenceHash,
        bytes[] calldata issuerSigs
    ) external {
        EscrowPosition storage pos = _requireHeldPos(tradeId);
        _verifyDecisionQuorum(tradeId, pos, holdEpoch, DECISION_HOLD_REVIEW, issuerSigs);
        _recordHoldReview(tradeId, holdEpoch, ruleIdHash, evidenceHash, msg.sender);
    }

    function paySellerWithProof(
        bytes32 tradeId,
        uint256 decisionEpoch,
        uint256 commitEpoch,
        uint256 commitBlock,
        bytes32 commitBlockHash,
        bytes32 evidenceHash,
        bytes calldata issuerSig,
        bytes calldata commitAttestationSig
    ) external {
        EscrowPosition storage pos = _requireHeldPos(tradeId);
        require(decisionEpoch >= pos.orderEpoch && commitEpoch >= pos.orderEpoch, "Escrow: stale epoch");
        _requireL1HashFinalized(pos.fundedBlock, commitBlock, commitBlockHash);

        _verifyDecisionSingle(tradeId, pos, decisionEpoch, DECISION_COMMIT_AUTHORIZED, issuerSig);
        _verifySingleCommitAttestation(
            tradeId,
            commitEpoch,
            commitBlock,
            commitBlockHash,
            commitAttestationSig
        );

        _settlePay(tradeId, commitEpoch, evidenceHash);
    }

    function refundBuyerWithProof(
        bytes32 tradeId,
        uint256 abortEpoch,
        uint256 checkedBlock,
        bytes32 checkedBlockHash,
        bytes32 evidenceHash,
        bytes calldata issuerSig,
        bytes calldata nonCommitAttestationSig
    ) external {
        EscrowPosition storage pos = _requireHeldPos(tradeId);
        require(abortEpoch >= pos.orderEpoch, "Escrow: stale abortEpoch");
        _requireL1HashFinalized(pos.fundedBlock, checkedBlock, checkedBlockHash);

        _verifyDecisionSingle(tradeId, pos, abortEpoch, DECISION_ABORT_FINAL, issuerSig);
        _verifySingleNonCommitAttestation(
            tradeId,
            checkedBlock,
            checkedBlockHash,
            nonCommitAttestationSig
        );

        _settleRefund(tradeId, abortEpoch, evidenceHash);
    }

    function paySellerWithQuorum(
        bytes32 tradeId,
        uint256 decisionEpoch,
        uint256 commitEpoch,
        uint256 commitBlock,
        bytes32 commitBlockHash,
        bytes32 evidenceHash,
        bytes[] calldata issuerSigs,
        bytes[] calldata witnessSigs
    ) external {
        EscrowPosition storage pos = _requireHeldPos(tradeId);
        require(decisionEpoch >= pos.orderEpoch && commitEpoch >= pos.orderEpoch, "Escrow: stale epoch");
        _requireL1HashFinalized(pos.fundedBlock, commitBlock, commitBlockHash);

        _verifyDecisionQuorum(tradeId, pos, decisionEpoch, DECISION_COMMIT_AUTHORIZED, issuerSigs);

        bytes32 commitDigest = _buildCommitDigest(
            tradeId,
            commitEpoch,
            commitBlock,
            commitBlockHash
        );
        _verifyQuorum(commitDigest, witnessSigs, witnessThreshold, isWitnessMember);

        _settlePay(tradeId, commitEpoch, evidenceHash);
    }

    function refundBuyerWithQuorum(
        bytes32 tradeId,
        uint256 abortEpoch,
        uint256 checkedBlock,
        bytes32 checkedBlockHash,
        bytes32 evidenceHash,
        bytes[] calldata issuerSigs,
        bytes[] calldata witnessSigs
    ) external {
        EscrowPosition storage pos = _requireHeldPos(tradeId);
        require(abortEpoch >= pos.orderEpoch, "Escrow: stale abortEpoch");
        _requireL1HashFinalized(pos.fundedBlock, checkedBlock, checkedBlockHash);

        _verifyDecisionQuorum(tradeId, pos, abortEpoch, DECISION_ABORT_FINAL, issuerSigs);

        bytes32 nonCommitDigest = _buildNonCommitDigest(
            tradeId,
            checkedBlock,
            checkedBlockHash
        );
        _verifyQuorum(nonCommitDigest, witnessSigs, witnessThreshold, isWitnessMember);

        _settleRefund(tradeId, abortEpoch, evidenceHash);
    }

    function _verifyL1ShareStorageRootAndBaseSlot(
        uint256 fundedBlock,
        uint256 ethBlockNumber,
        bytes[] calldata accountProof,
        bytes32 tradeId
    ) internal view returns (bytes32 storageRoot, bytes32 baseSlot) {
        if (ethFundShareContract == address(0)) revert EscrowInvalidInput();
        bytes32 stateRoot = _requireL1Finalized(fundedBlock, ethBlockNumber, bytes32(0));
        storageRoot = EthereumMptProofVerifier.verifyAccountStorageRoot(
            stateRoot,
            ethFundShareContract,
            accountProof
        );
        baseSlot = keccak256(abi.encode(tradeId, tradeCommitsStorageSlot));
    }

    function _verifyMptCommitPayload(
        EscrowPosition storage pos,
        bytes32 tradeId,
        MptCommitProof calldata mptProof
    ) internal view returns (uint256 commitEpochVal) {
        (bytes32 storageRoot, bytes32 baseSlot) = _verifyL1ShareStorageRootAndBaseSlot(
            pos.fundedBlock,
            mptProof.ethBlockNumber,
            mptProof.accountProof,
            tradeId
        );

        (bool committedExists, uint256 committedVal) = EthereumMptProofVerifier.verifyStorageSlot(
            storageRoot,
            baseSlot,
            mptProof.committedSlotProof
        );
        if (!committedExists || committedVal != 1) revert EscrowInvalidInput();

        bool epochExists;
        (epochExists, commitEpochVal) = EthereumMptProofVerifier.verifyStorageSlot(
            storageRoot,
            bytes32(uint256(baseSlot) + 1),
            mptProof.commitEpochSlotProof
        );
        if (!epochExists || commitEpochVal < pos.orderEpoch) revert EscrowInvalidInput();
    }

    function _verifyMptNonInclusion(
        EscrowPosition storage pos,
        bytes32 tradeId,
        uint256 recoveryEpoch,
        uint256 ethBlockNumber,
        bytes[] calldata accountProof,
        bytes[] calldata committedSlotProof
    ) internal view {
        if (!pos.escalated || recoveryEpoch < pos.orderEpoch) revert EscrowInvalidInput();
        (bytes32 storageRoot, bytes32 baseSlot) = _verifyL1ShareStorageRootAndBaseSlot(
            pos.fundedBlock,
            ethBlockNumber,
            accountProof,
            tradeId
        );

        (bool committedExists, ) = EthereumMptProofVerifier.verifyStorageSlot(
            storageRoot,
            baseSlot,
            committedSlotProof
        );
        require(!committedExists, "Escrow: canonical L1 share commit exists");
    }

    /**
     * @notice Settles `PAID` using pure on-chain EIP-1186 Ethereum L1 MPT account + storage proofs
     *         against a committed L1 `stateRoot` (no off-chain commit witness signature required).
     */
    function paySellerWithMptProof(
        bytes32 tradeId,
        uint256 decisionEpoch,
        bytes32 evidenceHash,
        bytes[] calldata issuerSigs,
        MptCommitProof calldata mptProof
    ) external {
        EscrowPosition storage pos = _requireHeldPos(tradeId);
        if (decisionEpoch < pos.orderEpoch) revert EscrowInvalidInput();

        uint256 commitEpochVal = _verifyMptCommitPayload(pos, tradeId, mptProof);
        _verifyDecisionQuorum(tradeId, pos, decisionEpoch, DECISION_COMMIT_AUTHORIZED, issuerSigs);

        _settlePay(tradeId, commitEpochVal, evidenceHash);
    }

    /**
     * @notice Permissionless timeout recovery for escalated holds (`HELD` past `holdTimeoutBlocks`)
     *         gated by a cryptographic L1 MPT non-inclusion proof confirming `tradeCommits[tradeId]`
     *         is absent on Ethereum (no Custodian signature required).
     */
    function refundBuyerWithMptExclusionProof(
        bytes32 tradeId,
        uint256 recoveryEpoch,
        uint256 ethBlockNumber,
        bytes32 evidenceHash,
        bytes[] calldata accountProof,
        bytes[] calldata committedSlotProof
    ) external {
        EscrowPosition storage pos = _requireHeldPos(tradeId);
        _verifyMptNonInclusion(pos, tradeId, recoveryEpoch, ethBlockNumber, accountProof, committedSlotProof);

        emit CustodianRecoveryExecuted(tradeId, RECEIPT_REFUNDED, msg.sender, block.number);
        _settleRefund(tradeId, recoveryEpoch, evidenceHash);
    }

    /**
     * @notice Permissionless cross-policy (`POLICY_A`, `POLICY_B`, `POLICY_C`) timeout recovery
     *         settling `PAID` via finalized L1 MPT commit inclusion when Guard/Custodian are offline.
     */
    function paySellerWithMptTimeoutRecovery(
        bytes32 tradeId,
        bytes32 evidenceHash,
        MptCommitProof calldata mptProof
    ) external {
        EscrowPosition storage pos = _requireEscalatedHeld(tradeId);

        uint256 commitEpochVal = _verifyMptCommitPayload(pos, tradeId, mptProof);
        emit CustodianRecoveryExecuted(tradeId, RECEIPT_PAID, msg.sender, block.number);
        _settlePay(tradeId, commitEpochVal, evidenceHash);
    }

    /**
     * @notice Permissionless cross-policy (`POLICY_A`, `POLICY_B`, `POLICY_C`) timeout recovery
     *         settling `REFUNDED` via finalized L1 MPT non-inclusion when Guard/Custodian are offline.
     */
    function refundBuyerWithMptTimeoutExclusion(
        bytes32 tradeId,
        uint256 recoveryEpoch,
        uint256 ethBlockNumber,
        bytes32 evidenceHash,
        bytes[] calldata accountProof,
        bytes[] calldata committedSlotProof
    ) external {
        EscrowPosition storage pos = _requireEscalatedHeld(tradeId);
        _verifyMptNonInclusion(pos, tradeId, recoveryEpoch, ethBlockNumber, accountProof, committedSlotProof);

        emit CustodianRecoveryExecuted(tradeId, RECEIPT_REFUNDED, msg.sender, block.number);
        _settleRefund(tradeId, recoveryEpoch, evidenceHash);
    }

    /**
     * @notice Settles `PAID` using a compiled Circom 2 Groth16 ZK state-inclusion proof
     *         (`l1_state_inclusion.circom`) verified via BN254 `ecAdd`/`ecMul`/`ecPairing`
     *         over the synced L1 `stateRoot` and L1 Poseidon state-tree root `l1PoseidonRoots[ethBlockNumber]`.
     */
    function paySellerWithZkStateProof(
        bytes32 tradeId,
        bytes32 evidenceHash,
        bytes[] calldata issuerSigs,
        ZkCommitProof calldata zkProof
    ) external {
        EscrowPosition storage pos = _requireHeldPos(tradeId);
        if (zkStateVerifier == address(0)) revert EscrowInvalidInput();
        require(
            zkProof.decisionEpoch >= pos.orderEpoch && zkProof.commitEpoch >= pos.orderEpoch,
            "Escrow: stale epoch"
        );

        bytes32 stateRoot = _requireL1Finalized(pos.fundedBlock, zkProof.ethBlockNumber, bytes32(0));
        bytes32 expectedPoseidonRoot = l1PoseidonRoots[zkProof.ethBlockNumber];
        if (
            zkProof.poseidonStateRoot == 0 ||
            expectedPoseidonRoot == bytes32(0) ||
            bytes32(zkProof.poseidonStateRoot) != expectedPoseidonRoot
        ) revert EscrowPoseidonRootMismatch();

        _verifyDecisionQuorum(
            tradeId,
            pos,
            zkProof.decisionEpoch,
            DECISION_COMMIT_AUTHORIZED,
            issuerSigs
        );

        uint256[] memory pubInputs = new uint256[](7);
        uint256 rootU = uint256(stateRoot);
        uint256 tradeU = uint256(tradeId);
        pubInputs[0] = zkProof.poseidonStateRoot;
        pubInputs[1] = rootU >> 128;
        pubInputs[2] = rootU & ((uint256(1) << 128) - 1);
        pubInputs[3] = tradeU >> 128;
        pubInputs[4] = tradeU & ((uint256(1) << 128) - 1);
        pubInputs[5] = zkProof.commitEpoch;
        pubInputs[6] = 1;

        require(
            ZkStateProofVerifier(zkStateVerifier).verifyProof(
                zkProof.a,
                zkProof.b,
                zkProof.c,
                pubInputs
            ),
            "Escrow: invalid ZK state proof"
        );

        _settlePay(tradeId, zkProof.commitEpoch, evidenceHash);
    }

    function _buildDecisionDigest(
        bytes32 tradeId,
        address buyer,
        address seller,
        uint256 amount,
        uint256 authorityEpoch,
        uint8 decision
    ) internal view returns (bytes32) {
        return _hashTypedData(
            keccak256(
                abi.encode(
                    ISSUER_DECISION_TYPEHASH,
                    tradeId,
                    buyer,
                    seller,
                    amount,
                    authorityEpoch,
                    decision
                )
            )
        );
    }

    function _buildCommitDigest(
        bytes32 tradeId,
        uint256 commitEpoch,
        uint256 commitBlock,
        bytes32 commitBlockHash
    ) internal view returns (bytes32) {
        return _hashTypedData(
            keccak256(
                abi.encode(
                    COMMIT_ATTESTATION_TYPEHASH,
                    tradeId,
                    commitEpoch,
                    commitBlock,
                    commitBlockHash
                )
            )
        );
    }

    function _buildNonCommitDigest(
        bytes32 tradeId,
        uint256 checkedBlock,
        bytes32 checkedBlockHash
    ) internal view returns (bytes32) {
        return _hashTypedData(
            keccak256(
                abi.encode(
                    NON_COMMIT_ATTESTATION_TYPEHASH,
                    tradeId,
                    checkedBlock,
                    checkedBlockHash,
                    false
                )
            )
        );
    }

    function _requireHeldPos(bytes32 tradeId) internal view returns (EscrowPosition storage pos) {
        pos = escrows[tradeId];
        require(pos.state == EscrowState.HELD, "Escrow: position not HELD");
        if (pos.policyMode != POLICY_C_VERSIONED_EPOCH) revert EscrowInvalidPolicyMode();
    }

    function _verifyDecisionSingle(
        bytes32 tradeId,
        EscrowPosition storage pos,
        uint256 authorityEpoch,
        uint8 decision,
        bytes calldata issuerSig
    ) internal view {
        bytes32 decisionDigest = _buildDecisionDigest(
            tradeId,
            pos.buyer,
            pos.seller,
            pos.amount,
            authorityEpoch,
            decision
        );
        require(_recoverSigner(decisionDigest, issuerSig) == trustedIssuerSigner, "Escrow: invalid issuer sig");
    }

    function _verifyDecisionQuorum(
        bytes32 tradeId,
        EscrowPosition storage pos,
        uint256 authorityEpoch,
        uint8 decision,
        bytes[] calldata issuerSigs
    ) internal view {
        bytes32 decisionDigest = _buildDecisionDigest(
            tradeId,
            pos.buyer,
            pos.seller,
            pos.amount,
            authorityEpoch,
            decision
        );
        _verifyQuorum(decisionDigest, issuerSigs, issuerThreshold, isIssuerMember);
    }

    function _verifySingleCommitAttestation(
        bytes32 tradeId,
        uint256 commitEpoch,
        uint256 commitBlock,
        bytes32 commitBlockHash,
        bytes calldata commitAttestationSig
    ) internal view {
        bytes32 commitDigest = _buildCommitDigest(
            tradeId,
            commitEpoch,
            commitBlock,
            commitBlockHash
        );
        if (_recoverSigner(commitDigest, commitAttestationSig) != trustedCheckpointWitness) {
            revert EscrowInvalidSigner();
        }
    }

    function _verifySingleNonCommitAttestation(
        bytes32 tradeId,
        uint256 checkedBlock,
        bytes32 checkedBlockHash,
        bytes calldata nonCommitAttestationSig
    ) internal view {
        bytes32 nonCommitDigest = _buildNonCommitDigest(
            tradeId,
            checkedBlock,
            checkedBlockHash
        );
        require(
            _recoverSigner(nonCommitDigest, nonCommitAttestationSig) == trustedCheckpointWitness,
            "Escrow: invalid non-commit attestation"
        );
    }

    function _verifyQuorum(
        bytes32 digest,
        bytes[] calldata sigs,
        uint256 threshold,
        mapping(address => bool) storage memberMap
    ) internal view {
        if (threshold == 0) revert EscrowInvalidInput();
        require(sigs.length >= threshold, "Escrow: insufficient quorum sigs");

        address lastSigner = address(0);
        for (uint256 i = 0; i < threshold; i++) {
            address recovered = _recoverSigner(digest, sigs[i]);
            require(recovered > lastSigner, "Escrow: duplicate or unsorted signer");
            if (!memberMap[recovered]) revert EscrowInvalidSigner();
            lastSigner = recovered;
        }
    }

    function _hashTypedData(bytes32 structHash) internal view returns (bytes32) {
        return keccak256(abi.encodePacked("\x19\x01", domainSeparator, structHash));
    }

    function _recoverSigner(bytes32 digest, bytes calldata signature) internal pure returns (address) {
        require(signature.length == 65, "Escrow: invalid sig length");
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := calldataload(signature.offset)
            s := calldataload(add(signature.offset, 32))
            v := byte(0, calldataload(add(signature.offset, 64)))
        }
        if (v < 27) {
            v += 27;
        }
        if (v != 27 && v != 28) revert EscrowInvalidSigner();
        if (uint256(s) > 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0) {
            revert EscrowInvalidSigner();
        }
        address recovered = ecrecover(digest, v, r, s);
        if (recovered == address(0)) revert EscrowInvalidSigner();
        return recovered;
    }
}
