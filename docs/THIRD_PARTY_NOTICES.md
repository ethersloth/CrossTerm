# Third-party components in the preview

This inventory covers the code linked or packaged by the preview build. It is not a final distribution review.

| Component | Where used | License source |
|---|---|---|
| Qt Core, GUI, Widgets, Network; D-Bus on Linux | Dynamic runtime libraries | [Qt 6.8 licensing](https://doc.qt.io/qt-6.8/licensing.html) and module pages. These modules document LGPL-3.0 and GPL-2.0 options; verify the exact binary distribution terms before release. |
| Monocypher 4.0.3 | Statically linked encrypted backup code | `third_party/monocypher/LICENCE.md` (BSD-2-Clause or CC0-1.0) |
| lrzsz | Built `rz`/`sz` helpers in Windows package | `third_party/lrzsz/COPYING` (GPL-2.0) |
| OpenSSH client | External system executable; not bundled here | License supplied by the user's OS / OpenSSH installation |
| rzsz-main | Reference source present but not linked into the preview | `third_party/rzsz-main/LICENSE` (Apache-2.0) |

The preview splash is the original project handoff asset. The phosphor icon file is a design concept and is not used as the executable icon yet. The legacy application icon remains in use.

For distribution beyond test builds, verify the license of the actual Qt binaries and their transitive components, provide corresponding source and notices required by the selected terms, review the Windows runtime bundle, and confirm rights to the supplied art. Do not change the repository's GPL-2.0 terms without the owner.
