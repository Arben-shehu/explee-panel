import { useState } from 'react';
import { Plus, RefreshCw } from 'lucide-react';
import { tool, fmtDate } from '../api.js';
import { useAction } from '../hooks.js';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { ConfirmButton, EmptyRow, ErrorAlert, PromptButton } from '@/components/common.jsx';

/** Ofruesit e mbeshtetur (vlera = PROVIDERS te server/providers.js): nje liste per zgjedhjen dhe per etiketen. */
const PROVIDER_LIST = [['explee', 'Explee'], ['krabat', 'Krabat'], ['distribute', 'distribute.you'], ['coldrig', 'ColdRig'], ['smartlead', 'Smartlead'], ['instantly', 'Instantly'], ['saleshandy', 'Saleshandy'], ['woodpecker', 'Woodpecker'], ['replyio', 'Reply.io']];
const PROVIDER_LABEL = Object.fromEntries(PROVIDER_LIST);

export default function Accounts({ accounts }) {
  const [name, setName] = useState('');
  const [key, setKey] = useState('');
  const [provider, setProvider] = useState('explee');
  const act = useAction();
  const synced = () => { accounts.reload(); window.dispatchEvent(new Event('ep-synced')); };
  const add = (e) => {
    e.preventDefault();
    act.run(() => tool('add_account', { name, api_key: key, provider }), () => { setName(''); setKey(''); synced(); });
  };
  return (
    <div className="grid grid-cols-1 gap-4">
      <Card>
        <CardHeader>
          <CardTitle>Shto llogari</CardTitle>
          <CardDescription>Key-i verifikohet, ruhet i enkriptuar dhe nuk shfaqet me. Merret te paneli i ofruesit (Explee → Settings → API).</CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={add} className="flex flex-wrap items-end gap-3">
            <div className="grid gap-2"><Label htmlFor="ap">Ofruesi</Label>
              <select id="ap" value={provider} onChange={(e) => setProvider(e.target.value)} className="h-9 rounded-md border border-input bg-transparent px-3 text-sm">
                {PROVIDER_LIST.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
              </select></div>
            <div className="grid gap-2"><Label htmlFor="an">Emri</Label><Input id="an" value={name} onChange={(e) => setName(e.target.value)} placeholder="p.sh. SunEasy Itali" required /></div>
            <div className="grid min-w-64 flex-1 gap-2"><Label htmlFor="ak">API key</Label><Input id="ak" type="password" autoComplete="off" value={key} onChange={(e) => setKey(e.target.value)} placeholder="sk_explee_…" required /></div>
            <Button type="submit" disabled={act.busy}><Plus />{act.busy ? 'Duke verifikuar…' : 'Shto'}</Button>
          </form>
        </CardContent>
      </Card>
      <ErrorAlert error={act.error} />
      <Card className="py-0">
        <Table>
          <TableHeader><TableRow><TableHead>Emri</TableHead><TableHead>Ofruesi</TableHead><TableHead>Organizata</TableHead><TableHead>Key</TableHead><TableHead>Sync i fundit</TableHead><TableHead>Gabim</TableHead><TableHead /></TableRow></TableHeader>
          <TableBody>
            {(accounts.data ?? []).length === 0 && <EmptyRow cols={7}>Ende asnje llogari.</EmptyRow>}
            {(accounts.data ?? []).map((a) => (
              <TableRow key={a.id}>
                <TableCell><div className="font-medium">{a.name}</div><div className="text-xs text-muted-foreground">#{a.id}</div></TableCell>
                <TableCell className="text-xs">{PROVIDER_LABEL[a.provider] ?? a.provider}</TableCell>
                <TableCell>{a.org_name}</TableCell>
                <TableCell className="font-mono text-xs">{a.key}</TableCell>
                <TableCell className="text-xs">{fmtDate(a.last_sync_at)}</TableCell>
                <TableCell className="max-w-64 text-xs whitespace-normal text-destructive">{a.last_sync_error}</TableCell>
                <TableCell className="space-x-2 text-right">
                  <Button size="sm" variant="outline" disabled={act.busy} onClick={() => act.run(() => tool('sync', { account_id: a.id }), synced)}><RefreshCw />Sync</Button>
                  <PromptButton size="sm" variant="outline" title={`Key i ri per "${a.name}"`} label="API key" type="password" onSubmit={(k) => act.run(() => tool('update_account', { account_id: a.id, api_key: k }), accounts.reload)}>Ndrysho key</PromptButton>
                  <ConfirmButton size="sm" variant="destructive" title={`Hiq "${a.name}"?`} description="Hiqet vetem nga paneli; te ofruesi s'preket asgje." confirmLabel="Hiq" onConfirm={() => act.run(() => tool('remove_account', { account_id: a.id }), synced)}>Hiq</ConfirmButton>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Card>
    </div>
  );
}
