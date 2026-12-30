// SPDX-License-Identifier: AGPL-3.0-or-later

export const STYLES = `
:root {
	color-scheme: light dark;
	--bg: #f5f6fa; --surface: #fff; --surface-2: #f0f1f6; --border: #dfe1ea;
	--text: #1d2030; --muted: #646a80; --accent: #5865f2; --accent-text: #fff;
	--fluxer: #4f8cff; --ok: #1f9d55; --ok-bg: #e5f6ec; --error: #d93848; --error-bg: #fdecee;
	--warn: #a26200; --warn-bg: #fff4dc; --radius: 12px;
}
@media (prefers-color-scheme: dark) {
	:root {
		--bg: #15161c; --surface: #1e2029; --surface-2: #262935; --border: #333746;
		--text: #e8e9f0; --muted: #9a9fb3; --ok-bg: #173325; --error-bg: #3a1c21; --warn-bg: #3a2d12;
	}
}
* { box-sizing: border-box; }
body { margin: 0; font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; background: var(--bg); color: var(--text); }
a { color: var(--accent); }
header.top { display: flex; align-items: center; justify-content: space-between; gap: 1rem; padding: 0.75rem 1.5rem; background: var(--surface); border-block-end: 1px solid var(--border); }
.brand { display: flex; align-items: center; gap: 0.5rem; font-weight: 700; color: var(--text); text-decoration: none; }
.brand .swap { color: var(--muted); font-weight: 400; }
.me { display: flex; align-items: center; gap: 0.6rem; color: var(--muted); }
.avatar { width: 32px; height: 32px; border-radius: 50%; object-fit: cover; background: var(--surface-2); flex-shrink: 0; display: inline-grid; place-items: center; font-weight: 600; color: var(--muted); }
.avatar.lg { width: 48px; height: 48px; border-radius: 14px; }
main { max-width: 980px; margin: 0 auto; padding: 2rem 1.25rem 4rem; }
h1 { font-size: 1.6rem; margin: 0 0 0.25rem; }
h2 { font-size: 1.15rem; margin: 0; }
.lead { color: var(--muted); margin: 0 0 1.75rem; }
.muted { color: var(--muted); }
.small { font-size: 0.85rem; }
.card { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); padding: 1.25rem; }
.stack { display: flex; flex-direction: column; gap: 1rem; }
.row { display: flex; align-items: center; gap: 0.75rem; flex-wrap: wrap; }
.spread { justify-content: space-between; }
.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: 1rem; }
.section { margin-block-start: 2rem; }
.section-head { display: flex; align-items: baseline; justify-content: space-between; gap: 1rem; margin-block-end: 0.75rem; }
.step { display: inline-grid; place-items: center; width: 1.6rem; height: 1.6rem; border-radius: 50%; background: var(--accent); color: var(--accent-text); font-size: 0.85rem; font-weight: 700; margin-inline-end: 0.5rem; }
.btn { display: inline-flex; align-items: center; justify-content: center; gap: 0.4rem; padding: 0.55rem 1rem; border-radius: 8px; border: 1px solid transparent; background: var(--accent); color: var(--accent-text); font: inherit; font-weight: 600; text-decoration: none; cursor: pointer; }
.btn:hover { filter: brightness(1.08); }
.btn.secondary { background: var(--surface-2); color: var(--text); border-color: var(--border); }
.btn.danger { background: transparent; color: var(--error); border-color: var(--border); }
.btn.fluxer { background: var(--fluxer); }
.btn.lg { padding: 0.8rem 1.25rem; font-size: 1rem; width: 100%; }
.btn.sm { padding: 0.3rem 0.7rem; font-size: 0.85rem; }
.btn[disabled] { opacity: 0.5; cursor: not-allowed; }
form.inline { display: inline; }
.guild-card { display: flex; align-items: center; gap: 0.9rem; color: inherit; text-decoration: none; transition: border-color 0.15s; }
.guild-card:hover { border-color: var(--accent); }
.flash { padding: 0.75rem 1rem; border-radius: 8px; margin-block-end: 1.25rem; }
.flash.ok { background: var(--ok-bg); color: var(--ok); }
.flash.error { background: var(--error-bg); color: var(--error); }
.notice { padding: 0.75rem 1rem; border-radius: 8px; background: var(--warn-bg); color: var(--warn); }
.pill { display: inline-flex; align-items: center; gap: 0.3rem; padding: 0.1rem 0.6rem; border-radius: 999px; font-size: 0.8rem; font-weight: 600; background: var(--surface-2); color: var(--muted); }
.pill.ok { background: var(--ok-bg); color: var(--ok); }
.pill.error { background: var(--error-bg); color: var(--error); }
.pill.off { background: var(--surface-2); color: var(--muted); }
.bridge { display: grid; gap: 0.9rem; }
.ends { display: grid; grid-template-columns: 1fr auto 1fr; align-items: center; gap: 0.75rem; }
.end { display: flex; flex-direction: column; padding: 0.6rem 0.8rem; border-radius: 8px; background: var(--surface-2); min-width: 0; }
.end .platform { font-size: 0.75rem; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); }
.end .name { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.arrow { font-size: 1.3rem; color: var(--muted); text-align: center; min-width: 2.5rem; }
.controls { display: flex; align-items: center; gap: 1rem; flex-wrap: wrap; }
select, input[type=text] { font: inherit; color: inherit; background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 0.5rem 0.6rem; max-width: 100%; }
label.check { display: inline-flex; align-items: center; gap: 0.4rem; cursor: pointer; }
.field { display: flex; flex-direction: column; gap: 0.35rem; min-width: 0; }
.field > span, .field > label { font-weight: 600; font-size: 0.9rem; }
.pickers { display: grid; grid-template-columns: 1fr auto 1fr; gap: 0.75rem; align-items: end; }
.pickers select { width: 100%; }
.directions { display: grid; grid-template-columns: repeat(3, 1fr); gap: 0.5rem; }
.directions label { display: flex; flex-direction: column; gap: 0.15rem; padding: 0.6rem 0.75rem; border: 1px solid var(--border); border-radius: 8px; cursor: pointer; }
.directions input { margin: 0 0 0.25rem; }
.directions label:has(input:checked) { border-color: var(--accent); background: color-mix(in srgb, var(--accent) 10%, transparent); }
.error-text { color: var(--error); font-size: 0.85rem; word-break: break-word; }
.login { max-width: 420px; margin: 4rem auto; text-align: center; }
.login .card { display: flex; flex-direction: column; gap: 0.75rem; padding: 2rem; }
.divider { display: flex; align-items: center; gap: 0.75rem; color: var(--muted); font-size: 0.85rem; }
.divider::before, .divider::after { content: ""; flex: 1; height: 1px; background: var(--border); }
details.add > summary { cursor: pointer; list-style: none; }
details.add > summary::-webkit-details-marker { display: none; }
details.add > summary::marker { content: ""; }
details.add[open] > summary { margin-block-end: 1rem; }
.empty { text-align: center; padding: 2rem 1rem; color: var(--muted); }
@media (max-width: 640px) {
	.ends, .pickers { grid-template-columns: 1fr; }
	.arrow { transform: rotate(90deg); }
	.directions { grid-template-columns: 1fr; }
}
`;
