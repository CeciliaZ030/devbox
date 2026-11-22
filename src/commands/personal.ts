import setup from "../assets/personal-repos.sh" with { type: "text" };
import { boxIdByName } from "../boat";
import type { Config } from "../core/config";
import { die } from "../core/errors";
import { must, shq } from "../core/proc";

const endpoint = "repos/CeciliaZ030/wallet-ledger/keys";
interface RepoKey { id: number; title: string; key: string; read_only: boolean }

async function keys(name: string): Promise<RepoKey[]> {
  const result = await must(["gh", "api", "--paginate", "--slurp", endpoint], { stdout: "pipe" });
  return (JSON.parse(result.stdout) as RepoKey[][]).flat().filter(key => key.title === `devbox:${name}`);
}

export async function revokeLedger(name: string): Promise<void> {
  for (const key of await keys(name)) await must(["gh", "api", "-X", "DELETE", `${endpoint}/${key.id}`]);
}

export async function enroll(name: string, id: string): Promise<void> {
  const remote = ["boat", "ssh", id];
  const command = `bash -c ${shq(setup)} devbox`;
  const pub = (await must([...remote, `${command} public`], { stdout: "pipe" })).stdout;
  if (!/^ssh-ed25519 [A-Za-z0-9+/=]+(?: [^\r\n]+)?$/.test(pub)) die("box returned an invalid public key");
  const existing = await keys(name);
  const material = pub.split(" ").slice(0, 2).join(" ");
  if (existing.some(key => key.key !== material || key.read_only)) die(`ledger key conflict for ${name}; inspect before replacing`);
  if (!existing.length) await must(["gh", "api", "-X", "POST", endpoint,
    "-f", `title=devbox:${name}`, "-f", `key=${material}`, "-F", "read_only=false"], { stdout: "ignore" });
  await must([...remote, `${command} install`]);
}

export async function enrollNamed(cfg: Config, args: string[]): Promise<void> {
  const name = args[0] ?? "";
  const excluded = [cfg.get("DEVBOX_VPN_NODE") ?? "china-vpn", `${cfg.golden}-build`];
  if (args.length !== 1 || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(name) || excluded.includes(name)) die("expected a development box name");
  const id = await boxIdByName(name);
  if (!id) die(`unknown box: ${name}`);
  await enroll(name, id);
}
