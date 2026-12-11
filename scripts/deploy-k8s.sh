#!/usr/bin/env bash
#
# Deploy Lead Marketing to the k3s cluster (same server and pattern as bclaude).
#
#   ./scripts/deploy-k8s.sh             build, push, apply, wait for rollout
#   ./scripts/deploy-k8s.sh --validate  server-side dry-run of the manifests, changes nothing
#   ./scripts/deploy-k8s.sh --status    what runs now
#
# Secrets come from the local .env (same admin code, encryption key and MCP token), so
# the panel keeps working with keys encrypted locally and Claude's MCP token stays valid.
set -euo pipefail

readonly SSH_HOST="square-office@157.180.46.100"
readonly SSH_KEY="${HOME}/.ssh/square-office-staging"
# Own tunnel port: 5000 on this box is often a tunnel to ANOTHER server's registry.
readonly LOCAL_PORT=5017
readonly NAMESPACE="lead-marketing"
readonly DOMAIN="em.square.al"
readonly ROOT="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/.." && pwd)"
# Changes every deploy: an unchanged tag means no rollout and the old build keeps serving.
readonly TAG="$(date -u +%Y%m%d%H%M%S)-$(git -C "$ROOT" rev-parse --short=8 HEAD 2>/dev/null || echo nogit)"
readonly IMAGE_PATH="lead-marketing/lead-marketing:${TAG}"

log() { echo "== $*"; }
die() { echo "!! $*" >&2; exit 1; }
remote() { ssh -o ConnectTimeout=20 -o ControlMaster=no -i "$SSH_KEY" "$SSH_HOST" "$@"; }

render() { for f in "$ROOT"/k8s/*.yaml; do echo "---"; sed "s|__TAG__|${TAG}|g" "$f"; done; }

case "${1:-deploy}" in
  --status) remote "sudo kubectl -n ${NAMESPACE} get deploy,pod,ingress,certificate -o wide"; exit 0 ;;
  --validate) render | remote "sudo kubectl apply --dry-run=server -f -"; exit 0 ;;
  deploy) ;;
  *) die "argument i panjohur: $1" ;;
esac

set -a; . "$ROOT/.env"; set +a
for k in PANEL_ADMIN_CODE PANEL_ENCRYPTION_KEY PANEL_MCP_TOKEN; do [[ -n "${!k:-}" ]] || die "$k mungon te .env"; done

log "Ndertimi i imazhit ${TAG}"
docker build -q -t "lead-marketing:${TAG}" "$ROOT"

log "Tuneli i regjistrit (localhost:${LOCAL_PORT} -> server:5000)"
ssh -f -N -o ExitOnForwardFailure=yes -o ControlMaster=no -o ServerAliveInterval=15 -L "${LOCAL_PORT}:127.0.0.1:5000" -i "$SSH_KEY" "$SSH_HOST"
tunnel_pid="$(pgrep -f "ssh -f -N .*-L ${LOCAL_PORT}:127\.0\.0\.1:5000" | head -1 || true)"
trap '[[ -n "${tunnel_pid:-}" ]] && kill "$tunnel_pid" 2>/dev/null || true' EXIT
for _ in {1..10}; do curl -sf --max-time 3 "http://localhost:${LOCAL_PORT}/v2/" >/dev/null && break; sleep 1; done
curl -sf --max-time 3 "http://localhost:${LOCAL_PORT}/v2/" >/dev/null || die "regjistri nuk u arrit"

docker tag "lead-marketing:${TAG}" "localhost:${LOCAL_PORT}/${IMAGE_PATH}"
docker push -q "localhost:${LOCAL_PORT}/${IMAGE_PATH}"
docker rmi -f "localhost:${LOCAL_PORT}/${IMAGE_PATH}" >/dev/null

log "Namespace + sekreti"
remote "sudo kubectl get ns ${NAMESPACE} >/dev/null 2>&1 || sudo kubectl create ns ${NAMESPACE}" >/dev/null
remote "sudo kubectl -n ${NAMESPACE} create secret generic lead-marketing-env \
  --from-literal=PORT=4180 --from-literal=HOST=0.0.0.0 --from-literal=PANEL_DATA_DIR=/data/db \
  --from-literal=COOKIE_SECURE=1 --from-literal=TRUST_PROXY=1 --from-literal=SYNC_INTERVAL_MIN=10 \
  --from-literal=PANEL_ADMIN_CODE='${PANEL_ADMIN_CODE}' --from-literal=PANEL_ENCRYPTION_KEY='${PANEL_ENCRYPTION_KEY}' \
  --from-literal=PANEL_MCP_TOKEN='${PANEL_MCP_TOKEN}' --dry-run=client -o yaml | sudo kubectl apply -f -" >/dev/null

log "Manifestet"
render | remote "sudo kubectl apply -f -"
remote "sudo kubectl -n ${NAMESPACE} rollout status deploy/lead-marketing --timeout=300s"
log "Imazhi qe xhiron: $(remote "sudo kubectl -n ${NAMESPACE} get deploy/lead-marketing -o jsonpath='{.spec.template.spec.containers[0].image}'")"
remote "sudo kubectl -n ${NAMESPACE} exec deploy/lead-marketing -- node -e \"fetch('http://127.0.0.1:4180/healthz').then(r=>r.text()).then(console.log)\""
code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "https://${DOMAIN}/healthz" || true)"
log "https://${DOMAIN}/healthz -> ${code:-000} (000 = DNS ose sertifikata ende jo gati)"
