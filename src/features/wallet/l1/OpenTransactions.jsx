import { useEffect, useState } from 'react';
import { amount } from './format.js';
import { UNKNOWN } from './lib/tx-outcome.js';
import { Mono, Notice, Spinner } from './ui.jsx';

function What({ show }) {
  if (show?.amount && show.to) return <>{amount(show.amount)} {show.unit || 'PFT'} to <Mono value={show.to} head={8} tail={6} /></>;
  if (show?.kind === 'wrap') return <>{amount(show.amount)} PFT into FastPay</>;
  return <>{(show?.operation || show?.kind || 'Transaction').replaceAll('_', ' ')}</>;
}

// Normal transactions whose answer was lost: what the wallet knows about them, on every tab, also after a reload.
export default function OpenTransactions({ client }) {
  const [rows, setRows] = useState([]);
  useEffect(() => {
    const read = () => setRows(client.openTransactions?.() ?? []);
    read();
    const off = client.onTransactions?.(read), timer = setInterval(read, 5_000);
    return () => { off?.(); clearInterval(timer); };
  }, [client]);
  return rows.map(row => <div key={row.key} style={{ marginBottom: 16 }}>
    {row.state === 'news' && row.outcome === 'accepted' ? <Notice tone="success" role="status" title="Your transaction went through" action={<button type="button" className="l1-btn is-sm" onClick={() => client.transactionSeen(row.key)}>OK</button>}><What show={row.show} />. Do not send it again.</Notice>
      : ['news', 'refused'].includes(row.state) ? <Notice tone="warning" role="alert" title="Your transaction was not carried out" action={<button type="button" className="l1-btn is-sm" onClick={() => client.transactionSeen(row.key)}>OK</button>}><What show={row.show} />. {row.outcome === 'rejected' ? 'The chain rejected it; only the network fee was charged.' : 'Nothing was moved.'}</Notice>
        : <Notice tone="info" role="status" title="Outcome not known yet" action={row.mayCheck ? <button type="button" className="l1-btn is-sm" onClick={() => client.transactionChecked(row.key)}>I have checked</button> : null}><Spinner size={13} /> <What show={row.show} />. {UNKNOWN}{row.mayCheck && ` The chain gives no clear answer (place ${row.sequence} of your account). Look at Activity and ask the recipient. If it did not go through, press the button and you can send again.`}</Notice>}
  </div>);
}
