import { useCallback, useEffect, useRef, useState } from "react";
import { lastGoodRegistry, loadRegistry, readCoin, sortByTvl } from "./model.js";

async function hydrateRegistry(current, registry) {
  const coins = await Promise.all(registry.map(async coin => {
    try { return await readCoin(current, coin); }
    catch (error) { return { ...coin, errors: [error.message], history: [], latest: null }; }
  }));
  return sortByTvl(coins);
}

export function useGallery(client) {
  const [state, setState] = useState({ coins: null, error: "", loading: true });
  const [revision, setRevision] = useState(0);
  const clientRef = useRef(client); clientRef.current = client;
  const accountId = client?.accountId, address = client?.address, unlocked = client?.unlocked;
  useEffect(() => {
    let active = true, timer;
    if (!unlocked || !address) return undefined;
    const current = clientRef.current;
    const cached = lastGoodRegistry();
    if (cached) {
      void hydrateRegistry(current, cached).then(coins => {
        if (active) setState(previous => (
          previous.address === address && previous.accountId === accountId && Array.isArray(previous.coins)
            ? previous
            : { ...previous, coins, address, accountId }
        ));
      });
    }
    async function update() {
      try {
        const registry = await loadRegistry();
        const coins = await hydrateRegistry(current, registry);
        if (active) setState({ coins, error: "", loading: false, readAt: Date.now(), address, accountId });
      } catch (error) {
        // A transient discovery failure must not unmount an in-flight review or mark
        // known NAVCoins unverified. Reuse the last good registry when available.
        const fallback = lastGoodRegistry();
        const fallbackCoins = fallback ? await hydrateRegistry(current, fallback) : null;
        if (active) setState(previous => {
          const keepPrevious = previous.address === address && previous.accountId === accountId && Array.isArray(previous.coins);
          return {
            ...(keepPrevious ? previous : { coins: fallbackCoins }),
            error: error.message, loading: false, address, accountId,
          };
        });
      } finally { if (active) timer = setTimeout(update, 15000); }
    }
    setState(previous => ({ ...previous, loading: true }));
    void update();
    return () => { active = false; clearTimeout(timer); };
  }, [accountId, address, unlocked, revision]);
  const refresh = useCallback(() => setRevision(value => value + 1), []);
  return { ...state, coins: unlocked && state.address === address && state.accountId === accountId ? state.coins : null, refresh };
}
