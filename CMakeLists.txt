cmake_minimum_required(VERSION 3.21)
project(CrossTerm VERSION 2.0.0 LANGUAGES CXX C)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)
set(CMAKE_AUTOMOC ON)
set(CMAKE_AUTOUIC ON)
set(CMAKE_AUTORCC ON)

find_package(Qt6 6.4 REQUIRED COMPONENTS Core Gui Widgets Network)
if(UNIX AND NOT APPLE)
    # Secret Service (GNOME Keyring / KWallet) for saved SSH passwords.
    find_package(Qt6 6.4 REQUIRED COMPONENTS DBus)
endif()

if(WIN32)
    # The vendored lrzsz sources use old K&R-style implicit function
    # declarations that newer GCC defaults (C23) reject as hard errors.
    # MSVC never enforced this, so pin an older C standard for these
    # third-party targets specifically when building with GCC/MinGW.
    set(CMAKE_C_STANDARD 17)
    set(CMAKE_C_STANDARD_REQUIRED OFF)

    set(LRZSZ_SENDER_SOURCES
        third_party/lrzsz/src/lsz.c
        third_party/lrzsz/src/timing.c
        third_party/lrzsz/src/zperr.c
        third_party/lrzsz/src/zreadline.c
        third_party/lrzsz/src/crctab.c
        third_party/lrzsz/src/rbsb.c
        third_party/lrzsz/src/zm.c
        third_party/lrzsz/src/protname.c
        third_party/lrzsz/src/canit.c
        third_party/lrzsz/lib/error.c
        third_party/lrzsz/lib/long-options.c
        third_party/lrzsz/lib/xstrtol.c
        third_party/lrzsz/lib/xstrtoul.c
        third_party/lrzsz/lib/getopt.c
        third_party/lrzsz/lib/getopt1.c
        third_party/lrzsz/windows_stubs.c
    )
    # These old sources also omit standard-library includes that newer GCC
    # no longer forgives; downgrade that specific check back to a warning
    # (as MSVC effectively treats it) rather than editing 1990s vendor code.
    set(LRZSZ_GCC_COMPAT_OPTIONS
        $<$<COMPILE_LANG_AND_ID:C,GNU>:-Wno-error=implicit-function-declaration>
        $<$<COMPILE_LANG_AND_ID:C,GNU>:-Wno-error=incompatible-pointer-types>
    )

    add_library(CrossTermLrzszSender STATIC ${LRZSZ_SENDER_SOURCES})
    target_compile_definitions(CrossTermLrzszSender PRIVATE
        HAVE_CONFIG_H=1
        __STDC__=1
        main=crossterm_lrzsz_sender_main
    )
    target_compile_options(CrossTermLrzszSender PRIVATE ${LRZSZ_GCC_COMPAT_OPTIONS})
    target_include_directories(CrossTermLrzszSender PRIVATE
        third_party/lrzsz
        third_party/lrzsz/src
        third_party/lrzsz/lib
    )

    add_executable(CrossTermSz ${LRZSZ_SENDER_SOURCES})
    target_compile_definitions(CrossTermSz PRIVATE
        HAVE_CONFIG_H=1
        __STDC__=1
    )
    target_compile_options(CrossTermSz PRIVATE ${LRZSZ_GCC_COMPAT_OPTIONS})
    target_include_directories(CrossTermSz PRIVATE
        third_party/lrzsz
        third_party/lrzsz/src
        third_party/lrzsz/lib
    )
    set_target_properties(CrossTermSz PROPERTIES OUTPUT_NAME sz)

    set(LRZSZ_RECEIVER_SOURCES ${LRZSZ_SENDER_SOURCES})
    list(REMOVE_ITEM LRZSZ_RECEIVER_SOURCES third_party/lrzsz/src/lsz.c)
    list(APPEND LRZSZ_RECEIVER_SOURCES third_party/lrzsz/src/lrz.c)
    add_executable(CrossTermRz ${LRZSZ_RECEIVER_SOURCES})
    target_compile_definitions(CrossTermRz PRIVATE
        HAVE_CONFIG_H=1
        __STDC__=1
    )
    target_compile_options(CrossTermRz PRIVATE ${LRZSZ_GCC_COMPAT_OPTIONS})
    target_include_directories(CrossTermRz PRIVATE
        third_party/lrzsz
        third_party/lrzsz/src
        third_party/lrzsz/lib
    )
    set_target_properties(CrossTermRz PROPERTIES OUTPUT_NAME rz)
endif()

# Monocypher: Argon2id + XChaCha20-Poly1305 for encrypted backups.
add_library(CrossTermMonocypher STATIC third_party/monocypher/monocypher.c)
target_include_directories(CrossTermMonocypher PUBLIC third_party/monocypher)

