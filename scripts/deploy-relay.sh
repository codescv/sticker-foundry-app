#!/usr/bin/env bash
# Build and deploy the Sticker Foundry relay to Cloud Run (API + WSS + GCS V4 signed media).
#
# Required env:
#   GCP_PROJECT_ID       target GCP project ID
# Optional env:
#   GCP_REGION           default asia-east1
#   MEDIA_BUCKET         default sticker-foundry-media-<PROJECT_NUMBER>
#   SERVICE_NAME         default sticker-foundry-relay
#   SERVICE_ACCOUNT      default sticker-foundry-relay@${GCP_PROJECT_ID}.iam.gserviceaccount.com
#   AR_REPO              Artifact Registry docker repo, default sticker-foundry
#   IMAGE_TAG            default: git short sha (+ -dirty)
#   EXTRA_CORS_ORIGINS   extra origins for relay & GCS bucket CORS policy (comma-separated)
#   DEVICE_TOKEN_TTL_S   device token lifetime in seconds (default 7776000 = 90d)
#
# Flags:
#   --bootstrap          create (idempotently) the GCS bucket (7-day lifecycle), service account,
#                        IAM bindings, Artifact Registry repo, and Secret Manager secrets
#   --local-build        build with local docker instead of Cloud Build
#
# Secrets are only ever referenced via --set-secrets; nothing secret is stored in this repo.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=scripts/dev-env.sh
. "$ROOT/scripts/dev-env.sh"

BOOTSTRAP=0
LOCAL_BUILD=0
for arg in "$@"; do
  case "$arg" in
    --bootstrap) BOOTSTRAP=1 ;;
    --local-build) LOCAL_BUILD=1 ;;
    -h|--help) sed -n '2,21p' "$0"; exit 0 ;;
    *) echo "unknown flag: $arg" >&2; exit 2 ;;
  esac
done

: "${GCP_PROJECT_ID:?set GCP_PROJECT_ID}"
REGION="${GCP_REGION:-asia-east1}"
SERVICE_NAME="${SERVICE_NAME:-sticker-foundry-relay}"
SERVICE_ACCOUNT="${SERVICE_ACCOUNT:-sticker-foundry-relay@${GCP_PROJECT_ID}.iam.gserviceaccount.com}"
AR_REPO="${AR_REPO:-sticker-foundry}"
ENGINE_SECRET="sticker-foundry-relay-engine-token"
HMAC_SECRET="sticker-foundry-device-hmac"

command -v gcloud >/dev/null || { echo "gcloud CLI not found" >&2; exit 1; }
PROJECT_NUMBER="$(gcloud projects describe "$GCP_PROJECT_ID" --format='value(projectNumber)')"
MEDIA_BUCKET="${MEDIA_BUCKET:-sticker-foundry-media-${PROJECT_NUMBER}}"

if [[ -z "${IMAGE_TAG:-}" ]]; then
  IMAGE_TAG="$(git -C "$ROOT" rev-parse --short HEAD 2>/dev/null || date +%Y%m%d%H%M%S)"
  if [[ -n "$(git -C "$ROOT" status --porcelain 2>/dev/null)" ]]; then IMAGE_TAG="${IMAGE_TAG}-dirty"; fi
fi
IMAGE="${REGION}-docker.pkg.dev/${GCP_PROJECT_ID}/${AR_REPO}/${SERVICE_NAME}:${IMAGE_TAG}"

g() { gcloud --project="${GCLOUD_PROJECT:-$GCP_PROJECT_ID}" "$@"; }

random_secret() {
  # 64 random bytes, base64url, no newline. Never echoed to the terminal.
  head -c 64 /dev/urandom | base64 | tr -d '\n=' | tr '+/' '-_'
}

if [[ "$BOOTSTRAP" == 1 ]]; then
  echo "==> bootstrap: enabling GCP APIs"
  g services enable run.googleapis.com artifactregistry.googleapis.com cloudbuild.googleapis.com \
    secretmanager.googleapis.com iamcredentials.googleapis.com storage.googleapis.com >/dev/null

  echo "==> bootstrap: Artifact Registry repo ${AR_REPO}"
  g artifacts repositories describe "$AR_REPO" --location="$REGION" >/dev/null 2>&1 \
    || g artifacts repositories create "$AR_REPO" --repository-format=docker --location="$REGION" >/dev/null

  echo "==> bootstrap: service account ${SERVICE_ACCOUNT}"
  g iam service-accounts describe "$SERVICE_ACCOUNT" >/dev/null 2>&1 \
    || g iam service-accounts create "${SERVICE_ACCOUNT%%@*}" --display-name="Sticker Foundry relay" >/dev/null
  # Self-signing GCS V4 URLs without exporting a key file.
  g iam service-accounts add-iam-policy-binding "$SERVICE_ACCOUNT" \
    --member="serviceAccount:${SERVICE_ACCOUNT}" --role=roles/iam.serviceAccountTokenCreator >/dev/null

  echo "==> bootstrap: bucket gs://${MEDIA_BUCKET} (uniform access, no public read, 7-day lifecycle)"
  if ! g storage buckets describe "gs://${MEDIA_BUCKET}" >/dev/null 2>&1; then
    g storage buckets create "gs://${MEDIA_BUCKET}" --location="$REGION" --uniform-bucket-level-access \
      --public-access-prevention >/dev/null
  fi
  LIFECYCLE="$(mktemp)"
  trap 'rm -f "$LIFECYCLE"' EXIT
  printf '%s' '{"rule":[{"action":{"type":"Delete"},"condition":{"age":7}}]}' >"$LIFECYCLE"
  g storage buckets update "gs://${MEDIA_BUCKET}" --lifecycle-file="$LIFECYCLE" >/dev/null
  g storage buckets add-iam-policy-binding "gs://${MEDIA_BUCKET}" \
    --member="serviceAccount:${SERVICE_ACCOUNT}" --role=roles/storage.objectAdmin >/dev/null

  for s in "$ENGINE_SECRET" "$HMAC_SECRET"; do
    if ! g secrets describe "$s" >/dev/null 2>&1; then
      echo "==> bootstrap: secret ${s} (random value, not printed)"
      random_secret | g secrets create "$s" --replication-policy=automatic --data-file=- >/dev/null
    fi
    g secrets add-iam-policy-binding "$s" --member="serviceAccount:${SERVICE_ACCOUNT}" \
      --role=roles/secretmanager.secretAccessor >/dev/null
  done
  echo "    engine token: fetch it on the bridge host with:"
  echo "    gcloud secrets versions access latest --secret=${ENGINE_SECRET} --project=${GCP_PROJECT_ID}"
