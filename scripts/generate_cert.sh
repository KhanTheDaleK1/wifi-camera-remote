#!/bin/bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
CERTS_DIR="${CERTS_DIR:-$ROOT_DIR/certs}"
mkdir -p "$CERTS_DIR"
openssl req -nodes -new -x509 -newkey rsa:2048 -keyout "$CERTS_DIR/key.pem" -out "$CERTS_DIR/cert.pem" -days 3650 -subj "/C=US/ST=Studio/L=Studio/O=WiFiCameraRemote/OU=Studio/CN=localhost"
chmod 600 "$CERTS_DIR/key.pem" || true
echo "Certificates generated in $CERTS_DIR/"
