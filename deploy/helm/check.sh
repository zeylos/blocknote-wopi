#!/bin/sh
# Lints the chart and checks the guards and the security settings of the render.
set -eu
chart="$(dirname "$0")/blocknote-wopi"
good="--set config.publicUrl=https://blocknote.example.org --set secret.existingSecret=blocknote-wopi-secrets"

helm lint "$chart" $good
helm lint "$chart" $good --set ingress.enabled=true --set 'config.wopiAllowedOrigins={https://drive.example.org}'

out="$(helm template t "$chart" $good)"
echo "$out" | grep -q 'seccompProfile:' || { echo "no seccompProfile"; exit 1; }
echo "$out" | grep -q 'type: RuntimeDefault' || { echo "seccompProfile is not RuntimeDefault"; exit 1; }
echo "$out" | grep -q 'automountServiceAccountToken: false' || { echo "the token is mounted"; exit 1; }
echo "$out" | grep -q 'secretName: blocknote-wopi-secrets' || { echo "wrong Secret name"; exit 1; }
echo "$out" | grep -q 'terminationGracePeriodSeconds: 315' || { echo "wrong terminationGracePeriodSeconds"; exit 1; }
echo "$out" | grep -q 'value: "150s"' || { echo "no shutdown timeout"; exit 1; }
echo "$out" | grep -q 'BLOCKNOTE_WOPI_UPLOAD_SLOT_WAIT' || { echo "no upload slot wait"; exit 1; }
echo "$out" | grep -q 'value: "45s"' || { echo "wrong upload slot wait"; exit 1; }
echo "$out" | grep -q 'BLOCKNOTE_WOPI_RESTORE_WINDOW' || { echo "no restore window"; exit 1; }
echo "$out" | grep -q 'value: "5s"' || { echo "wrong restore window"; exit 1; }
echo "$out" | grep -q 'BLOCKNOTE_WOPI_SESSION_SECRET_FILE' || { echo "no session secret file"; exit 1; }
if echo "$out" | grep -q 'BLOCKNOTE_WOPI_SESSION_SECRET$'; then echo "a pod can start with a random session secret"; exit 1; fi
if echo "$out" | grep -q 'checksum/secret'; then echo "checksum without a chart Secret"; exit 1; fi

waited="$(helm template t "$chart" $good --set config.uploadSlotWaitSeconds=90)"
echo "$waited" | grep -q 'value: "90s"' || { echo "the upload slot wait value is not used"; exit 1; }

managed="$(helm template t "$chart" --set config.publicUrl=https://blocknote.example.org \
  --set secret.create=true --set secret.proofKeyPem=pem --set secret.sessionSecret=0123456789abcdef0123456789abcdef)"
echo "$managed" | grep -q 'checksum/secret:' || { echo "no checksum annotation"; exit 1; }

echo "$out" | grep -q 'type: Recreate' || { echo "one replica does not keep Recreate"; exit 1; }
if echo "$out" | grep -q 'BLOCKNOTE_WOPI_DNS_PEERS'; then echo "peers are on with the default values"; exit 1; fi

multi="$(helm template t "$chart" $good --set replicaCount=3 --set peerDiscovery.enabled=true)"
echo "$multi" | grep -q 'replicas: 3' || { echo "wrong replica count"; exit 1; }
echo "$multi" | grep -q 'type: RollingUpdate' || { echo "several replicas need RollingUpdate"; exit 1; }
echo "$multi" | grep -q 'maxUnavailable: 0' || { echo "no maxUnavailable 0"; exit 1; }
echo "$multi" | grep -q 'maxSurge: 1' || { echo "no maxSurge 1"; exit 1; }
if echo "$multi" | grep -q 'type: Recreate'; then echo "several replicas must not use Recreate"; exit 1; fi
echo "$multi" | grep -q 'BLOCKNOTE_WOPI_DNS_PEERS' || { echo "no DNS peers variable"; exit 1; }
echo "$multi" | grep -q 'BLOCKNOTE_WOPI_PEER_SELF' || { echo "no peer self variable"; exit 1; }
echo "$multi" | grep -q 'clusterIP: None' || { echo "no headless Service"; exit 1; }
echo "$multi" | grep -q 'BLOCKNOTE_WOPI_SESSION_SECRET_FILE' || { echo "no shared session secret file"; exit 1; }
helm lint "$chart" $good --set replicaCount=3 --set peerDiscovery.enabled=true

expect_fail() {
	msg="$1"
	shift
	if err="$(helm template t "$chart" "$@" 2>&1)"; then
		echo "the render must fail: $msg"
		exit 1
	fi
	echo "$err" | grep -q "$msg" || { echo "wrong error for: $msg"; echo "$err"; exit 1; }
}
expect_fail "config.publicUrl is required" --set secret.existingSecret=blocknote-wopi-secrets
expect_fail "Set secret.existingSecret" --set config.publicUrl=https://blocknote.example.org
expect_fail "secret.sessionSecret is required" --set config.publicUrl=https://blocknote.example.org \
	--set secret.create=true --set secret.proofKeyPem=pem
expect_fail "secret.sessionSecret must have 32 characters" --set config.publicUrl=https://blocknote.example.org \
	--set secret.create=true --set secret.proofKeyPem=pem --set secret.sessionSecret=short
expect_fail "replicaCount above 1 needs peerDiscovery.enabled=true" --set config.publicUrl=https://blocknote.example.org \
	--set secret.existingSecret=blocknote-wopi-secrets --set replicaCount=2
echo "chart checks passed"
