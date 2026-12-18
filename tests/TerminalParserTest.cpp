// assert() is the check mechanism here, so keep it active in Release builds.
#undef NDEBUG
#include <cassert>

#include "../src/profiles/ConnectionProfile.h"
#include "../src/terminal/TerminalParser.h"

int main()
{
    {
        TerminalScreen screen(5, 10);
        TerminalParser parser(screen);

        parser.processBytes(QByteArray("AB\nC"));

        // LF moves down without returning to column 0; "C" lands at column 2
        // and the cursor advances past it.
        assert(screen.cursor().row == 1);
        assert(screen.cursor().column == 3);
        assert(screen.cellAt(0, 0).character == QChar('A'));
        assert(screen.cellAt(0, 1).character == QChar('B'));
        assert(screen.cellAt(1, 2).character == QChar('C'));
    }

    {
        TerminalScreen screen(2, 10);
        TerminalParser parser(screen);
        parser.processBytes(QByteArray("\x1b[91;104mA\x1b[38;5;202;48;5;17mB"
                                       "\x1b[38;2;12;34;56;48;2;78;90;123mC\x1b[39;49mD"));
        assert(screen.cellAt(0, 0).foreground == 9);
        assert(screen.cellAt(0, 0).background == 12);
        assert(screen.cellAt(0, 1).foreground == 202);
        assert(screen.cellAt(0, 1).background == 17);
        assert(screen.cellAt(0, 2).isForegroundRgb);
        assert(screen.cellAt(0, 2).foregroundRgb == 0x0c2238);
        assert(screen.cellAt(0, 2).isBackgroundRgb);
        assert(screen.cellAt(0, 2).backgroundRgb == 0x4e5a7b);
        assert(!screen.cellAt(0, 3).isForegroundRgb);
        assert(screen.cellAt(0, 3).foreground == 7);
        assert(screen.cellAt(0, 3).background == 0);
    }

    {
        TerminalScreen screen(3, 8);
        TerminalParser parser(screen);
        parser.processBytes(QByteArray("\x1b[107mHi\x1b[1G\x1b[0K"));
        assert(screen.cellAt(0, 0).character == QChar(' '));
        assert(screen.cellAt(0, 2).background == 15);
        assert(screen.cellAt(0, 7).background == 15);

        parser.processBytes(QByteArray("\x1b[2;1H\x1b[2J"));
        assert(screen.cellAt(0, 0).background == 15);
        assert(screen.cellAt(2, 7).background == 15);

        parser.processBytes(QByteArray("\x1b[0m\x1b[1;1H\x1b[2X"));
        assert(screen.cellAt(0, 0).background == 0);
        assert(screen.cellAt(0, 1).background == 0);
        assert(screen.cellAt(0, 2).background == 15);
    }

    {
        TerminalScreen screen(5, 10);
        TerminalParser parser(screen);

        parser.processBytes(QByteArray("\x1b[20h\r\n"));
        assert(screen.cursor().row == 1);
        assert(screen.cursor().column == 0);
    }

    {
        TerminalScreen screen(2, 4);
        screen.setScrollbackLimit(2);

        screen.setCellAt(0, 0, TerminalCell(QChar('A')));
        screen.scrollUp();
        screen.setCellAt(0, 0, TerminalCell(QChar('B')));
        screen.scrollUp();
        screen.setCellAt(0, 0, TerminalCell(QChar('C')));
        screen.scrollUp();

        assert(screen.scrollbackSize() == 2);
        assert(screen.scrollbackLine(0).at(0).character == QChar('B'));
        assert(screen.scrollbackLine(1).at(0).character == QChar('C'));

        screen.setScrollbackLimit(1);
        assert(screen.scrollbackSize() == 1);
        assert(screen.scrollbackLine(0).at(0).character == QChar('C'));
    }

    {
        ConnectionProfile profile(QStringLiteral("Fedora Server"),
                                  ConnectionProfile::ConnectionType::SSH);
        const QList<QPair<QString, QString>> commands = {
            {QStringLiteral("Update and reboot"),
             QStringLiteral("sudo dnf -y update && sudo dnf -y upgrade && sudo reboot now")},
            {QStringLiteral("Check disk space"), QStringLiteral("df -h")},
        };
        profile.setSavedCommands(commands);

        const ConnectionProfile restored = ConnectionProfile::fromJson(profile.toJson());
        assert(restored.savedCommands() == commands);
    }

    return 0;
}
