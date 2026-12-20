// Public Solana mainnet deployment paired with the Post Fiat testnet-1 route.
// The browser and both server hops check this independently of relay configuration.
export const SOLANA_TESTNET = Object.freeze({
  program: 'AebTncyxHCbe5hhJjYHXfNagvKWxyfEdhyCfVAhwaPPp',
  mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  binding: '844e67f799753ad6033534f6a59c92573e0bde2aa92fbc8ae757244eb1c278f9',
  series: '10a7fff42fb3f79dd62198423d9ebad5f1c37558ef45aa122ab6ab5a074e931dd58b1f8cd02cae8b9c18191ad18891f2',
  bucket: 'a6e434300511c2ff5e89c8765c6cefe72b2fee168a9ce1c8192c934e4001d69a1e63e6bbe509e42e101a98175db9e157',
  genesis: 'ded9fc1113e6ca7325091d51277fd6a9b79ceb92a20c6aef633f5b86cce45db5bae4079ca309df20efa3691f5e55d5f1',
});

export function matchesSolanaRoute(chain, program, mint, binding) {
  return chain !== 'postfiat-testnet-1' || (program === SOLANA_TESTNET.program &&
    mint === SOLANA_TESTNET.mint && binding === SOLANA_TESTNET.binding);
}
