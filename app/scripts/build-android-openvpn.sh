#!/bin/sh
# Builds OpenVPN for Android (TARGET_ANDROID: the app's VpnService opens the
# tun device and protects sockets, over the management interface), statically
# linked with the OpenSSL that build-android-ssh.sh builds, and puts it into
# the APK's native-library folder as libopenvpn.so (the only place Android
# lets an app execute files from).
#
#   scripts/build-android-openvpn.sh [arm64-v8a|x86_64 ...]   (default: both)
#
# Needs: NDK_HOME (r26+), OpenSSL already built by build-android-ssh.sh, and
# in $WORK/src the release tarball with its signature, checked against the
# OpenVPN security-list key (F554 A368 7412 CFFE BDEF E0A3 12F5 F7B4 2F2B 01E7):
#   openvpn-2.7.10.tar.gz  openvpn-2.7.10.tar.gz.asc
set -eu
OPENVPN=openvpn-2.7.10
API=26
HERE=$(cd "$(dirname "$0")/.." && pwd)
WORK=${WORK:-$HERE/../../crossterm-android-build}
JNI=$HERE/src-tauri/gen/android/app/src/main/jniLibs
: "${NDK_HOME:?set NDK_HOME to the Android NDK}"
TC=$NDK_HOME/toolchains/llvm/prebuilt/linux-x86_64/bin
[ $# -gt 0 ] || set -- arm64-v8a x86_64

for ABI in "$@"; do
  case $ABI in
    arm64-v8a) TRIPLE=aarch64-linux-android ;;
    x86_64) TRIPLE=x86_64-linux-android ;;
    *) echo "unknown ABI $ABI"; exit 2 ;;
  esac
  B=$WORK/$ABI
  P=$B/prefix
  [ -f "$P/lib/libcrypto.a" ] || { echo "$ABI: build OpenSSL first (scripts/build-android-ssh.sh $ABI)"; exit 1; }
  export PATH="$TC:$PATH"
  export CC="$TC/$TRIPLE$API-clang" AR="$TC/llvm-ar" RANLIB="$TC/llvm-ranlib" STRIP="$TC/llvm-strip"

  rm -rf "$B/$OPENVPN"
  tar -xzf "$WORK/src/$OPENVPN.tar.gz" -C "$B"
  (cd "$B/$OPENVPN" &&
    # Configured as Linux; libcap-ng (dropping root) and DCO (kernel module)
    # do not apply to an app, and the tun device comes from the VpnService.
    ./configure --host="$TRIPLE" --disable-dco --disable-lzo --disable-lz4 --disable-plugins \
      --disable-unit-tests --disable-port-share --enable-small=no \
      OPENSSL_CFLAGS="-I$P/include" OPENSSL_LIBS="$P/lib/libssl.a $P/lib/libcrypto.a" \
      LIBCAPNG_CFLAGS=" " LIBCAPNG_LIBS=" " >"$B/openvpn-configure.log" 2>&1 &&
    # TARGET_ANDROID replaces TARGET_LINUX (the two exclude each other).
    sed -i -e 's/^#define HAVE_LIBCAPNG 1/\/* no libcap-ng *\//' \
      -e 's/^#define TARGET_LINUX 1/\/* TARGET_ANDROID instead *\//' \
      -e 's/^#define ENABLE_SITNL 1/\/* no netlink: the VpnService sets routes *\//' config.h &&
    printf '\n#define TARGET_ANDROID 1\n' >>config.h &&
    make -j"$(nproc)" -C src/compat >"$B/openvpn-make.log" 2>&1 &&
    make -j"$(nproc)" -C src/openvpn openvpn LDFLAGS="-static-libstdc++" >>"$B/openvpn-make.log" 2>&1)

  mkdir -p "$JNI/$ABI"
  "$STRIP" -o "$JNI/$ABI/libopenvpn.so" "$B/$OPENVPN/src/openvpn/openvpn"
  echo "$ABI: $(ls -la "$JNI/$ABI/libopenvpn.so" | awk '{print $5, $9}')"
done
