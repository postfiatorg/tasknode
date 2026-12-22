// Only machine-readable hints cross the relay. The wallet supplies all copy.
const phases = ['idle', 'checkpoint', 'confirming'];
const codes = [
  'payout_reconciling', 'payout_stopped', 'settlement_pending', 'payout_processing',
  'checkpoint', 'prover_offline', 'closing', 'stopped', 'expired', 'reserve', 'unavailable',
];

export function withdrawalStatus({ phase, eta_minutes, code }) {
  return {
    ...(phases.includes(phase) && { phase }),
    ...(Number.isInteger(eta_minutes) && eta_minutes > 0 && eta_minutes <= 1440 && { eta_minutes }),
    ...(codes.includes(code) && { code }),
  };
}
