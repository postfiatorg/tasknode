"""Mocked browser evidence only. Requires the isolated Vite dev server at 127.0.0.1:5188."""
import os
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

out = Path(os.environ['BRIDGE_EVIDENCE'])
base = os.environ.get('BRIDGE_FIXTURE_ORIGIN', 'http://127.0.0.1:5188') + '/src/features/wallet/l1/bridge/browser-fixture.html'
with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={'width': 1200, 'height': 1100})
    page.on('pageerror', lambda error: print('BROWSER ERROR:', error))
    # Old browser preferences must not bring back a retired deposit route.
    page.add_init_script("localStorage.setItem('l1.bridge.deposit-source', 'ethereum')")
    page.goto(f'{base}?mode=ready')
    expect(page.get_by_role('region', name="Ethereum USDC deposit", exact=True)).to_have_count(0)
    expect(page.get_by_role('radiogroup', name='Deposit source')).to_have_count(0)
    assert page.evaluate('window.mockSends.length') == 0
    sol = page.get_by_role('region', name='Solana USDC deposit', exact=True)
    expect(sol).to_have_count(1)
    expect(sol.get_by_text("Bridge ready")).to_be_visible()
    sol.get_by_role('button', name='Connect Phantom').click()
    expect(sol.get_by_test_id('solana-owner')).to_have_text('6' * 43)
    amount = sol.get_by_label('Solana USDC amount')
    amount.fill('30')
    expect(sol.get_by_test_id('solana-send')).to_be_disabled()
    amount.fill('2.5')
    sol.get_by_test_id('solana-send').dblclick()
    stages = sol.get_by_role('list', name='Solana deposit stages').get_by_role('listitem')
    expect(stages.nth(0)).to_contain_text('running')
    clock = sol.get_by_test_id('solana-clock')
    expect(clock).not_to_have_text(clock.inner_text())
    calls = page.evaluate('window.mockSolana')
    intent = next(c for c in calls if c.get('url', '').endswith('/solana/intent'))
    assert intent['body'] == {'owner': '6' * 43, 'amount_atoms': '2500000', 'pftl_recipient': 'pf' + '33' * 20}
    # Phantom only signs. This site's server broadcasts the signed transaction.
    assert [c for c in calls if c.get('phantom')] == [{'phantom': 'signTransaction', 'message': '3mJr7AoUXx2Wqd'}]
    sent = next(c for c in calls if c.get('url', '').endswith('/solana/send'))
    assert sorted(sent['body']) == ['nonce', 'transaction_b64'] and sent['body']['nonce'] == 'ab' * 32
    for i, stage in enumerate(['capture', 'witness', 'proof', 'sign', 'submit', 'credit'], start=1):
        page.evaluate("(value) => sessionStorage.setItem('mock:solana-stage', value)", stage)
        expect(stages.nth(i)).to_contain_text('running')
        expect(stages.nth(i - 1)).to_contain_text('complete')
        if stage == 'proof':
            page.reload()
            expect(stages.nth(i)).to_contain_text('running')
            assert not any(c.get('phantom') or c.get('url', '').endswith('/jobs') for c in page.evaluate('window.mockSolana'))
    page.goto(f'{base}?mode=wrong-receipt')
    page.evaluate("sessionStorage.setItem('mock:solana-stage', 'accepted')")
    expect(sol.get_by_role('alert')).to_contain_text('proven vault receipt does not match')
    expect(sol.get_by_text('Solana deposit credited')).to_have_count(0)
    page.goto(f'{base}?mode=missing-ledger-receipt')
    expect(sol.get_by_role('alert')).to_contain_text('Waiting for the accepted Post Fiat receipt')
    expect(sol.get_by_text('Solana deposit credited')).to_have_count(0)
    page.goto(f'{base}?mode=ready')
    expect(sol.get_by_text('Solana deposit credited')).to_be_visible()
    for i, seconds in enumerate(['0.25 s', '0.5 s', '0.75 s', '1 s', '1.25 s', '1.5 s', '1.75 s']):
        expect(stages.nth(i)).to_contain_text('complete')
        expect(stages.nth(i).locator('.l1-stage-time')).to_have_text(seconds)
    frozen = clock.inner_text()
    page.reload()
    expect(sol.get_by_text('Solana deposit credited')).to_be_visible()
    expect(clock).to_have_text(frozen)
    assert page.evaluate("localStorage.getItem('mock:phantom-sends')") == '1'
    page.screenshot(path=str(out / 'solana-credited.png'), full_page=True)
    print('PASS Solana: one Phantom send, seven measured stages to credited, live clock, measured stage times, reload in flight and after credit')

    page.evaluate("localStorage.clear(); sessionStorage.clear(); sessionStorage.setItem('mock:solana-stage', 'failed')")
    page.goto(f'{base}?mode=interrupted')
    sol.get_by_role('button', name='Connect Phantom').click()
    amount.fill('1')
    sol.get_by_test_id('solana-send').click()
    expect(sol.get_by_text('Waiting for the Solana transaction…')).to_be_visible()
    page.goto(f'{base}?mode=ready')
    expect(sol.get_by_text('Solana deposit failed')).to_be_visible()
    expect(sol.get_by_text('Deposit proof rejected.')).to_be_visible()
    expect(stages.nth(3)).to_contain_text('failed')
    assert any(c.get('url', '').endswith('/recovery') for c in page.evaluate('window.mockSolana'))
    page.reload()
    expect(sol.get_by_text('Solana deposit failed')).to_be_visible()
    assert page.evaluate("localStorage.getItem('mock:phantom-sends')") == '1'
    expect(sol.get_by_text('Solana deposit credited')).to_have_count(0)
    print('PASS Solana: lost Phantom reply recovered by nonce, failed proof shown, reload without resending')
    browser.close()
