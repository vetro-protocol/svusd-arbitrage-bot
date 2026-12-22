// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Script} from "forge-std/Script.sol";
import {console} from "forge-std/console.sol";

import {Arbitrage} from "../contracts/Arbitrage.sol";
import {IMorpho} from "../contracts/interfaces/IMorpho.sol";
import {IStakingVault} from "../contracts/interfaces/IStakingVault.sol";
import {IWETH} from "../contracts/interfaces/IWETH.sol";

/// @notice Deploy one Arbitrage instance. See DEPLOY.md.
///
/// Env inputs:
///   STAKING_VAULT          vault to arbitrage (e.g. sVUSD)
///   BENEFICIARY            cold Safe that receives the profit
///   KEEPER                 hot bot EOA
///   OWNER                  governance Safe
///   DEPLOY_MIN_PROFIT_BPS  profit floor in bps (optional, default 30). Not MIN_PROFIT_BPS, which is for the bot
///   DEPLOY_TIP_BPS         share of the profit (in ETH) tipped to the builder, in bps (optional, default 2000)
contract Deploy is Script {
    IMorpho constant MORPHO = IMorpho(0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb);
    IWETH constant WETH = IWETH(0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2);

    function run() external returns (Arbitrage _arbitrage) {
        address _stakingVault = vm.envAddress("STAKING_VAULT");
        address _beneficiary = vm.envAddress("BENEFICIARY");
        address _keeper = vm.envAddress("KEEPER");
        address _owner = vm.envAddress("OWNER");
        uint256 _minProfitBps = vm.envOr("DEPLOY_MIN_PROFIT_BPS", uint256(30));
        uint256 _tipBps = vm.envOr("DEPLOY_TIP_BPS", uint256(2000));

        vm.broadcast();
        _arbitrage = new Arbitrage({
            stakingVault_: IStakingVault(_stakingVault),
            morpho_: MORPHO,
            weth_: WETH,
            beneficiary_: _beneficiary,
            keeper_: _keeper,
            owner_: _owner,
            minProfitBps_: _minProfitBps,
            tipBps_: _tipBps
        });

        console.log("Arbitrage    :", address(_arbitrage));
        console.log("stakingVault :", _stakingVault);
        console.log("peggedToken  :", address(_arbitrage.peggedToken()));
        console.log("owner        :", _owner);
        console.log("beneficiary  :", _beneficiary);
        console.log("keeper       :", _keeper);
        console.log("minProfitBps :", _minProfitBps);
        console.log("tipBps       :", _tipBps);
        console.log("weth         :", address(WETH));
    }
}
