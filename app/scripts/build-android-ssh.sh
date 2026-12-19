#!/bin/sh
# Builds the OpenSSH client (ssh, ssh-keygen) for Android, statically linked
# with OpenSSL, and puts it into the APK's native-library folder as
# libssh.so / libssh_keygen.so (the only place Android lets an app execute
# files from). The app finds them there at run time.
#
#   scripts/build-android-ssh.sh [arm64-v8a|x86_64 ...]   (default: both)
#
# Needs: NDK_HOME (r26+), the verified source tarballs in $WORK/src:
#   openssl-3.5.10.tar.gz  (sha256 from the OpenSSL release page)
#   openssh-10.6p2.tar.gz  (signature checked against the OpenSSH release key)
set -eu
OPENSSL=openssl-3.5.10
OPENSSH=openssh-10.6p2
API=26
HERE=$(cd "$(dirname "$0")/.." && pwd)
WORK=${WORK:-$HERE/../../crossterm-android-build}
JNI=$HERE/src-tauri/gen/android/app/src/main/jniLibs
: "${NDK_HOME:?set NDK_HOME to the Android NDK}"
TC=$NDK_HOME/toolchains/llvm/prebuilt/linux-x86_64/bin
[ $# -gt 0 ] || set -- arm64-v8a x86_64

for ABI in "$@"; do
  case $ABI in
    arm64-v8a) TRIPLE=aarch64-linux-android; SSLT=android-arm64 ;;
    x86_64) TRIPLE=x86_64-linux-android; SSLT=android-x86_64 ;;
    *) echo "unknown ABI $ABI"; exit 2 ;;
  esac
  B=$WORK/$ABI
  P=$B/prefix
  mkdir -p "$B"
  export PATH="$TC:$PATH" ANDROID_NDK_ROOT="$NDK_HOME"
  export CC="$TC/$TRIPLE$API-clang" AR="$TC/llvm-ar" RANLIB="$TC/llvm-ranlib" STRIP="$TC/llvm-strip"

  if [ ! -f "$P/lib/libcrypto.a" ]; then
    rm -rf "$B/$OPENSSL"
    tar -xzf "$WORK/src/$OPENSSL.tar.gz" -C "$B"
    (cd "$B/$OPENSSL" &&
      CC=clang ./Configure "$SSLT" no-shared no-tests no-apps no-docs no-engine no-module \
        --prefix="$P" --libdir=lib >/dev/null &&
      make -j"$(nproc)" build_libs >/dev/null &&
      make install_dev >/dev/null)
  fi

  rm -rf "$B/$OPENSSH"
  tar -xzf "$WORK/src/$OPENSSH.tar.gz" -C "$B"
  # Android forbids hard links for apps; the ControlMaster socket falls back to rename.
  patch -s -d "$B/$OPENSSH" -p1 <"$HERE/scripts/android-ssh/mux-link-rename.patch"
  # bionic's bzero is a function-like macro, so its address must be taken
  # through the inline function behind it.
  sed -i 's/= bzero;/= __bionic_bzero;/' "$B/$OPENSSH/openbsd-compat/explicit_bzero.c"
  # No BIND resolver API in bionic: SSHFP lookups (VerifyHostKeyDNS, off by
  # default) report "no records"; known_hosts checking is unchanged.
  cat >"$B/$OPENSSH/openbsd-compat/getrrsetbyname.c" <<'EOC'
#include "includes.h"
#if !defined(HAVE_GETRRSETBYNAME) && !defined(HAVE_LDNS)
#include "getrrsetbyname.h"
int getrrsetbyname(const char *h, unsigned int c, unsigned int t, unsigned int f, struct rrsetinfo **r)
{ (void)h; (void)c; (void)t; (void)f; *r = NULL; return ERRSET_FAIL; }
void freerrset(struct rrsetinfo *r) { (void)r; }
#endif
EOC
  (cd "$B/$OPENSSH" &&
    # Bionic has no crypt/getpass quirks that matter to the client; the server
    # parts are not built. No zlib (Compression is off by default anyway).
    ./configure --host="$TRIPLE" --with-ssl-dir="$P" --without-zlib --disable-strip \
      --without-pam --without-selinux --without-kerberos5 --without-libedit --without-security-key-builtin \
      --with-privsep-path=/nonexistent --sysconfdir=/nonexistent --disable-lastlog --disable-utmp --disable-utmpx \
      --disable-wtmp --disable-wtmpx --without-hardening \
      CPPFLAGS="-DHAVE_ATTRIBUTE__SENTINEL__=1 -DHAVE_BZERO=1" >"$B/configure.log" 2>&1 &&
    make -j"$(nproc)" ssh ssh-keygen >"$B/make.log" 2>&1)

  mkdir -p "$JNI/$ABI"
  "$STRIP" -o "$JNI/$ABI/libssh.so" "$B/$OPENSSH/ssh"
  "$STRIP" -o "$JNI/$ABI/libssh_keygen.so" "$B/$OPENSSH/ssh-keygen"
  echo "$ABI: $(ls -la "$JNI/$ABI" | tail -n +2 | awk '{print $5, $9}' | tr '\n' ' ')"
done
