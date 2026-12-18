#include "SshConnection.h"

#include <QRegularExpression>
#include <QStandardPaths>

#ifdef Q_OS_WIN
#include "WindowsPty.h"
#include <QDir>
#else
#include <QSocketNotifier>
#include <pty.h>
#include <sys/ioctl.h>
#include <sys/wait.h>
#include <signal.h>
#include <unistd.h>
#include <fcntl.h>
#include <errno.h>
#include <vector>
#endif

namespace {
bool validTarget(const QString &host, const QString &username, int port)
{
    static const QRegularExpression unsafe(QStringLiteral("[\\x00-\\x1f\\x7f]"));
    return !host.trimmed().isEmpty() && host == host.trimmed()
        && !host.contains(unsafe) && !username.contains(unsafe)
        && port >= 1 && port <= 65535;
}

#ifdef Q_OS_WIN
// Quote a single argument for the Windows C runtime parser used by ssh.exe.
QString quoteWindowsArgument(const QString &argument)
{
    QString quoted = QStringLiteral("\"");
    int slashes = 0;
    for (const QChar character : argument) {
        if (character == QLatin1Char('\\')) {
            ++slashes;
            continue;
        }
        if (character == QLatin1Char('"')) {
            quoted += QString(slashes * 2 + 1, QLatin1Char('\\'));
            quoted += character;
        } else {
            quoted += QString(slashes, QLatin1Char('\\'));
            quoted += character;
        }
        slashes = 0;
    }
    quoted += QString(slashes * 2, QLatin1Char('\\'));
    quoted += QLatin1Char('"');
    return quoted;
}
#endif
}

SshConnection::SshConnection(const QString &host,
                             int port,
                             const QString &username,
                             const QString &privateKey,
                             const QString &password,
                             QObject *parent,
                             const QString &configPath)
    : IConnection(parent)
    , m_host(host)
    , m_port(port)
    , m_username(username)
    , m_privateKey(privateKey)
    , m_password(password)
    , m_configPath(configPath)
{
#ifdef Q_OS_WIN
    m_pty = new WindowsPty(this);
    connect(m_pty, &WindowsPty::dataReceived, this, &IConnection::dataReceived);
    connect(m_pty, &WindowsPty::dataReceived, this, &SshConnection::maybeSendSavedPassword);
    connect(m_pty, &WindowsPty::exited, this, &SshConnection::disconnectSession);
#endif
}

SshConnection::~SshConnection()
{
    blockSignals(true);
#ifdef Q_OS_WIN
    disconnect(m_pty, nullptr, this, nullptr);
    m_pty->stop();
#else
    disconnectSession();
#endif
}

QString SshConnection::displayName() const
{
    if (m_username.isEmpty()) {
        return QStringLiteral("SSH: %1").arg(m_host);
    }
    return QStringLiteral("SSH: %1@%2").arg(m_username, m_host);
}

bool SshConnection::isConnected() const
{
#ifdef Q_OS_WIN
    return m_pty->isRunning();
#else
    return m_masterFd != -1;
#endif
}

QString SshConnection::buildTarget() const
{
    if (m_username.trimmed().isEmpty()) {
        return m_host;
    }
    return QStringLiteral("%1@%2").arg(m_username, m_host);
}

#ifdef Q_OS_WIN

void SshConnection::connectSession()
{
    if (isConnected())
        return;

    if (!validTarget(m_host, m_username, m_port)) {
        emit errorOccurred(QStringLiteral("Invalid SSH host, username, or port"));
        return;
    }

    m_authPromptBuffer.clear();
    m_passwordSent = false;

    // -t forces remote pty allocation; the pseudo console makes our stdin a real
    // terminal, so ssh can also prompt for passwords and host-key confirmation.
    const QString sshExecutable = QStandardPaths::findExecutable(QStringLiteral("ssh.exe"));
    if (sshExecutable.isEmpty()) {
        emit errorOccurred(QStringLiteral("OpenSSH client ssh.exe was not found"));
        return;
    }
    QStringList arguments{QStringLiteral("-t"), QStringLiteral("-p"), QString::number(m_port)};
    if (!m_configPath.isEmpty())
        arguments << QStringLiteral("-F") << m_configPath;
    if (!m_privateKey.trimmed().isEmpty())
        arguments << QStringLiteral("-i") << QDir::toNativeSeparators(m_privateKey.trimmed());
    if (!m_username.isEmpty())
        arguments << QStringLiteral("-l") << m_username;
    arguments << QStringLiteral("--") << m_host;
    QString commandLine = quoteWindowsArgument(sshExecutable);
    for (const QString &argument : arguments)
        commandLine += QLatin1Char(' ') + quoteWindowsArgument(argument);

    QString error;
    if (!m_pty->start(commandLine, m_rows, m_columns, &error)) {
        emit errorOccurred(error);
        return;
    }

    emit connected();
}

void SshConnection::disconnectSession()
{
    if (!isConnected())
        return;

    m_pty->stop();
    emit disconnected();
}

