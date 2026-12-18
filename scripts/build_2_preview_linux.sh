#!/usr/bin/env bash
set -euo pipefail

project_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
build_dir="$project_dir/build-linux-preview"
arch="$(uname -m)"
package_name="CrossTerm-2.0.0-preview.2-linux-$arch"
package_dir="$project_dir/dist/$package_name"
archive="$project_dir/dist/$package_name.tar.gz"

cmake -S "$project_dir" -B "$build_dir" -G Ninja -DCMAKE_BUILD_TYPE=Release
cmake --build "$build_dir" --parallel 4
for test in TerminalParserTest BackupTest KeyPermissionsTest SerialConnectionTest SseParserTest; do
    "$build_dir/$test"
done

mkdir -p "$package_dir/bin" "$package_dir/docs"
cp "$build_dir/CrossTerm" "$package_dir/bin/CrossTerm"
cp "$project_dir/LICENSE" "$package_dir/LICENSE"
cp "$project_dir/docs/TEST_BUILD.md" "$package_dir/README-TEST-BUILD.md"
cp "$project_dir/docs/IMPLEMENTATION_PLAN.md" "$package_dir/docs/IMPLEMENTATION_PLAN.md"
cp "$project_dir/docs/THIRD_PARTY_NOTICES.md" "$package_dir/docs/THIRD_PARTY_NOTICES.md"
cp "$project_dir/third_party/monocypher/LICENCE.md" "$package_dir/docs/Monocypher-LICENCE.md"
tar -czf "$archive" -C "$project_dir/dist" "$package_name"
sha256sum "$archive"
echo "Test build: $archive"
