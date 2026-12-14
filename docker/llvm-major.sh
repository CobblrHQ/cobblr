#!/bin/sh
# Prints the LLVM major a Postgres server was built with, read from its own
# pg_config: CLANG=clang-NN, or failing that LLVM_CONFIG=.../llvmNN/... .
# db.Dockerfile installs clangNN + llvmNN-dev from it, so pgvector's JIT bitcode
# is made by the clang pgxs will call. Nothing found is an error, never a guess.
set -eu
pc=${1:-pg_config}
conf=$("$pc" --configure | tr ' ' '\n' | tr -d "'")
n=$(printf '%s\n' "$conf" | sed -n 's/^CLANG=.*clang-\([0-9][0-9]*\)$/\1/p' | head -n1)
[ -n "$n" ] || n=$(printf '%s\n' "$conf" | sed -n 's/^LLVM_CONFIG=.*llvm\([0-9][0-9]*\).*/\1/p' | head -n1)
if [ -z "$n" ]; then
  echo "llvm-major: $pc names no CLANG=clang-NN or LLVM_CONFIG=.../llvmNN; cannot pick a clang for pgvector" >&2
  exit 1
fi
echo "$n"