void SshConnection::writeData(const QByteArray &data)
{
    m_pty->write(data);
}

void SshConnection::setTerminalSize(int rows, int columns)
{
    if (rows < 1 || columns < 1)
        return;

    m_rows = rows;
    m_columns = columns;
    m_pty->resize(rows, columns);
}

#else // !Q_OS_WIN

void SshConnection::connectSession()
{
    if (isConnected())
        return;

    if (!validTarget(m_host, m_username, m_port)) {
        emit errorOccurred(QStringLiteral("Invalid SSH host, username, or port"));
        return;
    }

    m_authPromptBuffer.clear();
    m_passwordSent = false;

    int masterFd = -1;
    pid_t pid = forkpty(&masterFd, nullptr, nullptr, nullptr);

    if (pid == -1) {
        emit errorOccurred(QStringLiteral("Failed to create PTY for SSH session"));
        return;
    }

    if (pid == 0) {
        setenv("TERM", "xterm-256color", 1);
        setenv("COLORTERM", "truecolor", 0);

        std::vector<QByteArray> argStore;
        argStore.emplace_back("ssh");
        argStore.emplace_back("-t");
        argStore.emplace_back("-p");
        argStore.emplace_back(QString::number(m_port).toUtf8());

        if (!m_configPath.isEmpty()) {
            argStore.emplace_back("-F");
            argStore.emplace_back(m_configPath.toUtf8());
        }

        if (!m_privateKey.trimmed().isEmpty()) {
            argStore.emplace_back("-i");
            argStore.emplace_back(m_privateKey.trimmed().toUtf8());
        }

        if (!m_username.isEmpty()) {
            argStore.emplace_back("-l");
            argStore.emplace_back(m_username.toUtf8());
        }

        argStore.emplace_back("--");
        argStore.emplace_back(m_host.toUtf8());

        std::vector<char *> argv;
        argv.reserve(argStore.size() + 1);
        for (QByteArray &arg : argStore) {
            argv.push_back(arg.data());
        }
        argv.push_back(nullptr);

        execvp("ssh", argv.data());
        _exit(127);
    }

    m_masterFd = masterFd;
    m_childPid = pid;

    setTerminalSize(m_rows, m_columns);

    int flags = fcntl(masterFd, F_GETFL, 0);
    fcntl(masterFd, F_SETFL, flags | O_NONBLOCK);

    auto *notifier = new QSocketNotifier(masterFd, QSocketNotifier::Read, this);
    connect(notifier, &QSocketNotifier::activated, this, &SshConnection::readProcessOutput);

    emit connected();
}

void SshConnection::disconnectSession()
{
    if (!isConnected())
        return;

    if (m_masterFd != -1) {
        close(m_masterFd);
        m_masterFd = -1;
    }

    if (m_childPid > 0) {
        kill(m_childPid, SIGTERM);

        int status = 0;
        int waitCount = 0;
        while (waitpid(m_childPid, &status, WNOHANG) == 0 && waitCount < 100) {
            usleep(10000);
            ++waitCount;
        }

        if (waitpid(m_childPid, &status, WNOHANG) == 0) {
            kill(m_childPid, SIGKILL);
            waitpid(m_childPid, &status, 0);
        }

        m_childPid = -1;
    }

    emit disconnected();
}

void SshConnection::writeData(const QByteArray &data)
{
    if (m_masterFd == -1)
        return;

    ssize_t written = write(m_masterFd, data.constData(), data.size());
    (void)written;
}

void SshConnection::setTerminalSize(int rows, int columns)
{
    if (rows < 1 || columns < 1)
        return;

    m_rows = rows;
    m_columns = columns;

    if (m_masterFd == -1)
        return;

    struct winsize ws{};
    ws.ws_row = static_cast<unsigned short>(rows);
    ws.ws_col = static_cast<unsigned short>(columns);

    if (ioctl(m_masterFd, TIOCSWINSZ, &ws) == 0 && m_childPid > 0) {
        kill(m_childPid, SIGWINCH);
    }
}

void SshConnection::readProcessOutput()
{
    if (m_masterFd == -1)
        return;

    char buffer[4096];
    ssize_t n = read(m_masterFd, buffer, sizeof(buffer));
    if (n > 0) {
        const QByteArray data(buffer, static_cast<int>(n));
        maybeSendSavedPassword(data);
        emit dataReceived(data);
    } else if (n <= 0 && (errno == EIO || errno == EBADF)) {
        disconnectSession();
    }
}

#endif // Q_OS_WIN

void SshConnection::maybeSendSavedPassword(const QByteArray &data)
{
    if (m_password.isEmpty() || m_passwordSent)
        return;

    m_authPromptBuffer.append(data);
    if (m_authPromptBuffer.size() > 1024)
        m_authPromptBuffer.remove(0, m_authPromptBuffer.size() - 1024);

    if (!m_authPromptBuffer.toLower().contains("password:"))
        return;

    m_passwordSent = true;
    writeData(m_password.toUtf8() + '\r');
    m_authPromptBuffer.clear();
}
