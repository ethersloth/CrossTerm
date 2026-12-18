#include "SerialConnection.h"

#include <QSocketNotifier>
#include <QTimer>

#ifdef Q_OS_WIN
#include <windows.h>
#else
#include <cerrno>
#include <cstring>
#include <fcntl.h>
#include <termios.h>
#include <unistd.h>
#endif

SerialConnection::SerialConnection(const QString &port, int baud, int dataBits,
                                   const QString &parity, int stopBits, QObject *parent)
    : IConnection(parent), m_port(port.trimmed()), m_baud(baud), m_dataBits(dataBits),
      m_parity(parity), m_stopBits(stopBits)
{
}

SerialConnection::~SerialConnection()
{
    blockSignals(true);
    disconnectSession();
}

QString SerialConnection::displayName() const
{
    return QStringLiteral("Serial: %1").arg(m_port);
}

bool SerialConnection::isConnected() const
{
#ifdef Q_OS_WIN
    return m_handle != nullptr;
#else
    return m_fd >= 0;
#endif
}

void SerialConnection::connectSession()
{
    if (isConnected())
        return;
    if (m_port.isEmpty() || m_dataBits < 5 || m_dataBits > 8 || m_stopBits < 1 || m_stopBits > 2
        || (m_parity != QStringLiteral("None") && m_parity != QStringLiteral("Even")
            && m_parity != QStringLiteral("Odd"))) {
        emit errorOccurred(QStringLiteral("Invalid serial settings"));
        return;
    }

#ifdef Q_OS_WIN
    QString path = m_port;
    if (!path.startsWith(QStringLiteral("\\\\.\\")))
        path.prepend(QStringLiteral("\\\\.\\"));
    HANDLE handle = CreateFileW(reinterpret_cast<LPCWSTR>(path.utf16()), GENERIC_READ | GENERIC_WRITE,
                                0, nullptr, OPEN_EXISTING, 0, nullptr);
    if (handle == INVALID_HANDLE_VALUE) {
        emit errorOccurred(QStringLiteral("Cannot open serial port %1 (Windows error %2)")
                               .arg(m_port).arg(GetLastError()));
        return;
    }

    DCB dcb{};
    dcb.DCBlength = sizeof(dcb);
    if (!GetCommState(handle, &dcb)) {
        CloseHandle(handle);
        emit errorOccurred(QStringLiteral("Cannot read serial settings for %1").arg(m_port));
        return;
    }
    dcb.BaudRate = static_cast<DWORD>(m_baud);
    dcb.ByteSize = static_cast<BYTE>(m_dataBits);
    dcb.Parity = m_parity == QStringLiteral("Even") ? EVENPARITY
               : m_parity == QStringLiteral("Odd") ? ODDPARITY : NOPARITY;
    dcb.StopBits = m_stopBits == 2 ? TWOSTOPBITS : ONESTOPBIT;
    dcb.fBinary = TRUE;
    dcb.fParity = dcb.Parity != NOPARITY;
    dcb.fOutxCtsFlow = FALSE;
    dcb.fOutxDsrFlow = FALSE;
    dcb.fDtrControl = DTR_CONTROL_ENABLE;
    dcb.fRtsControl = RTS_CONTROL_ENABLE;
    dcb.fOutX = FALSE;
    dcb.fInX = FALSE;
    COMMTIMEOUTS timeouts{};
    timeouts.ReadIntervalTimeout = MAXDWORD;
    timeouts.WriteTotalTimeoutConstant = 100;
    if (!SetCommState(handle, &dcb) || !SetCommTimeouts(handle, &timeouts)) {
        CloseHandle(handle);
        emit errorOccurred(QStringLiteral("Cannot configure serial port %1").arg(m_port));
        return;
    }
    m_handle = handle;
    m_pollTimer = new QTimer(this);
    connect(m_pollTimer, &QTimer::timeout, this, &SerialConnection::readAvailable);
    connect(m_pollTimer, &QTimer::timeout, this, &SerialConnection::flushOutput);
    m_pollTimer->start(10);
#else
    const speed_t speed = [this]() -> speed_t {
        switch (m_baud) {
        case 50: return B50;
        case 75: return B75;
        case 110: return B110;
        case 134: return B134;
        case 150: return B150;
        case 200: return B200;
        case 300: return B300;
        case 600: return B600;
        case 1200: return B1200;
        case 1800: return B1800;
        case 2400: return B2400;
        case 4800: return B4800;
        case 9600: return B9600;
        case 19200: return B19200;
        case 38400: return B38400;
        case 57600: return B57600;
        case 115200: return B115200;
        case 230400: return B230400;
#ifdef B460800
        case 460800: return B460800;
#endif
#ifdef B500000
        case 500000: return B500000;
#endif
#ifdef B576000
        case 576000: return B576000;
#endif
#ifdef B921600
        case 921600: return B921600;
#endif
#ifdef B1000000
        case 1000000: return B1000000;
#endif
        default: return 0;
        }
    }();
    if (speed == 0) {
        emit errorOccurred(QStringLiteral("Unsupported baud rate: %1").arg(m_baud));
        return;
    }
    const QByteArray path = m_port.toLocal8Bit();
    const int fd = open(path.constData(), O_RDWR | O_NOCTTY | O_NONBLOCK | O_CLOEXEC);
    if (fd < 0) {
        emit errorOccurred(QStringLiteral("Cannot open %1: %2").arg(m_port, QString::fromLocal8Bit(strerror(errno))));
        return;
    }
    termios settings{};
    if (tcgetattr(fd, &settings) != 0) {
        emit errorOccurred(QStringLiteral("%1 is not a serial terminal").arg(m_port));
        close(fd);
        return;
    }
    cfmakeraw(&settings);
    settings.c_cflag &= ~CSIZE;
    settings.c_cflag |= m_dataBits == 5 ? CS5 : m_dataBits == 6 ? CS6 : m_dataBits == 7 ? CS7 : CS8;
    settings.c_cflag &= ~(PARENB | PARODD | CSTOPB | CRTSCTS);
    if (m_parity != QStringLiteral("None")) {
        settings.c_cflag |= PARENB;
        if (m_parity == QStringLiteral("Odd"))
            settings.c_cflag |= PARODD;
    }
    if (m_stopBits == 2)
        settings.c_cflag |= CSTOPB;
    settings.c_cflag |= CLOCAL | CREAD;
    cfsetispeed(&settings, speed);
    cfsetospeed(&settings, speed);
    if (tcsetattr(fd, TCSANOW, &settings) != 0) {
        emit errorOccurred(QStringLiteral("Cannot configure %1: %2").arg(m_port, QString::fromLocal8Bit(strerror(errno))));
        close(fd);
        return;
    }
    m_fd = fd;
    m_readNotifier = new QSocketNotifier(fd, QSocketNotifier::Read, this);
    connect(m_readNotifier, &QSocketNotifier::activated, this, &SerialConnection::readAvailable);
    m_writeNotifier = new QSocketNotifier(fd, QSocketNotifier::Write, this);
    m_writeNotifier->setEnabled(false);
    connect(m_writeNotifier, &QSocketNotifier::activated, this, &SerialConnection::flushOutput);
#endif
    emit connected();
}

