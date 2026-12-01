#!/bin/bash
# Loads extension libraries into the image's PostgreSQL server the way CREATE EXTENSION does (single-user mode on a
# scratch cluster, as root). A PGDG build made against a newer minor release installs fine yet can reference server
# symbols an older minor lacks ("undefined symbol: heap_datum_check"); only loading it shows that.
# scripts/build-postgres-bundle.sh --resolve runs it inside the official image of the bundle's base.
#   postgres-bundle-load-check.sh <major> <library>...
# Prints why each library failed and exits 1 when any did.
set -euo pipefail
major="$1"
shift
(($#)) || exit 0
bin="/usr/lib/postgresql/$major/bin"
scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT
chown postgres "$scratch"
su postgres -s /bin/sh -c "'$bin/initdb' -D '$scratch/data' -A trust >/dev/null"
failed=0
for library in "$@"; do
	status=0
	out="$(printf "LOAD '%s';\n" "$library" | su postgres -s /bin/sh -c "'$bin/postgres' --single -D '$scratch/data' postgres" 2>&1)" || status=$?
	if ((status)) || grep -qE '(ERROR|FATAL|PANIC): ' <<< "$out"; then
		echo "$library does not load into $("$bin/postgres" --version) (exit $status):" >&2
		grep -E '(ERROR|FATAL|PANIC): ' <<< "$out" | sed -E 's/.*(ERROR|FATAL|PANIC): +/  /' >&2 || true
		failed=1
	fi
done
exit "$failed"
