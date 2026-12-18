#undef NDEBUG
#include <cassert>

#include "../src/connections/SerialConnection.h"

#include <QCoreApplication>
#include <QEventLoop>
#include <QTimer>

#include <fcntl.h>
#include <pty.h>
#include <termios.h>
#include <unistd.h>

int main(int argc, char **argv)
{
    QCoreApplication app(argc, argv);
    int master = -1;
    int slave = -1;
    char name[256]{};
    assert(openpty(&master, &slave, name, nullptr, nullptr) == 0);

    SerialConnection connection(QString::fromLocal8Bit(name), 115200, 8,
                                QStringLiteral("None"), 1);
    QByteArray received;
    QObject::connect(&connection, &IConnection::dataReceived, &app,
                     [&](const QByteArray &bytes) { received += bytes; });
    connection.connectSession();
    assert(connection.isConnected());

    termios settings{};
    assert(tcgetattr(slave, &settings) == 0);
    assert(cfgetispeed(&settings) == B115200);
    assert((settings.c_cflag & CSIZE) == CS8);
    assert((settings.c_cflag & PARENB) == 0);

    assert(write(master, "hello\r\n", 7) == 7);
    QEventLoop loop;
    QTimer timer;
    timer.setSingleShot(true);
    QObject::connect(&timer, &QTimer::timeout, &loop, &QEventLoop::quit);
    QObject::connect(&connection, &IConnection::dataReceived, &loop, &QEventLoop::quit);
    timer.start(1000);
    loop.exec();
    assert(received == QByteArray("hello\r\n"));

    connection.writeData(QByteArray("command\r"));
    char buffer[32]{};
    assert(read(master, buffer, sizeof(buffer)) == 8);
    assert(QByteArray(buffer, 8) == QByteArray("command\r"));

    connection.disconnectSession();
    assert(!connection.isConnected());
    close(master);
    close(slave);
    return 0;
}
