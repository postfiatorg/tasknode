// Public Solana mainnet deployment paired with the Post Fiat testnet-1 route.
// The browser and both server hops check this independently of relay configuration.
export const SOLANA_TESTNET = Object.freeze({
  program: 'AebTncyxHCbe5hhJjYHXfNagvKWxyfEdhyCfVAhwaPPp',
  custody: 'BBqrfjiB9DqTw1fXxduW1EYMnfQ4C9L7vgy9SU95XvEy',
  mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  binding: '844e67f799753ad6033534f6a59c92573e0bde2aa92fbc8ae757244eb1c278f9',
  sourceDomain: 'spl:45296998a6f8e2a784db5d9f95e18fc23f70441a1039446801089879b08c7ef0:8f5aa36df41e6f7e6560fecfa6555c825ec469f37022786a42e5c1c6ad5f6a0b:c6fa7af3bedbad3a3d65f36aabc97431b1bbe4c2d2f6e0e47ca60203452f5d61',
  exitProfile: '45e744844b25565299d48d69eea41631d052b8b76a5e50121d29d5858ed1f2549a54a782c4c010a25da1a5f4d9c2c5db',
  series: '10a7fff42fb3f79dd62198423d9ebad5f1c37558ef45aa122ab6ab5a074e931dd58b1f8cd02cae8b9c18191ad18891f2',
  bucket: 'a6e434300511c2ff5e89c8765c6cefe72b2fee168a9ce1c8192c934e4001d69a1e63e6bbe509e42e101a98175db9e157',
  genesis: 'ded9fc1113e6ca7325091d51277fd6a9b79ceb92a20c6aef633f5b86cce45db5bae4079ca309df20efa3691f5e55d5f1',
});

export function matchesSolanaRoute(chain, program, mint, binding) {
  return chain === 'postfiat-testnet-1' && program === SOLANA_TESTNET.program &&
    mint === SOLANA_TESTNET.mint && binding === SOLANA_TESTNET.binding;
}
