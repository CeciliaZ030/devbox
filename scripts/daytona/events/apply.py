"""Install the Gateway overlay in a fresh, unpacked upstream v0.1.18 source tree."""
from pathlib import Path
import hashlib
import sys

source = Path(__file__).resolve().parent
root = Path(sys.argv[1]).resolve()
server = root / 'apps/server/src/server.ts'
contract = root / 'packages/contracts/src/milestones.ts'
folder = server.parent / 'milestones'
events = folder / 'MilestoneEvents.ts'
for path, digest in [
    (server, '76eae48a93c9a84ec42ec2140203d06dd32e12b60948937b987ba7853eee6b8c'),
    (contract, '44aae7cee087739149575949ae188f6f52091b6508769a8239f342b088abc6cf'),
    (events, '4c9809f505c02c9cbdad4a7dc7bd629be8ed82dfbfada31d2e6078eed05ff8d9'),
]:
    if path.is_symlink() or hashlib.sha256(path.read_bytes()).hexdigest() != digest:
        sys.exit(f'Unexpected upstream version or existing modification: {path.name}')
files = {folder / name: (source / name).read_bytes() for name in
         ['normalize.ts', 'peerStream.ts', 'PeerMilestones.ts']}
for path, data in files.items():
    if path.is_symlink() or (path.exists() and path.read_bytes() != data):
        sys.exit(f'Conflicting file: {path.name}')

def replace(text, old, new):
    if text.count(old) != 1:
        sys.exit('Upstream integration point changed')
    return text.replace(old, new)

s = replace(server.read_text(), 'import * as MilestoneHub from',
            'import * as PeerMilestones from "./milestones/PeerMilestones.ts";\nimport * as MilestoneHub from')
s = replace(s, '  McpHttpServer.layer.pipe(', '  PeerMilestones.layer,\n  McpHttpServer.layer.pipe(')
c = replace(contract.read_text(), '  id: MilestoneId,',
            '  id: MilestoneId,\n  environmentId: Schema.optional(TrimmedNonEmptyString),')
c = replace(c, 'export type MilestoneFilter = typeof MilestoneFilter.Type;',
            'export type MilestoneFilter = typeof MilestoneFilter.Type & { readonly localOnly?: boolean };')
c = replace(c, '  (filter.includeSubagentChildren === true',
            '  (!filter.localOnly || event.environmentId === undefined) &&\n  (filter.includeSubagentChildren === true')
e = replace(events.read_text(), '  const filterOf = (args: P["Type"]): MilestoneFilter => ({ ...args, types: [type] });',
'''  // Never transit a second peer hop. Do not expose remote events to local scripts or threads.
  const filterOf = (args: P["Type"]): MilestoneFilter => {
    const fiber = Fiber.getCurrent();
    const scope = fiber && Context.getOrUndefined(fiber.context, McpInvocationContext.McpInvocationContext);
    const remote = scope?.client?.access === "full-access" && !scope.client.linked &&
      scope.thread === undefined && scope.linkedEnvironments !== false;
    return { ...args, types: [type], localOnly: !remote };
  };''')
e = 'import * as Context from "effect/Context";\nimport * as Fiber from "effect/Fiber";\n' + e
files.update({server: s.encode(), contract: c.encode(), events: e.encode()})
for path, data in files.items():
    path.write_bytes(data)
