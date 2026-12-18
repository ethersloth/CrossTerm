#pragma once

#include "IConnection.h"

class QSocketNotifier;
#ifdef Q_OS_WIN
class QTimer;
#endif

class SerialConnection final : public IConnection
{
    Q_OBJECT
public:
    SerialConnection(const QString &port, int baud, int dataBits,
                     const QString &parity, int stopBits, QObject *parent = nullptr);
    ~SerialConnection() override;

    QString displayName() const override;
    bool isConnected() const override;

public slots:
    void connectSession() override;
    void disconnectSession() override;
    void writeData(const QByteArray &data) override;

private:
    void readAvailable();
    void flushOutput();

    QString m_port;
    int m_baud;
    int m_dataBits;
    QString m_parity;
    int m_stopBits;
    QByteArray m_output;
#ifdef Q_OS_WIN
    void *m_handle = nullptr;
    QTimer *m_pollTimer = nullptr;
#else
    int m_fd = -1;
    QSocketNotifier *m_readNotifier = nullptr;
    QSocketNotifier *m_writeNotifier = nullptr;
#endif
};
