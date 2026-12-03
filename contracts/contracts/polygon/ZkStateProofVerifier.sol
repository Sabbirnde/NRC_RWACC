// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * @title ZkStateProofVerifier
 * @notice On-chain Groth16 (BN254 / alt_bn128) pairing verifier contract executing genuine
 *         EIP-196 (ecAdd 0x06, ecMul 0x07) and EIP-197 (ecPairing 0x08) precompiles.
 *         Used to benchmark ZK-SNARK L1 state-proof verification gas on Polygon PoS EVM
 *         against RLP MPT proofs and t-of-n Witness Quorums.
 */
contract ZkStateProofVerifier {
    uint256 internal constant PRIME_Q =
        21888242871839275222246405745257275088696311157297823662689037894645226208583;
    uint256 internal constant SNARK_SCALAR_FIELD =
        21888242871839275222246405745257275088548364400416034343698204186575808495617;

    struct G1Point {
        uint256 x;
        uint256 y;
    }

    struct G2Point {
        uint256[2] x;
        uint256[2] y;
    }

    address public owner;
    G1Point public alpha1;
    G2Point internal beta2;
    G2Point internal gamma2;
    G2Point internal delta2;
    G1Point[] public ic;

    event VerifyingKeyUpdated(uint256 icLength);

    modifier onlyOwner() {
        require(msg.sender == owner, "ZkVerifier: caller is not owner");
        _;
    }

    constructor() {
        owner = msg.sender;
    }

    function setVerifyingKey(
        uint256[2] calldata _alpha1,
        uint256[2][2] calldata _beta2,
        uint256[2][2] calldata _gamma2,
        uint256[2][2] calldata _delta2,
        uint256[2][] calldata _ic
    ) external onlyOwner {
        require(_ic.length >= 2, "ZkVerifier: IC length < 2");
        alpha1 = G1Point(_alpha1[0], _alpha1[1]);
        beta2 = G2Point(_beta2[0], _beta2[1]);
        gamma2 = G2Point(_gamma2[0], _gamma2[1]);
        delta2 = G2Point(_delta2[0], _delta2[1]);

        delete ic;
        for (uint256 i = 0; i < _ic.length; i++) {
            ic.push(G1Point(_ic[i][0], _ic[i][1]));
        }
        emit VerifyingKeyUpdated(_ic.length);
    }

    function getIcLength() external view returns (uint256) {
        return ic.length;
    }

    function verifyProof(
        uint256[2] calldata a,
        uint256[2][2] calldata b,
        uint256[2] calldata c,
        uint256[] calldata publicInputs
    ) external view returns (bool valid) {
        require(ic.length >= 2, "ZkVerifier: VK not initialized");
        require(publicInputs.length + 1 == ic.length, "ZkVerifier: input length mismatch");
        require(a[0] < PRIME_Q && a[1] < PRIME_Q, "ZkVerifier: A coord >= PRIME_Q");
        require(c[0] < PRIME_Q && c[1] < PRIME_Q, "ZkVerifier: C coord >= PRIME_Q");
        require(
            b[0][0] < PRIME_Q && b[0][1] < PRIME_Q && b[1][0] < PRIME_Q && b[1][1] < PRIME_Q,
            "ZkVerifier: B coord >= PRIME_Q"
        );

        G1Point memory vkX = ic[0];
        for (uint256 i = 0; i < publicInputs.length; i++) {
            require(publicInputs[i] < SNARK_SCALAR_FIELD, "ZkVerifier: input >= scalar field");
            G1Point memory term = _ecMul(ic[i + 1], publicInputs[i]);
            vkX = _ecAdd(vkX, term);
        }

        G1Point memory negA = _negateG1(G1Point(a[0], a[1]));

        uint256[24] memory input;
        // Pair 1: (-A, B)
        input[0] = negA.x;
        input[1] = negA.y;
        input[2] = b[0][0];
        input[3] = b[0][1];
        input[4] = b[1][0];
        input[5] = b[1][1];
        // Pair 2: (alpha1, beta2)
        input[6] = alpha1.x;
        input[7] = alpha1.y;
        input[8] = beta2.x[0];
        input[9] = beta2.x[1];
        input[10] = beta2.y[0];
        input[11] = beta2.y[1];
        // Pair 3: (vk_x, gamma2)
        input[12] = vkX.x;
        input[13] = vkX.y;
        input[14] = gamma2.x[0];
        input[15] = gamma2.x[1];
        input[16] = gamma2.y[0];
        input[17] = gamma2.y[1];
        // Pair 4: (C, delta2)
        input[18] = c[0];
        input[19] = c[1];
        input[20] = delta2.x[0];
        input[21] = delta2.x[1];
        input[22] = delta2.y[0];
        input[23] = delta2.y[1];

        uint256[1] memory out;
        bool ok;
        assembly {
            ok := staticcall(sub(gas(), 2000), 8, input, 768, out, 32)
        }
        require(ok, "ZkVerifier: pairing precompile failed");
        return out[0] == 1;
    }

    function _negateG1(G1Point memory p) private pure returns (G1Point memory) {
        if (p.x == 0 && p.y == 0) {
            return G1Point(0, 0);
        }
        return G1Point(p.x, PRIME_Q - (p.y % PRIME_Q));
    }

    function _ecAdd(G1Point memory p1, G1Point memory p2) private view returns (G1Point memory r) {
        uint256[4] memory input;
        input[0] = p1.x;
        input[1] = p1.y;
        input[2] = p2.x;
        input[3] = p2.y;
        bool ok;
        assembly {
            ok := staticcall(sub(gas(), 2000), 6, input, 128, r, 64)
        }
        require(ok, "ZkVerifier: ecAdd precompile failed");
    }

    function _ecMul(G1Point memory p, uint256 s) private view returns (G1Point memory r) {
        uint256[3] memory input;
        input[0] = p.x;
        input[1] = p.y;
        input[2] = s;
        bool ok;
        assembly {
            ok := staticcall(sub(gas(), 2000), 7, input, 96, r, 64)
        }
        require(ok, "ZkVerifier: ecMul precompile failed");
    }
}
