// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (c) 2026 Morpho Association
//
// VENDORED from morpho-org/midnight `src/periphery/blue-buy-callback/interfaces/IBlueBuyCallbackFactory.sol`
// as deployed on Base at 0x7337f119Eca028bD39E0e543cEf71631D2333425 and on Ethereum at
// 0x172d1FdC5f79bFe1ED46448f18541E591E5c93a7 (verified on-chain), trimmed to the functions the
// quoter's setup check and its fork suite call.
pragma solidity >=0.5.0;

interface IBlueBuyCallbackFactory {
    function isBlueBuyCallback(address callback) external view returns (bool);

    function createBlueBuyCallback(address owner, bytes32 salt) external returns (address);
}
