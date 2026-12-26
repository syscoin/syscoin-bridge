import type { provider } from "web3-core";
import Eth from "web3-eth";
import * as utils from "web3-utils";

// Use the same Web3 1.x providers and ETH formatters without loading Swarm or Whisper.
export default class Web3 {
  static readonly givenProvider = Eth.givenProvider;
  static readonly providers = Eth.providers;
  static readonly utils = utils;
  readonly utils = utils;
  readonly eth: Eth;

  constructor(provider?: provider) {
    this.eth = provider === undefined ? new Eth() : new Eth(provider);
  }
}
