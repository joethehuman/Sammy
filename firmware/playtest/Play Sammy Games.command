#!/bin/sh
set -eu
cd "$(dirname "$0")"
cmake_bin=$(command -v cmake || true)
if [ -z "$cmake_bin" ] && [ -f build/CMakeCache.txt ]; then
    cmake_bin=$(sed -n 's/^CMAKE_COMMAND:INTERNAL=//p' build/CMakeCache.txt)
fi
if [ ! -x "$cmake_bin" ]; then
    echo "Install CMake to build the playtest, or open the compiled Sammy Games.app." >&2
    exit 1
fi
"$cmake_bin" -S . -B build -DCMAKE_BUILD_TYPE=Release "$@"
"$cmake_bin" --build build --config Release --parallel --target SammyGames
open "build/Sammy Games.app"