fi

echo "==> build ${IMAGE}"
if [[ "$LOCAL_BUILD" == 1 ]]; then
  docker build -f "$ROOT/apps/relay/Dockerfile" -t "$IMAGE" "$ROOT"
  gcloud auth configure-docker "${REGION}-docker.pkg.dev" --quiet >/dev/null
  docker push "$IMAGE"
else
  CB="$(mktemp)"
  cat >"$CB" <<EOF
steps:
  - name: gcr.io/cloud-builders/docker
    env: ["DOCKER_BUILDKIT=1"]
    args: ["build", "-f", "apps/relay/Dockerfile", "-t", "${IMAGE}", "."]
images: ["${IMAGE}"]
EOF
  g builds submit "$ROOT" --config="$CB" --region="$REGION"
  rm -f "$CB"
fi

ENV_VARS="MEDIA_BUCKET=${MEDIA_BUCKET}"
if [[ -n "${EXTRA_CORS_ORIGINS:-}" ]]; then
  ENV_VARS="${ENV_VARS};CORS_ORIGINS=${EXTRA_CORS_ORIGINS}"
fi
if [[ -n "${DEVICE_TOKEN_TTL_S:-}" ]]; then
  ENV_VARS="${ENV_VARS};DEVICE_TOKEN_TTL_S=${DEVICE_TOKEN_TTL_S}"
fi

echo "==> deploy ${SERVICE_NAME} (${REGION})"
g run deploy "$SERVICE_NAME" \
  --image="$IMAGE" \
  --region="$REGION" \
  --service-account="$SERVICE_ACCOUNT" \
  --min-instances=1 --max-instances=1 \
  --concurrency=250 --timeout=3600 \
  --cpu=1 --memory=512Mi --no-cpu-throttling \
  --ingress=all --allow-unauthenticated \
  --set-secrets="ENGINE_TOKEN=${ENGINE_SECRET}:latest,DEVICE_HMAC_KEY=${HMAC_SECRET}:latest" \
  --set-env-vars="^;^${ENV_VARS}"

URL="$(g run services describe "$SERVICE_NAME" --region="$REGION" --format='value(status.url)')"

# Cloud Run serves the same service under two hostnames: the deterministic
# <service>-<project-number>.<region>.run.app form and the hashed status.url form.
# Configure GCS bucket CORS for both + native WebView origins + EXTRA_CORS_ORIGINS.
DETERMINISTIC_URL="https://${SERVICE_NAME}-${PROJECT_NUMBER}.${REGION}.run.app"
echo "==> configuring GCS bucket CORS for ${DETERMINISTIC_URL} + ${URL} + native WebViews"
cors_list=("$DETERMINISTIC_URL" "$URL" "https://localhost" "capacitor://localhost")
if [[ -n "${EXTRA_CORS_ORIGINS:-}" ]]; then
  IFS=',' read -ra extra <<<"$EXTRA_CORS_ORIGINS"
  for o in "${extra[@]}"; do
    o="${o#"${o%%[![:space:]]*}"}"
    o="${o%"${o##*[![:space:]]}"}"
    if [[ -n "$o" ]]; then cors_list+=("$o"); fi
  done
fi

ORIGINS=""
for o in "${cors_list[@]}"; do
  if [[ -z "$o" || ",${ORIGINS}," == *",\"${o}\","* ]]; then continue; fi
  ORIGINS="${ORIGINS:+${ORIGINS},}\"${o}\""
done

CORS="$(mktemp)"
printf '[{"origin":[%s],"method":["GET","HEAD","PUT"],"responseHeader":["Content-Type","Content-Length","x-goog-content-length-range"],"maxAgeSeconds":3600}]' "$ORIGINS" >"$CORS"
g storage buckets update "gs://${MEDIA_BUCKET}" --cors-file="$CORS" >/dev/null
rm -f "$CORS"

echo "==> done: ${URL}"
echo "    bridge RELAY_URL: ${URL/https:/wss:}/engine"
