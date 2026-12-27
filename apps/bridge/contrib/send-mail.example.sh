#!/usr/bin/env sh
# Generic, vendor-neutral mail wrapper implementing the Sticker Foundry Bridge 4-flag contract:
#   --to=<recipient>
#   --subject=<subject>
#   --body-file=<path-to-utf8-markdown>
#   --attachment=<optional-path-to-image>
#
# Copy outside the repository (e.g. ~/.local/bin/sf-send-mail), chmod 0700, and point EMAIL_CMD to it.
# Uses standard `msmtp` or `sendmail` with MIME multipart when an attachment is supplied.
set -eu

TO=""
SUBJECT=""
BODY_FILE=""
ATTACHMENT=""

for arg in "$@"; do
  case "$arg" in
    --to=*) TO="${arg#--to=}" ;;
    --subject=*) SUBJECT="${arg#--subject=}" ;;
    --body-file=*) BODY_FILE="${arg#--body-file=}" ;;
    --attachment=*) ATTACHMENT="${arg#--attachment=}" ;;
    *)
      echo "unknown argument: $arg" >&2
      exit 2
      ;;
  esac
done

if [ -z "$TO" ] || [ -z "$SUBJECT" ] || [ -z "$BODY_FILE" ]; then
  echo "usage: $0 --to=<addr> --subject=<subj> --body-file=<file> [--attachment=<file>]" >&2
  exit 2
fi

if [ ! -f "$BODY_FILE" ]; then
  echo "body file not found: $BODY_FILE" >&2
  exit 2
fi

MAILER=""
if command -v msmtp >/dev/null 2>&1; then
  MAILER="msmtp -t"
elif command -v sendmail >/dev/null 2>&1; then
  MAILER="sendmail -t -oi"
else
  echo "neither msmtp nor sendmail found on PATH" >&2
  exit 127
fi

if [ -n "$ATTACHMENT" ] && [ -f "$ATTACHMENT" ]; then
  BOUNDARY="sf_boundary_$(date +%s)_$$"
  ATT_NAME="$(basename "$ATTACHMENT")"
  {
    printf 'To: %s\n' "$TO"
    printf 'Subject: %s\n' "$SUBJECT"
    printf 'MIME-Version: 1.0\n'
    printf 'Content-Type: multipart/mixed; boundary="%s"\n\n' "$BOUNDARY"
    printf -- '--%s\n' "$BOUNDARY"
    printf 'Content-Type: text/plain; charset=UTF-8\n'
    printf 'Content-Transfer-Encoding: 8bit\n\n'
    cat "$BODY_FILE"
    printf '\n--%s\n' "$BOUNDARY"
    printf 'Content-Type: application/octet-stream; name="%s"\n' "$ATT_NAME"
    printf 'Content-Transfer-Encoding: base64\n'
    printf 'Content-Disposition: attachment; filename="%s"\n\n' "$ATT_NAME"
    base64 "$ATTACHMENT"
    printf '\n--%s--\n' "$BOUNDARY"
  } | $MAILER
else
  {
    printf 'To: %s\n' "$TO"
    printf 'Subject: %s\n' "$SUBJECT"
    printf 'MIME-Version: 1.0\n'
    printf 'Content-Type: text/plain; charset=UTF-8\n\n'
    cat "$BODY_FILE"
  } | $MAILER
fi