qt_add_executable(CrossTerm
    src/main.cpp
    resources.qrc
    src/MainWindow.h
    src/MainWindow.cpp
    src/connections/IConnection.h
    src/connections/WindowsPty.h
    src/connections/WindowsPty.cpp
    src/connections/LocalShellConnection.h
    src/connections/LocalShellConnection.cpp
    src/connections/SshConnection.h
    src/connections/SshConnection.cpp
    src/connections/SerialConnection.h
    src/connections/SerialConnection.cpp
    src/widgets/TerminalWidget.h
    src/widgets/TerminalWidget.cpp
    src/widgets/CommandBar.h
    src/widgets/CommandBar.cpp
    src/widgets/SessionTabWidget.h
    src/widgets/SessionTabWidget.cpp
    src/widgets/CodeEditor.h
    src/widgets/CodeEditor.cpp
    src/ui/Theme.h
    src/ui/Theme.cpp
    src/ai/SseParser.h
    src/ai/SseParser.cpp
    src/ai/AiStreamClient.h
    src/ai/AiStreamClient.cpp
    src/ai/AiAssistantWidget.h
    src/ai/AiAssistantWidget.cpp
    src/terminal/TerminalCell.h
    src/terminal/TerminalCell.cpp
    src/terminal/TerminalCursor.h
    src/terminal/TerminalScreen.h
    src/terminal/TerminalScreen.cpp
    src/terminal/TerminalParser.h
    src/terminal/TerminalParser.cpp
    src/transfer/ZModemProtocol.h
    src/transfer/ZModemProtocol.cpp
    src/transfer/ZModemCodec.h
    src/transfer/ZModemCodec.cpp
    src/profiles/ConnectionProfile.h
    src/profiles/ConnectionProfile.cpp
    src/profiles/ProfileManager.h
    src/profiles/ProfileManager.cpp
    src/profiles/SecretStore.h
    src/profiles/SecretStore.cpp
    src/dialogs/NewSessionDialog.h
    src/dialogs/NewSessionDialog.cpp
    src/dialogs/BackupDialogs.h
    src/dialogs/BackupDialogs.cpp
    src/backup/BackupCrypto.h
    src/backup/BackupCrypto.cpp
    src/backup/BackupArchive.h
    src/backup/BackupArchive.cpp
    src/security/PrivateKeyPermissions.h
    src/security/PrivateKeyPermissions.cpp
)

add_executable(TerminalParserTest
    tests/TerminalParserTest.cpp
    src/terminal/TerminalCell.cpp
    src/terminal/TerminalScreen.cpp
    src/terminal/TerminalParser.cpp
    src/profiles/ConnectionProfile.cpp
)

target_include_directories(TerminalParserTest PRIVATE src)

add_executable(BackupTest
    tests/BackupTest.cpp
    src/backup/BackupCrypto.cpp
    src/backup/BackupArchive.cpp
    src/security/PrivateKeyPermissions.cpp
    src/profiles/ConnectionProfile.cpp
    src/profiles/ProfileManager.cpp
)
target_link_libraries(BackupTest PRIVATE Qt6::Core CrossTermMonocypher)

add_executable(KeyPermissionsTest
    tests/KeyPermissionsTest.cpp
    src/backup/BackupArchive.cpp
    src/security/PrivateKeyPermissions.cpp
    src/profiles/ConnectionProfile.cpp
    src/profiles/ProfileManager.cpp
)
add_executable(SseParserTest tests/SseParserTest.cpp src/ai/SseParser.cpp)
target_include_directories(SseParserTest PRIVATE src)
target_link_libraries(SseParserTest PRIVATE Qt6::Core)
if(UNIX AND NOT APPLE)
    add_executable(SerialConnectionTest
        tests/SerialConnectionTest.cpp
        src/connections/IConnection.h
        src/connections/SerialConnection.h
        src/connections/SerialConnection.cpp
    )
    target_link_libraries(SerialConnectionTest PRIVATE Qt6::Core util)
    add_executable(SshConnectionTest
        tests/SshConnectionTest.cpp
        src/connections/IConnection.h
        src/connections/SshConnection.h
        src/connections/SshConnection.cpp
    )
    target_include_directories(SshConnectionTest PRIVATE src)
    target_link_libraries(SshConnectionTest PRIVATE Qt6::Core util)
endif()
target_link_libraries(KeyPermissionsTest PRIVATE Qt6::Core)
if(WIN32)
    target_link_libraries(BackupTest PRIVATE advapi32)
    target_link_libraries(KeyPermissionsTest PRIVATE advapi32)
endif()
target_link_libraries(CrossTerm PRIVATE
    Qt6::Core
    Qt6::Gui
    Qt6::Widgets
    Qt6::Network
    CrossTermMonocypher
)
if(WIN32)
    target_link_libraries(CrossTerm PRIVATE CrossTermLrzszSender advapi32)
elseif(UNIX AND NOT APPLE)
    target_link_libraries(CrossTerm PRIVATE Qt6::DBus)
endif()
target_link_libraries(TerminalParserTest PRIVATE
    Qt6::Core
    Qt6::Gui
    Qt6::Widgets
)

# Link against util library for forkpty on Unix systems
if(NOT WIN32)
    target_link_libraries(CrossTerm PRIVATE util)
endif()

if(WIN32)
    set_target_properties(CrossTerm PROPERTIES WIN32_EXECUTABLE TRUE)
    target_sources(CrossTerm PRIVATE CrossTerm.rc)
endif()

install(TARGETS CrossTerm
    RUNTIME DESTINATION bin
    BUNDLE DESTINATION .
)
if(UNIX AND NOT APPLE)
    install(FILES assets/cross_term_logo.png
        DESTINATION share/icons/hicolor/512x512/apps
        RENAME crossterm.png
    )
    install(FILES packaging/linux/crossterm.desktop
        DESTINATION share/applications
    )
    install(PROGRAMS packaging/linux/install_linux.sh
        DESTINATION .
    )
endif()
install(FILES LICENSE DESTINATION .)
if(WIN32)
    install(TARGETS CrossTermSz CrossTermRz RUNTIME DESTINATION bin)
endif()
