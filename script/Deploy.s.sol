// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Script} from "forge-std/Script.sol";
import {console} from "forge-std/console.sol";

import {Arbitrage} from "../contracts/Arbitrage.sol";

/// @notice Deploy Arbitrage. See DEPLOY.md.
///
/// Env inputs:
///   BENEFICIARY     cold Safe that receives the profit
///   KEEPER          hot bot EOA
///   OWNER           governance Safe
///   MIN_PROFIT_BPS  profit floor in bps (optional, default 30)
contract Deploy is Script {
    function run() external returns (Arbitrage _arbitrage) {
        address _beneficiary = vm.envAddress("BENEFICIARY");
        address _keeper = vm.envAddress("KEEPER");
        address _owner = vm.envAddress("OWNER");
        uint256 _minProfitBps = vm.envOr("MIN_PROFIT_BPS", uint256(30));

        vm.broadcast();
        _arbitrage =
            new Arbitrage({beneficiary_: _beneficiary, keeper_: _keeper, owner_: _owner, minProfitBps_: _minProfitBps});

        console.log("Arbitrage    :", address(_arbitrage));
        console.log("owner        :", _owner);
        console.log("beneficiary  :", _beneficiary);
        console.log("keeper       :", _keeper);
        console.log("minProfitBps :", _minProfitBps);
    }
}
