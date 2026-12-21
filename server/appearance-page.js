// Shared head fragment for first-party pages rendered outside the React shell.
export const appearancePageHead = `
<meta name="color-scheme" content="light dark">
<meta name="theme-color" content="#faf9f6">
<script src="/theme-init.js"></script>
<script src="/theme-page.js" defer></script>
<style>
:root[data-theme="dark"] { color-scheme: dark; background: #171816; color: #f2f0e9; }
:root[data-theme="dark"] body { background: #171816; color: #f2f0e9; }
:root[data-theme="dark"] main { background: #22231f; border-color: #3b3d35; }
:root[data-theme="dark"] p { color: #c5c3ba; }
:root[data-theme="dark"] .muted { color: #a5a69a; }
:root[data-theme="dark"] .step, :root[data-theme="dark"] code { background: #2a2b26; border-color: #3b3d35; }
:root[data-theme="dark"] .button { color: #171816; background: #e8e6dc; }
:root[data-theme="dark"] a:focus-visible { outline: 2px solid #b7d49c; outline-offset: 3px; }
@media (prefers-color-scheme: dark) { :root:not([data-theme]) { color-scheme: dark; background: #171816; color: #f2f0e9; } }
</style>`;

export const escapeHtml = (value = "") => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

export const pageStyle = `body{margin:0;padding:48px 20px;background:var(--tn-bg,#faf9f6);color:var(--tn-text,#0d0d0d);font:15px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:42rem;margin:0 auto}h1{margin:0 0 4px;font-size:15px;font-weight:500;color:var(--tn-text-muted,#66685d)}
.who{margin:0 0 4px;font-size:30px;font-weight:600;letter-spacing:-.015em;line-height:1.2}.who-sub{margin:0 0 28px;font-size:14px;color:var(--tn-text-muted,#66685d)}
h2{margin:32px 0 8px;font-size:15px;font-weight:600}p{margin:0 0 14px;color:var(--tn-text-secondary,#45463e)}.muted{color:var(--tn-text-muted,#66685d);font-size:13px}
a{color:var(--tn-link,#315bb5)}.copy{display:flex;gap:8px;align-items:stretch;margin:0 0 10px}
.copy code,pre{flex:1;display:block;white-space:pre-wrap;word-break:break-all;user-select:all;margin:0;padding:12px 14px;border:1px solid var(--tn-border,#e8e6df);border-radius:10px;background:var(--tn-surface,#fff);font:13px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace}
.button{display:inline-block;margin:0 8px 12px 0;padding:9px 16px;border:0;border-radius:10px;background:var(--tn-primary-bg,#111);color:var(--tn-primary-text,#fff);font:inherit;font-size:14px;font-weight:500;cursor:pointer;text-decoration:none}
.button.secondary{border:1px solid var(--tn-border,#e8e6df);background:transparent;color:inherit}.copy .button{margin:0;white-space:nowrap}
.card{margin:0 0 20px;padding:16px;border:1px solid var(--tn-border,#e8e6df);border-radius:12px}.code{font:600 26px/1.2 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.08em}
.device{display:flex;gap:12px;align-items:center;justify-content:space-between;padding:12px 0;border-top:1px solid var(--tn-border,#e8e6df)}.device form{margin:0}.device .button{margin:0}
details{margin-top:32px}summary{cursor:pointer;color:var(--tn-text-secondary,#45463e)}
:root[data-theme="dark"] main{background:transparent}:root[data-theme="dark"] a{color:#a4c6ff}:root[data-theme="dark"] .card,:root[data-theme="dark"] .device{border-color:#3b3d35}
:root[data-theme="dark"] pre,:root[data-theme="dark"] .copy code{background:#22231f;border-color:#3b3d35}:root[data-theme="dark"] .who{color:#f2f0e9}:root[data-theme="dark"] .who-sub,:root[data-theme="dark"] h1{color:#a5a69a}
:root[data-theme="dark"] .button.secondary{border-color:#3b3d35;background:transparent;color:#f2f0e9}
@media (prefers-color-scheme:dark){:root:not([data-theme]) body{background:#171816;color:#f2f0e9}}`;
