#!/usr/bin/env bash
# Stops ONE Jenkins build of lv-s3-main (default #3) through the API. Reads the admin password from the cluster Secret
# (never printed). Usage: jenkins-stop.sh <build-number>
set -u
N="${1:?build number}"
J="${JENKINS_URL:-http://127.0.0.1:18080}"
PW=$(kubectl -n ci get secret jenkins-admin -o jsonpath='{.data.admin-password}' | base64 -d)
JAR=$(mktemp); trap 'rm -f "$JAR"' EXIT
CRUMB=$(curl -s -m 30 -c "$JAR" -u "admin:$PW" "$J/crumbIssuer/api/json" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d["crumbRequestField"]+":"+d["crumb"])') || { echo "no crumb"; exit 2; }
curl -s -m 30 -b "$JAR" -u "admin:$PW" -H "$CRUMB" -X POST -o /dev/null -w "stop lv-s3-main #$N: HTTP %{http_code}\n" "$J/job/lv-s3-main/$N/stop"
for i in 1 2 3 4 5 6 7 8 9 10; do
  sleep 4
  R=$(curl -s -m 20 -u "admin:$PW" "$J/job/lv-s3-main/$N/api/json?tree=building,result")
  echo "$R" | python3 -c 'import json,sys; d=json.load(sys.stdin); print("building:",d["building"],"result:",d["result"])'
  echo "$R" | grep -q '"building":false' && break
done
