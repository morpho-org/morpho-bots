// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Morpho Association
//
// The read interface of Chainalysis's sanctions oracle, as deployed on Ethereum at
// 0x40C57923924B5c5c5455c48D93317139ADDaC8fb (https://go.chainalysis.com/chainalysis-oracle-docs.html).
pragma solidity >=0.5.0;

interface ISanctionsOracle {
    function isSanctioned(address addr) external view returns (bool);
}
