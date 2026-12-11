import { fmtDate } from '../api.js';
import { useTool } from '../hooks.js';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { EmptyRow, ErrorAlert, Tone } from '@/components/common.jsx';

const money = (v) => (v === null || v === undefined ? '—' : `${Number(v).toFixed(2)} $`);
const STATES = [['free', 'Te lira'], ['held', 'Te mbajtura'], ['planned', 'Te planifikuara'], ['imported', 'Ne Explee'], ['contacted', 'Te derguara']];

function Stat({ label, value, sub }) {
  return <div><div className="text-xs text-muted-foreground">{label}</div><div className="text-lg font-semibold tabular-nums">{value}</div>{sub && <div className="text-xs text-muted-foreground">{sub}</div>}</div>;
}

export default function Overview() {
  const accounts = useTool('account_overview');
  const pool = useTool('lead_pool');
  const p = pool.data;
  return (
    <div className="grid grid-cols-1 gap-4">
      <ErrorAlert error={accounts.error ?? pool.error} />
      {p && (
        <Card>
          <CardHeader><CardTitle>Lead-et tona</CardTitle><CardDescription>{p.total} lead-e unike nga te gjitha CSV-te. Asnje email nuk dergohet dy here: cdo lead eshte vetem ne nje gjendje.</CardDescription></CardHeader>
          <CardContent className="grid gap-4">
            <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">{STATES.map(([k, l]) => <Stat key={k} label={l} value={p[k] ?? 0} />)}</div>
            <div className="rounded-md border">
              <Table>
                <TableHeader><TableRow><TableHead>Shteti</TableHead><TableHead className="text-right">Gjithsej</TableHead>{STATES.map(([k, l]) => <TableHead key={k} className="text-right">{l}</TableHead>)}</TableRow></TableHeader>
                <TableBody>
                  {Object.entries(p.by_country).map(([c, v]) => (
                    <TableRow key={c}><TableCell className="font-medium">{c}</TableCell><TableCell className="text-right tabular-nums">{v.total}</TableCell>{STATES.map(([k]) => <TableCell key={k} className="text-right tabular-nums">{v[k] ?? 0}</TableCell>)}</TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </CardContent>
        </Card>
      )}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {(accounts.data ?? []).length === 0 && !accounts.loading && <Card><CardContent className="text-muted-foreground">Ende asnje llogari. Shtoje te "Llogarite".</CardContent></Card>}
        {(accounts.data ?? []).map((a) => (
          <Card key={a.account_id}>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">{a.account}{a.send_status && <Tone tone={a.send_status === 'ok' ? 'ok' : 'bad'}>{a.send_status}</Tone>}{a.plan && <Tone>{a.plan}</Tone>}</CardTitle>
              <CardDescription>Sync: {fmtDate(a.last_sync_at)}{a.last_sync_error && <span className="text-destructive"> · {a.last_sync_error}</span>}</CardDescription>
            </CardHeader>
            <CardContent className="grid grid-cols-2 gap-4 sm:grid-cols-4">
              <Stat label="Balanca" value={money(a.balance_usd)} sub={a.email_price_usd ? `${a.email_price_usd} $/email` : null} />
              <Stat label="Sot" value={money(a.spent_today_usd)} sub={a.daily_budget_usd ? `nga ${a.daily_budget_usd} $/dite` : null} />
              <Stat label="Shpenzuar gjithsej" value={money(a.spend_usd)} />
              <Stat label="Fushata" value={a.campaigns} />
              <Stat label="Email-e te derguara" value={a.emails_sent} />
              <Stat label="Pergjigje" value={a.replies} sub={`${a.replied} kontakte`} />
              <Stat label="Hot leads" value={a.hot_leads} />
              <Stat label="Ne verifikim" value={a.pending_verification} />
              <Stat label="Lead-e te kontaktuara" value={a.contacted} />
              <Stat label="Lead-e ne Explee" value={a.imported} />
              <Stat label="Lead-e te planifikuara" value={a.planned} />
            </CardContent>
          </Card>
        ))}
      </div>
    </div>
  );
}