void SerialConnection::disconnectSession()
{
    if (!isConnected())
        return;
#ifdef Q_OS_WIN
    m_pollTimer->stop();
    delete m_pollTimer;
    m_pollTimer = nullptr;
    CloseHandle(static_cast<HANDLE>(m_handle));
    m_handle = nullptr;
#else
    delete m_readNotifier;
    delete m_writeNotifier;
    m_readNotifier = nullptr;
    m_writeNotifier = nullptr;
    close(m_fd);
    m_fd = -1;
#endif
    m_output.clear();
    emit disconnected();
}

void SerialConnection::writeData(const QByteArray &data)
{
    if (!isConnected() || data.isEmpty())
        return;
    m_output.append(data);
    flushOutput();
}

void SerialConnection::flushOutput()
{
    if (!isConnected() || m_output.isEmpty())
        return;
#ifdef Q_OS_WIN
    DWORD count = 0;
    if (!WriteFile(static_cast<HANDLE>(m_handle), m_output.constData(),
                   static_cast<DWORD>(m_output.size()), &count, nullptr)) {
        emit errorOccurred(QStringLiteral("Serial write failed on %1").arg(m_port));
        disconnectSession();
        return;
    }
    m_output.remove(0, static_cast<qsizetype>(count));
#else
    const ssize_t count = write(m_fd, m_output.constData(), static_cast<size_t>(m_output.size()));
    if (count > 0)
        m_output.remove(0, count);
    else if (count < 0 && errno != EAGAIN && errno != EINTR) {
        emit errorOccurred(QStringLiteral("Serial write failed on %1: %2").arg(m_port, QString::fromLocal8Bit(strerror(errno))));
        disconnectSession();
        return;
    }
    m_writeNotifier->setEnabled(!m_output.isEmpty());
#endif
}

void SerialConnection::readAvailable()
{
    if (!isConnected())
        return;
    char buffer[4096];
#ifdef Q_OS_WIN
    COMSTAT status{};
    if (!ClearCommError(static_cast<HANDLE>(m_handle), nullptr, &status)) {
        emit errorOccurred(QStringLiteral("Serial read failed on %1").arg(m_port));
        disconnectSession();
        return;
    }
    if (status.cbInQue == 0)
        return;
    DWORD count = 0;
    if (!ReadFile(static_cast<HANDLE>(m_handle), buffer,
                  qMin<DWORD>(status.cbInQue, sizeof(buffer)), &count, nullptr)) {
        emit errorOccurred(QStringLiteral("Serial read failed on %1").arg(m_port));
        disconnectSession();
        return;
    }
    if (count > 0)
        emit dataReceived(QByteArray(buffer, static_cast<qsizetype>(count)));
#else
    const ssize_t count = read(m_fd, buffer, sizeof(buffer));
    if (count > 0)
        emit dataReceived(QByteArray(buffer, count));
    else if (count == 0 || (count < 0 && errno != EAGAIN && errno != EINTR)) {
        const QString reason = count == 0 ? QStringLiteral("device closed") : QString::fromLocal8Bit(strerror(errno));
        emit errorOccurred(QStringLiteral("Serial read failed on %1: %2").arg(m_port, reason));
        disconnectSession();
    }
#endif
}
