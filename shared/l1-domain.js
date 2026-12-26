// Only public chain parameters belong here. Vite supplies the browser build overrides.
const build = import.meta.env || {};
const runtime = globalThis.process?.env || {};

export function configuredL1ChainId(env = runtime) {
  return [env.TASKNODE_L1_CHAIN_ID, env.POSTFIAT_CHAIN_ID, env.L1_CHAIN_ID, build.VITE_POSTFIAT_CHAIN_ID]
    .map(value => String(value ?? '').trim()).find(Boolean) || 'postfiat-testnet-1';
}

export const CHAIN_ID = configuredL1ChainId();
// Fly builds the wallet without build args. Keep this pin in sync with the NFT settlement helper.
export const GENESIS_HASH = [runtime.TASKNODE_L1_GENESIS_HASH, runtime.POSTFIAT_GENESIS_HASH, build.VITE_POSTFIAT_GENESIS_HASH]
  .map(value => String(value ?? '').trim()).find(Boolean)
  || 'ded9fc1113e6ca7325091d51277fd6a9b79ceb92a20c6aef633f5b86cce45db5bae4079ca309df20efa3691f5e55d5f1';

// Pinned per-chain PFUSDC family and Solana source series ids verified on-chain.
export const PFUSDC_IDS_BY_CHAIN = Object.freeze({
  'postfiat-testnet-1': Object.freeze({
    family: 'c72ae06a60d65e7e4c637baf8733737576b483347ef8f09c4fb580b49e8d4125a2e101d963e5efb9566c14dffc525a8c',
    series: Object.freeze([
      '3d899d64078ae14e00a940061476365d54e4d339fe05b96ae30b98ea2b6247c9f9faac2265b2266f783c82277aa47610',
      '10a7fff42fb3f79dd62198423d9ebad5f1c37558ef45aa122ab6ab5a074e931dd58b1f8cd02cae8b9c18191ad18891f2',
      '51285f49cf8b68583d5cdd8a96c65400caa737db9e6966ec0b6cd5583391ff6a42d7b612a64737ab185d3af3e7b9af46',
    ]),
  }),
  'postfiat-wan-devnet-2': Object.freeze({
    family: '02c46a36eb0da3516b4d8affea8f4028ad3f36825a3e8f0e009ea9dbbbcfb3c233f6830bd5221fe2717fb6a1a7005d7b',
    series: Object.freeze([
      'e90627502bea5857aefd003d80af518f0ccb44ad2be8098ec6db2025ccaf8390e8bef31e7538b398a3c94f019d7b3b0f',
    ]),
  }),
});

const EMPTY_PFUSDC_IDS = Object.freeze({ family: null, series: Object.freeze([]) });

export function pinnedPfusdcIds(chainId = CHAIN_ID) {
  return PFUSDC_IDS_BY_CHAIN[chainId] || EMPTY_PFUSDC_IDS;
}

const defaultPinned = pinnedPfusdcIds(CHAIN_ID);
export const PFUSDC_ASSET_ID = runtime.POSTFIAT_PFUSDC_ASSET_ID
  || build.VITE_POSTFIAT_PFUSDC_ASSET_ID || defaultPinned.family || '';
export const PFUSDC_SOLANA_SERIES_ID = runtime.POSTFIAT_PFUSDC_SOLANA_SERIES_ID
  || build.VITE_POSTFIAT_PFUSDC_SOLANA_SERIES_ID || defaultPinned.series[0] || '';
