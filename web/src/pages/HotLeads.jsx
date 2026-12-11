import { Download } from 'lucide-react';
import { tool, fmtDate, download } from '../api.js';
import { useTool } from '../hooks.js';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { EmptyRow, ErrorAlert, Clip, displayName } from '@/components/common.jsx';

export default function HotLeads({ accountId }) {
  const list = useTool('list_hot_leads', { account_id: accountId });
  const exportCsv = async () => download('hot-leads.csv', (await tool('export_csv', { what: 'hot_leads', account_id: accountId })).csv);
  return (
    <div className="grid grid-cols-1 gap-4">
      <div className="flex items-center gap-2">
        <p className="text-sm text-muted-foreground">Pergjigje me interes te vertete, nga te gjitha llogarite.</p>
        <Button variant="outline" size="sm" className="ml-auto" onClick={exportCsv}><Download />CSV</Button>
      </div>
      <ErrorAlert error={list.error} />
      <Card className="py-0">
        <Table>
          <TableHeader><TableRow><TableHead>U be hot</TableHead><TableHead>Llogaria</TableHead><TableHead>Kontakti</TableHead><TableHead>Kompania</TableHead><TableHead>Telefon</TableHead><TableHead>Pse eshte hot</TableHead></TableRow></TableHeader>
          <TableBody>
            {(list.data ?? []).length === 0 && !list.loading && <EmptyRow cols={6}>Ende asnje hot lead.</EmptyRow>}
            {(list.data ?? []).map((h) => (
              <TableRow key={`${h.account_id}-${h.person_id}`}>
                <TableCell className="text-xs">{fmtDate(h.became_hot_at)}</TableCell>
                <TableCell>{h.account}<div className="text-xs text-muted-foreground">#{h.campaign_id}</div></TableCell>
                <TableCell><Clip className="font-medium" text={displayName(h.name)} /><Clip className="text-xs text-muted-foreground" text={h.email} /></TableCell>
                <TableCell><Clip text={h.company_name} /><Clip className="text-xs text-muted-foreground" text={h.company_domain} /></TableCell>
                <TableCell>{h.phone}</TableCell>
                <TableCell className="max-w-80 whitespace-normal">{h.why_hot}{h.note && <div className="text-xs text-muted-foreground">{h.note}</div>}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Card>
    </div>
  );
}
