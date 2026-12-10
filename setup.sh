#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
for tool in docker curl jq python3; do command -v "$tool" >/dev/null; done
provider=${PROXY_NETWORK:-train-booking-public}
origin=${TRAIN_ORIGIN:?Set TRAIN_ORIGIN to the public HTTPS application origin}
[[ "$origin" =~ ^https://[A-Za-z0-9.-]+$ ]] || { echo 'Set TRAIN_ORIGIN to an HTTPS hostname without a path.' >&2; exit 1; }
[[ "$provider" =~ ^[A-Za-z0-9_.-]+$ ]] || { echo 'Invalid proxy network.' >&2; exit 1; }
export PROXY_NETWORK="$provider"

compose() {
  if command -v docker-compose >/dev/null; then docker-compose "$@"
  elif docker image inspect docker/compose:1.29.2 >/dev/null 2>&1; then
    docker run --rm --pull=never -e COMPOSE_API_VERSION=1.44 -e DOCKER_API_VERSION=1.44 \
      -e PROXY_NETWORK -v /var/run/docker.sock:/var/run/docker.sock -v "$PWD:$PWD" \
      -w "$PWD" docker/compose:1.29.2 "$@"
  else docker compose "$@"; fi
}

install -d -m 0700 .lab-runtime
docker network inspect "$provider" >/dev/null 2>&1 || docker network create "$provider" >/dev/null
compose config --quiet
current=$(docker ps -q --filter label=com.docker.compose.project=train-booking-synthetic-lab --filter label=com.docker.compose.service=booking)
if [[ -z "$current" || "${REBUILD_APP:-0}" == 1 ]]; then
  compose build booking
  compose stop booking
  compose rm -f booking
  compose up -d --no-deps booking
fi
if [[ "$provider" == train-booking-public ]]; then
  printf '%s {\n    reverse_proxy train-booking-app:3000\n}\n' "$origin" > .lab-runtime/Caddyfile
  if docker container inspect train-booking-https >/dev/null 2>&1; then
    docker start train-booking-https >/dev/null
    docker exec train-booking-https caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile
  else
    docker run -d --name train-booking-https --restart unless-stopped --network "$provider" \
      -p 80:80 -p 443:443 -v "$PWD/.lab-runtime/Caddyfile:/etc/caddy/Caddyfile:ro" \
      -v train-booking-caddy-data:/data caddy:2 >/dev/null
  fi
fi
curl -fsS --retry 12 --retry-delay 5 --retry-all-errors --max-time 10 "$origin/health" | jq -e '.status=="ok"'
if [[ "${APP_ONLY:-0}" == 1 ]]; then exit 0; fi

d=${DTCTL_BIN:-$(command -v dtctl || printf '%s/dynatrace/dtctl' "$HOME")}
ctx=${DTCTL_CONTEXT:-parcel-workflow}
dt() { "$d" --context "$ctx" "$@"; }
dt doctor
: "${SYNTHETIC_LOCATION_ID:?Set SYNTHETIC_LOCATION_ID for an enabled public or private browser and HTTP location}"
board_env=${ISSUE_BOARD_ENV:-$HOME/dynatrace/cli-project/issue-tracking/.env}
[[ -r "$board_env" ]] || { echo 'Set ISSUE_BOARD_ENV to the existing board .env path.' >&2; exit 1; }
board=$(sed -n 's/^PUBLIC_BASE_URL=//p' "$board_env")
[[ "$board" =~ ^https://[A-Za-z0-9.-]+$ ]] || { echo 'Invalid board origin.' >&2; exit 1; }
curl -fsS --max-time 10 "$board/api/issues" >/dev/null

vault_name=${ISSUE_BOARD_VAULT_NAME:-Parcel Issue Board webhook}
vault=$(dt exec api /platform/credential-vault/v1/entries -o json |
  jq -r --arg name "$vault_name" '[..|objects|select(.name?==$name)|.id][0] // empty')
if [[ -z "$vault" ]]; then
  vault=$(sed -n 's/^WEBHOOK_SECRET=//p' "$board_env" |
    jq -Rn --arg name "$vault_name" 'input as $password | {name:$name,type:"USERNAME_PASSWORD",scopes:["APP_ENGINE"],ownerAccessOnly:true,allowContextlessRequests:true,user:"dynatrace",password:$password}' |
    dt exec api /platform/credential-vault/v1/entries -X POST -d @- -o json | jq -er '.id')
fi
schema=builtin:dt-javascript-runtime.allowed-outbound-connections
setting=$(dt get settings --schema "$schema" -o json | jq -ec --arg schema "$schema" '[..|objects|select(.schemaId?==$schema and .objectId?)][0] // error("Missing outbound settings object")')
host=${board#https://}
if ! jq -e --arg host "$host" '.value.allowedOutboundConnections.hostList | index($host)' <<< "$setting" >/dev/null; then
  jq --arg host "$host" '{objectId,schemaId,scope,value:(.value | .allowedOutboundConnections.hostList += [$host])}' \
    <<< "$setting" > .lab-runtime/outbound.json
  dt apply -f .lab-runtime/outbound.json
fi

monitor_api=/platform/synthetic/v1/monitors
location=$(dt exec api "/platform/synthetic/v1/locations/$SYNTHETIC_LOCATION_ID" -o json)
jq -e '(.capabilities|index("BROWSER")) and (.capabilities|index("HTTP")) and .status=="ENABLED"' <<< "$location" >/dev/null
options=()
if [[ "${MONITORS_DISABLED:-0}" == 1 ]]; then options+=(--disabled); fi
if [[ "${BROWSER_BYPASS_CSP:-0}" == 1 ]]; then options+=(--bypass-csp); fi
python3 monitoring/build.py monitors --origin "$origin" --location "$SYNTHETIC_LOCATION_ID" \
  --scenario "${TRAIN_SCENARIO:-normal}" --out .lab-runtime "${options[@]}"
# Monitor lookups use each definition's documented external ID or exact name.
list=$(dt exec api "$monitor_api" -o json)
monitor_args=()
for kind in browser http; do
  file=".lab-runtime/$kind.json"
  ext=$(jq -er .externalId "$file")
  name=$(jq -er .name "$file")
  id=$(jq -r --arg ext "$ext" --arg name "$name" \
    '[.monitors[]? | select(.externalId?==$ext or .name?==$name) | (.id // .entityId // .monitorId)][0] // empty' <<< "$list")
  if [[ -n "$id" ]]; then
    dt exec api "$monitor_api/$id" -X PUT -d "@$file" -o json >/dev/null
  else
    id=$(dt exec api "$monitor_api" -X POST -d "@$file" -o json | jq -er '.id // .entityId // .monitorId')
  fi
  monitor_args+=(--monitor "$id")
  printf '%s monitor: %s\n' "$kind" "$id"
done

python3 monitoring/build.py workflow --monitor "${monitor_args[1]}" --monitor "${monitor_args[3]}" \
  --webhook "$board/webhooks/dynatrace" --vault "$vault" --out .lab-runtime/workflow.json
workflow_id=$(dt get workflows -o json | jq -r '[.[]|select(.title=="Train Booking Synthetic to Issue Board")|.id][0] // empty')
if [[ -n "$workflow_id" ]]; then
  jq --arg id "$workflow_id" '. + {id:$id}' .lab-runtime/workflow.json > .lab-runtime/workflow-update.json
  dt apply -f .lab-runtime/workflow-update.json
else
  dt create workflow -f .lab-runtime/workflow.json
  workflow_id=$(dt get workflows -o json | jq -er '[.[]|select(.title=="Train Booking Synthetic to Issue Board")|.id][0]')
fi
dt get workflow "$workflow_id" -o json | jq -e '.isDeployed and .trigger.eventTrigger.isActive' >/dev/null
if [[ "${RUN_SMOKE:-0}" == 1 ]]; then
  dt exec workflow "$workflow_id" --input '{"problem_id":"TRAIN-CLASSROOM-SMOKE"}' --timeout 75s --show-results
  curl -fsS "$board/api/issues" | jq -e 'any(.issues[]; .externalId=="TRAIN-CLASSROOM-SMOKE")' >/dev/null
fi
if [[ "${EXECUTE_MONITORS:-0}" == 1 ]]; then
  jq -n --arg browser "${monitor_args[1]}" --arg http "${monitor_args[3]}" \
    '{processingMode:"STANDARD",monitors:[{monitorId:$browser},{monitorId:$http}]}' > .lab-runtime/on-demand.json
  dt exec api /platform/synthetic/v1/executions/batch -X POST -d @.lab-runtime/on-demand.json -o json
fi
printf 'App: %s/\nWorkflow: %s\nBoard: %s/\n' "$origin" "$workflow_id" "$board"
