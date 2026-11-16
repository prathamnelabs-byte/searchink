#!/usr/bin/env bash
# Create a local certificate authority and issue the API a certificate from it,
# then trust that authority for the current Windows user.
#
# Why: a self-signed leaf certificate encrypts the wire but is trusted by nothing,
# so every client has to disable verification with -k. That habit is worse than no
# TLS, because it also hides a genuine MITM. A local CA that the machine trusts
# gives real verification on this machine and on anything you import the CA into.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TLS_DIR="$REPO/.data/tls"
mkdir -p "$TLS_DIR"
cd "$TLS_DIR"

if [[ -f ca.pem && -f cert.pem && -f key.pem ]]; then
  echo "certificates already present in $TLS_DIR (delete them to reissue)"
else
  echo "1/3 creating the local authority"
  openssl req -x509 -newkey rsa:2048 -nodes \
    -keyout ca-key.pem -out ca.pem -days 3650 \
    -subj "/CN=SearchInk Local CA/O=SearchInk" \
    -addext "basicConstraints=critical,CA:TRUE" \
    -addext "keyUsage=critical,keyCertSign,cRLSign" 2>/dev/null

  echo "2/3 issuing the server certificate"
  openssl req -newkey rsa:2048 -nodes -keyout key.pem -out leaf.csr \
    -subj "/CN=searchink.local/O=SearchInk" 2>/dev/null

  cat > san.cnf <<'EOF'
basicConstraints=CA:FALSE
keyUsage=critical,digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=DNS:localhost,DNS:searchink.local,IP:127.0.0.1
EOF

  openssl x509 -req -in leaf.csr -CA ca.pem -CAkey ca-key.pem -CAcreateserial \
    -out cert.pem -days 825 -extfile san.cnf 2>/dev/null
  rm -f leaf.csr san.cnf ca.srl
fi

echo "3/3 trusting the authority for this Windows user"
CA_WIN="$(cygpath -w "$TLS_DIR/ca.pem" 2>/dev/null || echo "$TLS_DIR/ca.pem")"
if certutil -user -addstore Root "$CA_WIN" >/dev/null 2>&1; then
  echo "   trusted (Current User \\ Trusted Root)"
else
  echo "   could not add to the store — run: certutil -user -addstore Root \"$CA_WIN\""
fi

echo
echo "issued:"
openssl x509 -in cert.pem -noout -subject -issuer -dates | sed 's/^/  /'
openssl x509 -in cert.pem -noout -ext subjectAltName | tail -1 | sed 's/^/  /'
