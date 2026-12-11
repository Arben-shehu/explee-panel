import { Copy } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';

export default function Claude() {
  const cmd = `claude mcp add -s user --transport http lead-marketing ${location.origin}/mcp --header "Authorization: Bearer <PANEL_MCP_TOKEN>"`;
  return (
    <Card className="max-w-3xl">
      <CardHeader>
        <CardTitle>Lidh Claude me panelin</CardTitle>
        <CardDescription>Claude merr te njejtat veprime si ky panel (llogari, fushata, email-e, pergjigje, CSV, importe) plus <code>explee_request</code> per cdo endpoint te Explee API. Token-i eshte <code>PANEL_MCP_TOKEN</code> te <code>.env</code> i serverit.</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-3">
        <pre className="rounded-md bg-muted p-3 font-mono text-xs break-all whitespace-pre-wrap">{cmd}</pre>
        <Button variant="outline" className="w-fit" onClick={() => navigator.clipboard.writeText(cmd)}><Copy />Kopjo komanden</Button>
      </CardContent>
    </Card>
  );
}
