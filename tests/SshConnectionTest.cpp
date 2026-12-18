#include "connections/SshConnection.h"

#include <QCoreApplication>
#include <QTimer>
#include <QDebug>

int main(int argc, char **argv)
{
    QCoreApplication app(argc, argv);
    if (app.arguments().size() != 5) {
        qCritical("usage: SshConnectionTest PORT KEY CONFIG expected-success|expected-reject");
        return 2;
    }

    const int port = app.arguments().at(1).toInt();
    const bool expectSuccess = app.arguments().at(4) == QStringLiteral("expected-success");
    SshConnection connection(QStringLiteral("127.0.0.1"), port,
                             QString::fromLocal8Bit(qgetenv("USER")),
                             app.arguments().at(2), QString(), nullptr,
                             app.arguments().at(3));
    QByteArray output;
    bool timedOut = false;
    QObject::connect(&connection, &IConnection::connected, &app, [&] {
        connection.writeData(QByteArrayLiteral("printf SSH_CONNECTION_OK\\n\nexit\n"));
    });
    QObject::connect(&connection, &IConnection::dataReceived, &app, [&](const QByteArray &data) {
        output += data;
        if (output.contains("SSH_CONNECTION_OK")) {
            // Echo of the sent command is insufficient; require the shell output too.
            if (output.count("SSH_CONNECTION_OK") >= 2)
                app.quit();
        }
    });
    QObject::connect(&connection, &IConnection::disconnected, &app, &QCoreApplication::quit);
    QObject::connect(&connection, &IConnection::errorOccurred, &app,
                     [&](const QString &message) { qWarning().noquote() << message; app.quit(); });
    QTimer::singleShot(10000, &app, [&] { timedOut = true; app.quit(); });
    connection.connectSession();
    app.exec();
    connection.disconnectSession();

    const bool succeeded = output.count("SSH_CONNECTION_OK") >= 2;
    if (timedOut || succeeded != expectSuccess) {
        qCritical() << "SSH fixture failed; timedOut=" << timedOut
                    << "succeeded=" << succeeded << "output=" << output;
        return 1;
    }
    qInfo() << (succeeded ? "SSH accepted known host" : "SSH rejected changed host key");
    return 0;
}
