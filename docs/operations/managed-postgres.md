# Managed PostgreSQL on DigitalOcean

Use this procedure from the [DigitalOcean deployment guide](../start/digitalocean.md) for a **new, empty cluster**. Run the blocks in one trusted Bash session from the installed checkout. Stop at any failed command. Do not repeat a create after an ambiguous result. Check the new project's resources first.

Keep the verified `do_context` from [the account check](../start/digitalocean.md#1-check-the-account-and-source) throughout, including [token reads](https://docs.digitalocean.com/reference/doctl/reference/auth/token/). The operator needs database create, read, update and [credential access](https://docs.digitalocean.com/reference/api/reference/databases/) (`database:view_credentials`), project read and assignment, and VPC read. Keep this authority off the app. Use [curl 7.76 or newer](https://curl.se/docs/manpage.html#--fail-with-body), `jq`, Python 3 and the repo's Node dependencies. Keep tracing off. Never log raw JSON responses or display URL files.

## Create the cluster

Keep `db_name`, `private_dir` and the verified `project_id`, `vpc_id`, `vpc_cidr` and `region` from the deployment guide. Use a **dedicated** VPC in the database datacenter, such as `nyc1`. Choose a PostgreSQL major version of 15 or later (`pg_version`) and an available single-node size (`db_size`).

```bash
set +x
set -o pipefail
umask 077
test -d "${private_dir:?}"
doctl --context "${do_context:?}" databases options versions --engine pg
doctl --context "${do_context:?}" databases options regions --engine pg
doctl --context "${do_context:?}" databases options slugs --engine pg -o json |
  jq -er '.[] | select(.num_nodes==1) | .sizes[]'
```

Check [pricing](https://docs.digitalocean.com/products/databases/postgresql/details/pricing/) and availability in the selected region. For example, set `pg_version=15` and `db_size=db-s-1vcpu-1gb` only if both are offered there. The list is a catalog of single-node plans. A given region can still reject a listed size. A single node lacks high availability. Confirm the intended size and any acceptable alternatives within budget.

The following **creates a billable cluster**. Use the API to set project, network and [trusted sources](https://docs.digitalocean.com/products/databases/postgresql/concepts/best-practices/) together. Initially allow only the new private subnet. An empty rules list allows public access. These helpers return sensitive data. Call them only through the filters below.

```bash
sammy_pg_api() {
  local method=$1 endpoint=$2
  shift 2
  doctl --context "${do_context:?}" auth token | sed 's/^/Authorization: Bearer /' |
    curl -qsS --fail-with-body -H @- -H 'Content-Type: application/json' -X "$method" \
      "https://api.digitalocean.com/v2/databases$endpoint" "$@"
}

request=$(jq -nc --arg name "${db_name:?}" --arg region "${region:?}" \
  --arg size "${db_size:?}" --arg version "${pg_version:?}" --arg p "${project_id:?}" \
  --arg v "${vpc_id:?}" --arg cidr "${vpc_cidr:?}" \
  '{name:$name,engine:"pg",version:$version,size:$size,num_nodes:1,region:$region,
    project_id:$p,private_network_uuid:$v,rules:[{type:"ip_addr",value:$cidr}]}')
db_id=$(sammy_pg_api POST "" --data "$request" | jq -er '
  if (.database.id? | type)=="string" then .database.id
  elif ((.message // "") | test("size|region|capacity|availability|available"; "i"))
    then error("Check database size and regional availability. Verify project resources before retrying.")
  else error("Creation unconfirmed. Check the project and the HTTP status.")
  end')
doctl --context "${do_context:?}" databases get "${db_id:?}" --format ID,Name,Region,Size,Status
```

**If creation fails or times out**, check `doctl --context "${do_context:?}" projects resources list "$project_id" --format URN` and the project in the control panel. For a `do:dbaas:` entry, verify the cluster by ID, name, size, project and VPC before resuming. Wait for a definite outcome after a timeout. HTTP 422 can mean a region rejected the requested size. Check the reason in the control panel. If that size was rejected and no cluster exists, set `db_size` to an approved alternative and rebuild the request before retrying. Keep the project and network.

Record the ID and actual size privately. Wait for `online`. Confirm identity and the **one** expected rule before any further change. Each check below must print `true`.

```bash
sammy_pg_cluster() {
  sammy_pg_api GET "/${db_id:?}" | jq -ec --arg id "$db_id" --arg p "$project_id" \
    --arg v "$vpc_id" --arg region "$region" --arg name "$db_name" \
    --arg size "${db_size:?}" --arg version "${pg_version:?}" \
    '.database | select(.id==$id and .name==$name and .project_id==$p and
      .region==$region and .private_network_uuid==$v and .engine=="pg" and .size==$size and
      .num_nodes==1 and .version==$version and .status=="online")'
}
sammy_pg_initial_rules() {
  sammy_pg_api GET "/$db_id/firewall" | jq -e --arg net "$vpc_cidr" \
    '(.rules|length)==1 and .rules[0].type=="ip_addr" and .rules[0].value==$net'
}
sammy_pg_cluster | jq -e '.private_connection.ssl and .connection.ssl'
sammy_pg_initial_rules
```

## Prepare the logins

Create the database `sammy` and two [normal users](https://docs.digitalocean.com/products/databases/postgresql/how-to/manage-users-and-databases/). The URL files contain percent-encoded passwords and the [private host and port](https://docs.digitalocean.com/products/databases/postgresql/how-to/connect/). Keep the decoded CA as PEM. Sammy sets TLS through `DATABASE_CA`, so do not add SSL parameters to either URL.

```bash
sammy_pg_url() {
  jq -erj --arg role "$1" --slurpfile cluster <(sammy_pg_cluster) '
    $cluster[0].private_connection as $c |
    .user | select(.name==$role and .role=="normal" and $c.ssl and $c.host and $c.port) |
    .password | strings | select(length>0 and (test("^\\*+$")|not)) |
    "postgresql://\($role):\(.|@uri)@\($c.host):\($c.port)/sammy"'
}
(
  set -eC
  sammy_pg_cluster >/dev/null
  sammy_pg_initial_rules >/dev/null
  for file in ca.pem sammy_owner.url sammy_web.url setup.url; do
    test ! -e "$private_dir/$file" || { echo 'Check existing setup files' >&2; exit 1; }
  done
  doctl --context "${do_context:?}" databases db create "$db_id" sammy --http-retry-max 0 >/dev/null
  sammy_pg_api GET "/$db_id/ca" | jq -er '.ca.certificate | @base64d' > "$private_dir/ca.pem"
  grep -q '^-----BEGIN CERTIFICATE-----' "$private_dir/ca.pem"
  for role in sammy_owner sammy_web; do
    sammy_pg_api POST "/$db_id/users" --data "$(jq -nc --arg name "$role" '{name:$name}')" |
      sammy_pg_url "$role" > "$private_dir/$role.url"
    test -s "$private_dir/$role.url"
  done
)
```

Securely retain these credentials. If a user already exists on this newly created cluster, recover the original URL from your secret manager or pipe `sammy_pg_api GET "/$db_id/users/$role"` through the same filter into a **new** private file. A missing or masked value means stop and check credential access. Never overwrite a working secret or reset another user's password to proceed.

## Open a setup window

Prefer an administration host inside the dedicated VPC. Set `admin_ip=''` there. From a workstation outside the VPC, set `admin_ip` to its approved, stable public egress IPv4 address **without** a subnet mask. Choose a trusted network. This path connects to the public database hostname with certificate verification for each setup command. The deployed app always uses the private URLs.

The function adds just this address, then removes its exact rule on exit. Keep other administrators from changing the cluster during setup. After an interruption, inspect [trusted sources](https://docs.digitalocean.com/products/databases/postgresql/how-to/secure/) with `doctl --context "${do_context:?}" databases firewalls list "$db_id"`. Remove only a leftover temporary rule with [`doctl --context "${do_context:?}" databases firewalls remove "$db_id" --uuid "$rule_id"`](https://docs.digitalocean.com/reference/doctl/reference/databases/firewalls/remove/) and verify the initial rule again. Never clear the last rule.

```bash
sammy_pg_window() (
  set -e
  sammy_pg_cluster >/dev/null || exit 1
  sammy_pg_initial_rules >/dev/null || exit 1
  if [[ -n ${admin_ip?set admin_ip to an empty string or an approved IPv4} ]]; then
    python3 -c 'import ipaddress,sys; sys.exit(not ipaddress.IPv4Address(sys.argv[1]).is_global)' "$admin_ip" || exit 1
    sammy_pg_close() {
      local rule
      rule=$(sammy_pg_api GET "/$db_id/firewall" | jq -er --arg ip "$admin_ip" \
        '[.rules[] | select(.type=="ip_addr" and .value==$ip)] | select(length==1) | .[0].uuid')
      doctl --context "${do_context:?}" databases firewalls remove "$db_id" --uuid "${rule:?}" >/dev/null
      sammy_pg_initial_rules >/dev/null
    }
    trap 'sammy_pg_close' EXIT
    trap 'exit 1' INT TERM HUP
    doctl --context "${do_context:?}" databases firewalls append "$db_id" --rule "ip_addr:$admin_ip" >/dev/null || exit 1
  fi
  "$@"
)
```

## Check the roles

Grant schema creation only to the migration login. The cluster administrator's password passes through a pipe and stays out of the app. The command also creates `setup.url` for the owner setup command on this same terminal. It uses `sammy_owner`. Never deploy this temporary URL.

```bash
sammy_pg_grant() {
  node --input-type=module - "$private_dir" "$admin_ip" 3< <(sammy_pg_cluster) <<'JS'
import fs from "node:fs"
import pg from "pg"
const [dir, ip] = process.argv.slice(2)
try {
  const db = JSON.parse(fs.readFileSync(3, "utf8"))
  const c = ip ? db.connection : db.private_connection
  if (!c.ssl || c.user !== "doadmin" || !c.password || !c.host || !c.port) throw Error()
  const client = new pg.Client({
    host: c.host, port: c.port, user: c.user, password: c.password, database: "sammy",
    ssl: { ca: fs.readFileSync(dir + "/ca.pem", "utf8"), rejectUnauthorized: true },
    connectionTimeoutMillis: 10000, statement_timeout: 15000
  })
  try {
    await client.connect()
    await client.query("GRANT CREATE ON SCHEMA public TO sammy_owner")
    const {rows} = await client.query(`
      SELECT has_schema_privilege('sammy_owner','public','CREATE') AND
        rolcanlogin AND NOT (rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole OR
        rolreplication OR has_schema_privilege(oid,'public','CREATE') OR
        pg_has_role(oid,'sammy_owner','MEMBER') OR pg_has_role(oid,'pg_read_all_data','MEMBER') OR
        pg_has_role(oid,'pg_write_all_data','MEMBER')) AS ok
      FROM pg_roles WHERE rolname='sammy_web'`)
    if (!rows[0]?.ok) throw Error()
    const url = new URL(fs.readFileSync(dir + "/sammy_owner.url", "utf8"))
    url.hostname = c.host
    url.port = c.port
    fs.writeFileSync(dir + "/setup.url", url.href, { mode: 0o600, flag: "wx" })
    console.log("Migration and runtime privileges checked.")
  } finally { await client.end() }
} catch {
  console.error("Check firewall propagation, credentials, CA and role privileges.")
  process.exitCode = 1
}
JS
}
sammy_pg_window sammy_pg_grant
sammy_pg_initial_rules
```

Wait for firewall propagation if the connection times out. Check the grant and any existing output before repeating this command. If the privilege check fails, inspect [the migration requirements](../../scripts/migrations.ts). Correct only these new roles. Never use `doadmin` or `sammy_owner` for web or worker.

Return to the [deployment guide](../start/digitalocean.md). Use `sammy_owner.url` for migration and `sammy_web.url` for web and worker. When the guide asks for the first owner, supply `setup.url` and the CA as the setup process's database settings, then run `sammy_pg_window pnpm run setup` in this shell. Confirm `sammy_pg_initial_rules` again.

## Trust only the app

After owner setup, use the deployment guide to capture the verified app's current private egress IPs in `$private_dir/egress.txt`, one per line. Replace the dedicated subnet rule **only on this new cluster** with those individual addresses. Stop if any identity or rule has changed.

```bash
(
  set -e
  sammy_pg_cluster >/dev/null
  sammy_pg_initial_rules >/dev/null
  expected=$(python3 - "$vpc_cidr" "$private_dir/egress.txt" <<'PY'
import ipaddress, json, pathlib, sys
net = ipaddress.IPv4Network(sys.argv[1])
ips = {ipaddress.IPv4Address(s) for s in pathlib.Path(sys.argv[2]).read_text().splitlines()}
if not ips or any(ip not in net for ip in ips):
    raise SystemExit("Check app egress and VPC")
print(json.dumps({"rules": [{"type": "ip_addr", "value": str(ip)} for ip in sorted(ips)]}))
PY
  )
  sammy_pg_api PUT "/$db_id/firewall" --data "$expected" >/dev/null
  sammy_pg_api GET "/$db_id/firewall" | jq -e --argjson want "$expected" '
    def pairs: [.rules[] | [.type,.value]] | sort;
    pairs == ($want | pairs)'
)
```

Expect `true`. Confirm the app is still ready. For later maintenance, record the current restricted rules, allow only the approved administrative address as needed, remove it afterwards and compare the result to the saved rules. Keep the recovery credentials in your secret manager and remove the private scratch files when setup is complete.
