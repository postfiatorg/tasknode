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
export const PFUSDC_ASSET_ID = runtime.POSTFIAT_PFUSDC_ASSET_ID
  || build.VITE_POSTFIAT_PFUSDC_ASSET_ID || 'c72ae06a60d65e7e4c637baf8733737576b483347ef8f09c4fb580b49e8d4125a2e101d963e5efb9566c14dffc525a8c';
export const PFUSDC_SOLANA_SERIES_ID = runtime.POSTFIAT_PFUSDC_SOLANA_SERIES_ID
  || build.VITE_POSTFIAT_PFUSDC_SOLANA_SERIES_ID || '53fa3781d1589dbb7ce0fea3bf9c477d48bb927d82dc469b686a453dc76bb0db8e41a599deee86ea6549ee671de02e4e';
