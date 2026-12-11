# Lead Marketing (explee-panel)

**Status:** LIVE te https://em.square.al (k3s 157.180.46.100, namespace lead-marketing). Deploy: `./scripts/deploy-k8s.sh` (--status, --validate). Sherbimi lokal systemd u fik.

Nje panel per shume llogari Explee, ne konceptin e panelit te bclaude-it:

- **Llogarite**: shton nje llogari me API key-n e saj. Key-i ruhet i enkriptuar (AES-256-GCM, `PANEL_ENCRYPTION_KEY`) dhe nuk kthehet me ne asnje pergjigje.
- **Fushatat**: te gjitha fushatat e te gjitha llogarive, me te derguarat, pergjigjet, hot leads, verifikimin dhe shpenzimin. Mund t'i nisesh ose t'i ndalosh.
- **Email-et & pergjigjet**: kujt i shkoi email, kush u pergjigj dhe c'lloj pergjigje ishte. Biseda e plote shfaqet live dhe mund te pergjigjesh nga paneli.
- **Hot leads**: per te gjitha llogarite, me shkarkim CSV.
- **CSV & importe**: ngarkon nje CSV (BYOL), e ndan ne pjese dhe cdo pjese shkon si fushate e RE e NDALUR te llogaria/projekti qe zgjedh. Nje email caktohet ne nje import te vetem, ne te gjitha llogarite.
- **Claude (MCP)**: `POST /mcp` me `Authorization: Bearer PANEL_MCP_TOKEN`. Ka te njejtat vegla si UI (`server/tools.js`), plus `explee_request` per cdo endpoint te Explee.

Sync automatik behet cdo `SYNC_INTERVAL_MIN` (10) minuta: projektet, fushatat, statusi/analitika, inbox-i, hot leads dhe fshirjet GDPR. Fshirjet GDPR heqin personin nga te gjitha tabelat, edhe nga CSV-te.

## Komandat

```bash
cp .env.example .env && chmod 600 .env   # mbush 3 sekretet (openssl rand -base64 32)
npm install && npm run build && npm test
npm start                                 # ose: systemctl --user restart explee-panel
npm run dev                               # Vite ne :5180, proxy te :4180
```

Claude Code:

```bash
claude mcp add -s user --transport http explee http://127.0.0.1:4180/mcp --header "Authorization: Bearer $PANEL_MCP_TOKEN"
```

## Struktura

- `server/index.js`: http, login me kod admini (cookie HttpOnly SameSite=Strict, 5 tentativa / 15 min), statiket, timer-i i sync-ut
- `server/tools.js`: cdo veprim, i perbashket per UI-ne dhe MCP-ne
- `server/sync.js`, `server/imports.js`, `server/csv.js`, `server/explee.js`, `server/mcp.js`, `server/db.js` (node:sqlite, `data/panel.db` 0600)
- `web/`: React (Vite) + Tailwind 4 + shadcn/ui (`web/src/components/ui`, shto me `npx shadcn@latest add <emri>`), sidebar i shadcn

## Para domain-it

`COOKIE_SECURE=1`, `TRUST_PROXY=1`, HTTPS para tij. Opsionale: passkey si te bclaude (`server/admin-auth.js` atje).
